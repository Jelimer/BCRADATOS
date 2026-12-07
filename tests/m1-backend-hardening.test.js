const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const { TestServer } = require('./helpers/setup');
const { cacheService } = require('../services/cacheService');
const httpClient = require('../services/httpClient');
const { cacheMiddleware, clearInFlight, getInFlightCount } = require('../middleware/cacheMiddleware');

describe('M1 Backend Hardening: Resilience, Caching, Validation & Data Integrity', () => {
  const testServer = new TestServer();
  let originalGet;
  let originalPost;
  let originalRequest;

  before(async () => {
    originalGet = httpClient.get;
    originalPost = httpClient.post;
    originalRequest = httpClient.request;
    await testServer.start();
  });

  after(async () => {
    httpClient.get = originalGet;
    httpClient.post = originalPost;
    httpClient.request = originalRequest;
    cacheService.clear();
    clearInFlight();
    await testServer.stop();
  });

  beforeEach(() => {
    httpClient.get = originalGet;
    httpClient.post = originalPost;
    httpClient.request = originalRequest;
    cacheService.clear();
    clearInFlight();
  });

  afterEach(() => {
    httpClient.get = originalGet;
    httpClient.post = originalPost;
    httpClient.request = originalRequest;
    cacheService.clear();
    clearInFlight();
  });

  // =========================================================================
  // 1. Singleflight Coalescing (JSON, CSV, Error, Bypass, Leader Abort)
  // =========================================================================
  describe('1. Singleflight Coalescing (cacheMiddleware)', () => {
    it('1.1. 10 peticiones concurrentes idénticas ejecutan 1 sola llamada upstream (1 MISS + 9 COALESCED)', async () => {
      let upstreamCalls = 0;
      httpClient.get = async (url) => {
        if (String(url).includes('datos.gob.ar')) {
          upstreamCalls++;
          await new Promise((r) => setTimeout(r, 80));
          return {
            status: 200,
            data: {
              data: [['2026-01-01', 0.022], ['2026-02-01', 0.024]],
              meta: [{ field: { id: 'indice_tiempo' } }, { field: { id: '145.3_INGNACNAL_DICI_M_15' } }],
              count: 2
            }
          };
        }
        return originalGet.call(httpClient, url);
      };

      const responses = await Promise.all(
        Array.from({ length: 10 }, () =>
          testServer.get('/api/indec/series?ids=145.3_INGNACNAL_DICI_M_15&limit=2')
        )
      );

      assert.equal(upstreamCalls, 1, 'Debe haber exactamente 1 llamada upstream');
      assert.equal(getInFlightCount(), 0, 'inFlight debe quedar vacío');

      const xCaches = responses.map((r) => r.headers.get('x-cache'));
      assert.equal(xCaches.filter((x) => x === 'MISS').length, 1);
      assert.equal(xCaches.filter((x) => x === 'COALESCED').length, 9);
      for (const r of responses) {
        assert.equal(r.status, 200);
        assert.equal(r.data.count, 2);
      }
    });

    it('1.2. ?nocache=true evita singleflight y ejecuta bypass independiente', async () => {
      let upstreamCalls = 0;
      httpClient.get = async (url) => {
        if (String(url).includes('datos.gob.ar')) {
          upstreamCalls++;
          await new Promise((r) => setTimeout(r, 40));
          return {
            status: 200,
            data: {
              data: [['2026-01-01', 0.022]],
              meta: [{ field: { id: 'indice_tiempo' } }, { field: { id: '145.3_INGNACNAL_DICI_M_15' } }],
              count: 1
            }
          };
        }
        return originalGet.call(httpClient, url);
      };

      const responses = await Promise.all(
        Array.from({ length: 3 }, () =>
          testServer.get('/api/indec/series?ids=145.3_INGNACNAL_DICI_M_15&limit=1&nocache=true')
        )
      );

      assert.equal(upstreamCalls, 3);
      for (const r of responses) {
        assert.equal(r.headers.get('x-cache'), 'BYPASS');
      }
    });

    it('1.3. Ruta no-JSON (/api/indec/series?format=csv) coalescea vía res.send', async () => {
      let upstreamCalls = 0;
      httpClient.get = async (url) => {
        if (String(url).includes('datos.gob.ar')) {
          upstreamCalls++;
          await new Promise((r) => setTimeout(r, 60));
          return {
            status: 200,
            data: 'indice_tiempo,ipc\n2026-01-01,0.022\n'
          };
        }
        return originalGet.call(httpClient, url);
      };

      const responses = await Promise.all(
        Array.from({ length: 5 }, () =>
          testServer.get('/api/indec/series?ids=145.3_INGNACNAL_DICI_M_15&format=csv')
        )
      );

      assert.equal(upstreamCalls, 1);
      assert.equal(getInFlightCount(), 0);
      const xCaches = responses.map((r) => r.headers.get('x-cache'));
      assert.equal(xCaches.filter((x) => x === 'MISS').length, 1);
      assert.equal(xCaches.filter((x) => x === 'COALESCED').length, 4);
      for (const r of responses) {
        assert.equal(r.status, 200);
        assert.match(r.headers.get('content-type') || '', /text\/csv/i);
        assert.match(r.data, /indice_tiempo,ipc/);
      }
    });

    it('1.4. Error upstream notifica a todos los waiters sin colgar ni cachear el fallo', async () => {
      let upstreamCalls = 0;
      httpClient.get = async () => {
        upstreamCalls++;
        await new Promise((r) => setTimeout(r, 50));
        const err = new Error('Simulated upstream failure');
        err.response = { status: 502, data: { detail: 'bad gateway' } };
        throw err;
      };

      const batch1 = await Promise.all(
        Array.from({ length: 4 }, () => testServer.get('/api/monetarias/1?limit=2'))
      );

      assert.equal(upstreamCalls, 1);
      assert.equal(getInFlightCount(), 0);
      for (const r of batch1) {
        assert.equal(r.status, 502);
        assert.equal(r.data.error, true);
      }

      // La siguiente petición debe volver a intentar upstream porque 502 no se cachea
      await testServer.get('/api/monetarias/1?limit=2');
      assert.equal(upstreamCalls, 2);
    });

    it('1.5. Si el líder aborta su socket antes de responder, el follower continúa limpiamente sin colgarse', async () => {
      const miniApp = express();
      let handlerRuns = 0;
      miniApp.get('/slow', cacheMiddleware(60), async (req, res) => {
        handlerRuns++;
        await new Promise((r) => setTimeout(r, 120));
        if (!res.writableEnded) {
          res.json({ ok: true, run: handlerRuns });
        }
      });

      const miniServer = http.createServer(miniApp);
      await new Promise((r) => miniServer.listen(0, '127.0.0.1', r));
      const miniPort = miniServer.address().port;

      try {
        const ac = new AbortController();
        const leaderPromise = fetch(`http://127.0.0.1:${miniPort}/slow`, { signal: ac.signal }).catch((e) => e);
        await new Promise((r) => setTimeout(r, 20));
        const followerPromise = fetch(`http://127.0.0.1:${miniPort}/slow`);
        await new Promise((r) => setTimeout(r, 15));
        ac.abort();

        await leaderPromise;
        const followerRes = await followerPromise;
        const followerJson = await followerRes.json();

        assert.equal(followerRes.status, 200);
        assert.equal(followerJson.ok, true);
        assert.equal(getInFlightCount(), 0);
      } finally {
        miniServer.closeAllConnections?.();
        await new Promise((r) => miniServer.close(r));
      }
    });
  });

  // =========================================================================
  // 2. BYMA Circuit Breaker & retries: 0
  // =========================================================================
  describe('2. BYMA Circuit Breaker y retries: 0', () => {
    it('2.1. Máquina de estados CLOSED -> OPEN -> HALF_OPEN -> CLOSED y reset en cacheService.clear()', async () => {
      let mode = '500';
      let calls = 0;
      const mockSrv = http.createServer((req, res) => {
        calls++;
        if (mode === '404') {
          res.writeHead(404);
          res.end('not found');
        } else if (mode === '500') {
          res.writeHead(500);
          res.end('server error');
        } else {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
        }
      });
      await new Promise((r) => mockSrv.listen(0, '127.0.0.1', r));
      const url = `http://127.0.0.1:${mockSrv.address().port}/test`;

      try {
        const opts = { retries: 0, circuitBreaker: true, circuitBreakerKey: 'byma', circuitBreakerCooldownMs: 120 };

        // 404 NO dispara el circuit breaker
        mode = '404';
        await assert.rejects(() => httpClient.get(url, {}, opts));
        assert.equal(httpClient.getCircuitState('byma').state, 'CLOSED');

        // 500 dispara el circuit breaker en 1 llamada
        mode = '500';
        await assert.rejects(() => httpClient.get(url, {}, opts));
        assert.equal(calls, 2);
        assert.equal(httpClient.getCircuitState('byma').state, 'OPEN');

        // Llamada siguiente falla en <15ms con ECIRCUITOPEN sin tocar upstream
        const t0 = performance.now();
        await assert.rejects(
          () => httpClient.get(url, {}, opts),
          (err) => err.code === 'ECIRCUITOPEN' && err.isCircuitOpen === true && err.response === undefined
        );
        assert.ok(performance.now() - t0 < 20);
        assert.equal(calls, 2);

        // cacheService.delete() NO resetea el circuit breaker
        cacheService.set('other:key', 1, 60);
        cacheService.delete('other:key');
        assert.equal(httpClient.getCircuitState('byma').state, 'OPEN');

        // Tras cooldown, probe HALF_OPEN exitoso cierra el breaker
        await new Promise((r) => setTimeout(r, 140));
        mode = '200';
        const okRes = await httpClient.get(url, {}, opts);
        assert.equal(okRes.status, 200);
        assert.equal(httpClient.getCircuitState('byma').state, 'CLOSED');

        // Reabrir y verificar que cacheService.clear() sí resetea el breaker
        mode = '500';
        await assert.rejects(() => httpClient.get(url, {}, opts));
        assert.equal(httpClient.getCircuitState('byma').state, 'OPEN');
        cacheService.clear();
        assert.equal(httpClient.getCircuitState('byma').state, 'CLOSED');
      } finally {
        mockSrv.closeAllConnections?.();
        await new Promise((r) => mockSrv.close(r));
      }
    });

    it('2.2. Rutas BYMA pasan retries: 0 y sirven fallback rápido (<20ms) y 502 en ticker inexistente ante ECIRCUITOPEN', async () => {
      const seenOptions = [];
      const circuitErr = new Error('Circuit breaker OPEN for byma');
      circuitErr.code = 'ECIRCUITOPEN';
      circuitErr.isCircuitOpen = true;

      httpClient.post = async (url, data, cfg, options) => {
        seenOptions.push(options);
        throw circuitErr;
      };
      httpClient.get = async (url, cfg, options) => {
        seenOptions.push(options);
        throw circuitErr;
      };

      const t0 = performance.now();
      const panelRes = await testServer.get('/api/byma/panel/public-bonds');
      const infoRes = await testServer.get('/api/byma/bond-info/AL30');
      const histRes = await testServer.get('/api/byma/historico/AL30');
      const missingRes = await testServer.get('/api/byma/bond-info/BONO_INEXISTENTE_999');
      const elapsed = performance.now() - t0;

      assert.ok(elapsed < 100, `Flujo BYMA en circuito abierto tardó ${elapsed.toFixed(1)}ms`);
      assert.equal(panelRes.status, 200);
      assert.equal(panelRes.data.isFallback, true);
      assert.equal(infoRes.status, 200);
      assert.equal(infoRes.data.isFallback, true);
      assert.equal(histRes.status, 200);
      assert.equal(histRes.data.isFallback, true);
      assert.equal(missingRes.status, 502);
      assert.equal(missingRes.data.error, true);

      assert.equal(seenOptions.length, 4);
      for (const opt of seenOptions) {
        assert.equal(opt?.retries, 0);
      }
    });
  });

  // =========================================================================
  // 3. Slim BYMA Panel vs Full Bond Info / Historico
  // =========================================================================
  describe('3. Adelgazamiento de Panel BYMA preservando snapshot completo', () => {
    it('3.1. /api/byma/panel/public-bonds omite technicalSheet e historicalSeries (<15KB), pero bond-info y historico siguen completos', async () => {
      httpClient.post = async () => { throw new Error('BYMA offline'); };
      httpClient.get = async () => { throw new Error('BYMA offline'); };

      const panelRes = await testServer.get('/api/byma/panel/public-bonds');
      assert.equal(panelRes.status, 200);
      assert.ok(Array.isArray(panelRes.data.data) && panelRes.data.data.length > 0);

      const serializedLen = Buffer.byteLength(JSON.stringify(panelRes.data), 'utf8');
      assert.ok(serializedLen < 15360, `Panel BYMA demasiado pesado: ${serializedLen} bytes`);
      for (const bond of panelRes.data.data) {
        assert.equal(bond.technicalSheet, undefined);
        assert.equal(bond.historicalSeries, undefined);
        assert.ok(bond.symbol);
      }

      const infoRes = await testServer.get('/api/byma/bond-info/AL30');
      assert.equal(infoRes.status, 200);
      assert.ok(Array.isArray(infoRes.data.data) && infoRes.data.data.length > 0);

      const histRes = await testServer.get('/api/byma/historico/AL30');
      assert.equal(histRes.status, 200);
      assert.equal(histRes.data.s, 'ok');
      assert.ok(Array.isArray(histRes.data.c) && histRes.data.c.length > 0);
    });
  });

  // =========================================================================
  // 4. Static HTTP Caching (ETag + 304, sin no-store)
  // =========================================================================
  describe('4. Caché condicional HTTP para estáticos (ETag / 304)', () => {
    function rawGet(baseUrl, reqPath, headers = {}) {
      return new Promise((resolve, reject) => {
        const u = new URL(baseUrl);
        const req = http.request(
          {
            hostname: u.hostname,
            port: u.port,
            path: reqPath,
            method: 'GET',
            headers
          },
          (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => {
              resolve({
                status: res.statusCode,
                headers: res.headers,
                body: Buffer.concat(chunks)
              });
            });
          }
        );
        req.on('error', reject);
        req.end();
      });
    }

    it('4.1. /, /style.css y /app.js usan no-cache, must-revalidate sin no-store y responden 304 con If-None-Match', async () => {
      for (const asset of ['/', '/style.css', '/app.js']) {
        const first = await rawGet(testServer.baseUrl, asset, { 'Accept-Encoding': 'gzip' });
        assert.equal(first.status, 200);
        const cc = first.headers['cache-control'] || '';
        assert.equal(cc, 'no-cache, must-revalidate');
        assert.ok(!cc.includes('no-store'));
        assert.equal(first.headers.pragma, undefined);

        const etag = first.headers.etag;
        assert.ok(etag, `${asset} debe incluir ETag`);

        const cond = await rawGet(testServer.baseUrl, asset, {
          'Accept-Encoding': 'gzip',
          'If-None-Match': etag
        });
        assert.equal(cond.status, 304);
        assert.equal(cond.body.length, 0);
      }
    });
  });

  // =========================================================================
  // 5. /api/health vs /api/cache/stats
  // =========================================================================
  describe('5. /api/health ligero vs /api/cache/stats completo', () => {
    it('5.1. Con 200 entradas en caché, /api/health omite keys y pesa <1024B mientras /api/cache/stats mantiene keys', async () => {
      for (let i = 0; i < 200; i++) {
        cacheService.set(`mock:key:${i}`, { i }, 60);
      }

      const healthRes = await testServer.get('/api/health');
      assert.equal(healthRes.status, 200);
      assert.equal(healthRes.data.status, 'ok');
      assert.ok(healthRes.data.cacheStats);
      assert.equal(healthRes.data.cacheStats.keys, undefined);
      assert.equal(healthRes.data.cacheStats.size, 200);
      const healthBytes = Buffer.byteLength(JSON.stringify(healthRes.data), 'utf8');
      assert.ok(healthBytes < 1024, `/api/health excede 1024 bytes: ${healthBytes}`);

      const statsRes = await testServer.get('/api/cache/stats');
      assert.equal(statsRes.status, 200);
      assert.ok(Array.isArray(statsRes.data.keys));
      assert.equal(statsRes.data.keys.length, 200);
    });
  });

  // =========================================================================
  // 6. Allowlists & Path Traversal Validation
  // =========================================================================
  describe('6. Validación de parámetros y allowlists de proxies', () => {
    it('6.1. Vectores de traversal/inyección e identificadores inválidos retornan 400 sin llamar upstream', async () => {
      let upstreamCalls = 0;
      httpClient.get = async () => { upstreamCalls++; throw new Error('Should not call upstream'); };
      httpClient.post = async () => { upstreamCalls++; throw new Error('Should not call upstream'); };
      httpClient.request = async () => { upstreamCalls++; throw new Error('Should not call upstream'); };

      const badPaths = [
        '/api/monetarias/abc',
        '/api/monetarias/-99',
        '/api/monetarias/1%0d%0a',
        '/api/mercado/live/invalid_feed',
        '/api/mercado/live/..%2Fsecret',
        '/api/mercado/live/mep%0d%0a',
        '/api/byma/bond-info/AL30%2F..%2Fadmin',
        '/api/byma/historico/AL30@evil',
        '/api/byma/bond-info/AL30%0d%0a',
        '/api/byma/bond-info/AL30%0d24HS',
        '/api/byma/bond-info/AL30%0a24HS',
        '/api/byma/bond-info/AL30%0924HS',
        '/api/byma/historico/AL30%0d%0a',
        '/api/byma/historico/AL30%0d24HS',
        '/api/byma/bond-info/.',
        '/api/byma/historico/.',
        '/api/byma/bond-info/-',
        '/api/byma/bond-info/.%2024HS',
        '/api/criptoya/cripto/badcoin/ars',
        '/api/criptoya/cripto/usdt/badfiat',
        '/api/criptoya/cripto/usdt%0d%0a/ars',
        '/api/criptoya/cripto/usdt/ars%0d%0a',
        '/api/bcra-cambiarias/ArbitraryPath',
        '/api/bcra-cambiarias/%2e%2e/secret',
        '/api/bcra-transparencia/AdminPanel',
        '/api/bcra-deudores/OtroEndpoint/20300000001',
        '/api/bcra-deudores/Deudas/20300000001%0d%0a',
        '/api/bcra-deudores/Deudas/%0d%0a',
        '/api/bcra-deudores/Deudas/123%0d%0a456',
        '/api/bcra-deudores/Deudas/20300000001%0d',
        '/api/bcra-deudores/Deudas/20300000001%0a',
        '/api/bcra-deudores/Deudas/20300000001%09',
        '/api/bcra-deudores/Deudas/%20%20%20',
        '/api/bcra-deudores/Deudas/---',
        `/api/bcra-deudores/Deudas/${'1'.repeat(5000)}`,
        '/api/bcra-deudores/Deudas/20300000001%F0%9F%9A%80',
        '/api/bcra-cheques/denunciados/abc/123',
        '/api/mercado-dolarapi/users/1',
        '/api/argentinadatos/v2/private'
      ];

      for (const p of badPaths) {
        // Usar http.request crudo para evitar que fetch() normalice %2e%2e antes de enviarlo
        const res = await new Promise((resolve, reject) => {
          const u = new URL(testServer.baseUrl);
          const req = http.request({ hostname: u.hostname, port: u.port, path: p, method: 'GET' }, (r) => {
            const chunks = [];
            r.on('data', (c) => chunks.push(c));
            r.on('end', () => {
              let data = null;
              try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch (_) {}
              resolve({ status: r.statusCode, data });
            });
          });
          req.on('error', reject);
          req.end();
        });
        assert.equal(res.status, 400, `Se esperaba 400 para ${p.slice(0, 80)}, recibido ${res.status}`);
        assert.equal(res.data?.error, true, `Falta error:true en ${p.slice(0, 80)}`);
      }
      assert.equal(upstreamCalls, 0, 'Ninguna petición rechazada debe llegar a upstream');
    });

    it('6.2. Subrutas legítimas requeridas por tests y frontend pasan la validación', async () => {
      const seenUrls = [];
      httpClient.request = async (cfg) => {
        seenUrls.push(cfg.url);
        return { status: 200, data: { status: 200, results: [] } };
      };
      httpClient.post = async (url) => {
        seenUrls.push(url);
        return { status: 200, data: { data: [] } };
      };
      httpClient.get = async (url) => {
        seenUrls.push(url);
        return { status: 200, data: { s: 'no_data' } };
      };

      const validPaths = [
        '/api/bcra-transparencia/Comisiones',
        '/api/bcra-transparencia/Prestamos',
        '/api/bcra-transparencia/Prestamos/Personales',
        '/api/bcra-cambiarias/Cotizaciones',
        '/api/bcra-deudores/Deudas/20-30000000-1',
        '/api/bcra-deudores/Deudas/12345',
        '/api/bcra-deudores/Deudas/203000000019999999',
        '/api/mercado-dolarapi/dolares/blue',
        '/api/argentinadatos/finanzas/indices/uva',
        '/api/byma/bond-info/AL30%2024HS',
        '/api/byma/bond-info/GD30%20CI',
        '/api/byma/bond-info/AL30D',
        '/api/byma/bond-info/BONO_INEXISTENTE_999',
        '/api/byma/historico/TICKER_INVENTADO_777',
        '/api/byma/historico/TICKER_INEXISTENTE_999'
      ];

      for (const p of validPaths) {
        const res = await testServer.get(p);
        assert.notEqual(res.status, 400, `Subruta legítima rechazada: ${p}`);
      }
      assert.equal(seenUrls.length, validPaths.length);
    });

    it('6.3. Métodos no-GET/HEAD (POST/DELETE) en los 6 proxies de lectura retornan 405 sin llamar upstream', async () => {
      let upstreamCalls = 0;
      httpClient.get = async () => { upstreamCalls++; throw new Error('Should not call upstream'); };
      httpClient.post = async () => { upstreamCalls++; throw new Error('Should not call upstream'); };
      httpClient.request = async () => { upstreamCalls++; throw new Error('Should not call upstream'); };

      const readProxyPaths = [
        '/api/bcra-cambiarias/Cotizaciones',
        '/api/bcra-transparencia/Comisiones',
        '/api/bcra-deudores/Deudas/20300000001',
        '/api/bcra-cheques/denunciados/011/99999999',
        '/api/mercado-dolarapi/dolares/blue',
        '/api/argentinadatos/finanzas/indices/uva'
      ];

      for (const p of readProxyPaths) {
        for (const method of ['DELETE', 'POST']) {
          const res = await fetch(`${testServer.baseUrl}${p}`, {
            method,
            headers: method === 'POST' ? { 'Content-Type': 'application/json' } : {},
            body: method === 'POST' ? JSON.stringify({ test: true }) : undefined
          });
          assert.equal(res.status, 405, `Se esperaba 405 para ${method} ${p}, recibido ${res.status}`);
          const body = await res.json();
          assert.equal(body.error, true);
          assert.equal(body.status, 405);
        }
      }
      assert.equal(upstreamCalls, 0, 'Métodos no permitidos no deben llamar a upstream');
    });
  });

  // =========================================================================
  // 7. /api 404 JSON & errorHandler
  // =========================================================================
  describe('7. 404 JSON en /api/* y errorHandler para JSON malformado', () => {
    it('7.1. Ruta /api inexistente retorna 404 JSON; ruta web SPA sigue retornando 200 HTML; JSON malformado retorna 400 JSON', async () => {
      const notFoundRes = await testServer.get('/api/endpoint-inexistente-m1');
      assert.equal(notFoundRes.status, 404);
      assert.equal(notFoundRes.data.error, true);

      const spaRes = await testServer.get('/vista-spa-inexistente');
      assert.equal(spaRes.status, 200);
      assert.match(spaRes.headers.get('content-type') || '', /text\/html/i);
      assert.equal(spaRes.headers.get('cache-control'), 'no-cache, must-revalidate');

      const badJsonRes = await fetch(`${testServer.baseUrl}/api/bcra-cambiarias/Cotizaciones`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{"broken": '
      });
      assert.equal(badJsonRes.status, 400);
      const badJsonBody = await badJsonRes.json();
      assert.equal(badJsonBody.error, true);
    });
  });

  // =========================================================================
  // 8. RIPTE Honest Trailing Nulls
  // =========================================================================
  describe('8. Integridad RIPTE sin flatline fabricado', () => {
    it('8.1. Hidrata huecos históricos desde snapshot pero mantiene null en meses posteriores no publicados', async () => {
      httpClient.get = async (url) => {
        if (String(url).includes('datos.gob.ar')) {
          return {
            status: 200,
            data: {
              data: [
                ['2023-01-01', 0.06, null],
                ['2026-08-01', 0.017, 1915878.76],
                ['2026-09-01', 0.019, null],
                ['2026-10-01', 0.021, undefined]
              ],
              meta: [
                { field: { id: 'indice_tiempo' } },
                { field: { id: '145.3_INGNACUAL_DICI_M_38' } },
                { field: { id: '158.1_REPTE_0_0_5' } }
              ],
              count: 4
            }
          };
        }
        return originalGet.call(httpClient, url);
      };

      const res = await testServer.get('/api/indec/series?ids=145.3_INGNACUAL_DICI_M_38,158.1_REPTE_0_0_5&nocache=true');
      assert.equal(res.status, 200);
      assert.equal(res.data.data[0][2], 205342);
      assert.equal(res.data.data[1][2], 1915878.76);
      assert.strictEqual(res.data.data[2][2], null);
      assert.strictEqual(res.data.data[3][2], null);
    });
  });

  // =========================================================================
  // 9. Live UVA Resolution (4-tier cascade)
  // =========================================================================
  describe('9. Resolución en cascada de UVA en vivo en /api/transparencia/hipotecarios', () => {
    it('9.1. Tier 1: CriptoYa /uva', async () => {
      httpClient.get = async (url) => {
        if (String(url).includes('criptoya.com/api/uva')) {
          return { status: 200, data: { time: 1795014000, value: 2201.98 } };
        }
        throw new Error('Unexpected URL');
      };

      const res = await testServer.get('/api/transparencia/hipotecarios?nocache=true');
      assert.equal(res.status, 200);
      assert.equal(res.data.valorUvaReferencia, 2201.98);
      assert.equal(res.data.uvaSource, 'criptoya');
      assert.ok(Array.isArray(res.data.banks) && res.data.banks.length >= 10);
      assert.ok(Array.isArray(res.data.results) && res.data.results.length >= 10);
    });

    it('9.2. Tier 2: Fallback a ArgentinaDatos cuando falla CriptoYa', async () => {
      httpClient.get = async (url) => {
        if (String(url).includes('criptoya.com/api/uva')) {
          throw new Error('CriptoYa down');
        }
        if (String(url).includes('argentinadatos.com')) {
          return {
            status: 200,
            data: [
              { fecha: '2026-11-18', valor: 2200.1 },
              { fecha: '2026-11-19', valor: 2203.58 }
            ]
          };
        }
        throw new Error('Unexpected URL');
      };

      const res = await testServer.get('/api/transparencia/hipotecarios?nocache=true');
      assert.equal(res.status, 200);
      assert.equal(res.data.valorUvaReferencia, 2203.58);
      assert.equal(res.data.uvaSource, 'argentinadatos');
    });

    it('9.3. Tier 3: Fallback a cache_fallback persistente cuando fallan ambos upstreams', async () => {
      cacheService.set('hipotecarios:last_valid_uva', { valor: 2205.45, source: 'criptoya' }, 3600);
      httpClient.get = async () => { throw new Error('All upstreams down'); };

      const res = await testServer.get('/api/transparencia/hipotecarios?nocache=true');
      assert.equal(res.status, 200);
      assert.equal(res.data.valorUvaReferencia, 2205.45);
      assert.equal(res.data.uvaSource, 'cache_fallback');
    });

    it('9.4. Tier 4: Default seguro 2196.12 cuando fallan upstreams y no hay caché previa', async () => {
      httpClient.get = async () => { throw new Error('All upstreams down'); };

      const res = await testServer.get('/api/transparencia/hipotecarios?nocache=true');
      assert.equal(res.status, 200);
      assert.equal(res.data.valorUvaReferencia, 2196.12);
      assert.equal(res.data.uvaSource, 'default_fallback');
    });
  });
});
