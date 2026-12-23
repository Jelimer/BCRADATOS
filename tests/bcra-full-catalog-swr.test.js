/**
 * tests/bcra-full-catalog-swr.test.js
 * Pruebas de aceptación y regresión para:
 * - Catálogo BCRA completo (paginación >1000 variables, filtro ?categoria, series limit=3000)
 * - Metodología bajo demanda (/api/metodologia/:id con 404->200 y /api/metodologia paginado)
 * - SWR (staleWhileRevalidate) con época de caché en clear() y pre-compresión gzip
 * - Resiliencia BYMA 24/7 sin shadowing de snapshot en disco por caché vivo
 */

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const zlib = require('node:zlib');
const express = require('express');
const { TestServer } = require('./helpers/setup');
const { cacheService, CacheService } = require('../services/cacheService');
const httpClient = require('../services/httpClient');
const { cacheMiddleware, clearInFlight, getInFlightCount } = require('../middleware/cacheMiddleware');

function rawHttpGet(baseUrl, reqPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(`${baseUrl}${reqPath}`);
    const req = http.request(
      {
        hostname: u.hostname,
        port: u.port,
        path: u.pathname + u.search,
        method: 'GET',
        headers
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const wireBuf = Buffer.concat(chunks);
          const enc = String(res.headers['content-encoding'] || '').toLowerCase();
          let decoded = wireBuf;
          if (enc === 'gzip') decoded = zlib.gunzipSync(wireBuf);
          else if (enc === 'deflate') decoded = zlib.inflateSync(wireBuf);
          resolve({
            status: res.statusCode,
            headers: res.headers,
            wireBytes: wireBuf.length,
            rawText: decoded.toString('utf8')
          });
        });
      }
    );
    req.on('error', reject);
    req.end();
  });
}

