/**
 * tests/prod-optimizations.test.js
 * Pruebas de aceptación black-box para optimizaciones de producción y rendimiento (M1 + M2):
 * 1. bcraCatalogService.js: caché compartido + single-flight + bypass ?nocache=true + 12 campos completos
 * 2. CacheService: presupuesto maxBytes sin JSON.stringify en set(), updateEntryBytes(key) y protección FALLBACK_PERSISTENT
 * 3. Express hardening: cabeceras de seguridad HTTP, ausencia de X-Powered-By y trust proxy
 * 4. cacheMiddleware: MISS sin doble serialización/compresión, HIT (cached: true + cachedAt), deflate, x-no-compression, ETag/304 y SWR limpio
 * 5. Frontend ESM, R2 y memoria DOM: carga dinámica con literales estáticos + guarda de carrera en app.js, 16 skeletons, sin backdrop-filter en cards y diferimiento de subtablas en tabConsultas.js
 */

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const zlib = require('node:zlib');
const { pathToFileURL } = require('node:url');

const app = require('../server');
const { TestServer } = require('./helpers/setup');
const { CacheService, cacheService } = require('../services/cacheService');
const httpClient = require('../services/httpClient');
const { clearInFlight, getInFlightCount } = require('../middleware/cacheMiddleware');

