/**
 * middleware/cacheMiddleware.js
 * Middleware de Express para caché transparente en memoria con TTL granular,
 * buffers pre-serializados/pre-comprimidos (gzip) y Stale-While-Revalidate (SWR) seguro.
 */

const EventEmitter = require('events');
const crypto = require('crypto');
const zlib = require('zlib');
const { cacheService } = require('../services/cacheService');

const COMPRESSION_THRESHOLD_BYTES = 1024;
const SWR_REVALIDATE_TIMEOUT_MS = 15000;
const SWR_REVALIDATE = Symbol('swrRevalidate');

// Registro de peticiones en vuelo para deduplicación singleflight y SWR por clave de caché
const inFlight = new Map();

function clearInFlight() {
  inFlight.clear();
}

cacheService.onClear(() => clearInFlight());

function getInFlightCount() {
  return inFlight.size;
}

/**
 * Determina si la petición solicita explícitamente saltar la caché.
 * @param {import('express').Request} req
 * @returns {boolean}
 */
function isBypassRequested(req) {
  return req.query?.nocache === 'true' ||
    req.headers?.['cache-control'] === 'no-cache' ||
    req.headers?.['pragma'] === 'no-cache';
}

/**
 * Genera la clave de caché a partir de la petición HTTP.
 * @param {import('express').Request} req 
 * @returns {string}
 */
function defaultKeyGenerator(req) {
  const queryKeys = Object.keys(req.query || {}).filter((k) => k !== 'nocache').sort();
  const queryString = queryKeys.length > 0
    ? '?' + queryKeys.map(k => `${encodeURIComponent(k)}=${encodeURIComponent(req.query[k])}`).join('&')
    : '';

  return `${req.method}:${req.baseUrl || ''}${req.path}${queryString}`;
}

/**
 * Extrae el identificador opaco de un ETag (removiendo el prefijo débil `W/` si existe).
 * @param {string} tag
 * @returns {string}
 */
