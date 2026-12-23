/**
 * tests/frontend-new-apis.test.js
 * Pruebas black-box de integridad HTML/CSS/ESM y contratos funcionales de optimización UI + nuevas APIs:
 * - Integridad DOM/HTML (7 nav buttons, lang="es", preconnect cdnjs, IDs existentes)
 * - utils.js formatos es-AR consistentes (Intl.NumberFormat singleton)
 * - tabBcra.js <= 150 elementos en DOM inicial, filtro por #bcraCategoryFilter, búsqueda sin tildes y carrera _methodologyReqSeq
 * - tabByma.js <= 50 filas renderizadas inicialmente (#bymaPaginationBar) con búsqueda global sobre 1.110 especies
 * - tabComparador.js preservación de #subviewComisiones + renderizado de tarjetas/prendarios/cajasAhorro (XSS + null -> "-")
 * - tabDolares.js (limit >= 10 en BCRA Cambiarias) y tabIndec.js (métricas lazy comercio/canastas sin romper mocks de 5 series)
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT_DIR = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const MODULES_DIR = path.join(PUBLIC_DIR, 'js', 'modules');

function createMockElement(id = '', tagName = 'DIV') {
  const listeners = {};
  const classSet = new Set();
  const attrs = {};
  const children = [];
  let _innerHTML = '';
  return {
    id,
    tagName,
    value: '',
    textContent: '',
    checked: false,
    disabled: false,
    style: {},
    dataset: {},
    children,
    classList: {
      add: (...cls) => cls.forEach((c) => classSet.add(c)),
      remove: (...cls) => cls.forEach((c) => classSet.delete(c)),
      toggle: (c, force) => {
        if (force === true) classSet.add(c);
        else if (force === false) classSet.delete(c);
        else if (classSet.has(c)) classSet.delete(c);
        else classSet.add(c);
      },
      contains: (c) => classSet.has(c)
    },
    setAttribute(k, v) { attrs[k] = String(v); },
    getAttribute(k) { return attrs[k] ?? null; },
    addEventListener(evt, fn) {
      if (!listeners[evt]) listeners[evt] = [];
      listeners[evt].push(fn);
    },
    getListeners(evt) { return listeners[evt] || []; },
    appendChild(child) {
      if (child && child.isFragment && Array.isArray(child.children)) {
        children.push(...child.children);
      } else {
        children.push(child);
      }
      return child;
    },
    querySelectorAll() { return []; },
    querySelector() { return null; },
    closest() { return null; },
    getContext() { return null; },
    focus() {},
    set innerHTML(val) {
      _innerHTML = String(val || '');
      if (_innerHTML === '') children.length = 0;
    },
    get innerHTML() { return _innerHTML; }
  };
}

function setupMockDocument(ids = []) {
  const elements = new Map();
  for (const id of ids) {
    elements.set(id, createMockElement(id));
  }
  const prevDoc = globalThis.document;
  globalThis.document = {
    body: createMockElement('body', 'BODY'),
    visibilityState: 'visible',
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, createMockElement(id));
      return elements.get(id);
    },
    createElement(tag) { return createMockElement('', String(tag).toUpperCase()); },
    createDocumentFragment() {
      return {
        isFragment: true,
        children: [],
        appendChild(c) { this.children.push(c); return c; }
      };
    },
    querySelectorAll() { return []; },
    querySelector() { return null; },
    addEventListener() {}
  };
  return {
    elements,
    restore() {
      if (prevDoc === undefined) delete globalThis.document;
      else globalThis.document = prevDoc;
    }
  };
}

describe('Frontend Optimizations & New Official APIs Integration', () => {
  let domEnv = null;
  let origFetch = globalThis.fetch;

  beforeEach(() => {
    domEnv = null;
    origFetch = globalThis.fetch;
  });

  afterEach(() => {
    if (domEnv) domEnv.restore();
    domEnv = null;
    globalThis.fetch = origFetch;
  });

  it('1. index.html mantiene 7 .nav-tab-btn, lang="es", preconnect cdnjs y todos los IDs consultados en módulos JS', () => {
    const html = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8');
    assert.ok(/<html[^>]+lang=["']es["']/i.test(html), 'index.html debe declarar lang="es"');
    assert.ok(html.includes('rel="preconnect"') && html.includes('cdnjs.cloudflare.com'), 'Debe incluir preconnect a cdnjs.cloudflare.com');
    assert.ok(html.includes('id="subviewComisiones"'), 'Debe preservar #subviewComisiones');
    assert.ok(html.includes('id="bymaPaginationBar"'), 'Debe existir #bymaPaginationBar');

    const navMatches = html.match(/class=["'][^"']*nav-tab-btn[^"']*["']/g) || [];
    assert.equal(navMatches.length, 7, 'Debe mantener exactamente 7 botones .nav-tab-btn');

    const moduleFiles = fs.readdirSync(MODULES_DIR).filter((f) => f.endsWith('.js'));
    const referencedIds = new Set();
    for (const f of moduleFiles) {
      const code = fs.readFileSync(path.join(MODULES_DIR, f), 'utf8');
      const regex = /document\.getElementById\(\s*['"]([A-Za-z0-9_-]+)['"]\s*\)/g;
      let m;
      while ((m = regex.exec(code)) !== null) {
        referencedIds.add(m[1]);
      }
    }

    const missing = [];
    for (const id of referencedIds) {
      if (!html.includes(`id="${id}"`) && !html.includes(`id='${id}'`)) {
        missing.push(id);
      }
    }
    assert.deepEqual(missing, [], `IDs referenciados en módulos JS faltantes en index.html: ${missing.join(', ')}`);
  });

  it('2. utils.js mantiene formateo es-AR determinístico con Intl.NumberFormat singleton', async () => {
    const utils = await import(`file://${path.join(MODULES_DIR, 'utils.js').replace(/\\/g, '/')}?t=${Date.now()}`);
    assert.equal(utils.formatValue(1234567.89), '1.234.567,89');
    assert.equal(utils.formatValue(null), '-');
    assert.equal(utils.formatMilesSinDecimales(16500000), '$16.500.000');
    assert.equal(utils.formatValueCompact(1500000), '1,5 M');
    assert.equal(utils.formatValueCompact(2500), '2,5 K');
  });

  it('3. tabBcra.js: slice <= 150, #bcraCategoryFilter, búsqueda sin tildes y carrera _methodologyReqSeq', async () => {
    domEnv = setupMockDocument([
      'variablesList', 'variableSearch', 'clearBcraSearchBtn',
      'bcraCategoryFilter', 'bcraVariablesMoreWrap', 'bcraCatalogCountInfo',
      'variableDescriptionBody'
    ]);
    const { appState, clientCache } = await import(`file://${path.join(MODULES_DIR, 'state.js').replace(/\\/g, '/')}`);
    const { tabBcra } = await import(`file://${path.join(MODULES_DIR, 'tabBcra.js').replace(/\\/g, '/')}`);
    clientCache.clear();

    const bigCatalog = Array.from({ length: 4037 }, (_, i) => ({
      idVariable: i + 1,
      descripcion: i === 2500 ? 'Tasas de interés de depósitos a plazo fijo' : `Variable Monetaria ${i + 1}`,
      categoria: i < 100 ? 'Principales Variables' : (i === 2500 ? 'Tasas de interés' : 'Agregados monetarios'),
      valor: i + 10,
      fecha: '2026-12-22'
    }));

    appState.bcra.variables = bigCatalog;
    appState.bcra.favorites = ['1'];
    appState.bcra.selectedCategory = '';
    tabBcra.cacheDomElements();
    tabBcra._indexCatalog(bigCatalog);
    tabBcra.applyCatalogFilters(true);

    const listEl = domEnv.elements.get('variablesList');
    const liNodes = listEl.children.filter((c) => c.tagName === 'LI');
    assert.ok(liNodes.length > 0 && liNodes.length <= 155, `Renderizado inicial debe acotar <= 150 variables, encontrado: ${liNodes.length}`);
    assert.ok(JSON.stringify(listEl.children).includes('Favoritos'), 'Debe preservar la sección Favoritos');

    // Filtro por categoría #bcraCategoryFilter
    appState.bcra.selectedCategory = 'Principales Variables';
    tabBcra.applyCatalogFilters(true);
    assert.equal(appState.bcra.filteredVariables.length, 100);

    // Búsqueda sin tildes ("tasas de interes" encuentra "Tasas de interés...")
    appState.bcra.selectedCategory = '';
    domEnv.elements.get('variableSearch').value = 'tasas de interes';
    tabBcra.applyCatalogFilters(true);
    assert.ok(
      appState.bcra.filteredVariables.some((v) => v.idVariable === 2501),
      'Búsqueda sin tildes debe encontrar "Tasas de interés de depósitos a plazo fijo"'
    );

    // Guarda de carrera fuera de orden en loadVariableMethodology (_methodologyReqSeq)
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('/api/metodologia/101')) {
        await new Promise((r) => setTimeout(r, 90));
        return { ok: true, status: 200, json: async () => ({ status: 200, found: true, results: [{ id: 101, detalle: 'METODOLOGIA_LENTA_101' }] }) };
      }
      if (u.includes('/api/metodologia/202')) {
        await new Promise((r) => setTimeout(r, 10));
        return { ok: true, status: 200, json: async () => ({ status: 200, found: true, results: [{ id: 202, detalle: 'METODOLOGIA_RAPIDA_202' }] }) };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    };

    appState.bcra.selectedVariable = { idVariable: 202, descripcion: 'Var 202' };
    const pSlow = tabBcra.loadVariableMethodology(101);
    const pFast = tabBcra.loadVariableMethodology(202);
    await Promise.all([pSlow, pFast]);

    const descHtml = domEnv.elements.get('variableDescriptionBody').innerHTML;
    assert.ok(descHtml.includes('METODOLOGIA_RAPIDA_202'), 'Debe renderizar la metodología más reciente (202)');
    assert.ok(!descHtml.includes('METODOLOGIA_LENTA_101'), 'La respuesta lenta (101) no debe sobrescribir a la rápida (202)');
  });

  it('4. tabByma.js acota renderizado inicial de #bymaTableBody a <= 50 filas y busca sobre las 1.110 especies', async () => {
    domEnv = setupMockDocument(['bymaTableBody', 'bymaCountBadge', 'bymaPaginationBar', 'bymaPageInfo', 'btnBymaPrevPage', 'btnBymaNextPage']);
    const { appState } = await import(`file://${path.join(MODULES_DIR, 'state.js').replace(/\\/g, '/')}`);
    const { tabByma } = await import(`file://${path.join(MODULES_DIR, 'tabByma.js').replace(/\\/g, '/')}`);

    const bonds = Array.from({ length: 1110 }, (_, i) => ({
      symbol: i === 0 ? 'AL30' : i === 1 ? 'GD30' : `SPEC${i}`,
      description: `Especie ${i}`,
      trade: 1000 + i,
      imbalance: 0.01,
      volumeAmount: 100000 - i,
      denominationCcy: 'ARS'
    }));

    appState.byma.bonds = bonds;
    appState.byma.searchQuery = '';
    appState.byma.category = 'all';
    appState.byma.page = 1;
    tabByma.renderTable();

    const tbody = domEnv.elements.get('bymaTableBody');
    const rows = tbody.children.filter((c) => c.tagName === 'TR');
    assert.ok(rows.length > 0 && rows.length <= 50, `tabByma debe renderizar <= 50 filas iniciales, encontrado: ${rows.length}`);

    // Búsqueda global de una especie en índice > 500
    appState.byma.searchQuery = 'SPEC750';
    appState.byma.page = 1;
    tabByma.renderTable();
    const searchRows = tbody.children.filter((c) => c.tagName === 'TR');
    assert.equal(searchRows.length, 1);
    assert.equal(searchRows[0].getAttribute('data-symbol'), 'SPEC750');
  });

  it('5. tabComparador.js preserva #subviewComisiones, escapa XSS y renderiza comisión null como "-" (nunca "Bonificado")', async () => {
    domEnv = setupMockDocument([
      'subviewComisiones', 'comisionesTableBody',
      'tarjetasTableBody', 'tarjetasCountBadge', 'tarjetasMoreWrap',
      'prendariosTableBody', 'prendariosCountBadge', 'prendariosMoreWrap',
      'cajasAhorroTableBody', 'cajasAhorroCountBadge'
    ]);
    const { appState } = await import(`file://${path.join(MODULES_DIR, 'state.js').replace(/\\/g, '/')}`);
    const { tabComparador } = await import(`file://${path.join(MODULES_DIR, 'tabComparador.js').replace(/\\/g, '/')}`);

    // Tarjetas con null, 0 y XSS
    appState.comparador.tarjetas = [
      {
        entidad: 'Banco <script>alert(1)</script>',
        nombre: 'Tarjeta Null Mant',
        segmento: 'Clásica',
        comisionMantenimiento: null,
        comisionRenovacion: null,
        teaFinanciacion: 85.5,
        ingresoMinimo: null
      },
      {
        entidad: 'Banco Cero',
        nombre: 'Tarjeta Bonificada',
        segmento: 'Gold',
        comisionMantenimiento: 0,
        comisionRenovacion: 0,
        teaFinanciacion: 90,
        ingresoMinimo: 500000
      }
    ];
    tabComparador.renderTarjetas('');
    const tarjHtml = domEnv.elements.get('tarjetasTableBody').innerHTML;
    assert.ok(!tarjHtml.includes('<script>'), 'Debe escapar etiquetas HTML en tarjetas');
    assert.ok(tarjHtml.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
    const rows = tarjHtml.match(/<tr>[\s\S]*?<\/tr>/g) || [];
    assert.equal(rows.length, 2, 'Debe renderizar exactamente 2 filas de tarjetas');
    assert.ok(rows[0].includes('Tarjeta Bonificada') && rows[0].includes('Bonificado'), 'Comisión 0 debe ordenarse primero y mostrarse como "Bonificado"');
    assert.ok(rows[1].includes('Tarjeta Null Mant'), 'Comisión null debe ordenarse después de las comisiones reales');
    assert.ok(!rows[1].includes('Bonificado'), 'Comisión null no debe mostrarse como "Bonificado"');
    assert.ok(rows[1].includes('>-<') || rows[1].includes('> - <') || />-</.test(rows[1]), 'Comisión null debe mostrarse como "-"');

    // Prendarios con XSS
    appState.comparador.prendarios = [
      {
        entidad: 'Banco <img src=x onerror=alert(1)>',
        nombre: 'Prendario UVA',
        destino: '0km',
        moneda: 'UVA',
        tna: 11.5,
        cftMaximo: 14.2,
        ltvMax: 80,
        plazoMaxMeses: 60,
        montoMax: 50000000
      }
    ];
    tabComparador.renderPrendarios('');
    const prendHtml = domEnv.elements.get('prendariosTableBody').innerHTML;
    assert.ok(!prendHtml.includes('<img'), 'Debe escapar HTML en prendarios');
    assert.ok(prendHtml.includes('11.50%'));

    // Cajas de ahorro con XSS
    appState.comparador.cajasAhorro = [
      {
        codigoEntidad: 11,
        entidad: 'Banco <b>Test</b>',
        procesoSimplificado: true,
        fechaInformacion: '2026-12-01'
      }
    ];
    tabComparador.renderCajasAhorro('');
    const cajasHtml = domEnv.elements.get('cajasAhorroTableBody').innerHTML;
    assert.ok(!cajasHtml.includes('<b>'), 'Debe escapar HTML en cajas de ahorro');
    assert.ok(cajasHtml.includes('Alta digital'));
  });

  it('6. tabDolares (limit >= 10 en BCRA Cambiarias) y tabIndec (métricas lazy comercio/canastas preservando mocks base)', async () => {
    domEnv = setupMockDocument([
      'btnLoadBcraDivisas', 'bcraDivisaSelect', 'bcraDivisaStatus', 'bcraDivisaPanelBody',
      'bcraDivisaTableBody', 'bcraDivisaLatestVal', 'bcraDivisaLatestDate',
      'loadingIndecOverlay', 'btnShowIpc', 'btnShowEmae', 'btnShowSalarios', 'btnShowComercio', 'btnShowCanastas'
    ]);
    const api = await import(`file://${path.join(MODULES_DIR, 'api.js').replace(/\\/g, '/')}`);
    const { appState, clientCache } = await import(`file://${path.join(MODULES_DIR, 'state.js').replace(/\\/g, '/')}`);
    const { tabDolares } = await import(`file://${path.join(MODULES_DIR, 'tabDolares.js').replace(/\\/g, '/')}`);
    const { tabIndec } = await import(`file://${path.join(MODULES_DIR, 'tabIndec.js').replace(/\\/g, '/')}`);
    clientCache.clear();

    const fetchedUrls = [];
    globalThis.fetch = async (url) => {
      const u = String(url);
      fetchedUrls.push(u);
      if (u.includes('/api/bcra-cambiarias/Maestros/Divisas')) {
        return { ok: true, status: 200, json: async () => ({ status: 200, results: [{ codigo: 'EUR', denominacion: 'Euro' }] }) };
      }
      if (u.includes('/api/bcra-cambiarias/Cotizaciones/EUR')) {
        return { ok: true, status: 200, json: async () => ({ status: 200, results: [{ fecha: '2026-12-22', detalle: [{ codigoMoneda: 'EUR', tipoCotizacion: 1750, tipoPase: 1.05 }] }] }) };
      }
      if (u.includes('/api/indec/series')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            data: [['2026-10-01', 7200, 5800, 1400, 271571]],
            meta: [
              { field: { id: 'indice_tiempo' } },
              { field: { id: '77.3_IET_0_A_25' } },
              { field: { id: '78.3_IIT_0_A_25' } },
              { field: { id: '79.3_ISCT_0_A_27' } },
              { field: { id: '57.1_SMVMM_0_M_34' } }
            ]
          })
        };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    };

    // Validar clamp limit >= 10 en fetchBcraDivisaHistorico aunque se pase limit < 10
    await api.fetchBcraDivisaHistorico('EUR', 3);
    assert.ok(fetchedUrls.some((u) => u.includes('/api/bcra-cambiarias/Cotizaciones/EUR?limit=10')), 'limit < 10 debe clampearse a 10');

    // Validar carga bajo demanda de divisas en tabDolares
    await tabDolares.loadBcraDivisasCatalog();
    assert.equal(appState.dolares.selectedDivisa, 'EUR');
    assert.ok(appState.dolares.divisaHistorico.length > 0);

    // Validar carga lazy de nuevas métricas INDEC sin alterar parsedData base
    appState.indec.parsedData = [{ date: '2026-10-01', '145.3_INGNACUAL_DICI_M_38': 2.5 }];
    tabIndec.switchMetric('comercio');
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(fetchedUrls.some((u) => u.includes('77.3_IET_0_A_25')));
    assert.equal(appState.indec.parsedData.length, 1, 'Las series base de 5 columnas no deben alterarse');
  });

  it('7. app.js mantiene exports ESM obligatorios y api.js expone fetchers de nuevas APIs', () => {
    const appCode = fs.readFileSync(path.join(PUBLIC_DIR, 'app.js'), 'utf8');
    assert.ok(appCode.includes('export { clientCache }'), 'app.js debe exportar clientCache');
    assert.ok(appCode.includes('export { debounce }'), 'app.js debe exportar debounce');

    const apiCode = fs.readFileSync(path.join(MODULES_DIR, 'api.js'), 'utf8');
    assert.ok(apiCode.includes('/api/metodologia/'), 'api.js debe consultar /api/metodologia/:id bajo demanda');
    assert.ok(apiCode.includes('/api/transparencia/tarjetas'), 'api.js debe consultar /api/transparencia/tarjetas');
    assert.ok(apiCode.includes('/api/transparencia/prendarios'), 'api.js debe consultar /api/transparencia/prendarios');
    assert.ok(apiCode.includes('/api/transparencia/cajas-ahorro'), 'api.js debe consultar /api/transparencia/cajas-ahorro');
  });
});
