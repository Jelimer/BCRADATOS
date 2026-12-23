/**
 * tests/challenger_gate2_comparador_regression.test.js
 * Regression tests for reproducible bugs uncovered in Gate 2 Challenge (tabComparador.js):
 * 1. Stale _lastHipoRenderKey / _lastSimKey skipping updates when bank rates change with same bank count.
 * 2. Tarjetas de Crédito coercing null (sanitized 999999 sentinel) to 0 / "Bonificado" and sorting before real fees.
 * 3. Préstamos Prendarios sorting tna=0 / missing rates before real lowest-rate lines in ascending sort.
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const MODULES_DIR = path.resolve(__dirname, '..', 'public', 'js', 'modules');

function createMockElement(id = '', tagName = 'DIV') {
  const classes = new Set();
  const attrs = new Map();
  let _innerHTML = '';
  return {
    id,
    tagName: tagName.toUpperCase(),
    value: '',
    textContent: '',
    title: '',
    disabled: false,
    style: {},
    children: [],
    classList: {
      add: (...c) => c.forEach((x) => classes.add(x)),
      remove: (...c) => c.forEach((x) => classes.delete(x)),
      toggle: (c, f) => (f === true ? classes.add(c) : f === false ? classes.delete(c) : (classes.has(c) ? classes.delete(c) : classes.add(c))),
      contains: (c) => classes.has(c)
    },
    setAttribute(k, v) { attrs.set(k, String(v)); },
    getAttribute(k) { return attrs.get(k) ?? null; },
    addEventListener() {},
    appendChild(child) { this.children.push(child); return child; },
    querySelectorAll() { return []; },
    querySelector() { return null; },
    closest() { return null; },
    focus() {},
    set innerHTML(v) { _innerHTML = String(v ?? ''); },
    get innerHTML() { return _innerHTML; }
  };
}

describe('Gate 2 Regression: tabComparador caching & null sorting', () => {
  let prevDocument;
  let prevWindow;
  let elements;

  beforeEach(() => {
    elements = new Map();
    prevDocument = globalThis.document;
    prevWindow = globalThis.window;

    globalThis.document = {
      body: createMockElement('body', 'BODY'),
      visibilityState: 'visible',
      getElementById(id) {
        if (!elements.has(id)) elements.set(id, createMockElement(id));
        return elements.get(id);
      },
      createElement: (t) => createMockElement('', t),
      createDocumentFragment: () => ({ isFragment: true, children: [], appendChild(c) { this.children.push(c); return c; } }),
      querySelectorAll: () => [],
      querySelector: () => null,
      addEventListener: () => {}
    };
    globalThis.window = { innerWidth: 1200, addEventListener: () => {} };
  });

  afterEach(() => {
    if (prevDocument === undefined) delete globalThis.document;
    else globalThis.document = prevDocument;
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
  });

  it('1. renderHipotecarios & recalculateSimulator recompute when bank rates change even if bank count is unchanged', async () => {
    const { appState } = await import(`file://${path.join(MODULES_DIR, 'state.js').replace(/\\/g, '/')}`);
    const { tabComparador } = await import(`file://${path.join(MODULES_DIR, 'tabComparador.js').replace(/\\/g, '/')}`);

    document.getElementById('hipoValorPropiedad').value = '80000';
    document.getElementById('hipoLtvSelect').value = '75';
    document.getElementById('hipoPlazoSelect').value = '20';
    document.getElementById('hipoCondicionSelect').value = 'cliente';
    appState.dolares.live.mep = 1500;
    appState.comparador.valorUva = 2000;
    appState.comparador.sortState = {};
    tabComparador.activeTab = 'hipotecarios';
    tabComparador._lastHipoRenderKey = null;
    tabComparador._lastSimKey = null;

    appState.comparador.hipotecarios = [
      { id: 'bna', entidad: 'BNA', linea: 'UVA', tnaClientes: 4.5, tnaNoClientes: 8.0, cftMaximo: 5.0, plazoMaxAnos: 30, ltvMax: 75, montoMaximoTexto: 'Sin tope', relacionCuotaIngreso: 25 }
    ];
    tabComparador.recalculateSimulator({ skipTable: true });
    tabComparador.renderHipotecarios('');

    const cuotaBefore = document.getElementById('simCuotaInicial').textContent;
    const htmlBefore = document.getElementById('hipotecariosTableBody').innerHTML;

    // Rate changes from 4.5% -> 9.5% with same array length (1)
    appState.comparador.hipotecarios = [
      { id: 'bna', entidad: 'BNA', linea: 'UVA', tnaClientes: 9.5, tnaNoClientes: 12.0, cftMaximo: 10.5, plazoMaxAnos: 30, ltvMax: 75, montoMaximoTexto: 'Sin tope', relacionCuotaIngreso: 25 }
    ];
    tabComparador.recalculateSimulator({ skipTable: true });
    tabComparador.renderHipotecarios('');

    const cuotaAfter = document.getElementById('simCuotaInicial').textContent;
    const htmlAfter = document.getElementById('hipotecariosTableBody').innerHTML;

    assert.notEqual(htmlAfter, htmlBefore, 'Hipotecarios table must re-render when bank rates change');
    assert.notEqual(cuotaAfter, cuotaBefore, 'Simulator cuota must recompute when bank rates change');
  });

  it('2. renderTarjetas does not label null comisionMantenimiento (sanitized 999999 sentinel) as Bonificado or sort it before real fees', async () => {
    const { appState } = await import(`file://${path.join(MODULES_DIR, 'state.js').replace(/\\/g, '/')}`);
    const { tabComparador } = await import(`file://${path.join(MODULES_DIR, 'tabComparador.js').replace(/\\/g, '/')}`);

    appState.comparador.sortState = {};
    appState.comparador.tarjetas = [
      { entidad: 'Banco Real $5000', nombre: 'Visa', comisionMantenimiento: 5000, comisionRenovacion: 10000, teaFinanciacion: 90, ingresoMinimo: 500000 },
      { entidad: 'Banco Sentinel Null', nombre: 'Master', comisionMantenimiento: null, comisionRenovacion: null, teaFinanciacion: 0, ingresoMinimo: null }
    ];

    tabComparador.renderTarjetas('');
    const html = document.getElementById('tarjetasTableBody').innerHTML;

    const realIdx = html.indexOf('Banco Real $5000');
    const nullIdx = html.indexOf('Banco Sentinel Null');
    assert.ok(realIdx !== -1 && nullIdx !== -1);
    assert.ok(realIdx < nullIdx, 'Real fee ($5000) must sort before null/unknown maintenance fee in ascending order');

    const nullRowSlice = html.slice(nullIdx, nullIdx + 400);
    assert.equal(nullRowSlice.includes('Bonificado'), false, 'Null/sentinel comisionMantenimiento must not be displayed as Bonificado');
  });

  it('3. renderPrendarios sorts missing/0 TNA lines after real positive-rate offers in ascending order', async () => {
    const { appState } = await import(`file://${path.join(MODULES_DIR, 'state.js').replace(/\\/g, '/')}`);
    const { tabComparador } = await import(`file://${path.join(MODULES_DIR, 'tabComparador.js').replace(/\\/g, '/')}`);

    appState.comparador.sortState = {};
    appState.comparador.prendarios = [
      { entidad: 'Banco Tasa 45%', nombre: 'Auto', tna: 45, cftMaximo: 55, ltvMax: 80, plazoMaxMeses: 48, montoMax: 20000000 },
      { entidad: 'Banco Sin Tasa', nombre: 'Auto', tna: 0, cftMaximo: 0, ltvMax: 0, plazoMaxMeses: 0, montoMax: null }
    ];

    tabComparador.renderPrendarios('');
    const html = document.getElementById('prendariosTableBody').innerHTML;

    const rateIdx = html.indexOf('Banco Tasa 45%');
    const zeroIdx = html.indexOf('Banco Sin Tasa');
    assert.ok(rateIdx !== -1 && zeroIdx !== -1);
    assert.ok(rateIdx < zeroIdx, 'Positive TNA (45%) must sort before missing/0 TNA in ascending order');
  });
});
