/**
 * middleware/cacheMiddleware.js
 * Middleware de Express para caché transparente en memoria con TTL granular.
 */

const { cacheService } = require('../services/cacheService');

// Registro de peticiones en vuelo para deduplicación singleflight por clave de caché
const inFlight = new Map();

function clearInFlight() {
  inFlight.clear();
}

function getInFlightCount() {
  return inFlight.size;
}

/**
 * Genera la clave de caché a partir de la petición HTTP.
 * @param {import('express').Request} req 
 * @returns {string}
 */
function defaultKeyGenerator(req) {
  // Construir una clave unívoca basada en método, path original y query params ordenados
  const queryKeys = Object.keys(req.query || {}).sort();
  const queryString = queryKeys.length > 0
    ? '?' + queryKeys.map(k => `${encodeURIComponent(k)}=${encodeURIComponent(req.query[k])}`).join('&')
    : '';

  return `${req.method}:${req.baseUrl || ''}${req.path}${queryString}`;
}

/**
 * Middleware factory para caché en memoria.
 * @param {number|string} [ttlInput=300] TTL en segundos o nombre de preset ('CATALOG', 'LIVE_MARKET', etc.)
 * @param {Object} [options] Opciones adicionales
 * @param {Function} [options.keyGenerator] Función personalizada para generar la clave
 * @param {Function} [options.condition] Función que retorna false si no se debe cachear la petición
 * @param {boolean} [options.injectCachedProperty=true] Inyectar `cached: true/false` en objetos JSON
 * @returns {import('express').RequestHandler}
 */
function cacheMiddleware(ttlInput = 300, options = {}) {
  // Resolver TTL a partir de número o preset de cacheService
  let ttlSeconds = 300;
  if (typeof ttlInput === 'number' && ttlInput > 0) {
    ttlSeconds = ttlInput;
  } else if (typeof ttlInput === 'string' && cacheService.TTL[ttlInput]) {
    ttlSeconds = cacheService.TTL[ttlInput];
  }

  const keyGen = options.keyGenerator || defaultKeyGenerator;
  const condition = options.condition || (() => true);
  const injectCachedProperty = options.injectCachedProperty !== false;

  return async function (req, res, next) {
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

    // Permitir bypass explícito con query param ?nocache=true o header Cache-Control: no-cache
    const bypassRequested = req.query.nocache === 'true' ||
      req.headers['cache-control'] === 'no-cache' ||
      req.headers['pragma'] === 'no-cache';

    const cacheKey = keyGen(req);

    const serveFromCache = () => {
      const entry = cacheService.getEntry(cacheKey);
      if (!entry) return false;

      res.setHeader('X-Cache', 'HIT');
      res.setHeader('X-Cache-TTL', entry.ttlRemaining);
      res.setHeader('X-Cache-Key', cacheKey);

      let data = entry.value;
      if (injectCachedProperty && data && typeof data === 'object' && !Array.isArray(data)) {
        data = {
          ...data,
          cached: true,
          cachedAt: new Date(entry.createdAt).toISOString()
        };
      }

      res.json(data);
      return true;
    };

    if (!bypassRequested) {
      if (serveFromCache()) return;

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
            res.setHeader('X-Cache-TTL', ttlSeconds);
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

      if (isCacheable) {
        cacheService.set(cacheKey, body, ttlSeconds);
      }

      finishFlight({
        kind: 'json',
        statusCode,
        body,
        isCacheable,
        createdAt
      });

      let outputBody = body;
      if (injectCachedProperty && outputBody && typeof outputBody === 'object' && !Array.isArray(outputBody)) {
        if (outputBody.cached === undefined) {
          outputBody = {
            ...outputBody,
            cached: false
          };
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
  clearInFlight,
  getInFlightCount
};
