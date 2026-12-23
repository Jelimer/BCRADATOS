/**
 * tests/byma-simulator-lecap-sidebar.test.js
 * Pruebas unitarias y de integración para:
 * 1. Menú lateral plegable en desktop e ícono FA Free en Préstamos Hipotecarios.
 * 2. Variaciones negativas en rojo en la tabla de BYMA (.byma-var-neg).
 * 3. Letras (LECAPs/BONCAPs) con fecha de vencimiento, TNA y TEA en backend y frontend.
 * 4. Simulador de inversión (por monto o nominales VN) y flujo de cobros por fecha en BYMA.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { defaultTestServer } = require('./helpers/setup');

const PUBLIC_DIR = path.resolve(__dirname, '../public');
const INDEX_HTML = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf-8');
const STYLE_CSS = fs.readFileSync(path.join(PUBLIC_DIR, 'style.css'), 'utf-8');
const APP_JS = fs.readFileSync(path.join(PUBLIC_DIR, 'app.js'), 'utf-8');

describe('BYMA Letras (TNA/TEA/Vto), Var % en rojo, Simulador y Sidebar plegable', async () => {
  const bymaMod = await import(`file://${path.join(PUBLIC_DIR, 'js/modules/tabByma.js').replace(/\\/g, '/')}`);
  const { tabByma, computeBymaVariationPct, isLecapOrBoncapBond, computeLecapMetrics } = bymaMod;
  const { appState, clientCache } = await import(`file://${path.join(PUBLIC_DIR, 'js/modules/state.js').replace(/\\/g, '/')}`);

  before(async () => {
    await defaultTestServer.start();
  });

  after(async () => {
    await defaultTestServer.stop();
  });

  it('1. Sidebar desktop plegable, persistencia y ícono FA Free en Préstamos Hipotecarios', () => {
    assert.ok(INDEX_HTML.includes('id="collapseSidebarBtn"'), 'Falta botón #collapseSidebarBtn');
    assert.ok(INDEX_HTML.includes('aria-label="Contraer menú lateral"'), 'Falta aria-label accesible en #collapseSidebarBtn');
    assert.ok(!INDEX_HTML.includes('fa-house-chimney-dollar'), 'No debe usar ícono Pro inexistente fa-house-chimney-dollar');
    assert.ok(INDEX_HTML.includes('fa-house-chimney'), 'Debe usar ícono FA Free fa-house-chimney');
    assert.ok(STYLE_CSS.includes('.sidebar.collapsed'), 'Falta regla CSS .sidebar.collapsed');
    assert.ok(APP_JS.includes("localStorage.getItem('sidebar_collapsed')"), 'Debe persistir estado del sidebar en localStorage');
  });

  it('2. Reglas CSS garantizan color rojo en variaciones negativas de tabla BYMA', () => {
    assert.ok(STYLE_CSS.includes('.byma-table td.byma-var-neg'), 'Falta override específico .byma-table td.byma-var-neg');
    assert.ok(STYLE_CSS.includes('.byma-table tbody tr.active td.byma-var-neg'), 'Falta override en fila activa para .byma-var-neg');
    assert.equal(computeBymaVariationPct({ imbalance: -0.0125 }), -1.25);
    assert.ok(computeBymaVariationPct({ imbalance: 0, trade: 98, previousSettlementPrice: 100 }) < 0, 'Debe derivar variación negativa desde trade vs previousSettlementPrice');
    assert.equal(computeBymaVariationPct({ imbalance: 0.02 }), 2);
  });

  it('3. Detección y cálculo financiero exacto de TNA, TEA, TEM y vencimiento para LECAPs/BONCAPs', () => {
    assert.equal(isLecapOrBoncapBond({ symbol: 'S29E7' }), true);
    assert.equal(isLecapOrBoncapBond({ symbol: 'T15E7' }), true);
    assert.equal(isLecapOrBoncapBond({ symbol: 'AL30', category: 'soberano_usd' }), false);

    const m = computeLecapMetrics(
      { symbol: 'S29E7', trade: 109.31, maturityDate: '2027-01-29', pagoFinal: 111.685 },
      '2026-12-23'
    );
    assert.equal(m.maturityDate, '2027-01-29');
    assert.equal(m.daysToMaturity, 37);
    assert.equal(m.pagoFinal, 111.685);
    assert.ok(m.tna > 15 && m.tna < 35, `TNA esperada razonable, obtenido ${m.tna}`);
    assert.ok(m.tea > m.tna, `TEA (${m.tea}) debe superar TNA (${m.tna}) para plazo < 1 año`);
    assert.ok(m.tem > 1 && m.tem < 4, `TEM esperada razonable, obtenido ${m.tem}`);

    // Cálculo dinámico desde ficha técnica para una letra futura no hardcodeada
    const dyn = computeLecapMetrics(
      { symbol: 'S30S7', trade: 105 },
      '2026-12-23',
      {
        fechaEmision: '2026-10-01 00:00:00.0',
        fechaVencimiento: '2027-09-30 00:00:00.0',
        interes: 'Tasa efectiva mensual: 2,20 %'
      }
    );
    assert.equal(dyn.maturityDate, '2027-09-30');
    assert.ok(dyn.pagoFinal > 125 && dyn.pagoFinal < 135, `Pago final derivado esperado ~129.8, obtenido ${dyn.pagoFinal}`);
    assert.ok(dyn.tna > 0 && dyn.tea > 0, 'Debe derivar TNA y TEA dinámicamente');
  });

  it('4. Backend /api/byma/panel/public-bonds entrega Letras LECAP/BONCAP con maturityDate, pagoFinal, tna y tea', async () => {
    const res = await defaultTestServer.get('/api/byma/panel/public-bonds');
    assert.equal(res.status, 200);
    assert.ok(Array.isArray(res.data?.data), 'Debe devolver array data');

    const lecaps = res.data.data.filter((b) => b.category === 'lecap');
    assert.ok(lecaps.length >= 6, `Esperadas >=6 Letras LECAP/BONCAP, obtenidas ${lecaps.length}`);

    const withRates = lecaps.filter((b) => b.maturityDate && Number.isFinite(b.tna) && Number.isFinite(b.tea));
    assert.ok(withRates.length >= 6, `Esperadas >=6 Letras con maturityDate/tna/tea, obtenidas ${withRates.length}`);
  });

  it('5. Simulador de inversión calcula montos, nominales, comisión y flujo por fecha (AL30, AL30D y S29E7)', () => {
    appState.byma.indicadores = { mepAl30: 1660 };

    // 5a. LECAP S29E7 por monto en ARS
    const s29 = { symbol: 'S29E7', trade: 109.31, denominationCcy: 'ARS', category: 'lecap', maturityDate: '2027-01-29', pagoFinal: 111.685 };
    const simLecap = tabByma.simulateInvestment(s29, {
      mode: 'monto',
      amount: 1000000,
      commissionPct: 0,
      hoyIso: '2026-12-23'
    });
    assert.equal(simLecap.quoteCcy, 'ARS');
    assert.equal(simLecap.paymentCcy, 'ARS');
    assert.equal(simLecap.rows.length, 1);
    assert.equal(simLecap.rows[0].fecha, '29/01/2027');
    assert.ok(simLecap.nominales > 900000 && simLecap.nominales < 920000, `Nominales S29E7 inesperados: ${simLecap.nominales}`);
    assert.ok(simLecap.totalCobrar > simLecap.totalInvested, 'Total a cobrar de LECAP debe superar inversión');
    assert.ok(simLecap.gainAmount > 15000 && simLecap.gainAmount < 30000, `Ganancia S29E7 inesperada: ${simLecap.gainAmount}`);

    // 5b. AL30D por cantidad de nominales (1000 VN -> compra en USD, cobra 8 fechas en USD)
    const al30d = { symbol: 'AL30D', trade: 53.10, denominationCcy: 'USD', category: 'soberano_usd' };
    const simAl30d = tabByma.simulateInvestment(al30d, {
      mode: 'nominales',
      quantity: 1000,
      commissionPct: 0.5,
      hoyIso: '2026-12-23'
    });
    assert.equal(simAl30d.nominales, 1000);
    assert.ok(Math.abs(simAl30d.netInvested - 531.0) < 0.01);
    assert.ok(Math.abs(simAl30d.totalInvested - 531.0 * 1.005) < 0.01);
    assert.equal(simAl30d.paymentCcy, 'USD');
    assert.equal(simAl30d.rows.length, 16, 'AL30D debe tener 8 rentas + 8 amortizaciones desde 2027-01-09 a 2030-07-09');
    assert.ok(Math.abs(simAl30d.totalCobrar - 659.2) < 0.5, `Total cobro AL30D 1000 VN esperado ~659.2 USD, obtenido ${simAl30d.totalCobrar}`);
    assert.ok(simAl30d.gainAmount > 120, 'Ganancia estimada en USD debe ser positiva');

    // 5c. AL30 en ARS: compra en pesos y cobra cupones en USD con ganancia equivalente vía MEP
    const al30 = { symbol: 'AL30', trade: 88370, denominationCcy: 'ARS', category: 'soberano_usd' };
    const simAl30 = tabByma.simulateInvestment(al30, {
      mode: 'monto',
      amount: 1000000,
      commissionPct: 0,
      hoyIso: '2026-12-23'
    });
    assert.equal(simAl30.quoteCcy, 'ARS');
    assert.equal(simAl30.paymentCcy, 'USD');
    assert.equal(simAl30.nominales, 1131);
    assert.ok(simAl30.totalCobrar > 700, 'Total a cobrar en USD para $1M en AL30 debe superar US$ 700');
    assert.ok(simAl30.gainAmount > 100, 'Ganancia medida en USD vía MEP debe ser positiva');
  });

  it('6. Filtros de fecha en el simulador recortan cobros, línea de tiempo y total proyectado', () => {
    const al30d = { symbol: 'AL30D', trade: 53.10, denominationCcy: 'USD', category: 'soberano_usd' };
    const full = tabByma.simulateInvestment(al30d, {
      mode: 'nominales',
      quantity: 1000,
      hoyIso: '2026-12-23'
    });
    assert.equal(full.timelineNodes.length, 8, 'AL30D completo debe agrupar 8 fechas cronológicas');

    const oneYear = tabByma.simulateInvestment(al30d, {
      mode: 'nominales',
      quantity: 1000,
      dateFrom: '2026-12-23',
      dateTo: '2027-12-23',
      hoyIso: '2026-12-23'
    });
    assert.equal(oneYear.timelineNodes.length, 2, 'En 1 año AL30D debe tener 2 fechas (Ene-27 y Jul-27)');
    assert.equal(oneYear.rows.length, 4, 'En 1 año debe tener 2 rentas + 2 amortizaciones');
    assert.ok(oneYear.totalCobrar > 0 && oneYear.totalCobrar < full.totalCobrar, 'El total filtrado debe ser menor que el flujo total');
    assert.equal(oneYear.hasDateFilter, true);
  });

  it('7. fetchPanel() con caché activa NO reemplaza el bono seleccionado (ej. AL30D) por AL30', async () => {
    const mockBonds = [
      { symbol: 'AL30', trade: 88370, denominationCcy: 'ARS', category: 'soberano_usd' },
      { symbol: 'AL30D', trade: 53.10, denominationCcy: 'USD', category: 'soberano_usd' }
    ];
    clientCache.set('byma_panel_bonds', { bonds: mockBonds, marketOpen: true, isFallback: false }, 30000);
    appState.byma.selectedBond = mockBonds[1]; // AL30D seleccionado

    const prevDoc = globalThis.document;
    globalThis.document = {
      getElementById: () => null,
      querySelector: () => null
    };
    try {
      await tabByma.fetchPanel({ forceRefresh: false, silent: true });
      assert.equal(appState.byma.selectedBond?.symbol, 'AL30D', 'fetchPanel() en caché no debe cambiar AL30D por AL30');
    } finally {
      globalThis.document = prevDoc;
      clientCache.delete('byma_panel_bonds');
    }
  });
});
