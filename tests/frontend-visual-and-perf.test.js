/**
 * tests/frontend-visual-and-perf.test.js
 * Pruebas de aceptación black-box para Milestone M2:
 * - Deduplicación single-flight de GET en public/js/modules/api.js
 * - Lazy-loading por subvista e hidratación limpia en public/js/modules/tabComparador.js
 * - Selector de moneda aislado y gráfico #billeterasChart en public/js/modules/tabCripto.js
 * - variacionPorcentual y rango Todo (?limit=all) en public/js/modules/tabByma.js
 * - Regeneración de gradientes dependientes del tema en charts.js + tabBcra.js
 * - Guardarraíles HTML/CSS/A11y en public/index.html y public/style.css
 */

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  fetchBymaIndicadores,
  fetchBymaPanel,
  fetchWithTimeout
} from '../public/js/modules/api.js';
import { appState, clientCache } from '../public/js/modules/state.js';
import { registerChart, unregisterChart, updateChartThemeAll } from '../public/js/modules/charts.js';
import { tabBcra } from '../public/js/modules/tabBcra.js';
import { tabByma } from '../public/js/modules/tabByma.js';
import { tabCripto } from '../public/js/modules/tabCripto.js';
import { tabComparador } from '../public/js/modules/tabComparador.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const HTML_PATH = path.join(ROOT_DIR, 'public/index.html');
const CSS_PATH = path.join(ROOT_DIR, 'public/style.css');

function createMockElement(id = '', tagName = 'DIV') {
  const listeners = {};
  const classSet = new Set();
  const attrs = {};
  const children = [];
  let _innerHTML = '';

  const el = {
    id,
    tagName,
    value: '',
    textContent: '',
    title: '',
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
    dispatchEvent(evtObj) {
      const list = listeners[evtObj?.type] || [];
      for (const fn of list) fn(evtObj);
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
    getContext() {
      return {
        createLinearGradient() {
          const stops = [];
          return {
            _stops: stops,
            addColorStop(offset, color) { stops.push([offset, color]); }
          };
        },
        save() {},
        restore() {},
        beginPath() {},
        moveTo() {},
        lineTo() {},
        stroke() {},
        fillRect() {},
        fillText() {},
        measureText() { return { width: 40 }; }
      };
    },
    focus() {},
    set innerHTML(val) {
      _innerHTML = String(val || '');
      if (_innerHTML === '') children.length = 0;
    },
    get innerHTML() { return _innerHTML; }
  };
  return el;
}

function setupMockDom(initialIds = []) {
  const elements = new Map();
  for (const id of initialIds) {
    elements.set(id, createMockElement(id));
  }
  const prevDoc = globalThis.document;
  const prevChart = globalThis.Chart;
  const prevRaf = globalThis.requestAnimationFrame;

  const createdCharts = [];
  class MockChart {
    constructor(ctx, config) {
      this.ctx = ctx;
      this.config = config;
      this.data = config.data || { labels: [], datasets: [] };
      this.options = config.options || {};
      this.canvas = ctx?.canvas || createMockElement('mockCanvas', 'CANVAS');
      this.isDestroyed = false;
      this.updateCalls = 0;
      createdCharts.push(this);
    }
    update() { this.updateCalls++; }
    resize() {}
    destroy() { this.isDestroyed = true; }
    getDatasetMeta() { return { visible: true, data: [] }; }
  }
  MockChart.defaults = { font: {}, plugins: { tooltip: {} } };
  MockChart.register = () => {};

  globalThis.Chart = MockChart;
  globalThis.requestAnimationFrame = (cb) => { if (typeof cb === 'function') cb(); };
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
    createdCharts,
    restore() {
      for (const ch of createdCharts) unregisterChart(ch);
      if (prevDoc === undefined) delete globalThis.document;
      else globalThis.document = prevDoc;
      if (prevChart === undefined) delete globalThis.Chart;
      else globalThis.Chart = prevChart;
      if (prevRaf === undefined) delete globalThis.requestAnimationFrame;
      else globalThis.requestAnimationFrame = prevRaf;
    }
  };
}

function makeJsonResponse(payload, status = 200) {
  const mk = () => ({
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : 'Error',
    clone() { return mk(); },
    async json() { return structuredClone(payload); }
  });
  return mk();
}