const ROOT_DIR = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');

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
          if (wireBuf.length > 0) {
            if (enc === 'gzip') decoded = zlib.gunzipSync(wireBuf);
            else if (enc === 'deflate') decoded = zlib.inflateSync(wireBuf);
          }
          resolve({
            status: res.statusCode,
            headers: res.headers,
            wireBuf,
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

describe('Optimizaciones de Producción, Caché, Carga Diferida y Renderizado (M1 + M2)', () => {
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
  // 1. bcraCatalogService: single-flight, caché compartido y ?nocache=true
  // =========================================================================
  describe('1. bcraCatalogService: single-flight y caché compartido', () => {
    function buildMockCatalog(count = 120) {
      return Array.from({ length: count }, (_, i) => ({
        idVariable: i + 1,
        descripcion: `Variable Monetaria ${i + 1}`,
        categoria: i % 2 === 0 ? 'Principales Variables' : 'Tasas de interés',
        tipoSerie: 'Diaria',
        periodicidad: 'D',
        unidadExpresion: 'En millones de pesos',
        moneda: 'ARS',
        primerFechaInformada: '2020-01-01',
        ultFechaInformada: '2026-12-30',
        ultValorInformado: 1000 + i
      }));
    }

    it('1.1. /api/monetarias y /api/monetarias/resumen simultáneos ejecutan 1 sola descarga paginada y reúsan caché en ?categoria/?slim', async () => {
      let catalogUpstreamCalls = 0;
      const catalogData = buildMockCatalog(120);

      httpClient.get = async (url) => {
        const u = String(url);
        if (u.endsWith('/estadisticas/v4.0/monetarias')) {
          catalogUpstreamCalls++;
          await new Promise((r) => setTimeout(r, 40));
          return {
            status: 200,
            data: {
              status: 200,
              metadata: { resultset: { count: 120, offset: 0, limit: 5000 } },
              results: catalogData
            }
          };
        }
        if (u.includes('/estadisticas/v4.0/Monetarias/')) {
          return {
            status: 200,
            data: {
              status: 200,
              results: [{ detalle: [{ fecha: '2026-12-29', valor: 50000 }, { fecha: '2026-12-30', valor: 50100 }] }]
            }
          };
        }
        return originalGet.call(httpClient, url);
      };

      const [resCatalog, resResumen] = await Promise.all([
        testServer.get('/api/monetarias'),
        testServer.get('/api/monetarias/resumen')
      ]);

      assert.equal(resCatalog.status, 200);
      assert.equal(resResumen.status, 200);
      assert.equal(catalogUpstreamCalls, 1, 'Cargas simultáneas de /api/monetarias y /api/monetarias/resumen deben ejecutar 1 sola llamada upstream al catálogo');
      assert.equal(resCatalog.data.results.length, 120);

      // Verificar preservación de los 12 campos completos sin ?slim=true
      const sample = resCatalog.data.results[0];
      for (const field of [
        'idVariable', 'descripcion', 'categoria', 'tipoSerie', 'periodicidad',
        'unidadExpresion', 'moneda', 'primerFechaInformada', 'ultFechaInformada',
        'ultValorInformado', 'fecha', 'valor'
      ]) {
        assert.ok(field in sample, `Falta campo obligatorio "${field}" en /api/monetarias`);
      }

      // Consultas posteriores con ?categoria o ?slim deben reutilizar el catálogo cacheado sin re-fetch upstream
      const [resCat, resSlim] = await Promise.all([
        testServer.get('/api/monetarias?categoria=Tasas%20de%20inter%C3%A9s'),
        testServer.get('/api/monetarias?slim=true')
      ]);
      assert.equal(resCat.status, 200);
      assert.equal(resCat.data.results.length, 60);
      assert.equal(resSlim.status, 200);
      assert.equal(resSlim.data.results.length, 120);
      assert.equal(catalogUpstreamCalls, 1, 'Filtros ?categoria y ?slim deben reutilizar caché compartida sin volver al upstream');
    });

    it('1.2. ?nocache=true fuerza re-consulta real en bcraCatalogService y actualiza el catálogo', async () => {
      let seq = 0;
      httpClient.get = async (url) => {
        if (String(url).endsWith('/estadisticas/v4.0/monetarias')) {
          seq++;
          return {
            status: 200,
            data: {
              status: 200,
              metadata: { resultset: { count: 1, offset: 0, limit: 5000 } },
              results: [{
                idVariable: 1,
                descripcion: `Reservas v${seq}`,
                categoria: 'Principales Variables',
                tipoSerie: 'Diaria',
                periodicidad: 'D',
                unidadExpresion: 'M USD',
                moneda: 'USD',
                primerFechaInformada: '2020-01-01',
                ultFechaInformada: '2026-12-30',
                ultValorInformado: 40000 + seq
              }]
            }
          };
        }
        return originalGet.call(httpClient, url);
      };

      const r1 = await testServer.get('/api/monetarias');
      assert.equal(r1.status, 200);
      assert.equal(r1.data.results[0].descripcion, 'Reservas v1');

      const rBypass = await testServer.get('/api/monetarias?nocache=true');
      assert.equal(rBypass.status, 200);
      assert.equal(rBypass.headers.get('x-cache'), 'BYPASS');
      assert.equal(seq, 2, '?nocache=true debe propagarse a bcraCatalogService para refrescar el upstream');
      assert.equal(rBypass.data.results[0].descripcion, 'Reservas v2');
    });
  });

  // =========================================================================
  // 2. CacheService: maxBytes sin JSON.stringify en set(), updateEntryBytes y FALLBACK_PERSISTENT
  // =========================================================================
  describe('2. CacheService: presupuesto maxBytes y protección de FALLBACK_PERSISTENT', () => {
    it('2.1. Respeta maxBytes sin invocar JSON.stringify en set() y contabiliza buffers vía updateEntryBytes()', () => {
      const cache = new CacheService({
        maxEntries: 2000,
        maxBytes: 4096,
        cleanupIntervalMs: 0
      });

      const origStringify = JSON.stringify;
      let stringifyCallsInSet = 0;

      try {
        const initialStats = cache.getStats({ includeKeys: false });
        assert.equal(typeof initialStats.memoryBytes, 'number', 'getStats() debe exponer memoryBytes');
        assert.equal(initialStats.maxBytes, 4096, 'getStats() debe exponer maxBytes');

        // Verificar que set() no ejecuta JSON.stringify
        JSON.stringify = (...args) => {
          stringifyCallsInSet++;
          return origStringify.apply(JSON, args);
        };
        for (let i = 0; i < 4; i++) {
          cache.set(`k_${i}`, { id: i, text: 'x'.repeat(200) }, 600);
        }
        JSON.stringify = origStringify;
        assert.equal(stringifyCallsInSet, 0, 'CacheService.set() no debe llamar JSON.stringify');

        // Simular adjunto perezoso de serialized en HIT + updateEntryBytes
        const entry0 = cache.getEntry('k_0');
        assert.ok(entry0 && entry0._entryRef);
        entry0._entryRef.serialized = {
          etag: 'W/"2048-abc"',
          jsonBuffer: Buffer.alloc(1600, 97),
          gzipBuffer: Buffer.alloc(600, 98),
          jsonWithCachedBuffer: Buffer.alloc(1600, 97),
          gzipWithCachedBuffer: Buffer.alloc(600, 98)
        };
        if (typeof cache.updateEntryBytes === 'function') {
          cache.updateEntryBytes('k_0');
        }

        // Insertar otra entrada pesada con serialized precalculado que supera maxBytes=4096
        cache.set('k_heavy', { heavy: true }, 600, {
          serialized: {
            etag: 'W/"2400-def"',
            jsonBuffer: Buffer.alloc(1800, 99),
            gzipBuffer: Buffer.alloc(700, 100)
          }
        });

        const statsAfter = cache.getStats({ includeKeys: false });
        assert.ok(statsAfter.memoryBytes <= 4096, `memoryBytes (${statsAfter.memoryBytes}) debe mantenerse <= maxBytes (4096)`);
        assert.ok(statsAfter.evictions >= 1, 'Debe haber desalojado entradas LRU al superar maxBytes');
      } finally {
        JSON.stringify = origStringify;
        cache.destroy();
      }
    });

    it('2.2. Protege entradas FALLBACK_PERSISTENT frente a desalojo LRU por maxEntries y maxBytes', () => {
      const cache = new CacheService({
        maxEntries: 5,
        maxBytes: 2500,
        cleanupIntervalMs: 0
      });

      try {
        cache.set('byma:last_valid_panel', { data: [{ symbol: 'AL30' }] }, cache.TTL.FALLBACK_PERSISTENT, {
          persistent: true,
          serialized: { jsonBuffer: Buffer.alloc(500, 1), gzipBuffer: Buffer.alloc(200, 2) }
        });
        cache.set('indec:last_valid_series', { dates: ['2026-12-01'] }, cache.TTL.FALLBACK_PERSISTENT);

        // Desbordar maxEntries y maxBytes con entradas efímeras
        for (let i = 0; i < 12; i++) {
          cache.set(`ephemeral_${i}`, { payload: 'y'.repeat(120) }, 30, {
            serialized: { jsonBuffer: Buffer.alloc(700, 3), gzipBuffer: Buffer.alloc(200, 4) }
          });
        }

        assert.equal(cache.has('byma:last_valid_panel'), true, 'El fallback 7d BYMA no debe ser desalojado por tráfico efímero');
        assert.equal(cache.has('indec:last_valid_series'), true, 'El fallback 7d INDEC no debe ser desalojado por tráfico efímero');
        assert.ok(cache.store.size <= 5, 'Debe respetar maxEntries desalojando entradas efímeras');
      } finally {
        cache.destroy();
      }
    });
  });

  // =========================================================================
  // 3. Hardening Express y cabeceras de seguridad HTTP
  // =========================================================================
  describe('3. Hardening Express y cabeceras de seguridad HTTP', () => {
    it('3.1. Responde cabeceras de seguridad en /api/health y /, omite X-Powered-By y habilita trust proxy', async () => {
      assert.ok(app.get('trust proxy'), 'Express debe tener trust proxy habilitado');

      for (const route of ['/api/health', '/']) {
        const res = await rawHttpGet(testServer.baseUrl, route, { 'Accept-Encoding': 'gzip' });
        assert.equal(res.status, 200);
        assert.equal(res.headers['x-powered-by'], undefined, `No debe exponer X-Powered-By en ${route}`);
        assert.equal(res.headers['x-content-type-options'], 'nosniff');
        assert.equal(res.headers['x-frame-options'], 'SAMEORIGIN');
        assert.equal(res.headers['referrer-policy'], 'strict-origin-when-cross-origin');
        assert.ok(res.headers['permissions-policy'], `Debe incluir Permissions-Policy en ${route}`);
      }
    });
  });

  // =========================================================================
  // 4. cacheMiddleware: MISS/HIT pre-serializado, deflate, x-no-compression y 304
  // =========================================================================
  describe('4. cacheMiddleware: ruta MISS optimizada y preservación de contratos', () => {
    it('4.1. Preserva cached: false en MISS, cached: true + cachedAt en HIT, ETag/304, deflate y x-no-compression', async () => {
      const rows = Array.from({ length: 80 }, (_, i) => ({
        codigoEntidad: i + 1,
        descripcionEntidad: `Banco Prueba ${i + 1}`,
        tasaEfectivaAnualMaxima: 55 + (i % 10),
        plazoMaximoOtorgable: 48
      }));

      httpClient.request = async (config) => {
        if (String(config?.url || '').includes('/Prestamos/Personales')) {
          return { status: 200, data: { status: 200, results: rows } };
        }
        throw new Error('Unexpected URL');
      };

      // MISS con gzip
      const rMiss = await rawHttpGet(testServer.baseUrl, '/api/bcra-transparencia/Prestamos/Personales', {
        'Accept-Encoding': 'gzip'
      });
      assert.equal(rMiss.status, 200);
      assert.equal(rMiss.headers['x-cache'], 'MISS');
      assert.equal(rMiss.headers['content-encoding'], 'gzip');
      const missBody = JSON.parse(rMiss.rawText);
      assert.equal(missBody.cached, false);
      assert.equal(missBody.results.length, 80);
      const etag = rMiss.headers.etag;
      assert.ok(etag, 'MISS cacheable debe emitir ETag');

      // HIT con gzip
      const rHit = await rawHttpGet(testServer.baseUrl, '/api/bcra-transparencia/Prestamos/Personales', {
        'Accept-Encoding': 'gzip'
      });
      assert.equal(rHit.status, 200);
      assert.equal(rHit.headers['x-cache'], 'HIT');
      assert.equal(rHit.headers['content-encoding'], 'gzip');
      assert.equal(rHit.headers.etag, etag);
      const hitBody = JSON.parse(rHit.rawText);
      assert.equal(hitBody.cached, true);
      assert.ok(typeof hitBody.cachedAt === 'string' && hitBody.cachedAt.length > 0);

      // 304 Not Modified con If-None-Match
      const r304 = await rawHttpGet(testServer.baseUrl, '/api/bcra-transparencia/Prestamos/Personales', {
        'Accept-Encoding': 'gzip',
        'If-None-Match': etag
      });
      assert.equal(r304.status, 304);
      assert.equal(r304.wireBytes, 0);
      assert.equal(r304.headers['content-encoding'], undefined);
      assert.equal(r304.headers['content-length'], undefined);

      // HIT con deflate
      const rDeflate = await rawHttpGet(testServer.baseUrl, '/api/bcra-transparencia/Prestamos/Personales', {
        'Accept-Encoding': 'deflate'
      });
      assert.equal(rDeflate.status, 200);
      assert.equal(rDeflate.headers['x-cache'], 'HIT');
      assert.equal(rDeflate.headers['content-encoding'], 'deflate');
      assert.equal(JSON.parse(rDeflate.rawText).results.length, 80);

      // MISS con deflate y MISS con x-no-compression
      cacheService.clear();
      const rMissDeflate = await rawHttpGet(testServer.baseUrl, '/api/bcra-transparencia/Prestamos/Personales', {
        'Accept-Encoding': 'deflate'
      });
      assert.equal(rMissDeflate.headers['x-cache'], 'MISS');
      assert.equal(rMissDeflate.headers['content-encoding'], 'deflate');
      assert.equal(JSON.parse(rMissDeflate.rawText).cached, false);

      cacheService.clear();
      const rMissPlain = await rawHttpGet(testServer.baseUrl, '/api/bcra-transparencia/Prestamos/Personales', {
        'Accept-Encoding': 'gzip',
        'x-no-compression': 'true'
      });
      assert.equal(rMissPlain.headers['x-cache'], 'MISS');
      assert.equal(rMissPlain.headers['content-encoding'], undefined);
      assert.equal(JSON.parse(rMissPlain.rawText).cached, false);
      assert.equal(getInFlightCount(), 0);
    });
  });

  // =========================================================================
  // 5. Frontend ESM lazy-loading, HTML/CSS R2 y subtablas diferidas en tabConsultas
  // =========================================================================
  describe('5. Frontend ESM carga diferida, HTML/CSS R2 y diferimiento DOM', () => {
    it('5.1. public/app.js carga controladores secundarios dinámicamente con literales estáticos y mantiene exports + guarda de carrera', async () => {
      const appCode = fs.readFileSync(path.join(PUBLIC_DIR, 'app.js'), 'utf8');

      // Exports obligatorios
      assert.match(appCode, /export\s*\{\s*clientCache\s*\}/);
      assert.match(appCode, /export\s*\{\s*debounce\s*\}/);
      assert.match(appCode, /export\s+(?:async\s+)?function\s+switchNavigationTab/);

      // Solo tabBcra importado estáticamente; los 5 secundarios cargan con import() dinámico de literal estático
      assert.match(appCode, /import\s+\{\s*tabBcra\s*\}\s+from\s+['"]\.\/js\/modules\/tabBcra\.js['"]/);
      for (const secondaryMod of ['tabIndec.js', 'tabDolares.js', 'tabByma.js', 'tabComparador.js', 'tabConsultas.js']) {
        assert.ok(
          !new RegExp(`^\\s*import\\s+.*${secondaryMod}`, 'm').test(appCode),
          `${secondaryMod} no debe importarse estáticamente en app.js`
        );
        assert.ok(
          new RegExp(`import\\(\\s*['"]\\.\\/js\\/modules\\/${secondaryMod}['"]\\s*\\)`).test(appCode),
          `app.js debe usar import('./js/modules/${secondaryMod}') con literal estático`
        );
      }

      // Prueba runtime de guarda de carrera en switchNavigationTab('indec') -> switchNavigationTab('consultas')
      const prevDoc = globalThis.document;
      const prevWin = globalThis.window;
      const prevFetch = globalThis.fetch;

      const els = new Map();
      const makeEl = (id, tag = 'DIV') => {
        const cls = new Set();
        const attrs = {};
        const el = {
          id,
          tagName: tag,
          textContent: '',
          value: '',
          style: {},
          classList: {
            add: (...c) => c.forEach((x) => cls.add(x)),
            remove: (...c) => c.forEach((x) => cls.delete(x)),
            toggle: (c, force) => {
              if (force === true) cls.add(c);
              else if (force === false) cls.delete(c);
              else if (cls.has(c)) cls.delete(c);
              else cls.add(c);
            },
            contains: (c) => cls.has(c)
          },
          setAttribute: (k, v) => { attrs[k] = String(v); },
          getAttribute: (k) => attrs[k] ?? null,
          addEventListener: () => {},
          querySelectorAll: () => [],
          querySelector: () => null
        };
        return el;
      };

      const viewBcra = makeEl('viewBcra');
      const viewIndec = makeEl('viewIndec');
      const viewConsultas = makeEl('viewConsultas');
      const titleEl = makeEl('selectedVariableNameTitle', 'H2');
      const subpanel = makeEl('bcraSubpanel');
      els.set('viewBcra', viewBcra);
      els.set('viewIndec', viewIndec);
      els.set('viewConsultas', viewConsultas);
      els.set('selectedVariableNameTitle', titleEl);
      els.set('bcraSubpanel', subpanel);

      const navBtns = ['bcra', 'indec', 'dolares', 'byma', 'comparador', 'hipotecarios', 'consultas'].map((t) => {
        const b = makeEl('', 'BUTTON');
        b.setAttribute('data-tab', t);
        return b;
      });
      const panels = [viewBcra, viewIndec, viewConsultas];

      globalThis.window = {
        location: { hash: '' },
        history: { replaceState: () => {} },
        innerWidth: 1440,
        addEventListener: () => {},
        dispatchEvent: () => {}
      };
      globalThis.document = {
        body: makeEl('body', 'BODY'),
        visibilityState: 'visible',
        getElementById: (id) => {
          if (!els.has(id)) els.set(id, makeEl(id));
          return els.get(id);
        },
        querySelectorAll: (sel) => {
          if (sel === '.nav-tab-btn') return navBtns;
          if (sel === '.view-panel') return panels;
          return [];
        },
        querySelector: () => null,
        addEventListener: () => {}
      };
      globalThis.fetch = async () => ({
        ok: true,
        status: 200,
        clone() { return this; },
        async json() { return { data: [], meta: [{ field: { id: 'indice_tiempo' } }] }; }
      });

      try {
        const appUrl = pathToFileURL(path.join(PUBLIC_DIR, 'app.js')).href;
        const { switchNavigationTab } = await import(appUrl);
        const { appState } = await import(pathToFileURL(path.join(PUBLIC_DIR, 'js', 'modules', 'state.js')).href);

        const p1 = switchNavigationTab('indec');
        const p2 = switchNavigationTab('consultas');
        await Promise.all([p1, p2]);

        assert.equal(appState.activeTab, 'consultas');
        assert.equal(viewConsultas.classList.contains('active'), true);
        assert.equal(viewConsultas.classList.contains('hidden'), false);
        assert.equal(viewIndec.classList.contains('hidden'), true);
        assert.match(titleEl.textContent, /Consultas Financieras/i);
      } finally {
        if (prevDoc === undefined) delete globalThis.document; else globalThis.document = prevDoc;
        if (prevWin === undefined) delete globalThis.window; else globalThis.window = prevWin;
        globalThis.fetch = prevFetch;
      }
    });

    it('5.2. index.html incluye 16 skeletons en #bcraOverviewGrid, preconnect jsdelivr y modulepreload crítico', () => {
      const html = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8');

      const gridMatch = /id=["']bcraOverviewGrid["'][\s\S]*?<\/div>\s*<\/div>/i.exec(html);
      assert.ok(gridMatch, 'Debe existir #bcraOverviewGrid');
      const skeletons = gridMatch[0].match(/overview-card-skeleton/g) || [];
      assert.equal(skeletons.length, 16, 'Debe contener exactamente 16 .overview-card-skeleton para evitar CLS');

      assert.match(
        html,
        /<link\b[^>]*rel=["']preconnect["'][^>]*href=["']https:\/\/cdn\.jsdelivr\.net["'][^>]*>/i,
        'Debe declarar preconnect a cdn.jsdelivr.net'
      );
      assert.match(html, /<link\b[^>]*rel=["']modulepreload["'][^>]*href=["'][^"']*app\.js["'][^>]*>/i);
      assert.match(html, /<link\b[^>]*rel=["']modulepreload["'][^>]*href=["'][^"']*tabBcra\.js["'][^>]*>/i);
    });

    it('5.3. style.css retira backdrop-filter de .kpi-card y .main-card manteniendo variables CSS válidas', () => {
      const css = fs.readFileSync(path.join(PUBLIC_DIR, 'style.css'), 'utf8');

      const kpiBlock = /\.kpi-card\s*\{[^}]*\}/s.exec(css)?.[0] || '';
      const mainBlock = /\.main-card\s*\{[^}]*\}/s.exec(css)?.[0] || '';
      assert.ok(kpiBlock.length > 0 && mainBlock.length > 0);
      assert.equal(/backdrop-filter\s*:/i.test(kpiBlock), false, '.kpi-card no debe aplicar backdrop-filter permanente');
      assert.equal(/backdrop-filter\s*:/i.test(mainBlock), false, '.main-card no debe aplicar backdrop-filter permanente');

      // Debe existir transición desactivable durante cambio de tema
      assert.match(css, /body\.theme-switching/i, 'style.css debe definir regla body.theme-switching para conmutación rápida de tema');
    });

    it('5.4. tabConsultas.js difiere la construcción de .mini-data-table hasta expandir cada subfila', async () => {
      const prevDoc = globalThis.document;
      const els = new Map();
      const createMockNode = (id = '', tag = 'DIV') => {
        const cls = new Set();
        const attrs = {};
        const children = [];
        let _html = '';
        const node = {
          id,
          tagName: tag,
          value: '',
          textContent: '',
          title: '',
          style: {},
          children,
          classList: {
            add: (...c) => c.forEach((x) => cls.add(x)),
            remove: (...c) => c.forEach((x) => cls.delete(x)),
            toggle: (c, f) => { if (f === true) cls.add(c); else if (f === false) cls.delete(c); else cls.has(c) ? cls.delete(c) : cls.add(c); },
            contains: (c) => cls.has(c)
          },
          setAttribute: (k, v) => { attrs[k] = String(v); },
          getAttribute: (k) => attrs[k] ?? null,
          appendChild: (c) => {
            if (c && c.isFrag) children.push(...c.children);
            else children.push(c);
            if (c && c.id) els.set(c.id, c);
            return c;
          },
          set innerHTML(v) {
            _html = String(v || '');
            if (_html === '') children.length = 0;
          },
          get innerHTML() { return _html; }
        };
        return node;
      };

      const tableBody = createMockNode('deudorHistoricoTableBody', 'TBODY');
      els.set('deudorHistoricoTableBody', tableBody);

      globalThis.document = {
        body: createMockNode('body', 'BODY'),
        getElementById: (id) => {
          if (!els.has(id)) els.set(id, createMockNode(id));
          return els.get(id);
        },
        createElement: (t) => createMockNode('', String(t).toUpperCase()),
        createDocumentFragment: () => ({
          isFrag: true,
          children: [],
          appendChild(c) { this.children.push(c); return c; }
        }),
        querySelector: () => null,
        querySelectorAll: () => []
      };

      try {
        const { tabConsultas } = await import(pathToFileURL(path.join(PUBLIC_DIR, 'js', 'modules', 'tabConsultas.js')).href);
        const periodos = Array.from({ length: 24 }, (_, i) => ({
          periodo: `2025${String(12 - (i % 12)).padStart(2, '0')}`,
          entidades: [{ entidad: `Banco <script>alert(1)</script> ${i}`, monto: 100 + i, situacion: 1 }]
        }));
        // Asegurar 24 períodos únicos
        for (let i = 0; i < 24; i++) {
          const y = i < 12 ? 2026 : 2025;
          const m = 12 - (i % 12);
          periodos[i].periodo = `${y}${String(m).padStart(2, '0')}`;
        }

        tabConsultas.renderDeudorHistory({ results: { periodos } }, null, '20301234567');

        const subrows = tableBody.children.filter((tr) => tr.id && tr.id.startsWith('subrow-'));
        assert.equal(subrows.length, 24, 'Deben existir los 24 contenedores #subrow-<periodo>');
        const eagerMiniTables = subrows.filter((tr) => tr.innerHTML.includes('mini-data-table'));
        assert.equal(eagerMiniTables.length, 0, 'Ninguna subfila colapsada debe construir .mini-data-table ansiosamente');

        // Expandir un período específico debe renderizar su .mini-data-table con escapeHtml
        tabConsultas.toggleSubrow('202612', true);
        const expanded = els.get('subrow-202612');
        assert.equal(expanded.classList.contains('hidden'), false);
        assert.ok(expanded.innerHTML.includes('mini-data-table'), 'Al expandir la subfila debe renderizarse .mini-data-table');
        assert.ok(!expanded.innerHTML.includes('<script>'), 'Debe escapar HTML en entidad al renderizar subtabla diferida');
      } finally {
        if (prevDoc === undefined) delete globalThis.document; else globalThis.document = prevDoc;
      }
    });
  });
});
