import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  escapeHtml,
  sanitizeUrl,
  shiftIsoDateDays,
  getTodayIsoLocal,
  formatValue
} from '../public/js/modules/utils.js';
import { lineShadowPlugin, LARGE_DATASET_THRESHOLD } from '../public/js/modules/charts.js';
import { appState, clientCache } from '../public/js/modules/state.js';
import { tabByma } from '../public/js/modules/tabByma.js';
import { tabIndec } from '../public/js/modules/tabIndec.js';
import { tabDolares, parseMarketPrice } from '../public/js/modules/tabDolares.js';
import { calcCuotaUvas, tabComparador } from '../public/js/modules/tabComparador.js';
import { tabCripto } from '../public/js/modules/tabCripto.js';
import { tabConsultas } from '../public/js/modules/tabConsultas.js';
import { showToast } from '../public/js/modules/ui.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

describe('M2 Frontend Fixes: Seguridad, Rendimiento, Datos y Contratos UI', () => {
  describe('1. Utils: escapeHtml, sanitizeUrl y fechas UTC-safe', () => {
    it('escapeHtml neutraliza payloads XSS comunes', () => {
      assert.equal(escapeHtml('<script>alert("xss")</script>'), '&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;');
      assert.equal(escapeHtml("O'Reilly & Co"), 'O&#39;Reilly &amp; Co');
      assert.equal(escapeHtml(null), '');
      assert.equal(escapeHtml(undefined), '');
    });

    it('sanitizeUrl solo permite http/https y bloquea javascript:/data:', () => {
      assert.equal(sanitizeUrl('https://www.bna.com.ar'), 'https://www.bna.com.ar');
      assert.equal(sanitizeUrl('http://localhost:3000'), 'http://localhost:3000');
      assert.equal(sanitizeUrl('javascript:alert(1)'), '#');
      assert.equal(sanitizeUrl('data:text/html,<script>'), '#');
      assert.equal(sanitizeUrl(''), '#');
    });

    it('shiftIsoDateDays desplaza fechas en UTC sin corrimiento de huso horario', () => {
      assert.equal(shiftIsoDateDays('2026-03-01', -1), '2026-02-28');
      assert.equal(shiftIsoDateDays('2024-03-01', -1), '2024-02-29'); // año bisiesto
      assert.equal(shiftIsoDateDays('2026-11-18', -30), '2026-10-19');
    });

    it('getTodayIsoLocal retorna YYYY-MM-DD válido', () => {
      assert.match(getTodayIsoLocal(), /^\d{4}-\d{2}-\d{2}$/);
    });
  });

  describe('2. Charts: lineShadowPlugin adaptativo (> 400 puntos)', () => {
    it('aplica shadowBlur para series <= 400 puntos y lo omite para series > 400', () => {
      const makeCtx = () => ({
        saved: false,
        restored: false,
        shadowColor: '',
        shadowBlur: 0,
        shadowOffsetY: 0,
        save() { this.saved = true; },
        restore() { this.restored = true; }
      });

      const smallCtx = makeCtx();
      const smallChart = {
        config: { type: 'line' },
        ctx: smallCtx,
        data: { datasets: [{ borderColor: '#00f0ff', data: new Array(100).fill(1) }] }
      };
      lineShadowPlugin.beforeDatasetsDraw(smallChart);
      assert.equal(smallCtx.shadowBlur, 10);
      assert.equal(smallCtx.shadowColor, '#00f0ff');
      lineShadowPlugin.afterDatasetsDraw(smallChart);
      assert.equal(smallCtx.restored, true);

      const largeCtx = makeCtx();
      const largeChart = {
        config: { type: 'line' },
        ctx: largeCtx,
        data: { datasets: [{ borderColor: '#00f0ff', data: new Array(LARGE_DATASET_THRESHOLD + 50).fill(1) }] }
      };
      lineShadowPlugin.beforeDatasetsDraw(largeChart);
      assert.equal(largeCtx.shadowBlur, 0);
      assert.equal(largeCtx.saved, false);
      lineShadowPlugin.afterDatasetsDraw(largeChart);
      assert.equal(largeCtx.restored, false);
    });
  });

  describe('3. State & API: Limpieza CriptoYa, Timeouts e Inicialización', () => {
    it('appState omite cripto muerto e inicializa Maps históricos y valorUva/uvaSource', () => {
      assert.equal('cripto' in appState, false);
      assert.equal(typeof appState.comparador.valorUva, 'number');
      assert.ok('uvaSource' in appState.comparador);
      assert.ok(appState.dolares.historical.mepMap instanceof Map);
      assert.ok(appState.dolares.historical.oficialMap instanceof Map);
      assert.ok(appState.dolares.historical.blueMap instanceof Map);
    });

    it('api.js sincroniza timeouts sobre el peor caso del backend y elimina helpers muertos', () => {
      const apiCode = fs.readFileSync(path.join(ROOT_DIR, 'public/js/modules/api.js'), 'utf8');
      assert.ok(!apiCode.includes('fetchCriptoYaCripto'), 'fetchCriptoYaCripto debe haberse eliminado');
      assert.ok(!apiCode.includes('fetchCriptoYaBancos'), 'fetchCriptoYaBancos debe haberse eliminado');
      assert.ok(apiCode.includes('fetchUsdtArsFallback'), 'Debe exportar fetchUsdtArsFallback');
      assert.ok(apiCode.includes('timeout: 12000'), 'LIVE endpoints >= 12000ms');
      assert.ok(apiCode.includes('timeout: 13000'), 'BYMA/Hipotecarios >= 13000ms');
      assert.ok(apiCode.includes('timeout: 22000'), 'Transparencia/Metodologia/Cheques >= 22000ms');
      assert.ok(apiCode.includes('timeout: 32000'), 'BCRA Historical >= 32000ms');
    });
  });

  describe('4. tabDolares: parseMarketPrice (CCL_mark/CCL_close y mediana líquida)', () => {
    it('extrae CCL_mark y CCL_close y calcula mediana de tickers líquidos', () => {
      const payload = [
        { ticker: 'AL30', CCL_mark: 1480.5, CCL_close: 1479 },
        { ticker: 'GD30', CCL_mark: 1490.5, CCL_close: 1488 },
        { ticker: 'GGAL', CCL_mark: 1500.0, CCL_close: 1495 },
        { ticker: 'ILLIQUID_ODD', CCL_mark: 9999.0 }
      ];
      assert.equal(parseMarketPrice(payload), 1490.5);
    });

    it('cae a todos los precios positivos si no hay tickers líquidos y devuelve 0 si vacío', () => {
      assert.equal(parseMarketPrice([{ ticker: 'XYZ', MEP_close: 1410 }, { ticker: 'ABC', MEP_mark: 1430 }]), 1420);
      assert.equal(parseMarketPrice([]), 0);
      assert.equal(parseMarketPrice(null), 0);
    });
  });

  describe('5. tabCripto: Fallback cuando cripto.venta <= 0', () => {
    let origDoc;
    let origFetch;

    beforeEach(() => {
      origDoc = globalThis.document;
      origFetch = globalThis.fetch;
    });

    afterEach(() => {
      globalThis.document = origDoc;
      globalThis.fetch = origFetch;
    });

    it('usa /api/criptoya/cripto/usdt/ars o MEP derivado en vez de mostrar $0,00 / -100%', async () => {
      const els = {
        cardDolarCripto: { id: 'cardDolarCripto' },
        dolarCriptoValue: { textContent: '-' },
        brechaCriptoValue: { textContent: 'Brecha: -%' }
      };
      globalThis.document = {
        getElementById: (id) => els[id] || null,
        createDocumentFragment: () => ({ appendChild() {} }),
        createElement: () => ({ innerHTML: '' })
      };
      appState.dolares.live.oficial = 1000;
      appState.dolares.live.mep = 1400;

      // Simular respuesta de usdt/ars
      globalThis.fetch = async () => ({
        ok: true,
        json: async () => ({ arbitraje: { mejorVenta: { precioTotal: 1450 } } })
      });

      await tabCripto.updateDolarCriptoCard({
        cripto: { compra: 0, venta: 0, precio: 0 },
        brechas: { criptoVsOficial: -100 }
      });

      assert.equal(els.dolarCriptoValue.textContent, `$${formatValue(1450)}`);
      assert.equal(els.brechaCriptoValue.textContent, 'Brecha: 45.0%');
      assert.equal(appState.dolares.live.cripto, 1450);

      // Si también falla usdt/ars, deriva desde MEP * 1.02
      globalThis.fetch = async () => { throw new Error('Network error'); };
      await tabCripto.updateDolarCriptoCard({
        cripto: { compra: 0, venta: 0, precio: 0 },
        brechas: { criptoVsOficial: -100 }
      });

      assert.equal(els.dolarCriptoValue.textContent, `$${formatValue(1428)}`);
      assert.equal(els.brechaCriptoValue.textContent, 'Brecha est.: 42.8%');
    });
  });

  describe('6. tabByma: Cash Flow dinámico y regex /[DCXYZ]$/i', () => {
    it('excluye TX26 y LECAPs vencidas respecto a fecha actual y limpia sufijos sin literal |', () => {
      appState.byma.bonds = [
        { symbol: 'S31O4', maturityDate: '2024-10-31' },
        { symbol: 'S30J7', maturityDate: '2027-06-30' }
      ];

      // En 2026-11-18, TX26 (2026-11-09) y S31O4 (2024-10-31) están vencidos
      const tx26Flows = tabByma.calculateBonoCashFlow('TX26', '2026-11-18');
      assert.equal(tx26Flows.length, 0);

      const s31o4Flows = tabByma.calculateBonoCashFlow('S31O4', '2026-11-18');
      assert.equal(s31o4Flows.length, 0);

      const futureLecapFlows = tabByma.calculateBonoCashFlow('S30J7', '2026-11-18');
      assert.equal(futureLecapFlows.length, 1);

      // Sufijos D/C/X/Y/Z se limpian correctamente, mientras que | literal no rompe
      const al30dFlows = tabByma.calculateBonoCashFlow('AL30D 24HS', '2026-11-18');
      assert.ok(al30dFlows.length > 0);

      // Con fecha dinámica por defecto (new Date() >= 2026-11-19), TX26 y S31O4 también se excluyen
      assert.equal(tabByma.calculateBonoCashFlow('TX26').length, 0);
      assert.equal(tabByma.calculateBonoCashFlow('S31O4').length, 0);
    });
  });

  describe('7. tabComparador: calcCuotaUvas con tasa 0%, live UVA y fallback deduplicado', () => {
    let origDoc;
    beforeEach(() => { origDoc = globalThis.document; });
    afterEach(() => { globalThis.document = origDoc; });

    it('calcula principalUvas / meses cuando TNA es 0%', () => {
      assert.equal(calcCuotaUvas(24000, 0, 240), 100);
      assert.ok(calcCuotaUvas(24000, 5.5, 240) > 100);
      assert.equal(calcCuotaUvas(0, 5.5, 240), 0);
    });

    it('updateUvaLabel actualiza #hipoValorUvaLabel con valor live y fuente', () => {
      const labelEl = { textContent: '-', title: '' };
      globalThis.document = {
        getElementById: (id) => (id === 'hipoValorUvaLabel' ? labelEl : null)
      };
      appState.comparador.valorUva = 2345.67;
      appState.comparador.uvaSource = 'criptoya';
      tabComparador.updateUvaLabel();
      assert.equal(labelEl.textContent, `$${formatValue(2345.67)}`);
      assert.match(labelEl.title, /CriptoYa/);
    });

    it('getMockHipotecarios mantiene respaldo mínimo de 3 bancos sin anglicismo "score crediticio"', () => {
      const fallback = tabComparador.getMockHipotecarios();
      assert.equal(fallback.length, 3);
      assert.ok(!JSON.stringify(fallback).includes('score crediticio'));
    });

    it('init() es libre de condiciones de carrera ante transiciones rápidas comparador <-> hipotecarios', async () => {
      const makeView = (hidden = true) => ({
        classList: {
          hidden,
          add(c) { if (c === 'hidden') this.hidden = true; },
          remove(c) { if (c === 'hidden') this.hidden = false; },
          contains(c) { return c === 'hidden' ? this.hidden : false; }
        }
      });
      const makeBtn = (active = false) => ({
        classList: {
          active,
          add(c) { if (c === 'active') this.active = true; },
          remove(c) { if (c === 'active') this.active = false; },
          contains(c) { return c === 'active' ? this.active : false; }
        }
      });
      const els = {
        subviewPlazosFijos: makeView(false),
        subviewComisiones: makeView(true),
        subviewPrestamos: makeView(true),
        subviewCuentasRemuneradas: makeView(true),
        subviewHipotecarios: makeView(true),
        btnShowPlazosFijos: makeBtn(true),
        btnShowComisiones: makeBtn(false),
        btnShowPrestamos: makeBtn(false),
        btnShowCuentasRemuneradas: makeBtn(false),
        btnShowHipotecarios: makeBtn(false),
        plazosFijosTableBody: { innerHTML: '', appendChild() {} },
        hipotecariosTableBody: { innerHTML: '', appendChild() {} }
      };
      globalThis.document = {
        getElementById: (id) => els[id] || null,
        createDocumentFragment: () => ({ appendChild() {} }),
        createElement: () => ({ innerHTML: '' })
      };

      const origFetchData = tabComparador.fetchData;
      const origInit = tabComparador.initialized;
      const origPromise = tabComparador._initPromise;
      const origListeners = tabComparador._listenersBound;
      const origActive = tabComparador.activeTab;

      let resolveFetch;
      tabComparador.initialized = false;
      tabComparador._initPromise = null;
      tabComparador._listenersBound = true;
      tabComparador.activeTab = 'plazosFijos';
      appState.comparador.activeTab = 'plazosFijos';
      appState.comparador.plazosFijos = [{ entidad: 'BNA', tna: 37 }];
      appState.comparador.hipotecarios = tabComparador.getMockHipotecarios();
      tabComparador.fetchData = () => new Promise((r) => { resolveFetch = () => { tabComparador.render(); r(); }; });

      try {
        // 1. Inicia comparador (in-flight) y enseguida cambia a hipotecarios
        const p1 = tabComparador.init(null);
        const p2 = tabComparador.init('hipotecarios');
        assert.equal(tabComparador.activeTab, 'hipotecarios');
        assert.equal(els.subviewHipotecarios.classList.hidden, false, 'Subview hipotecarios debe mostrarse de inmediato');
        assert.equal(els.subviewPlazosFijos.classList.hidden, true);

        resolveFetch();
        await Promise.all([p1, p2]);
        assert.equal(tabComparador.activeTab, 'hipotecarios');
        assert.equal(els.subviewHipotecarios.classList.hidden, false);

        // 2. Ya inicializado: transición rápida hipotecarios -> comparador -> hipotecarios
        tabComparador.init('plazosFijos');
        tabComparador.init('hipotecarios');
        await Promise.resolve();
        assert.equal(tabComparador.activeTab, 'hipotecarios');
        assert.equal(els.subviewHipotecarios.classList.hidden, false);
        assert.equal(els.subviewPlazosFijos.classList.hidden, true);
      } finally {
        tabComparador.fetchData = origFetchData;
        tabComparador.initialized = origInit;
        tabComparador._initPromise = origPromise;
        tabComparador._listenersBound = origListeners;
        tabComparador.activeTab = origActive;
      }
    });
  });

  describe('8. ui.js: showToast("info") y cancelación de timers superpuestos', () => {
    let origDoc;
    let origSetTimeout;
    let origClearTimeout;
    beforeEach(() => {
      origDoc = globalThis.document;
      origSetTimeout = globalThis.setTimeout;
      origClearTimeout = globalThis.clearTimeout;
    });
    afterEach(() => {
      globalThis.document = origDoc;
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
    });

    it('estiliza tipo "info" con --theme-bcra y fa-circle-info y cancela timers superpuestos', () => {
      const classes = new Set(['hidden']);
      const iconClasses = new Set();
      const toast = {
        style: {},
        classList: {
          remove: (c) => classes.delete(c),
          add: (c) => classes.add(c)
        }
      };
      const toastMessage = { textContent: '' };
      const toastIcon = {
        className: '',
        style: {},
        classList: { add: (c) => iconClasses.add(c) }
      };
      globalThis.document = {
        getElementById: (id) => ({ toast, toastMessage, toastIcon }[id] || null)
      };

      const scheduled = [];
      const cleared = [];
      let nextId = 100;
      globalThis.setTimeout = (fn, ms) => {
        const id = ++nextId;
        scheduled.push({ id, fn, ms });
        return id;
      };
      globalThis.clearTimeout = (id) => {
        if (id !== null && id !== undefined) cleared.push(id);
      };

      showToast('Primer mensaje', 'success');
      const firstFadeId = scheduled[0].id;
      showToast('Mensaje informativo', 'info');

      assert.ok(cleared.includes(firstFadeId), 'Debe cancelar el timer del toast anterior');
      assert.equal(toastMessage.textContent, 'Mensaje informativo');
      assert.equal(toast.style.borderLeftColor, 'var(--theme-bcra)');
      assert.equal(toastIcon.style.color, 'var(--theme-bcra)');
      assert.ok(iconClasses.has('fa-circle-info'));
    });
  });

  describe('9. tabConsultas: colores adaptativos por tema y capturarConCanvasNativo', () => {
    let origDoc;
    let origUrl;
    beforeEach(() => {
      origDoc = globalThis.document;
      origUrl = globalThis.URL;
    });
    afterEach(() => {
      globalThis.document = origDoc;
      globalThis.URL = origUrl;
    });

    it('getColorForSituacion adapta colores en modo claro vs modo oscuro', () => {
      globalThis.document = { body: { classList: { contains: () => false } } };
      assert.equal(tabConsultas.getColorForSituacion(2), '#b45309');

      globalThis.document = { body: { classList: { contains: () => true } } };
      assert.equal(tabConsultas.getColorForSituacion(2), '#ffd60a');
    });

    it('capturarConCanvasNativo usa el color dinámico de la peor situación y cheques rechazados', () => {
      const fillTextCalls = [];
      const strokeStyles = [];
      const mockCtx = {
        fillStyle: '',
        strokeStyle: '',
        lineWidth: 1,
        font: '',
        textAlign: '',
        fillRect() {},
        roundRect() {},
        rect() {},
        fill() {},
        stroke() { strokeStyles.push(this.strokeStyle); },
        fillText(text) { fillTextCalls.push({ text: String(text), fillStyle: this.fillStyle }); }
      };
      const fakeCanvas = {
        width: 0,
        height: 0,
        getContext: () => mockCtx,
        toBlob: (cb) => cb(new Blob(['png'], { type: 'image/png' }))
      };
      const fakeLink = { setAttribute() {}, click() {} };
      const els = {
        deudorNombre: { textContent: 'DEUDOR TEST' },
        deudorCuit: { textContent: 'CUIT: 20-30123456-7' },
        deudorBadgeText: { textContent: 'SITUACION 4 - RIESGO ALTO' },
        deudorPeorSituacion: { textContent: '4' },
        deudorTotalDeuda: { textContent: '$500.000' },
        deudorCantEntidades: { textContent: '2' },
        deudorChequesRechazados: { textContent: '3' }
      };
      globalThis.document = {
        body: {
          classList: { contains: () => false },
          appendChild() {},
          removeChild() {}
        },
        getElementById: (id) => els[id] || null,
        createElement: (tag) => (tag === 'canvas' ? fakeCanvas : fakeLink)
      };
      globalThis.URL = { createObjectURL: () => 'blob:mock', revokeObjectURL() {} };

      tabConsultas.historyChart = null;
      tabConsultas.capturarConCanvasNativo('test.png');

      // En modo claro, situación 4 usa #dc2626 para borde del badge y texto de PEOR ESTADO / CHEQUES
      assert.ok(strokeStyles.includes('#dc2626'), 'El badge debe usar el color de situación 4 (#dc2626)');
      assert.ok(fillTextCalls.some(c => c.fillStyle === '#dc2626' && c.text === '4'), 'PEOR ESTADO debe pintarse en #dc2626');
      assert.ok(fillTextCalls.some(c => c.fillStyle === '#dc2626' && c.text === '3'), 'CHEQUES RECHAZADOS > 0 debe pintarse en #dc2626');
    });
  });

  describe('10. tabIndec: RIPTE null, IPC scale-aware y variaciones 0% / negativas', () => {
    let origDoc;
    let origChart;
    beforeEach(() => {
      origDoc = globalThis.document;
      origChart = globalThis.Chart;
    });
    afterEach(() => {
      globalThis.document = origDoc;
      globalThis.Chart = origChart;
      clientCache.clear();
    });

    it('preserva null en RIPTE (sin caer a 0), normaliza IPC decimal/porcentaje y muestra 0.0% / negativo', async () => {
      clientCache.clear();
      const els = {
        indecStartDate: { value: '', min: '', max: '' },
        indecEndDate: { value: '', min: '', max: '' },
        ipcMensualValue: { textContent: '' },
        ipcMensualDate: { textContent: '' },
        ipcAnualValue: { textContent: '' },
        ipcAnualDate: { textContent: '' },
        ripteValue: { textContent: '' },
        ripteDate: { textContent: '' },
        emaeValue: { textContent: '' },
        emaeDate: { textContent: '' },
        indecChart: { getContext: () => ({}) }
      };
      globalThis.document = {
        body: { classList: { contains: () => false } },
        getElementById: (id) => els[id] || null
      };

      let capturedChartCfg = null;
      globalThis.Chart = function (_ctx, cfg) {
        capturedChartCfg = cfg;
        this.data = cfg.data;
        this.options = cfg.options;
        this.update = () => {};
      };

      // 13 meses: IPC decimal que suma exactamente 0% en últimos 12 meses, EMAE negativo, RIPTE trailing null
      const rows = [];
      for (let m = 0; m < 13; m++) {
        const month = String((m % 12) + 1).padStart(2, '0');
        const year = m < 12 ? '2025' : '2026';
        const date = `${year}-${month}-01`;
        const ipc = m === 12 ? 0.0 : 0.0; // 0% YoY
        const nucleo = 100 + m;
        const ripte = m >= 11 ? null : 1000000 + m * 10000;
        const emae = m === 12 ? 147.0 : (m === 0 ? 150.0 : 148.0); // -2.0% YoY
        rows.push([date, ipc, nucleo, ripte, 140, emae]);
      }

      const origFetch = globalThis.fetch;
      globalThis.fetch = async () => ({
        ok: true,
        json: async () => ({
          meta: [
            { field: { id: 'indice_tiempo' } },
            { field: { id: '145.3_INGNACUAL_DICI_M_38' } },
            { field: { id: '148.3_INUCLEONAL_DICI_M_19' } },
            { field: { id: '158.1_REPTE_0_0_5' } },
            { field: { id: '143.3_NO_PR_2004_A_31' } },
            { field: { id: '143.3_NO_PR_2004_A_21' } }
          ],
          data: rows
        })
      });

      try {
        appState.indec.chart = null;
        appState.indec.days = 'all';
        appState.indec.activeMetric = 'salarios';
        await tabIndec.fetchData();

        assert.equal(els.ipcAnualValue.textContent, '0.0%', '0% YoY debe mostrarse como 0.0% y no "-"');
        assert.equal(els.emaeValue.textContent, '-2.0%', 'EMAE negativo debe mostrarse con signo negativo');
        const lastParsed = appState.indec.parsedData[appState.indec.parsedData.length - 1];
        assert.equal(lastParsed['158.1_REPTE_0_0_5'], null, 'RIPTE trailing null debe preservarse');

        const ripteDataset = capturedChartCfg.data.datasets[0];
        assert.equal(ripteDataset.spanGaps, false);
        assert.equal(ripteDataset.data[ripteDataset.data.length - 1], null, 'Salarios Base 100 no debe caer a 0 en meses null');

        // Verificar escala dual IPC: 0.024 -> 2.4 y 2.4 -> 2.4
        clientCache.clear();
        globalThis.fetch = async () => ({
          ok: true,
          json: async () => ({
            meta: [
              { field: { id: 'indice_tiempo' } },
              { field: { id: '145.3_INGNACUAL_DICI_M_38' } }
            ],
            data: [['2026-01-01', 0.024], ['2026-02-01', 2.4]]
          })
        });
        await tabIndec.fetchData();
        assert.equal(appState.indec.parsedData[0]['145.3_INGNACUAL_DICI_M_38'], 2.4);
        assert.equal(appState.indec.parsedData[1]['145.3_INGNACUAL_DICI_M_38'], 2.4);
      } finally {
        globalThis.fetch = origFetch;
        appState.indec.chart = null;
      }
    });
  });

  describe('11. tabDolares: Tooltip con valor 0 y color Oficial en Modo Claro', () => {
    let origDoc;
    let origChart;
    beforeEach(() => {
      origDoc = globalThis.document;
      origChart = globalThis.Chart;
    });
    afterEach(() => {
      globalThis.document = origDoc;
      globalThis.Chart = origChart;
      appState.dolares.chart = null;
    });

    it('formatea 0 como "0,00" en tooltip y usa #0f172a para Oficial en modo claro', () => {
      const els = {
        dolaresChart: { getContext: () => ({}) },
        dolaresStartDate: { value: '2026-01-01' },
        dolaresEndDate: { value: '2026-01-02' },
        chkOficial: { checked: true },
        chkMep: { checked: false },
        chkBlueCompra: { checked: false },
        chkBlueVenta: { checked: false }
      };
      globalThis.document = {
        body: { classList: { contains: () => false } },
        getElementById: (id) => els[id] || null
      };

      let capturedCfg = null;
      globalThis.Chart = function (_ctx, cfg) {
        capturedCfg = cfg;
        this.data = cfg.data;
        this.options = cfg.options;
        this.update = () => {};
      };

      appState.dolares.activeView = 'prices';
      appState.dolares.days = 'all';
      appState.dolares.historical.oficial = [
        { date: '2026-01-01', value: 0 },
        { date: '2026-01-02', value: 1200 }
      ];
      appState.dolares.historical.mep = [];
      appState.dolares.historical.blue = [];
      tabDolares.rebuildHistoricalIndex();
      tabDolares.renderChart();

      assert.equal(capturedCfg.data.datasets[0].borderColor, '#0f172a');
      const labelFn = capturedCfg.options.plugins.tooltip.callbacks.label;
      const out = labelFn({
        raw: 0,
        dataIndex: 0,
        dataset: capturedCfg.data.datasets[0]
      });
      assert.ok(out.includes('0,00'), `Tooltip con valor 0 debe formatear "0,00", obtuvo: ${out}`);
    });
  });
});