describe('Milestone M2: Mejoras Visuales, Gráficos Chart.js y Optimización Frontend', () => {
  let domEnv = null;
  let origFetch;

  beforeEach(() => {
    domEnv = null;
    origFetch = globalThis.fetch;
    clientCache.clear();
  });

  afterEach(() => {
    if (domEnv) domEnv.restore();
    domEnv = null;
    globalThis.fetch = origFetch;
    clientCache.clear();
  });

  // ==========================================================================
  // 1. api.js: Single-flight GET deduplication
  // ==========================================================================
  describe('1. api.js: Deduplicación single-flight de peticiones GET concurrentes', () => {
    it('1.1. Coalesce llamadas GET concurrentes idénticas en 1 único fetch y separa URLs distintas o secuenciales', async () => {
      const calls = [];
      globalThis.fetch = async (url) => {
        calls.push(String(url));
        await new Promise((r) => setTimeout(r, 25));
        return makeJsonResponse({ ok: true, url: String(url), riesgoPais: { valor: 800 } });
      };

      // 3 llamadas concurrentes al mismo endpoint -> 1 fetch
      const [r1, r2, r3] = await Promise.all([
        fetchBymaIndicadores(),
        fetchBymaIndicadores(),
        fetchBymaIndicadores()
      ]);
      assert.equal(calls.length, 1, '3 llamadas concurrentes a la misma URL deben disparar 1 solo fetch');
      assert.equal(r1.riesgoPais.valor, 800);
      assert.equal(r2.riesgoPais.valor, 800);
      assert.equal(r3.riesgoPais.valor, 800);

      // URL distinta (con ?nocache=true o diferente ruta) dispara fetch separado
      await Promise.all([
        fetchBymaPanel(),
        fetchWithTimeout('/api/finanzas/riesgo-pais/historico?limit=365')
      ]);
      assert.equal(calls.length, 3, 'URLs distintas deben ejecutarse por separado');

      // Llamada secuencial posterior a la finalización de la primera debe disparar nuevo fetch
      await fetchBymaIndicadores();
      assert.equal(calls.length, 4, 'Una llamada secuencial luego de completar la anterior debe disparar nuevo fetch');

      // Llamada POST no debe coalescerse con GET
      await Promise.all([
        fetchWithTimeout('/api/test-post', { method: 'POST', body: '{}' }),
        fetchWithTimeout('/api/test-post', { method: 'POST', body: '{}' })
      ]);
      assert.equal(calls.length, 6, 'Peticiones POST no deben deduplicarse');
    });
  });

  // ==========================================================================
  // 2. tabComparador.js: Lazy-loading por subvista e hidratación
  // ==========================================================================
  describe('2. tabComparador.js: Carga perezosa por subvista e hidratación de transiciones', () => {
    let origComparadorState;

    beforeEach(() => {
      origComparadorState = {
        initialized: tabComparador.initialized,
        _initPromise: tabComparador._initPromise,
        _listenersBound: tabComparador._listenersBound,
        activeTab: tabComparador.activeTab,
        appTab: appState.comparador.activeTab,
        plazosFijos: appState.comparador.plazosFijos,
        comisiones: appState.comparador.comisiones,
        prestamos: appState.comparador.prestamos,
        hipotecarios: appState.comparador.hipotecarios,
        cauciones: appState.comparador.cauciones
      };
      tabComparador.initialized = false;
      tabComparador._initPromise = null;
      tabComparador._listenersBound = false;
      tabComparador.activeTab = 'plazosFijos';
      appState.comparador.activeTab = 'plazosFijos';
      appState.comparador.plazosFijos = [];
      appState.comparador.comisiones = [];
      appState.comparador.prestamos = [];
      appState.comparador.hipotecarios = [];
      appState.comparador.cauciones = null;
    });

    afterEach(() => {
      tabComparador.initialized = origComparadorState.initialized;
      tabComparador._initPromise = origComparadorState._initPromise;
      tabComparador._listenersBound = origComparadorState._listenersBound;
      tabComparador.activeTab = origComparadorState.activeTab;
      appState.comparador.activeTab = origComparadorState.appTab;
      appState.comparador.plazosFijos = origComparadorState.plazosFijos;
      appState.comparador.comisiones = origComparadorState.comisiones;
      appState.comparador.prestamos = origComparadorState.prestamos;
      appState.comparador.hipotecarios = origComparadorState.hipotecarios;
      appState.comparador.cauciones = origComparadorState.cauciones;
    });

    it('2.1. Entrar por #hipotecarios NO descarga Comisiones ni Préstamos Personales; al cambiar a #comparador hidrata plazosFijos y usa caché por subvista', async () => {
      domEnv = setupMockDom([
        'subviewPlazosFijos', 'subviewComisiones', 'subviewCajasAhorro', 'subviewTarjetas',
        'subviewPrestamos', 'subviewPrendarios', 'subviewCuentasRemuneradas', 'subviewHipotecarios', 'subviewCauciones',
        'btnShowPlazosFijos', 'btnShowComisiones', 'btnShowCajasAhorro', 'btnShowTarjetas',
        'btnShowPrestamos', 'btnShowPrendarios', 'btnShowCuentasRemuneradas', 'btnShowHipotecarios', 'btnShowCauciones',
        'plazosFijosTableBody', 'comisionesTableBody', 'prestamosTableBody', 'hipotecariosTableBody', 'caucionesTableBody',
        'hipoValorUvaLabel', 'hipoChart', 'hipotecariosChart', 'caucionesChart', 'pfHistoricoChart'
      ]);

      const fetchedUrls = [];
      globalThis.fetch = async (url) => {
        const u = String(url);
        fetchedUrls.push(u);
        if (u.includes('/api/transparencia/hipotecarios')) {
          return makeJsonResponse({
            status: 200,
            valorUva: 1850,
            uvaSource: 'criptoya',
            results: [{ id: 'bna', entidad: 'Banco Nación', linea: '+Hogares', tnaClientes: 4.5, tnaNoClientes: 8.0, plazoMaxAnos: 30, ltvMax: 75 }]
          });
        }
        if (u.includes('/api/finanzas/plazos-fijos/panel')) {
          return makeJsonResponse({
            status: 200,
            tradicionales: [{ entidad: 'Banco Nación', tna: 30, tnaClientes: 30, tnaNoClientes: 30 }],
            precancelablesUva: [],
            referencias: { depositos30d: 30, badlar: 32, tamar: 34 }
          });
        }
        if (u.includes('/api/finanzas/plazos-fijos/historico')) {
          return makeJsonResponse({ status: 200, tasas: [], inflacion: [] });
        }
        if (u.includes('/api/mercado/cotizaciones-live')) {
          return makeJsonResponse({ mep: { precio: 1200 }, oficial: { precio: 1050 } });
        }
        if (u.includes('PaquetesProductos')) {
          return makeJsonResponse({ status: 200, results: [{ entidad: 'BNA', paquete: 'Básico', comisionMantenimiento: 0 }] });
        }
        if (u.includes('Prestamos/Personales')) {
          return makeJsonResponse({ status: 200, results: [{ entidad: 'BNA', producto: 'Libre', tna: 65, cft: 85 }] });
        }
        if (u.includes('/api/finanzas/cauciones')) {
          return makeJsonResponse({
            status: 200,
            ars: [{ plazo: 1, tasaActual: 26, tasaMinDia: 25.5, tasaMaxDia: 26.5, montoContado: 1000000 }],
            usd: [{ plazo: 5, tasaActual: 1.0, tasaMinDia: 0.9, tasaMaxDia: 1.1, montoContado: 50000 }],
            resumen: { plazosArs: 1, plazosUsd: 1, tasaCortaArs: 26, mejorTasaArs: 26, volumenTotalArs: 1000000, tasaCortaUsd: 1, mejorTasaUsd: 1 }
          });
        }
        return makeJsonResponse({ status: 200, results: [] });
      };

      // 1. Entrada inicial por #hipotecarios
      await tabComparador.init('hipotecarios');
      assert.equal(tabComparador.initialized, true);
      assert.ok(fetchedUrls.some(u => u.includes('/api/transparencia/hipotecarios')), 'Debe cargar hipotecarios');
      assert.ok(!fetchedUrls.some(u => u.includes('PaquetesProductos')), 'NO debe descargar PaquetesProductos al entrar a #hipotecarios');
      assert.ok(!fetchedUrls.some(u => u.includes('Prestamos/Personales')), 'NO debe descargar Prestamos/Personales al entrar a #hipotecarios');
      assert.ok(clientCache.has('transparencia_hipotecarios'), 'Debe cachear hipotecarios bajo clave propia transparencia_hipotecarios');
      assert.equal(clientCache.has('transparencia_comparador'), false, 'No debe usar clave monolítica compartida transparencia_comparador');

      // 2. Transición #hipotecarios -> #comparador (init('plazosFijos') estando initialized === true)
      await tabComparador.init('plazosFijos');
      assert.ok(fetchedUrls.some(u => u.includes('/api/finanzas/plazos-fijos/panel')), 'Debe hidratar plazosFijos al cambiar desde #hipotecarios');
      assert.ok(appState.comparador.plazosFijos.length > 0, 'appState.comparador.plazosFijos debe hidratarse');
      assert.ok(clientCache.has('transparencia_plazos_fijos'), 'Debe cachear bajo clave propia transparencia_plazos_fijos');

      // 3. Lazy-loading de subvistas comisiones, prestamos y cauciones
      await tabComparador.switchSubTab('comisiones');
      assert.ok(fetchedUrls.some(u => u.includes('PaquetesProductos')), 'switchSubTab("comisiones") debe cargar PaquetesProductos');
      assert.ok(clientCache.has('transparencia_comisiones'));

      await tabComparador.switchSubTab('prestamos');
      assert.ok(fetchedUrls.some(u => u.includes('Prestamos/Personales')), 'switchSubTab("prestamos") debe cargar Prestamos/Personales');
      assert.ok(clientCache.has('transparencia_prestamos'));

      await tabComparador.switchSubTab('cauciones');
      assert.ok(fetchedUrls.some(u => u.includes('/api/finanzas/cauciones')), 'switchSubTab("cauciones") debe cargar /api/finanzas/cauciones');
      assert.ok(clientCache.has('finanzas_cauciones'));

      // 4. Segunda visita a comisiones debe usar caché sin re-fetch
      const countBeforeCacheHit = fetchedUrls.filter(u => u.includes('PaquetesProductos')).length;
      await tabComparador.switchSubTab('comisiones');
      const countAfterCacheHit = fetchedUrls.filter(u => u.includes('PaquetesProductos')).length;
      assert.equal(countAfterCacheHit, countBeforeCacheHit, 'Segunda visita a comisiones debe salir de clientCache');

      // 5. Seam tabComparador.fetchData sigue operativo
      assert.equal(typeof tabComparador.fetchData, 'function');
      await tabComparador.fetchData({ forceRefresh: false });
    });
  });

  // ==========================================================================
  // 3. tabCripto.js: Selector de moneda aislado y gráfico #billeterasChart
  // ==========================================================================
  describe('3. tabCripto.js: Aislamiento por moneda (ARS/USDT/USD) y gráfico #billeterasChart', () => {
    it('3.1. Cachea y almacena por moneda sin sobrescribir otras monedas y renderiza #billeterasChart', async () => {
      domEnv = setupMockDom([
        'cuentasRemuneradasTableBody',
        'billeterasChart',
        'billeterasMonedaFilters',
        'btnDownloadBilleterasChart'
      ]);

      const fetchedUrls = [];
      globalThis.fetch = async (url) => {
        const u = String(url);
        fetchedUrls.push(u);
        const monedaParam = new URL(u, 'http://localhost').searchParams.get('moneda');
        if (monedaParam === 'USD') {
          return makeJsonResponse({
            status: 200,
            moneda: 'USD',
            results: [{ entidad: 'fiwind', nombre: 'Fiwind', moneda: 'USD', apy: 4.5, rendimientoMensual: 0.38, topeBonificado: 5000 }]
          });
        }
        if (monedaParam === 'USDT') {
          return makeJsonResponse({
            status: 200,
            moneda: 'USDT',
            results: [{ entidad: 'belo', nombre: 'Belo', moneda: 'USDT', apy: 7.0, rendimientoMensual: 0.58, topeBonificado: null }]
          });
        }
        return makeJsonResponse({
          status: 200,
          moneda: 'ARS',
          results: [{ entidad: 'mercadopago', nombre: 'Mercado Pago', moneda: 'ARS', apy: 36.0, rendimientoMensual: 3.0, topeBonificado: null }]
        });
      };

      appState.comparador.cuentasRemuneradas = [];
      appState.comparador.cuentasRemuneradasByMoneda = {};
      appState.comparador.cuentasRemuneradasMoneda = 'ARS';

      await tabCripto.loadRendimientos('', 'ARS');
      await tabCripto.loadRendimientos('', 'USDT');
      await tabCripto.loadRendimientos('', 'USD');

      assert.ok(fetchedUrls.some(u => u.includes('moneda=ARS')));
      assert.ok(fetchedUrls.some(u => u.includes('moneda=USDT')));
      assert.ok(fetchedUrls.some(u => u.includes('moneda=USD')));

      assert.equal(clientCache.get('finanzas_rendimientos_ARS')?.[0]?.entidad, 'mercadopago');
      assert.equal(clientCache.get('finanzas_rendimientos_USDT')?.[0]?.entidad, 'belo');
      assert.equal(clientCache.get('finanzas_rendimientos_USD')?.[0]?.entidad, 'fiwind');

      // Re-consultar ARS debe reutilizar caché aislada sin mezclar ni re-fetch
      const urlCountBefore = fetchedUrls.length;
      await tabCripto.loadRendimientos('', 'ARS');
      assert.equal(fetchedUrls.length, urlCountBefore, 'Volver a ARS debe usar caché aislada finanzas_rendimientos_ARS');
      assert.equal(appState.comparador.cuentasRemuneradas?.[0]?.entidad, 'mercadopago');

      // Debe haberse creado instancia Chart.js para #billeterasChart
      assert.ok(domEnv.createdCharts.length >= 1, 'Debe renderizar el gráfico #billeterasChart con Chart.js');
    });
  });

  // ==========================================================================
  // 4. tabByma.js: variacionPorcentual y rango Todo (?limit=all)
  // ==========================================================================
  describe('4. tabByma.js: KPI Riesgo País con variacionPorcentual y gráfico histórico ?limit=all', () => {
    let origBymaInit;

    beforeEach(() => {
      origBymaInit = {
        initialized: tabByma.initialized,
        _initPromise: tabByma._initPromise,
        _listenersBound: tabByma._listenersBound
      };
      tabByma.initialized = false;
      tabByma._initPromise = null;
      tabByma._listenersBound = false;
    });

    afterEach(() => {
      tabByma.stopAutoRefresh();
      tabByma.initialized = origBymaInit.initialized;
      tabByma._initPromise = origBymaInit._initPromise;
      tabByma._listenersBound = origBymaInit._listenersBound;
    });

    it('4.1. Muestra variacionPorcentual en #bymaRiesgoPaisSubtext y solicita ?limit=all al elegir rango Todo', async () => {
      domEnv = setupMockDom([
        'bymaRiesgoPaisValue', 'bymaRiesgoPaisSubtext',
        'bymaMepAl30Value', 'bymaMepGd30Value', 'bymaSpreadSubtext',
        'bymaRiesgoPaisChart', 'bymaRiesgoPaisRanges',
        'bymaTableBody', 'bymaBonoChart', 'bymaSearchInput', 'clearBymaSearchBtn',
        'bymaCategoryFilters', 'bymaPaginationBar', 'bymaPageInfo', 'btnBymaPrevPage', 'btnBymaNextPage',
        'bymaChartRanges', 'btnDownloadBymaChart', 'btnDownloadRiesgoChart'
      ]);

      // Preparar botones simulados dentro de #bymaRiesgoPaisRanges para probar click en "Todo" (data-range="all" / data-days="all")
      const rangeContainer = domEnv.elements.get('bymaRiesgoPaisRanges');
      const btnAll = createMockElement('', 'BUTTON');
      btnAll.setAttribute('data-range', 'all');
      btnAll.setAttribute('data-days', 'all');
      rangeContainer.querySelectorAll = () => [btnAll];

      const fetchedUrls = [];
      globalThis.fetch = async (url) => {
        const u = String(url);
        fetchedUrls.push(u);
        if (u.includes('/api/byma/indicadores')) {
          return makeJsonResponse({
            riesgoPais: {
              valor: 801,
              fecha: '2026-12-30',
              variacionPorcentual: -0.25,
              fechaActualizacion: '2026-12-30T14:30:00Z'
            },
            mepAl30: 1185.5,
            mepGd30: 1190.2,
            spreadCanje: 0.40
          });
        }
        if (u.includes('/api/finanzas/riesgo-pais/historico')) {
          const isAll = u.includes('limit=all');
          return makeJsonResponse({
            status: 200,
            count: isAll ? 3 : 2,
            results: isAll
              ? [
                  { fecha: '2024-01-02', valor: 1900 },
                  { fecha: '2025-12-30', valor: 950 },
                  { fecha: '2026-12-30', valor: 801 }
                ]
              : [
                  { fecha: '2025-12-30', valor: 950 },
                  { fecha: '2026-12-30', valor: 801 }
                ],
            latest: { fecha: '2026-12-30', valor: 801 }
          });
        }
        if (u.includes('/api/byma/panel/public-bonds')) {
          return makeJsonResponse({ status: 200, data: [], marketOpen: true, isFallback: false });
        }
        return makeJsonResponse({ status: 200, s: 'no_data', data: [] });
      };

      await tabByma.init();

      const rpValue = domEnv.elements.get('bymaRiesgoPaisValue').textContent;
      const rpSub = domEnv.elements.get('bymaRiesgoPaisSubtext').textContent;
      assert.ok(rpValue.includes('801'), `Debe mostrar valor 801 pts (recibido: ${rpValue})`);
      assert.ok(rpSub.includes('-0,25%') || rpSub.includes('-0.25%'), `Debe incluir variacionPorcentual en #bymaRiesgoPaisSubtext (recibido: ${rpSub})`);

      // Simular click en botón "Todo" dentro de #bymaRiesgoPaisRanges
      rangeContainer.dispatchEvent({
        type: 'click',
        target: { closest: () => btnAll }
      });
      await new Promise((r) => setTimeout(r, 30));

      assert.ok(
        fetchedUrls.some(u => u.includes('/api/finanzas/riesgo-pais/historico') && u.includes('limit=all')),
        'Al seleccionar rango Todo debe solicitar /api/finanzas/riesgo-pais/historico?limit=all'
      );
    });
  });

  // ==========================================================================
  // 5. charts.js & tabBcra.js: _themeGradientFactory en cambio de tema
  // ==========================================================================
  describe('5. charts.js & tabBcra.js: Regeneración de gradientes al cambiar de tema', () => {
    it('5.1. tabBcra adjunta _themeGradientFactory y updateChartThemeAll(isDark) regenera backgroundColor', () => {
      domEnv = setupMockDom(['monetaryChart']);
      const canvas = domEnv.elements.get('monetaryChart');
      const ctx = canvas.getContext('2d');
      ctx.canvas = canvas;

      appState.bcra.chart = null;
      appState.bcra.chartType = 'line';
      appState.bcra.selectedVariable = { idVariable: 1, descripcion: 'Reservas Internacionales' };
      appState.bcra.filteredData = [
        { date: '2026-12-01', value: 30000 },
        { date: '2026-12-15', value: 31000 },
        { date: '2026-12-30', value: 32000 }
      ];

      tabBcra.renderChart();
      const chart = appState.bcra.chart;
      assert.ok(chart, 'tabBcra.renderChart() debe crear instancia de Chart');
      const ds = chart.data.datasets[0];
      assert.equal(typeof ds._themeGradientFactory, 'function', 'Dataset debe definir _themeGradientFactory');

      const initialBg = ds.backgroundColor;
      updateChartThemeAll(false);
      const lightBg = ds.backgroundColor;
      assert.notEqual(lightBg, initialBg, 'updateChartThemeAll(false) debe regenerar backgroundColor usando _themeGradientFactory');
      assert.ok(Array.isArray(lightBg._stops), 'El nuevo backgroundColor debe ser un CanvasGradient');

      updateChartThemeAll(true);
      const darkBg = ds.backgroundColor;
      assert.notEqual(darkBg, lightBg, 'updateChartThemeAll(true) debe regenerar el gradiente oscuro');
      assert.notDeepEqual(darkBg._stops, lightBg._stops, 'Los stops del gradiente claro y oscuro deben diferir');
    });
  });

  // ==========================================================================
  // 6. public/index.html & public/style.css: Contratos DOM, A11y y CSS
  // ==========================================================================
  describe('6. Integridad HTML, Accesibilidad (es) y Guardarraíles CSS Responsivos', () => {
    const html = fs.readFileSync(HTML_PATH, 'utf8');
    const css = fs.readFileSync(CSS_PATH, 'utf8');

    it('6.1. index.html carga CSS externo de forma no bloqueante, conserva preconnect cdnjs y 7 .nav-tab-btn', () => {
      assert.ok(html.includes('rel="preconnect"') && html.includes('cdnjs.cloudflare.com'), 'Debe preservar preconnect a cdnjs.cloudflare.com');
      const nonBlockingFonts = /fonts\.googleapis\.com[^>]*media=["']print["'][^>]*onload=/i.test(html) ||
        /media=["']print["'][^>]*onload=[^>]*fonts\.googleapis\.com/i.test(html);
      const nonBlockingFa = /font-awesome[^>]*media=["']print["'][^>]*onload=/i.test(html) ||
        /media=["']print["'][^>]*onload=[^>]*font-awesome/i.test(html);
      assert.ok(nonBlockingFonts, 'Google Fonts debe cargarse de forma no bloqueante (media="print" onload=...)');
      assert.ok(nonBlockingFa, 'FontAwesome CSS debe cargarse de forma no bloqueante (media="print" onload=...)');

      const navMatches = html.match(/class=["'][^"']*nav-tab-btn[^"']*["']/g) || [];
      assert.equal(navMatches.length, 7, 'Sidebar debe mantener exactamente 7 .nav-tab-btn');
    });

    it('6.2. Nuevos canvas (#bymaRiesgoPaisChart, #billeterasChart, #hipotecariosChart, #caucionesChart), #subviewCauciones y botones accesibles existen en index.html', () => {
      for (const id of [
        'bymaRiesgoPaisChart',
        'billeterasChart',
        'hipotecariosChart',
        'caucionesChart',
        'subviewCauciones',
        'btnShowCauciones',
        'btnDownloadBymaChart',
        'btnDownloadRiesgoChart'
      ]) {
        assert.ok(html.includes(`id="${id}"`), `index.html debe contener #${id}`);
      }

      // Verificar que todo <button> nuevo o de solo icono tenga type="button" y aria-label o texto accesible en español
      const buttonTags = [...html.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/gi)];
      for (const [, attrs, inner] of buttonTags) {
        const idMatch = attrs.match(/id=["']([^"']+)["']/i);
        const btnId = idMatch ? idMatch[1] : '';
        const textOnly = inner.replace(/<[^>]+>/g, '').trim();
        const hasAria = /aria-label=["'][^"']+["']/i.test(attrs);
        const hasType = /type=["'](button|submit|reset)["']/i.test(attrs);

        if (!textOnly) {
          assert.ok(hasAria, `Botón de solo icono (#${btnId || 'sin-id'}) debe tener aria-label en español`);
        }
        if (['btnDownloadBymaChart', 'btnDownloadRiesgoChart', 'btnShowCauciones', 'btnDownloadBilleterasChart', 'btnDownloadCaucionesChart', 'btnDownloadHipotecariosChart'].includes(btnId)) {
          assert.ok(hasType, `Botón nuevo #${btnId} debe declarar type="button"`);
          assert.ok(hasAria, `Botón nuevo #${btnId} debe declarar aria-label en español`);
        }
      }
    });

    it('6.3. style.css aplica min-width: 0 en .main-content, flex-wrap: wrap en .date-picker-group/.card-actions y cero variables huérfanas', () => {
      assert.match(css, /\.main-content\s*\{[^}]*min-width:\s*0\s*;/s, '.main-content debe definir min-width: 0');
      assert.match(css, /\.date-picker-group[^}]*flex-wrap:\s*wrap/s, '.date-picker-group debe incluir flex-wrap: wrap');
      assert.match(css, /\.card-actions[^}]*flex-wrap:\s*wrap/s, '.card-actions debe incluir flex-wrap: wrap');

      // Cero rgba(var(--...)) sin -rgb
      const invalidRgba = [...css.matchAll(/rgba\(\s*var\(--(?!.*-rgb)[a-zA-Z0-9_-]+\)\s*,/g)];
      assert.equal(invalidRgba.length, 0, 'No deben existir llamadas inválidas rgba(var(--...), ...)');

      // Cero variables CSS huérfanas
      const declared = new Set([...css.matchAll(/--([a-zA-Z0-9_-]+)\s*:/g)].map(m => m[1]));
      const used = [...css.matchAll(/var\(\s*--([a-zA-Z0-9_-]+)\s*[,)]/g)].map(m => m[1]);
      const orphans = [...new Set(used.filter(u => !declared.has(u)))];
      assert.deepEqual(orphans, [], `Variables CSS huérfanas detectadas: ${orphans.join(', ')}`);
    });
  });
});
