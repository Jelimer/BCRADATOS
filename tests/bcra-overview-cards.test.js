/**
 * tests/bcra-overview-cards.test.js
 * Pruebas unitarias e integración del Resumen Monetario General inicial del BCRA:
 * - Endpoint GET /api/monetarias/resumen (16 indicadores clave, sin fechas futuras)
 * - Rangos rápidos 1M, 3M, 6M, 9M, YtD, 1A, Todo y fechas personalizadas
 * - Filtrado de series y generación de mini-gráficos SVG sparklines
 * - Integridad DOM y CSS de tarjetas y navegación detalle <-> resumen
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { defaultTestServer } = require('./helpers/setup');

const PUBLIC_DIR = path.resolve(__dirname, '../public');
const INDEX_HTML = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf-8');
const STYLE_CSS = fs.readFileSync(path.join(PUBLIC_DIR, 'style.css'), 'utf-8');

describe('Resumen Monetario General BCRA (Tarjetas Iniciales, Sparklines y Filtros 1M..YtD)', async () => {
  const bcraMod = await import(`file://${path.join(PUBLIC_DIR, 'js/modules/tabBcra.js').replace(/\\/g, '/')}`);
  const {
    computeOverviewRangeBounds,
    filterOverviewSeries,
    formatOverviewCardValue,
    buildSparklineSvg
  } = bcraMod;

  before(async () => {
    await defaultTestServer.start();
  });

  after(async () => {
    await defaultTestServer.stop();
  });

  it('1. HTML y CSS contienen controles 1M/3M/6M/9M/YtD/1A/Todo, fechas manuales y grilla de tarjetas', () => {
    for (const r of ['30', '90', '180', '270', 'ytd', '365', 'all']) {
      assert.ok(INDEX_HTML.includes(`data-overview-range="${r}"`), `Falta botón de rango rápido ${r}`);
    }
    assert.ok(INDEX_HTML.includes('id="overviewStartDate"'), 'Falta input #overviewStartDate');
    assert.ok(INDEX_HTML.includes('id="overviewEndDate"'), 'Falta input #overviewEndDate');
    assert.ok(INDEX_HTML.includes('id="bcraOverviewGrid"'), 'Falta grilla #bcraOverviewGrid');
    assert.ok(INDEX_HTML.includes('id="btnBackToBcraOverview"'), 'Falta botón #btnBackToBcraOverview');
    assert.ok(STYLE_CSS.includes('.overview-card'), 'Faltan estilos .overview-card');
    assert.ok(STYLE_CSS.includes('repeat(4, minmax(0, 1fr))'), 'La grilla de escritorio debe mostrar 4 tarjetas por fila');
    assert.ok(STYLE_CSS.includes('@keyframes sparklineDraw'), 'Falta animación de sparkline');
  });

  it('2. computeOverviewRangeBounds calcula correctamente 1M, 3M, 6M, 9M, YtD, 1A y Todo', () => {
    const latest = '2026-12-26';
    const b1m = computeOverviewRangeBounds('30', latest);
    assert.equal(b1m.startIso, '2026-11-26');
    assert.equal(b1m.endIso, latest);

    const b9m = computeOverviewRangeBounds('270', latest);
    assert.equal(b9m.startIso, '2026-03-31');
    assert.equal(b9m.endIso, latest);

    const bYtd = computeOverviewRangeBounds('ytd', latest);
    assert.equal(bYtd.startIso, '2026-01-01');
    assert.equal(bYtd.endIso, latest);

    const bAll = computeOverviewRangeBounds('all', latest);
    assert.equal(bAll.startIso, '');
    assert.equal(bAll.endIso, latest);
  });

  it('3. filterOverviewSeries filtra rango exacto y preserva tendencia en series mensuales para 1M', () => {
    const monthly = [
      ['2026-08-31', 2.1],
      ['2026-09-30', 1.9],
      ['2026-10-31', 1.7],
      ['2026-11-30', 1.5]
    ];
    // Rango 1M solo abarca noviembre, pero debe incluir octubre para poder trazar variación
    const sliced1m = filterOverviewSeries(monthly, '2026-11-01', '2026-11-30');
    assert.equal(sliced1m.length, 2);
    assert.equal(sliced1m[0][0], '2026-10-31');
    assert.equal(sliced1m[1][0], '2026-11-30');

    const slicedCustom = filterOverviewSeries(monthly, '2026-09-01', '2026-10-31');
    assert.equal(slicedCustom.length, 2);
    assert.equal(slicedCustom[0][0], '2026-09-30');
    assert.equal(slicedCustom[1][0], '2026-10-31');
  });

  it('4. formatOverviewCardValue y buildSparklineSvg producen formato argentino y SVG vectorial válido', () => {
    assert.ok(formatOverviewCardValue(52115, 'usd_m').includes('US$') && formatOverviewCardValue(52115, 'usd_m').includes('M'));
    assert.ok(formatOverviewCardValue(51918830, 'ars_m').includes('B'));
    assert.ok(formatOverviewCardValue(23.25, 'pct').includes('%'));
    assert.ok(formatOverviewCardValue(1654.74, 'ars').startsWith('$'));

    const svg = buildSparklineSvg([
      ['2026-10-01', 100],
      ['2026-11-01', 110],
      ['2026-12-01', 120]
    ], { id: '1', color: '#10b981', format: 'ars' });
    assert.ok(svg.includes('<svg') && svg.includes('linearGradient') && svg.includes('class="sparkline-path"'));
    assert.ok(svg.includes('vector-effect="non-scaling-stroke"'));
    assert.ok(svg.includes('sparkline-dot-halo'));
    assert.ok(svg.includes('spark-badge-max') && svg.includes('MÁX $120,00'), 'Debe marcar el MÁX dinámico sobre el gráfico');
    assert.ok(svg.includes('spark-badge-min') && svg.includes('MÍN $100,00'), 'Debe marcar el MÍN dinámico sobre el gráfico');
    assert.ok(svg.includes('spark-dot-max') && svg.includes('spark-dot-min'), 'Debe incluir los puntos de MÁX y MÍN sobre la curva');

    const emptySvg = buildSparklineSvg([], { id: '2' });
    assert.ok(emptySvg.includes('<svg') && emptySvg.includes('<line'));
  });

  it('5. GET /api/monetarias/resumen devuelve los 16 indicadores con series vigentes sin fechas futuras', async () => {
    const res = await defaultTestServer.get('/api/monetarias/resumen');
    assert.equal(res.status, 200);
    assert.equal(res.data?.count, 16);
    assert.ok(Array.isArray(res.data?.results) && res.data.results.length === 16);

    const todayIso = new Date().toISOString().slice(0, 10);
    const withSeries = res.data.results.filter((it) => Array.isArray(it.series) && it.series.length > 0);
    assert.ok(withSeries.length >= 12, `Esperados >=12 indicadores con serie histórica, obtenidos ${withSeries.length}`);

    for (const item of res.data.results) {
      if (item.ultFecha) {
        assert.ok(item.ultFecha <= todayIso, `Fecha futura detectada en ${item.title}: ${item.ultFecha} > ${todayIso}`);
      }
      if (Array.isArray(item.series) && item.series.length > 0) {
        const lastDate = item.series[item.series.length - 1][0];
        assert.ok(lastDate <= todayIso, `Punto futuro detectado en serie ${item.title}: ${lastDate} > ${todayIso}`);
      }
    }
  });
});