function normalizeEtagOpaque(tag) {
  return String(tag || '').trim().replace(/^W\//i, '').trim();
}

/**
 * Evalúa la cabecera condicional `If-None-Match` según RFC 9110 (comparación débil).
 * Soporta `*`, etiquetas fuertes `"..."`, débiles `W/"..."` y listas separadas por comas.
 * @param {string|string[]|undefined} ifNoneMatchHeader
 * @param {string|undefined} currentEtag
 * @returns {boolean}
 */
function isIfNoneMatchSatisfied(ifNoneMatchHeader, currentEtag) {
  if (!ifNoneMatchHeader || !currentEtag) return false;
  const raw = Array.isArray(ifNoneMatchHeader) ? ifNoneMatchHeader.join(',') : String(ifNoneMatchHeader);
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (trimmed === '*') return true;

  const targetOpaque = normalizeEtagOpaque(currentEtag);
  const tokens = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === '"' && trimmed[i - 1] !== '\\') {
      inQuotes = !inQuotes;
    }
    if (ch === ',' && !inQuotes) {
      if (current.trim()) tokens.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  if (current.trim()) tokens.push(current.trim());

  return tokens.some((token) => token === '*' || normalizeEtagOpaque(token) === targetOpaque);
}

/**
 * Pre-serializa el payload de caché en una única pasada JSON.stringify, genera un ETag estable
 * desacoplado del umbral de compresión y pre-comprime (gzip) cuando supera 1.024 bytes.
 * @param {any} body
 * @param {number} createdAt
 * @param {boolean} injectCachedProperty
 * @returns {{ etag: string, jsonBuffer: Buffer, gzipBuffer: Buffer|null, jsonWithCachedBuffer: Buffer, gzipWithCachedBuffer: Buffer|null, _missJsonBuffer?: Buffer } | null}
 */
function buildSerializedPayloads(body, createdAt, injectCachedProperty) {
  try {
    const baseJsonStr = JSON.stringify(body);
    if (baseJsonStr === undefined) return null;

    const canonicalBuf = Buffer.from(baseJsonStr, 'utf8');
    const sha1Hex = crypto.createHash('sha1').update(canonicalBuf).digest('hex').slice(0, 12);
    const etag = `W/"${canonicalBuf.length}-${sha1Hex}"`;

    const isPlainObj = Boolean(
      injectCachedProperty &&
      body &&
      typeof body === 'object' &&
      !Array.isArray(body) &&
      baseJsonStr.startsWith('{') &&
      baseJsonStr.endsWith('}')
    );

    let missJsonBuf = canonicalBuf;
    let hitJsonBuf = canonicalBuf;

    if (isPlainObj) {
      const hasCached = Object.prototype.hasOwnProperty.call(body, 'cached');
      const hasCachedAt = Object.prototype.hasOwnProperty.call(body, 'cachedAt');

      if (!hasCached && !hasCachedAt) {
        const prefix = baseJsonStr === '{}' ? '{' : `${baseJsonStr.slice(0, -1)},`;
        missJsonBuf = Buffer.from(`${prefix}"cached":false}`, 'utf8');
        const cachedAtJson = JSON.stringify(new Date(createdAt).toISOString());
        hitJsonBuf = Buffer.from(`${prefix}"cached":true,"cachedAt":${cachedAtJson}}`, 'utf8');
      } else {
        if (!hasCached) {
          missJsonBuf = Buffer.from(JSON.stringify({ ...body, cached: false }), 'utf8');
        }
        hitJsonBuf = Buffer.from(
          JSON.stringify({ ...body, cached: true, cachedAt: new Date(createdAt).toISOString() }),
          'utf8'
        );
      }
    }

    const gzipBuf = hitJsonBuf.length >= COMPRESSION_THRESHOLD_BYTES
      ? zlib.gzipSync(hitJsonBuf)
      : null;

    return {
      etag,
      jsonBuffer: hitJsonBuf,
      gzipBuffer: gzipBuf,
      jsonWithCachedBuffer: hitJsonBuf,
      gzipWithCachedBuffer: gzipBuf,
      _missJsonBuffer: missJsonBuf
    };
  } catch {
    return null;
  }
}

/**
 * Envía un buffer pre-serializado/pre-comprimido respetando Accept-Encoding, x-no-compression y ETag.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {number} statusCode
 * @param {Object} serialized
 * @param {Object} [opts]
 * @param {Buffer} [opts.overrideJsonBuffer] Buffer alternativo (p. ej. variante MISS)
 * @param {Function} [opts.sendFn] Función send original para delegar deflate sin re-entrar al wrapper
 */
function sendSerializedBuffer(req, res, statusCode, serialized, opts = {}) {
  const noCompression = Boolean(req.headers['x-no-compression']);
  const acceptEncoding = String(req.headers['accept-encoding'] || '').toLowerCase();
  const jsonBuf = opts.overrideJsonBuffer || serialized.jsonWithCachedBuffer || serialized.jsonBuffer;
  const useDefaultGzip = !opts.overrideJsonBuffer || opts.overrideJsonBuffer === (serialized.jsonWithCachedBuffer || serialized.jsonBuffer);
  const acceptsGzip = /\bgzip\b/i.test(acceptEncoding) && !/\bgzip\s*;\s*q=0(?:\.0+)?\b/i.test(acceptEncoding);
  const acceptsDeflate = /\bdeflate\b/i.test(acceptEncoding) && !/\bdeflate\s*;\s*q=0(?:\.0+)?\b/i.test(acceptEncoding);
  const gzipBuf = (!noCompression && acceptsGzip && jsonBuf.length >= COMPRESSION_THRESHOLD_BYTES)
    ? (useDefaultGzip
        ? (serialized.gzipWithCachedBuffer || serialized.gzipBuffer)
        : zlib.gzipSync(jsonBuf))
    : null;

  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Vary', 'Accept-Encoding');
  if (serialized.etag) {
    res.setHeader('ETag', serialized.etag);
  }

  if (req.method === 'HEAD') {
    return res.status(statusCode).end();
  }

  if (!noCompression && gzipBuf && acceptsGzip) {
    res.setHeader('Content-Encoding', 'gzip');
    res.setHeader('Content-Length', gzipBuf.length);
    return res.status(statusCode).end(gzipBuf);
  }

  if (!noCompression && jsonBuf.length >= COMPRESSION_THRESHOLD_BYTES && acceptsDeflate) {
    res.status(statusCode);
    return typeof opts.sendFn === 'function' ? opts.sendFn(jsonBuf) : res.send(jsonBuf);
  }

  res.setHeader('Content-Length', jsonBuf.length);
  return res.status(statusCode).end(jsonBuf);
}

/**
 * Responde HTTP 304 Not Modified sin cuerpo ni Content-Encoding/Content-Length de entidad.
 */
function sendNotModified(res, statusLabel, ttlHeaderVal, cacheKey, etag) {
  res.setHeader('ETag', etag);
  res.setHeader('X-Cache', statusLabel);
  res.setHeader('X-Cache-TTL', ttlHeaderVal);
  res.setHeader('X-Cache-Key', cacheKey);
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Vary', 'Accept-Encoding');
  res.removeHeader('Content-Encoding');
  res.removeHeader('Content-Length');
  return res.status(304).end();
}

/**
 * Crea una respuesta HTTP sintética aislada para revalidación en segundo plano (SWR).
 * Nunca toca el socket real del cliente, evitando ERR_HTTP_HEADERS_SENT.
 */
function createSyntheticResponse() {
  const ee = new EventEmitter();
  const headers = Object.create(null);
  let captured = null;

  const fakeRes = Object.assign(ee, {
    statusCode: 200,
    headersSent: false,
    writableEnded: false,
    finished: false,
    locals: {},
    setHeader(k, v) {
      headers[String(k).toLowerCase()] = v;
    },
    getHeader(k) {
      return headers[String(k).toLowerCase()];
    },
    removeHeader(k) {
      delete headers[String(k).toLowerCase()];
    },
    header(k, v) {
      this.setHeader(k, v);
      return this;
    },
    set(k, v) {
      if (k && typeof k === 'object') {
        for (const [hk, hv] of Object.entries(k)) {
          this.setHeader(hk, hv);
        }
      } else {
        this.setHeader(k, v);
      }
      return this;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    type(t) {
      this.setHeader('content-type', t);
      return this;
    },
    json(body) {
      if (!captured) {
        this.headersSent = true;
        this.writableEnded = true;
        this.finished = true;
        captured = { kind: 'json', statusCode: this.statusCode || 200, body };
        this.emit('finish');
      }
      return this;
    },
    send(body) {
      if (!captured) {
        this.headersSent = true;
        this.writableEnded = true;
        this.finished = true;
        captured = { kind: 'send', statusCode: this.statusCode || 200, body };
        this.emit('finish');
      }
      return this;
    },
    end(body) {
      if (!captured) {
        this.headersSent = true;
        this.writableEnded = true;
        this.finished = true;
        captured = { kind: 'end', statusCode: this.statusCode || 200, body };
        this.emit('finish');
      }
      return this;
    },
    write() {
      return true;
    },
    getCaptured() {
      return captured;
    }
  });

  return fakeRes;
}

/**
 * Dispara la revalidación en segundo plano vía Express `req.app.handle` con fakeRes aislado.
 */
function triggerBackgroundRevalidation(
  req,
  cacheKey,
  ttlSeconds,
  staleTtlSeconds,
  injectCachedProperty,
  swrTimeoutMs = SWR_REVALIDATE_TIMEOUT_MS
) {
  if (inFlight.has(cacheKey)) return;
  if (!req.app || typeof req.app.handle !== 'function') return;

  const effectiveTimeoutMs = (typeof swrTimeoutMs === 'number' && Number.isFinite(swrTimeoutMs) && swrTimeoutMs > 0)
    ? swrTimeoutMs
    : SWR_REVALIDATE_TIMEOUT_MS;

  const capturedEpoch = cacheService.getEpoch();
  const app = req.app;
  const cleanHeaders = { ...(req.headers || {}), 'x-no-compression': 'true' };
  delete cleanHeaders['accept-encoding'];
  delete cleanHeaders['if-none-match'];

  const fakeRes = createSyntheticResponse();
  const fakeReq = {
    method: req.method,
    url: req.originalUrl || req.url,
    originalUrl: req.originalUrl || req.url,
    headers: cleanHeaders,
    query: { ...(req.query || {}) },
    ip: req.ip,
    [SWR_REVALIDATE]: true
  };

  let settled = false;
  let revalTimer = null;
  let resolveReval;
  const revalPromise = new Promise((resolve) => {
    resolveReval = resolve;
  });

  const finishReval = (payload) => {
    if (settled) return;
    settled = true;
    if (revalTimer) {
      clearTimeout(revalTimer);
      revalTimer = null;
    }
    if (inFlight.get(cacheKey) === revalPromise) {
      inFlight.delete(cacheKey);
    }
    resolveReval(payload || { kind: 'none' });
  };

  inFlight.set(cacheKey, revalPromise);
  revalTimer = setTimeout(() => finishReval({ kind: 'none' }), effectiveTimeoutMs);
  if (typeof revalTimer.unref === 'function') {
    revalTimer.unref();
  }

  setImmediate(() => {
    try {
      fakeRes.once('finish', () => {
        const result = fakeRes.getCaptured();
        if (result && result.kind === 'json') {
          const statusCode = result.statusCode || 200;
          const body = result.body;
          const isCacheable = statusCode >= 200 && statusCode < 300 && (!body || body.error !== true);
          const createdAt = Date.now();

          if (isCacheable && capturedEpoch === cacheService.getEpoch()) {
            const serialized = buildSerializedPayloads(body, createdAt, injectCachedProperty);
            if (serialized) {
              delete serialized._missJsonBuffer;
            }
            cacheService.set(cacheKey, body, ttlSeconds, {
              staleTtlSeconds,
              serialized,
              createdAt
            });
            return finishReval({
              kind: 'json',
              statusCode,
              body,
              isCacheable: true,
              createdAt,
              serialized
            });
          }
        }
        finishReval({ kind: 'none' });
      });

      fakeRes.once('close', () => finishReval({ kind: 'none' }));

      app.handle(fakeReq, fakeRes, () => {
        finishReval({ kind: 'none' });
      });
    } catch {
      finishReval({ kind: 'none' });
    }
  });
}

/**
 * Middleware factory para caché en memoria.
 * @param {number|string} [ttlInput=300] TTL en segundos o nombre de preset ('CATALOG', 'LIVE_MARKET', etc.)
 * @param {Object} [options] Opciones adicionales
 * @param {Function} [options.keyGenerator] Función personalizada para generar la clave
 * @param {Function} [options.condition] Función que retorna false si no se debe cachear la petición
 * @param {boolean} [options.injectCachedProperty=true] Inyectar `cached: true/false` en objetos JSON
 * @param {boolean} [options.staleWhileRevalidate=false] Activa modo Stale-While-Revalidate (SWR)
 * @param {number} [options.staleTtlSeconds] Ventana de gracia SWR adicional tras expirar TTL
 * @param {number} [options.swrTimeoutMs=15000] Timeout máximo en ms para revalidación SWR en segundo plano
 * @returns {import('express').RequestHandler}
 */
function cacheMiddleware(ttlInput = 300, options = {}) {
  let ttlSeconds = 300;
  if (typeof ttlInput === 'number' && ttlInput > 0) {
    ttlSeconds = ttlInput;
  } else if (typeof ttlInput === 'string' && cacheService.TTL[ttlInput]) {
    ttlSeconds = cacheService.TTL[ttlInput];
  }

  const keyGen = options.keyGenerator || defaultKeyGenerator;
  const condition = options.condition || (() => true);
  const injectCachedProperty = options.injectCachedProperty !== false;
  const swrEnabled = Boolean(options.staleWhileRevalidate);
  const staleTtlSeconds = swrEnabled
    ? (typeof options.staleTtlSeconds === 'number' && options.staleTtlSeconds >= 0
        ? options.staleTtlSeconds
        : Math.max(ttlSeconds * 2, 120))
    : 0;
  const swrTimeoutMs = (typeof options.swrTimeoutMs === 'number' && Number.isFinite(options.swrTimeoutMs) && options.swrTimeoutMs > 0)
    ? options.swrTimeoutMs
    : SWR_REVALIDATE_TIMEOUT_MS;

  return async function (req, res, next) {
    // Si es una revalidación interna en segundo plano (SWR), saltar caché e ir directo al handler
    if (req[SWR_REVALIDATE]) {
      return next();
    }

    // Solo cachear peticiones GET (o métodos explícitamente permitidos)
    if (req.method !== 'GET' && !options.allowNonGet) {
      res.setHeader('X-Cache', 'BYPASS');
      return next();
    }

    // Verificar si la condición personalizada se cumple
    if (!condition(req)) {
      res.setHeader('X-Cache', 'BYPASS');
      return next();
    }

    // Permitir bypass explícito con query param ?nocache=true o headers Cache-Control/Pragma: no-cache
    const bypassRequested = isBypassRequested(req);

    const cacheKey = keyGen(req);

    const serveEntry = (statusLabel, value, createdAt, ttlHeaderVal, existingSerialized, entryRef) => {
      let serialized = existingSerialized || null;
      if (!serialized) {
        serialized = buildSerializedPayloads(value, createdAt, injectCachedProperty);
        if (serialized) {
          delete serialized._missJsonBuffer;
          if (entryRef) {
            entryRef.serialized = serialized;
            cacheService.updateEntryBytes(cacheKey);
          }
        }
      }

      if (!bypassRequested && serialized && serialized.etag && isIfNoneMatchSatisfied(req.headers['if-none-match'], serialized.etag)) {
        sendNotModified(res, statusLabel, ttlHeaderVal, cacheKey, serialized.etag);
        return;
      }

      res.setHeader('X-Cache', statusLabel);
      res.setHeader('X-Cache-TTL', ttlHeaderVal);
      res.setHeader('X-Cache-Key', cacheKey);

      if (serialized) {
        sendSerializedBuffer(req, res, 200, serialized);
        return;
      }

      let data = value;
      if (injectCachedProperty && data && typeof data === 'object' && !Array.isArray(data)) {
        data = {
          ...data,
          cached: true,
          cachedAt: new Date(createdAt).toISOString()
        };
      }

      res.setHeader('Cache-Control', 'no-cache');
      res.json(data);
    };

    const serveFromCache = () => {
      const entry = cacheService.getEntry(cacheKey);
      if (!entry) return false;
      serveEntry('HIT', entry.value, entry.createdAt, entry.ttlRemaining, entry.serialized, entry._entryRef);
      return true;
    };

    if (!bypassRequested) {
      if (serveFromCache()) return;

      // Verificar si aplica Stale-While-Revalidate antes de ir a singleflight/MISS
      if (swrEnabled && staleTtlSeconds > 0) {
        const staleEntry = cacheService.getStaleEntry(cacheKey, staleTtlSeconds);
        if (staleEntry) {
          serveEntry('STALE', staleEntry.data, staleEntry.createdAt, 0, staleEntry.serialized, null);
          triggerBackgroundRevalidation(req, cacheKey, ttlSeconds, staleTtlSeconds, injectCachedProperty, swrTimeoutMs);
          return;
        }
      }

      // Singleflight: esperar si ya hay una petición líder en vuelo para esta misma clave
      let attempts = 0;
      while (inFlight.has(cacheKey) && attempts < 2) {
        attempts++;
        const pendingFlight = inFlight.get(cacheKey);
        try {
          const result = await pendingFlight;
          if (res.writableEnded || res.destroyed) return;

          if (!result || result.kind === 'none') {
            if (serveFromCache()) return;
            continue;
          }

          res.setHeader('X-Cache', 'COALESCED');
          res.setHeader('X-Cache-Key', cacheKey);

          if (result.kind === 'send') {
            if (result.contentType) {
              res.setHeader('Content-Type', result.contentType);
            }
            return res.status(result.statusCode).send(result.body);
          }

          if (result.isCacheable) {
            if (!bypassRequested && result.serialized && result.serialized.etag && isIfNoneMatchSatisfied(req.headers['if-none-match'], result.serialized.etag)) {
              return sendNotModified(res, 'COALESCED', ttlSeconds, cacheKey, result.serialized.etag);
            }
            res.setHeader('X-Cache-TTL', ttlSeconds);
            if (result.serialized) {
              return sendSerializedBuffer(req, res, result.statusCode, result.serialized);
            }
          }

          let outputBody = result.body;
          if (injectCachedProperty && outputBody && typeof outputBody === 'object' && !Array.isArray(outputBody)) {
            outputBody = {
              ...outputBody,
              cached: result.isCacheable ? true : (outputBody.cached !== undefined ? outputBody.cached : false),
              ...(result.isCacheable && result.createdAt ? { cachedAt: new Date(result.createdAt).toISOString() } : {})
            };
          }

          return res.status(result.statusCode).json(outputBody);
        } catch (err) {
          return next(err);
        }
      }
    }

    // CACHE MISS (líder en vuelo o BYPASS explícito)
    const capturedEpoch = cacheService.getEpoch();
    let settled = false;
    let settleFlight;
    const flightPromise = new Promise((resolve) => {
      settleFlight = resolve;
    });

    if (!bypassRequested) {
      inFlight.set(cacheKey, flightPromise);
    }

    const finishFlight = (payload) => {
      if (settled) return;
      settled = true;
      if (!bypassRequested && inFlight.get(cacheKey) === flightPromise) {
        inFlight.delete(cacheKey);
      }
      settleFlight(payload);
    };

    res.setHeader('X-Cache', bypassRequested ? 'BYPASS' : 'MISS');
    res.setHeader('X-Cache-Key', cacheKey);

    const originalJson = res.json.bind(res);
    const originalSend = res.send.bind(res);

    res.json = function (body) {
      const statusCode = res.statusCode || 200;
      const isCacheable = statusCode >= 200 && statusCode < 300 && (!body || body.error !== true);
      const createdAt = Date.now();
      let serialized = null;
      let missJsonBuf = null;

      if (isCacheable) {
        serialized = buildSerializedPayloads(body, createdAt, injectCachedProperty);
        if (serialized) {
          missJsonBuf = serialized._missJsonBuffer || serialized.jsonBuffer;
          delete serialized._missJsonBuffer;
        }
        if (capturedEpoch === cacheService.getEpoch()) {
          cacheService.set(cacheKey, body, ttlSeconds, {
            staleTtlSeconds,
            serialized,
            createdAt
          });
        }
      }

      finishFlight({
        kind: 'json',
        statusCode,
        body,
        isCacheable,
        createdAt,
        serialized
      });

      if (isCacheable && serialized && missJsonBuf) {
        return sendSerializedBuffer(req, res, statusCode, serialized, {
          overrideJsonBuffer: missJsonBuf,
          sendFn: originalSend
        });
      }

      let outputBody = body;
      if (injectCachedProperty && outputBody && typeof outputBody === 'object' && !Array.isArray(outputBody)) {
        if (outputBody.cached === undefined) {
          outputBody = {
            ...outputBody,
            cached: false
          };
        }
      }

      if (isCacheable) {
        res.setHeader('Cache-Control', 'no-cache');
        if (serialized && serialized.etag) {
          res.setHeader('ETag', serialized.etag);
        }
      }

      return originalJson(outputBody);
    };

    res.send = function (body) {
      if (!settled) {
        const statusCode = res.statusCode || 200;
        finishFlight({
          kind: 'send',
          statusCode,
          body,
          contentType: res.getHeader('Content-Type')
        });
      }
      return originalSend(body);
    };

    res.once('finish', () => finishFlight({ kind: 'none' }));
    res.once('close', () => {
      if (!res.writableEnded) {
        finishFlight({ kind: 'none' });
      }
    });

    try {
      return next();
    } catch (err) {
      finishFlight({ kind: 'none' });
      throw err;
    }
  };
}

module.exports = {
  cacheMiddleware,
  defaultKeyGenerator,
  isBypassRequested,
  clearInFlight,
  getInFlightCount
};