describe('BCRA Full Catalog, Metodología On-Demand, SWR & BYMA Fallback 24/7', () => {
  const testServer = new TestServer();
  let originalGet;
  let originalPost;

  before(async () => {
    originalGet = httpClient.get;
    originalPost = httpClient.post;
    await testServer.start();
  });

  after(async () => {
    httpClient.get = originalGet;
    httpClient.post = originalPost;
    cacheService.clear();
    clearInFlight();
    await testServer.stop();
  });

  beforeEach(() => {
    httpClient.get = originalGet;
    httpClient.post = originalPost;
    cacheService.clear();
    clearInFlight();
  });

  afterEach(() => {
    httpClient.get = originalGet;
    httpClient.post = originalPost;
    cacheService.clear();
    clearInFlight();
  });

  describe('1. BCRA Monetarias v4.0: Catálogo paginado completo, ?categoria y limit=3000', () => {
    it('1.1. /api/monetarias pagina cuando count > results.length (>1000 variables) y soporta ?categoria=', async () => {
      const makeItem = (id, cat) => ({
        idVariable: id,
        descripcion: `Variable ${id}`,
        categoria: cat,
        tipoSerie: 'Diaria',
        periodicidad: 'D',
        unidadExpresion: 'En millones de pesos',
        moneda: 'ARS',
        primerFechaInformada: '2020-01-01',
        ultFechaInformada: '2026-12-22',
        ultValorInformado: id * 10
      });

      const page1 = Array.from({ length: 1000 }, (_, i) =>
        makeItem(i + 1, i % 2 === 0 ? 'Principales Variables' : 'Tasas de interés de préstamos')
      );
      const page2 = Array.from({ length: 500 }, (_, i) =>
        makeItem(1001 + i, 'Agregados monetarios')
      );

      let calls = 0;
      httpClient.get = async (url, config = {}) => {
        const u = String(url);
        if (u.endsWith('/estadisticas/v4.0/monetarias')) {
          calls++;
          const offset = Number(config?.params?.offset || 0);
          return {
            status: 200,
            data: {
              status: 200,
              metadata: { resultset: { count: 1500, offset, limit: 1000 } },
              results: offset === 0 ? page1 : page2
            }
          };
        }
        return originalGet.call(httpClient, url, config);
      };

      const resAll = await testServer.get('/api/monetarias');
      assert.equal(resAll.status, 200);
      assert.ok(Array.isArray(resAll.data.results));
      assert.equal(resAll.data.results.length, 1500, 'Debe consolidar múltiples páginas (>1000 variables)');
      assert.ok(calls >= 1);

      const sample = resAll.data.results[0];
      for (const field of [
        'idVariable', 'descripcion', 'categoria', 'tipoSerie', 'periodicidad',
        'unidadExpresion', 'moneda', 'primerFechaInformada', 'ultFechaInformada',
        'ultValorInformado', 'fecha', 'valor'
      ]) {
        assert.ok(field in sample, `Falta campo obligatorio "${field}" en catálogo`);
      }

      const resCat = await testServer.get('/api/monetarias?categoria=Agregados%20monetarios');
      assert.equal(resCat.status, 200);
      assert.equal(resCat.data.results.length, 500);
      assert.ok(resCat.data.results.every((v) => v.categoria === 'Agregados monetarios'));
    });

    it('1.2. /api/monetarias/:id usa limit=3000 por defecto y respeta query params explícitos', async () => {
      const capturedParams = [];
      httpClient.get = async (url, config = {}) => {
        if (String(url).includes('/estadisticas/v4.0/Monetarias/')) {
          capturedParams.push({ url, params: config?.params || {} });
          return {
            status: 200,
            data: {
              status: 200,
              results: [{ idVariable: 1, detalle: [{ fecha: '2026-12-20', valor: 50000 }] }]
            }
          };
        }
        return originalGet.call(httpClient, url, config);
      };

      const rDefault = await testServer.get('/api/monetarias/1');
      assert.equal(rDefault.status, 200);
      assert.equal(Number(capturedParams[0].params.limit), 3000, 'Debe solicitar limit=3000 por defecto');

      const rExplicit = await testServer.get('/api/monetarias/1?limit=50&desde=2026-01-01&hasta=2026-06-01');
      assert.equal(rExplicit.status, 200);
      assert.equal(String(capturedParams[1].params.limit), '50');
      assert.equal(capturedParams[1].params.desde, '2026-01-01');
      assert.equal(capturedParams[1].params.hasta, '2026-06-01');

      const rBad = await testServer.get('/api/monetarias/abc');
      assert.equal(rBad.status, 400);
    });

    it('1.3. /api/metodologia/:id normaliza 404 upstream a HTTP 200 { found: false } y valida IDs', async () => {
      httpClient.get = async (url) => {
        if (String(url).endsWith('/Metodologia/1')) {
          return { status: 200, data: { status: 200, results: [{ id: 1, detalle: 'Reservas internacionales brutas.' }] } };
        }
        if (String(url).endsWith('/Metodologia/9999')) {
          const err = new Error('Not found');
          err.response = { status: 404, data: { status: 404 } };
          throw err;
        }
        return originalGet.call(httpClient, url);
      };

      const rOk = await testServer.get('/api/metodologia/1');
      assert.equal(rOk.status, 200);
      assert.equal(rOk.data.found, true);
      assert.equal(rOk.data.results.length, 1);

      const rNotFound = await testServer.get('/api/metodologia/9999');
      assert.equal(rNotFound.status, 200, '404 de metodología en BCRA debe normalizarse a HTTP 200');
      assert.equal(rNotFound.data.found, false);
      assert.deepEqual(rNotFound.data.results, []);

      const rBad = await testServer.get('/api/metodologia/invalid-id');
      assert.equal(rBad.status, 400);
    });
  });

  describe('2. SWR (staleWhileRevalidate), Época de Caché y Pre-Compresión Gzip', () => {
    it('2.1. Sirve X-Cache: STALE instantáneo tras vencer TTL, revalida con fakeRes sin ERR_HTTP_HEADERS_SENT y respeta clear()', async () => {
      const localCache = new CacheService({ cleanupIntervalMs: 0 });
      assert.equal(typeof localCache.getEpoch, 'function', 'CacheService debe exponer getEpoch()');
      assert.equal(typeof localCache.getStaleEntry, 'function', 'CacheService debe exponer getStaleEntry()');
      const e0 = localCache.getEpoch();
      localCache.clear();
      assert.ok(localCache.getEpoch() > e0, 'clear() debe incrementar la época de caché');

      // Prueba de integración SWR contra ruta real con mock de upstream
      let liveCalls = 0;
      let upstreamDelayMs = 150;
      httpClient.get = async (url) => {
        const u = String(url);
        if (u.includes('dolarapi.com/v1/dolares')) {
          liveCalls++;
          const callNum = liveCalls;
          if (callNum > 1) await new Promise((r) => setTimeout(r, upstreamDelayMs));
          return {
            status: 200,
            data: [{ casa: 'oficial', compra: 1500, venta: 1550 + callNum }]
          };
        }
        throw new Error('Optional upstream skipped');
      };

      // Primera llamada: MISS
      const r1 = await testServer.get('/api/mercado/cotizaciones-live');
      assert.equal(r1.status, 200);
      assert.equal(r1.headers.get('x-cache'), 'MISS');
      const v1 = r1.data.live.oficial;

      // Forzar expiración de la entrada manteniendo ventana SWR
      const cacheKey = 'GET:/api/mercado/cotizaciones-live';
      const entry = cacheService.store.get(cacheKey);
      assert.ok(entry, 'Debe existir la entrada en cacheService.store');
      entry.expiresAt = Date.now() - 1000; // Vencida hace 1s (dentro de ventana SWR)

      const t0 = performance.now();
      const rStale = await testServer.get('/api/mercado/cotizaciones-live');
      const staleMs = performance.now() - t0;

      assert.equal(rStale.status, 200);
      assert.equal(rStale.headers.get('x-cache'), 'STALE', 'Entrada vencida dentro de ventana SWR debe responder X-Cache: STALE');
      assert.equal(rStale.data.live.oficial, v1, 'STALE debe entregar el valor previo inmediatamente');
      assert.ok(staleMs < 100, `Respuesta STALE bloqueó demasiado (${staleMs.toFixed(1)} ms)`);

      // Esperar a que termine la revalidación en segundo plano
      await new Promise((r) => setTimeout(r, upstreamDelayMs + 80));

      const rFresh = await testServer.get('/api/mercado/cotizaciones-live');
      assert.equal(rFresh.status, 200);
      assert.equal(rFresh.headers.get('x-cache'), 'HIT');
      assert.ok(rFresh.data.live.oficial > v1, 'La caché debe haberse revalidado en segundo plano');

      // Verificar que clear() invalida revalidación en vuelo (epoch guard)
      upstreamDelayMs = 150;
      const entry2 = cacheService.store.get(cacheKey);
      entry2.expiresAt = Date.now() - 1000;
      const rStale2 = await testServer.get('/api/mercado/cotizaciones-live');
      assert.equal(rStale2.headers.get('x-cache'), 'STALE');
      cacheService.clear(); // Incrementa epoch mientras la revalidación está en vuelo
      await new Promise((r) => setTimeout(r, upstreamDelayMs + 80));
      assert.equal(cacheService.has(cacheKey), false, 'Revalidación previa a clear() no debe contaminar caché limpia');

      localCache.destroy();
    });

    it('2.2. Regresión SWR: fallo o cuelgue de handler en revalidación NO filtra inFlight ni bloquea futuras revalidaciones', async () => {
      const swrTestApp = express();
      let mode = 'ok';
      let handlerCalls = 0;

      swrTestApp.get('/swr-reject', cacheMiddleware(1, {
        staleWhileRevalidate: true,
        staleTtlSeconds: 60,
        swrTimeoutMs: 120
      }), (req, res, next) => {
        handlerCalls++;
        if (mode === 'ok') {
          return res.json({ status: 200, seq: handlerCalls });
        }
        if (mode === 'reject') {
          // Simula handler async que rechaza y propaga al error handler de Express 4
          return Promise.reject(new Error('Simulated async SWR failure')).catch(next);
        }
        // Simula handler que queda colgado indefinidamente sin responder
      });
      swrTestApp.use((err, req, res, next) => {
        res.status(500).json({ error: true, message: err.message });
      });

      const srv = http.createServer(swrTestApp);
      await new Promise((r) => srv.listen(0, '127.0.0.1', r));
      const base = `http://127.0.0.1:${srv.address().port}`;

      try {
        // 1. MISS inicial
        const r1 = await rawHttpGet(base, '/swr-reject');
        assert.equal(r1.status, 200);
        assert.equal(r1.headers['x-cache'], 'MISS');
        assert.equal(getInFlightCount(), 0);

        // 2. Forzar STALE y provocar rechazo en handler async
        const key = 'GET:/swr-reject';
        cacheService.store.get(key).expiresAt = Date.now() - 1000;
        mode = 'reject';
        const r2 = await rawHttpGet(base, '/swr-reject');
        assert.equal(r2.status, 200);
        assert.equal(r2.headers['x-cache'], 'STALE');

        await new Promise((r) => setTimeout(r, 80));
        assert.equal(getInFlightCount(), 0, 'inFlight debe limpiarse tras rechazo en revalidación SWR');

        // 3. Forzar STALE con handler colgado -> debe liberarse por timeout/guarda y permitir nueva revalidación
        cacheService.store.get(key).expiresAt = Date.now() - 1000;
        mode = 'stall';
        const r3 = await rawHttpGet(base, '/swr-reject');
        assert.equal(r3.status, 200);
        assert.equal(r3.headers['x-cache'], 'STALE');

        await new Promise((r) => setTimeout(r, 220));
        assert.equal(getInFlightCount(), 0, 'inFlight debe limpiarse si la revalidación SWR queda colgada');

        // 4. Recuperación tras limpiarse inFlight
        cacheService.store.get(key).expiresAt = Date.now() - 1000;
        mode = 'ok';
        const r4 = await rawHttpGet(base, '/swr-reject');
        assert.equal(r4.headers['x-cache'], 'STALE');
        await new Promise((r) => setTimeout(r, 80));
        const r5 = await rawHttpGet(base, '/swr-reject');
        assert.equal(r5.headers['x-cache'], 'HIT');
        assert.ok(JSON.parse(r5.rawText).seq > 1, 'Debe haber revalidado exitosamente tras la falla');
      } finally {
        srv.closeAllConnections?.();
        await new Promise((r) => srv.close(r));
      }
    });

    it('2.3. Pre-compresión gzip en caché sirve buffers comprimidos válidos en HIT y respeta x-no-compression', async () => {
      const bigRows = Array.from({ length: 120 }, (_, i) => ({
        codigoEntidad: i + 1,
        descripcionEntidad: `Banco Test ${i + 1}`,
        tasaEfectivaAnualMaxima: 45 + (i % 10),
        plazoMaximoOtorgable: 60
      }));

      httpClient.request = async (config) => {
        if (String(config?.url || '').includes('/Prestamos/Personales')) {
          return { status: 200, data: { status: 200, results: bigRows } };
        }
        throw new Error('Unexpected URL');
      };

      const rMiss = await rawHttpGet(testServer.baseUrl, '/api/bcra-transparencia/Prestamos/Personales', {
        'Accept-Encoding': 'gzip'
      });
      assert.equal(rMiss.status, 200);
      assert.equal(rMiss.headers['x-cache'], 'MISS');
      assert.equal(rMiss.headers['content-encoding'], 'gzip');

      const rHitGzip = await rawHttpGet(testServer.baseUrl, '/api/bcra-transparencia/Prestamos/Personales', {
        'Accept-Encoding': 'gzip'
      });
      assert.equal(rHitGzip.status, 200);
      assert.equal(rHitGzip.headers['x-cache'], 'HIT');
      assert.equal(rHitGzip.headers['content-encoding'], 'gzip');
      const parsedGzip = JSON.parse(rHitGzip.rawText);
      assert.equal(parsedGzip.results.length, 120);
      assert.equal(parsedGzip.cached, true);

      const rBypassComp = await rawHttpGet(testServer.baseUrl, '/api/bcra-transparencia/Prestamos/Personales', {
        'Accept-Encoding': 'gzip',
        'x-no-compression': 'true'
      });
      assert.equal(rBypassComp.status, 200);
      assert.equal(rBypassComp.headers['x-cache'], 'HIT');
      assert.ok(!rBypassComp.headers['content-encoding'], 'Debe respetar x-no-compression en HIT');
      const parsedPlain = JSON.parse(rBypassComp.rawText);
      assert.equal(parsedPlain.results.length, 120);
    });
  });

  describe('3. BYMA Fallback 24/7 sin Shadowing por Caché Vivo', () => {
    it('3.1. Un panel vivo en BYMA_FALLBACK_CACHE_KEY sin historicalSeries/technicalSheet NO impide fallback de disco ante 502/CB abierto', async () => {
      // 1. Panel vivo con 20 especies sin historicalSeries ni technicalSheet
      const liveBonds = [
        { symbol: 'AL30', trade: 75000, denominationCcy: 'ARS', imbalance: 0.01 },
        { symbol: 'GD30', trade: 78000, denominationCcy: 'ARS', imbalance: 0.01 },
        ...Array.from({ length: 18 }, (_, i) => ({
          symbol: `BOND${i}`,
          trade: 1000 + i,
          denominationCcy: 'ARS',
          imbalance: 0
        }))
      ];

      httpClient.post = async (url) => {
        if (String(url).includes('/public-bonds')) {
          return { status: 200, data: { data: liveBonds, empty: false } };
        }
        // Simular fallo en ficha técnica
        const err = new Error('BYMA bond-info down');
        err.response = { status: 502 };
        throw err;
      };

      httpClient.get = async (url) => {
        if (String(url).includes('/chart/historical-series/history')) {
          const err = new Error('BYMA history down');
          err.response = { status: 502 };
          throw err;
        }
        return originalGet.call(httpClient, url);
      };

      const panelRes = await testServer.get('/api/byma/panel/public-bonds');
      assert.equal(panelRes.status, 200);
      assert.equal(panelRes.data.marketOpen, true);

      // 2. Ahora solicitar histórico y ficha técnica de AL30 cuando BYMA falla
      const histRes = await testServer.get('/api/byma/historico/AL30%2024HS?resolution=D');
      assert.equal(histRes.status, 200, 'Debe entregar fallback histórico del snapshot de disco en lugar de HTTP 502');
      assert.equal(histRes.data.s, 'ok');
      assert.ok(Array.isArray(histRes.data.c) && histRes.data.c.length > 0);
      assert.equal(histRes.data.isFallback, true);

      const infoRes = await testServer.get('/api/byma/bond-info/AL30');
      assert.equal(infoRes.status, 200, 'Debe entregar fallback de ficha técnica del snapshot de disco en lugar de HTTP 502');
      assert.ok(Array.isArray(infoRes.data.data) && infoRes.data.data.length > 0);
      assert.equal(infoRes.data.isFallback, true);
    });
  });
});
