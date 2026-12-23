/**
 * cases_tier2.mjs
 * Tier 2 — Boundary Value Analysis & Regression Guard Test Catalog (40 Cases: E1–E7)
 */

import { assert, sleep, parseEsArNumber, parseColor, compositeOver, relativeLuminance, contrastRatio } from './cdp_client.mjs';

function buildIndecMatrix({ ipcValues, nucleoValues, ripteValues, emaeOrigValues, emaeDesestValues, dates }) {
  return {
    meta: [
      { field: { id: 'indice_tiempo', description: 'Índice de tiempo' } },
      { field: { id: '145.3_INGNACUAL_DICI_M_38', description: 'IPC mensual' } },
      { field: { id: '148.3_INUCLEONAL_DICI_M_19', description: 'Núcleo índice' } },
      { field: { id: '158.1_REPTE_0_0_5', description: 'RIPTE' } },
      { field: { id: '143.3_NO_PR_2004_A_31', description: 'EMAE desest' } },
      { field: { id: '143.3_NO_PR_2004_A_21', description: 'EMAE orig' } }
    ],
    data: dates.map((d, i) => [
      d,
      ipcValues[i],
      nucleoValues[i],
      ripteValues[i],
      emaeDesestValues[i],
      emaeOrigValues[i]
    ]),
    count: dates.length
  };
}

const SAMPLE_DATES_14 = [
  '2025-01-01', '2025-02-01', '2025-03-01', '2025-04-01',
  '2025-05-01', '2025-06-01', '2025-07-01', '2025-08-01',
  '2025-09-01', '2025-10-01', '2025-11-01', '2025-12-01',
  '2026-01-01', '2026-02-01'
];

export const TIER2_CASES = [
  // =========================================================================
  // E1: Shell, Navigation, Theme & A11y Regression Guards (6 cases)
  // =========================================================================
  {
    id: 'E1-T2-01',
    tier: 2,
    area: 'E1',
    title: 'Navigating hipotecarios -> comparador exits #subviewHipotecarios and restores Plazos Fijos',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl);
      await cdp.click('.nav-tab-btn[data-tab="hipotecarios"]');
      await cdp.waitForFunction(() => !document.getElementById('subviewHipotecarios')?.classList.contains('hidden'), { timeout: 20000 });

      await cdp.click('.nav-tab-btn[data-tab="comparador"]');
      await cdp.waitForFunction(
        () =>
          document.getElementById('subviewHipotecarios')?.classList.contains('hidden') &&
          !document.getElementById('subviewPlazosFijos')?.classList.contains('hidden'),
        { timeout: 5000 }
      ).catch(() => {});

      const st = await cdp.evalInPage(() => ({
        compBtnActive: document.querySelector('.nav-tab-btn[data-tab="comparador"]')?.classList.contains('active'),
        hipoBtnActive: document.querySelector('.nav-tab-btn[data-tab="hipotecarios"]')?.classList.contains('active'),
        hipoSubviewHidden: document.getElementById('subviewHipotecarios')?.classList.contains('hidden'),
        pfSubviewVisible: !document.getElementById('subviewPlazosFijos')?.classList.contains('hidden'),
        title: document.getElementById('selectedVariableNameTitle')?.textContent?.trim() || ''
      }));

      assert(st.compBtnActive && !st.hipoBtnActive, 'Active nav button should be comparador, not hipotecarios');
      assert(st.hipoSubviewHidden === true, '#subviewHipotecarios remained visible after clicking comparador');
      assert(st.pfSubviewVisible === true, '#subviewPlazosFijos should be visible when returning to comparador');
      assert(!st.title.toLowerCase().includes('hipotecario'), `Title remained on Hipotecarios: ${st.title}`);
      cdp.assertNoGlobalViolations();
    }
  },
  {
    id: 'E1-T2-02',
    tier: 2,
    area: 'E1',
    title: 'Rapid multi-tab switching (<50ms) settles on final tab without duplicate listeners or errors',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl);
      for (const tab of ['indec', 'dolares', 'byma', 'comparador', 'consultas', 'bcra']) {
        await cdp.click(`.nav-tab-btn[data-tab="${tab}"]`);
        await sleep(30);
      }
      await sleep(2500);

      const st = await cdp.evalInPage(() => ({
        activeTabs: [...document.querySelectorAll('.nav-tab-btn.active')].map((b) => b.getAttribute('data-tab')),
        activeViews: [...document.querySelectorAll('.view-panel.active:not(.hidden)')].map((v) => v.id),
        bcraSubpanelVisible: !document.getElementById('bcraSubpanel')?.classList.contains('hidden')
      }));

      assert(st.activeTabs.length === 1 && st.activeTabs[0] === 'bcra', `Expected active tab [bcra], got ${JSON.stringify(st.activeTabs)}`);
      assert(st.activeViews.length === 1 && st.activeViews[0] === 'viewBcra', `Expected active view [viewBcra], got ${JSON.stringify(st.activeViews)}`);
      assert(st.bcraSubpanelVisible, '#bcraSubpanel should be visible when settled on bcra');
      cdp.assertNoGlobalViolations();
    }
  },
  {
    id: 'E1-T2-03',
    tier: 2,
    area: 'E1',
    title: 'Light theme #cardDolarOficial icon contrast & .historico-subrow readability',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl, { theme: 'light' });
      await cdp.click('.nav-tab-btn[data-tab="dolares"]');
      await cdp.waitForFunction(() => document.getElementById('loadingDolaresOverlay')?.classList.contains('hidden'), { timeout: 20000 });

      const iconContrast = await cdp.getComputedContrast('#cardDolarOficial .kpi-icon-wrapper', '#cardDolarOficial');
      assert(iconContrast, '#cardDolarOficial .kpi-icon-wrapper not found');
      assert(iconContrast.color !== 'rgb(255, 255, 255)', `Light theme #cardDolarOficial icon still white: ${iconContrast.color}`);
      assert(iconContrast.ratio >= 3.0, `Light theme #cardDolarOficial icon contrast ${iconContrast.ratio.toFixed(2)} < 3.0 (${iconContrast.color} on ${iconContrast.backgroundColor})`);

      await cdp.click('.nav-tab-btn[data-tab="consultas"]');
      await sleep(150);
      await cdp.click('#btnEjemploDemoCuit');
      await sleep(250);
      await cdp.click('#btnToggleHistoricoTable');
      await sleep(150);
      await cdp.click('.btn-expand-periodo[data-expand-periodo="202512"]');
      await sleep(150);

      const subrowContrast = await cdp.evalInPage(() => {
        const subrow = document.querySelector('#subrow-202512');
        if (!subrow) return null;
        const subcard = subrow.querySelector('.historico-subcard') || subrow;
        const sStyle = getComputedStyle(subrow);
        const cStyle = getComputedStyle(subcard);
        return {
          subrowBg: sStyle.backgroundColor,
          subcardBg: cStyle.backgroundColor,
          textColor: cStyle.color
        };
      });
      assert(subrowContrast, '#subrow-202512 not found');

      const rowBgRgb = parseColor(subrowContrast.subrowBg);
      const baseBg = rowBgRgb && rowBgRgb.a > 0.1
        ? compositeOver(rowBgRgb, { r: 255, g: 255, b: 255, a: 1 })
        : { r: 248, g: 250, b: 252, a: 1 };
      const cardBgRgb = parseColor(subrowContrast.subcardBg);
      const effectiveBg = cardBgRgb && cardBgRgb.a > 0.1
        ? compositeOver(cardBgRgb, baseBg)
        : baseBg;
      const lum = relativeLuminance(effectiveBg);
      const txtRatio = contrastRatio(subrowContrast.textColor, effectiveBg);

      assert(lum > 0.5, `Light theme .historico-subrow/.historico-subcard background is dark (luminance=${lum.toFixed(2)}, subrowBg=${subrowContrast.subrowBg}, subcardBg=${subrowContrast.subcardBg})`);
      assert(txtRatio >= 4.5, `Light theme .historico-subrow/.historico-subcard contrast ${txtRatio.toFixed(2)} < 4.5 (${subrowContrast.textColor} on ${subrowContrast.subcardBg})`);
      cdp.assertNoGlobalViolations();
    }
  },
  {
    id: 'E1-T2-04',
    tier: 2,
    area: 'E1',
    title: 'showToast("info") non-danger styling & rapid toast timer cancellation',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl);
      await cdp.click('.nav-tab-btn[data-tab="consultas"]');
      await sleep(150);
      await cdp.click('#btnEjemploDemoCuit');
      await sleep(150);

      // First info toast
      await cdp.selectValue('#deudorPeriodoSelect', '202512');
      await sleep(100);
      const t1 = await cdp.evalInPage(() => {
        const toast = document.getElementById('toast');
        const icon = document.getElementById('toastIcon');
        const probe = document.createElement('div');
        probe.style.color = 'var(--danger)';
        document.body.appendChild(probe);
        const dangerRgb = getComputedStyle(probe).color;
        probe.remove();
        return {
          hidden: toast?.classList.contains('hidden'),
          borderColor: getComputedStyle(toast).borderLeftColor,
          iconColor: getComputedStyle(icon).color,
          iconClass: icon?.className || '',
          dangerRgb
        };
      });

      assert(!t1.hidden, 'Info toast should be visible');
      assert(t1.borderColor !== t1.dangerRgb, `showToast("info") used danger border color ${t1.borderColor}`);
      assert(!t1.iconClass.includes('fa-circle-exclamation'), `showToast("info") used error icon: ${t1.iconClass}`);

      // Trigger second toast at +500ms; wait 3800ms (past 4200ms first-toast fade window) -> second toast must still be visible & opaque
      await sleep(400);
      await cdp.selectValue('#deudorPeriodoSelect', '202511');
      await sleep(3800);
      const t2 = await cdp.evalInPage(() => {
        const toast = document.getElementById('toast');
        if (!toast) return null;
        return {
          visible: !toast.classList.contains('hidden'),
          opacity: getComputedStyle(toast).opacity
        };
      });
      assert(t2 && t2.visible && t2.opacity === '1', `Second rapid toast was prematurely hidden/faded by uncancelled first timer: ${JSON.stringify(t2)}`);
      cdp.assertNoGlobalViolations();
    }
  },
  {
    id: 'E1-T2-05',
    tier: 2,
    area: 'E1',
    title: 'Hipotecarios modal role="dialog", aria-modal="true", Escape & backdrop dismissal',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl);
      await cdp.click('.nav-tab-btn[data-tab="hipotecarios"]');
      await cdp.waitForFunction(() => document.querySelectorAll('#hipotecariosTableBody .btn-ver-requisitos').length > 0, { timeout: 20000 });

      await cdp.click('#hipotecariosTableBody .btn-ver-requisitos');
      await sleep(150);

      const attrs = await cdp.evalInPage(() => {
        const m = document.getElementById('hipoRequisitosModal');
        return {
          hidden: m?.classList.contains('hidden'),
          role: m?.getAttribute('role'),
          ariaModal: m?.getAttribute('aria-modal')
        };
      });
      assert(attrs.hidden === false, 'Modal should open');
      assert(attrs.role === 'dialog' && attrs.ariaModal === 'true', `Missing dialog ARIA attributes: ${JSON.stringify(attrs)}`);

      await cdp.pressKey('Escape');
      await sleep(150);
      const closedByEsc = await cdp.evalInPage(() => document.getElementById('hipoRequisitosModal')?.classList.contains('hidden'));
      assert(closedByEsc === true, 'Pressing Escape should close #hipoRequisitosModal');

      await cdp.click('#hipotecariosTableBody .btn-ver-requisitos');
      await sleep(150);
      await cdp.evalInPage(() => {
        const m = document.getElementById('hipoRequisitosModal');
        m.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      await sleep(150);
      const closedByBackdrop = await cdp.evalInPage(() => document.getElementById('hipoRequisitosModal')?.classList.contains('hidden'));
      assert(closedByBackdrop === true, 'Clicking modal backdrop should close #hipoRequisitosModal');
      cdp.assertNoGlobalViolations();
    }
  },
  {
    id: 'E1-T2-06',
    tier: 2,
    area: 'E1',
    title: 'Zero horizontal overflow across all 7 tabs at 375x812 & 1440x900 + mobile chart height',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl);
      await cdp.setViewport(375, 812, true);
      await sleep(150);

      for (const tab of ['bcra', 'indec', 'dolares', 'byma', 'comparador', 'hipotecarios', 'consultas']) {
        await cdp.evalInPage((t) => document.querySelector(`.nav-tab-btn[data-tab="${t}"]`)?.click(), tab);
        await sleep(350);
        if (tab === 'consultas') {
          await cdp.click('#btnEjemploDemoCuit');
          await sleep(200);
        }
        const m = await cdp.evalInPage(() => ({
          scrollW: document.documentElement.scrollWidth,
          innerW: window.innerWidth,
          chartHeights: [...document.querySelectorAll('.chart-wrapper')].map((w) => w.getBoundingClientRect().height).filter((h) => h > 0)
        }));
        assert(m.scrollW <= m.innerW, `Mobile 375x812 overflow on tab ${tab}: ${m.scrollW} > ${m.innerW}`);
        for (const h of m.chartHeights) {
          assert(h <= 280, `Chart wrapper height ${h}px > 280px at 375px width on tab ${tab}`);
        }
      }

      await cdp.setViewport(1440, 900, false);
      await sleep(200);
      for (const tab of ['bcra', 'indec', 'dolares', 'byma', 'comparador', 'hipotecarios', 'consultas']) {
        await cdp.click(`.nav-tab-btn[data-tab="${tab}"]`);
        await sleep(200);
        const m = await cdp.evalInPage(() => ({
          scrollW: document.documentElement.scrollWidth,
          innerW: window.innerWidth
        }));
        assert(m.scrollW <= m.innerW, `Desktop 1440x900 overflow on tab ${tab}: ${m.scrollW} > ${m.innerW}`);
      }
      cdp.assertNoGlobalViolations();
    }
  },

  // =========================================================================
  // E2: Tab BCRA Boundary & Regression Guards (6 cases)
  // =========================================================================
  {
    id: 'E2-T2-01',
    tier: 2,
    area: 'E2',
    title: 'BCRA empty manual date range resets KPIs, table & chart instead of leaving stale data',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl);
      await cdp.waitForFunction(() => document.querySelectorAll('#variablesList li[data-id]').length > 0, { timeout: 20000 });
      await cdp.click('#variablesList li[data-id]');
      await cdp.waitForFunction(() => !document.getElementById('dashboardContent')?.classList.contains('hidden'), { timeout: 20000 });

      await cdp.fill('#startDate', '1900-01-01');
      await cdp.fill('#endDate', '1900-01-02');
      await cdp.click('#applyDatesBtn');
      await sleep(250);

      const st = await cdp.evalInPage(() => ({
        latest: document.getElementById('latestValue')?.textContent?.trim(),
        max: document.getElementById('maxValue')?.textContent?.trim(),
        min: document.getElementById('minValue')?.textContent?.trim(),
        tableText: document.getElementById('tableBody')?.textContent?.trim() || '',
        chartLen: Chart.getChart('monetaryChart')?.data?.datasets?.[0]?.data?.length || 0,
        toastVisible: !document.getElementById('toast')?.classList.contains('hidden')
      }));

      assert(st.toastVisible, 'Expected warning toast for empty range');
      assert(st.latest === '-' && st.max === '-' && st.min === '-', `Stale KPIs left after empty filter: ${JSON.stringify(st)}`);
      assert(st.tableText.includes('No hay registros'), `Expected empty table message, got: ${st.tableText}`);
      assert(st.chartLen === 0, `Expected 0 chart points after empty filter, got ${st.chartLen}`);
      cdp.assertNoGlobalViolations();
    }
  },
  {
    id: 'E2-T2-02',
    tier: 2,
    area: 'E2',
    title: 'BCRA inverted dates (start > end) & empty date show warning without corrupting dashboard',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl);
      await cdp.waitForFunction(() => document.querySelectorAll('#variablesList li[data-id]').length > 0, { timeout: 20000 });
      await cdp.click('#variablesList li[data-id]');
      await cdp.waitForFunction(() => !document.getElementById('dashboardContent')?.classList.contains('hidden'), { timeout: 20000 });

      const beforeLatest = await cdp.evalInPage(() => document.getElementById('latestValue')?.textContent?.trim());

      await cdp.fill('#startDate', '2026-12-01');
      await cdp.fill('#endDate', '2025-01-01');
      await cdp.click('#applyDatesBtn');
      await sleep(150);

      let msg = await cdp.evalInPage(() => document.getElementById('toastMessage')?.textContent?.trim() || '');
      assert(msg.toLowerCase().includes('posterior'), `Expected inverted date warning toast, got: ${msg}`);

      await cdp.fill('#startDate', '');
      await cdp.click('#applyDatesBtn');
      await sleep(150);
      msg = await cdp.evalInPage(() => document.getElementById('toastMessage')?.textContent?.trim() || '');
      assert(msg.toLowerCase().includes('ambas fechas'), `Expected missing date warning toast, got: ${msg}`);

      const afterLatest = await cdp.evalInPage(() => document.getElementById('latestValue')?.textContent?.trim());
      assert(afterLatest === beforeLatest, 'Invalid date submission should not corrupt existing dashboard');
      cdp.assertNoGlobalViolations();
    }
  },
  {
    id: 'E2-T2-03',
    tier: 2,
    area: 'E2',
    title: 'BCRA async race guard: delayed variable A does not overwrite fast variable B',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl);
      await cdp.waitForFunction(() => document.querySelectorAll('#variablesList li[data-id]').length >= 2, { timeout: 20000 });

      const vars = await cdp.evalInPage(() =>
        [...document.querySelectorAll('#variablesList li[data-id]')].slice(0, 2).map((li) => ({
          id: li.getAttribute('data-id'),
          name: li.textContent.trim()
        }))
      );
      const [varA, varB] = vars;

      await cdp.setFetchInterceptor(async ({ url }) => {
        if (url.endsWith(`/api/monetarias/${varA.id}`)) {
          return {
            delayMs: 650,
            status: 200,
            body: {
              status: 200,
              results: [{ detalle: [{ fecha: '2026-01-01', valor: 11111 }, { fecha: '2026-01-02', valor: 11111 }] }]
            }
          };
        }
        if (url.endsWith(`/api/monetarias/${varB.id}`)) {
          return {
            delayMs: 40,
            status: 200,
            body: {
              status: 200,
              results: [{ detalle: [{ fecha: '2026-01-01', valor: 99999 }, { fecha: '2026-01-02', valor: 99999 }] }]
            }
          };
        }
        return null;
      });

      await cdp.click(`#variablesList li[data-id="${varA.id}"]`);
      await sleep(30);
      await cdp.click(`#variablesList li[data-id="${varB.id}"]`);
      await sleep(1000);

      const st = await cdp.evalInPage(() => ({
        title: document.getElementById('selectedVariableNameTitle')?.textContent?.trim(),
        latest: document.getElementById('latestValue')?.textContent?.trim()
      }));

      const cleanName = varB.name.replace(new RegExp(`^${varB.id}\\s*-\\s*`), '');
      assert(parseEsArNumber(st.latest) === 99999, `Stale delayed variable A overwrote B! latest=${st.latest}`);
      assert(st.title.includes(cleanName.slice(0, 10)), `Title does not match B (${varB.name}): ${st.title}`);
      cdp.assertNoGlobalViolations({
        allowAborted: (r) => r.url.endsWith(`/api/monetarias/${varA.id}`)
      });
    }
  },
  {
    id: 'E2-T2-04',
    tier: 2,
    area: 'E2',
    title: 'BCRA tooltip label uses current dataset maxIdx/minIdx after in-place update',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl);
      await cdp.waitForFunction(() => document.querySelectorAll('#variablesList li[data-id]').length >= 2, { timeout: 20000 });

      const ids = await cdp.evalInPage(() =>
        [...document.querySelectorAll('#variablesList li[data-id]')].slice(0, 2).map((li) => li.getAttribute('data-id'))
      );

      await cdp.setFetchInterceptor(async ({ url }) => {
        if (url.endsWith(`/api/monetarias/${ids[0]}`)) {
          return {
            status: 200,
            body: {
              status: 200,
              results: [{
                detalle: [
                  { fecha: '2026-01-01', valor: 500 }, // maxIdx=0
                  { fecha: '2026-01-02', valor: 200 },
                  { fecha: '2026-01-03', valor: 100 }, // minIdx=2
                  { fecha: '2026-01-04', valor: 300 }
                ]
              }]
            }
          };
        }
        if (url.endsWith(`/api/monetarias/${ids[1]}`)) {
          return {
            status: 200,
            body: {
              status: 200,
              results: [{
                detalle: [
                  { fecha: '2026-01-01', valor: 200 },
                  { fecha: '2026-01-02', valor: 50 },  // minIdx=1
                  { fecha: '2026-01-03', valor: 300 },
                  { fecha: '2026-01-04', valor: 900 }  // maxIdx=3
                ]
              }]
            }
          };
        }
        return null;
      });

      await cdp.click(`#variablesList li[data-id="${ids[0]}"]`);
      await cdp.waitForFunction(() => Chart.getChart('monetaryChart')?.data?.datasets?.[0]?.maxIdx === 0, { timeout: 10000 });

      await cdp.click(`#variablesList li[data-id="${ids[1]}"]`);
      await cdp.waitForFunction(() => Chart.getChart('monetaryChart')?.data?.datasets?.[0]?.maxIdx === 3, { timeout: 10000 });

      const tooltipOut = await cdp.evalInPage(() => {
        const ch = Chart.getChart('monetaryChart');
        const ds = ch.data.datasets[0];
        const cb = ch.options.plugins.tooltip.callbacks.label;
        return {
          atMax: cb({ raw: ds.data[ds.maxIdx], dataIndex: ds.maxIdx, dataset: ds }),
          atMin: cb({ raw: ds.data[ds.minIdx], dataIndex: ds.minIdx, dataset: ds })
        };
      });

      assert(tooltipOut.atMax.includes('(MÁX)'), `Tooltip callback used stale maxIdx closure: "${tooltipOut.atMax}"`);
      assert(tooltipOut.atMin.includes('(MÍN)'), `Tooltip callback used stale minIdx closure: "${tooltipOut.atMin}"`);
      cdp.assertNoGlobalViolations();
    }
  },
  {
    id: 'E2-T2-05',
    tier: 2,
    area: 'E2',
    title: 'BCRA search with zero matches renders .no-results and clearing restores catalog',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl);
      await cdp.waitForFunction(
        () => {
          const cnt = document.querySelectorAll('#variablesList li[data-id]').length;
          if (cnt === 0) return false;
          const prev = window.__e2ePrevVarCnt ?? -1;
          window.__e2ePrevVarCnt = cnt;
          return cnt === prev;
        },
        { timeout: 20000, interval: 100 }
      );
      const initialCount = await cdp.evalInPage(() => document.querySelectorAll('#variablesList li[data-id]').length);

      await cdp.fill('#variableSearch', 'ZZZZ_NO_EXISTE_9999');
      await cdp.waitForFunction(
        () =>
          document.querySelectorAll('#variablesList li[data-id]').length === 0 &&
          document.querySelectorAll('#variablesList li.no-results').length === 1,
        { timeout: 5000, message: 'Debounced search did not render .no-results' }
      );
      const emptyState = await cdp.evalInPage(() => ({
        items: document.querySelectorAll('#variablesList li[data-id]').length,
        noResCount: document.querySelectorAll('#variablesList li.no-results').length,
        noResText: document.querySelector('#variablesList li.no-results')?.textContent?.trim() || ''
      }));
      assert(emptyState.items === 0 && emptyState.noResCount === 1, `Expected 1 .no-results item, got ${JSON.stringify(emptyState)}`);
      assert(emptyState.noResText.includes('No se encontraron'), `Unexpected .no-results text: ${emptyState.noResText}`);

      await cdp.fill('#variableSearch', '');
      await cdp.waitForFunction(
        (cnt) => document.querySelectorAll('#variablesList li[data-id]').length === cnt,
        { timeout: 5000, args: [initialCount], message: 'Clearing search did not restore variable catalog' }
      );
      const restored = await cdp.evalInPage(() => document.querySelectorAll('#variablesList li[data-id]').length);
      assert(restored === initialCount, `Expected restored ${initialCount} items, got ${restored}`);
      cdp.assertNoGlobalViolations();
    }
  },
  {
    id: 'E2-T2-06',
    tier: 2,
    area: 'E2',
    title: 'BCRA catalog HTTP 500 error recovery via #retryVariablesBtn',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl);
      let callCount = 0;
      await cdp.setFetchInterceptor(async ({ url }) => {
        if (url.endsWith('/api/monetarias')) {
          callCount++;
          if (callCount === 1) {
            return { status: 500, body: { error: true, message: 'Simulated 500' } };
          }
          return {
            status: 200,
            body: {
              status: 200,
              results: [{ idVariable: 1, descripcion: 'Reservas Test', fecha: '2026-01-01', ultValorInformado: 30000 }]
            }
          };
        }
        return null;
      });

      await cdp.navigate(ctx.baseUrl, true);
      await cdp.waitForFunction(() => !document.getElementById('errorVariables')?.classList.contains('hidden'), { timeout: 10000 });

      const retryBtnStyle = await cdp.evalInPage(() => {
        const btn = document.getElementById('retryVariablesBtn');
        if (!btn) return null;
        const st = getComputedStyle(btn);
        const rect = btn.getBoundingClientRect();
        return {
          display: st.display,
          visibility: st.visibility,
          bg: st.backgroundColor,
          border: st.borderStyle,
          cursor: st.cursor,
          width: rect.width,
          height: rect.height
        };
      });
      assert(retryBtnStyle, '#retryVariablesBtn missing');
      assert(
        retryBtnStyle.display !== 'none' &&
          retryBtnStyle.visibility !== 'hidden' &&
          retryBtnStyle.width > 0 &&
          retryBtnStyle.height > 0,
        `#retryVariablesBtn is not visible: ${JSON.stringify(retryBtnStyle)}`
      );
      assert(retryBtnStyle.cursor === 'pointer', `Expected .btn-retry cursor=pointer, got ${retryBtnStyle.cursor}`);
      assert(
        (retryBtnStyle.bg && retryBtnStyle.bg !== 'rgba(0, 0, 0, 0)' && retryBtnStyle.bg !== 'transparent') ||
          (retryBtnStyle.border && retryBtnStyle.border !== 'none'),
        `Expected .btn-retry visible bg or border style, got ${JSON.stringify(retryBtnStyle)}`
      );

      await cdp.click('#retryVariablesBtn');
      await cdp.waitForFunction(
        () =>
          document.getElementById('errorVariables')?.classList.contains('hidden') &&
          document.querySelectorAll('#variablesList li[data-id]').length > 0,
        { timeout: 10000 }
      );
      cdp.assertNoGlobalViolations({
        allowHttp5xx: (r) => r.status === 500 && r.url.endsWith('/api/monetarias'),
        allowConsoleErrors: (e) => /Error cargando variables del BCRA|500|monetarias|Failed to load resource/i.test(e.text)
      });
    }
  },

  // =========================================================================
  // E3: Tab INDEC Boundary & Regression Guards (5 cases)
  // =========================================================================
  {
    id: 'E3-T2-01',
    tier: 2,
    area: 'E3',
    title: 'INDEC scale-aware IPC handles percentage-scaled series (2.5 instead of 0.025)',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl);
      await cdp.setFetchInterceptor(async ({ url }) => {
        if (url.includes('/api/indec/series')) {
          return {
            status: 200,
            body: buildIndecMatrix({
              dates: SAMPLE_DATES_14,
              ipcValues: Array(13).fill(2.0).concat([2.5]),
              nucleoValues: SAMPLE_DATES_14.map((_, i) => 1000 + i * 20),
              ripteValues: SAMPLE_DATES_14.map((_, i) => 1000000 + i * 25000),
              emaeDesestValues: Array(14).fill(150),
              emaeOrigValues: Array(14).fill(150)
            })
          };
        }
        return null;
      });

      await cdp.click('.nav-tab-btn[data-tab="indec"]');
      await cdp.waitForFunction(() => document.getElementById('loadingIndecOverlay')?.classList.contains('hidden'), { timeout: 15000 });

      const ipcText = await cdp.evalInPage(() => document.getElementById('ipcMensualValue')?.textContent?.trim());
      const ipcNum = parseEsArNumber(ipcText);
      assert(Math.abs(ipcNum - 2.5) < 0.1, `Expected #ipcMensualValue ~2.5% (not 250.0%), got "${ipcText}"`);
      cdp.assertNoGlobalViolations();
    }
  },
  {
    id: 'E3-T2-02',
    tier: 2,
    area: 'E3',
    title: 'INDEC renders 0.0% IPC and negative EMAE YoY (-2.4%) instead of "-"',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl);
      const emae = Array(14).fill(100);
      emae[1] = 100.0;  // 12m before index 13 (2025-02-01)
      emae[13] = 97.6;  // 2026-02-01 -> -2.4% YoY

      await cdp.setFetchInterceptor(async ({ url }) => {
        if (url.includes('/api/indec/series')) {
          return {
            status: 200,
            body: buildIndecMatrix({
              dates: SAMPLE_DATES_14,
              ipcValues: Array(14).fill(0),
              nucleoValues: SAMPLE_DATES_14.map((_, i) => 1000 + i * 10),
              ripteValues: Array(14).fill(1200000),
              emaeDesestValues: emae,
              emaeOrigValues: emae
            })
          };
        }
        return null;
      });

      await cdp.click('.nav-tab-btn[data-tab="indec"]');
      await cdp.waitForFunction(() => document.getElementById('loadingIndecOverlay')?.classList.contains('hidden'), { timeout: 15000 });
      await cdp.click('#btnShowEmae');
      await sleep(150);

      const st = await cdp.evalInPage(() => ({
        ipcM: document.getElementById('ipcMensualValue')?.textContent?.trim(),
        ipcA: document.getElementById('ipcAnualValue')?.textContent?.trim(),
        emae: document.getElementById('emaeValue')?.textContent?.trim()
      }));

      assert(st.ipcM === '0.0%', `Expected #ipcMensualValue "0.0%", got "${st.ipcM}"`);
      assert(st.ipcA === '0.0%', `Expected #ipcAnualValue "0.0%" (not "-"), got "${st.ipcA}"`);
      assert(st.emae === '-2.4%', `Expected #emaeValue "-2.4%", got "${st.emae}"`);
      cdp.assertNoGlobalViolations();
    }
  },
  {
    id: 'E3-T2-03',
    tier: 2,
    area: 'E3',
    title: 'INDEC preserves trailing nulls in RIPTE and finds latest valid value/date',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl);
      const ripte = Array(12).fill(1400000);
      ripte[11] = 1555000; // 2025-12-01
      ripte.push(null, null); // 2026-01-01 & 2026-02-01 trailing nulls

      await cdp.setFetchInterceptor(async ({ url }) => {
        if (url.includes('/api/indec/series')) {
          return {
            status: 200,
            body: buildIndecMatrix({
              dates: SAMPLE_DATES_14,
              ipcValues: Array(14).fill(0.02),
              nucleoValues: SAMPLE_DATES_14.map((_, i) => 1000 + i * 20),
              ripteValues: ripte,
              emaeDesestValues: Array(14).fill(150),
              emaeOrigValues: Array(14).fill(150)
            })
          };
        }
        return null;
      });

      await cdp.click('.nav-tab-btn[data-tab="indec"]');
      await cdp.waitForFunction(() => document.getElementById('loadingIndecOverlay')?.classList.contains('hidden'), { timeout: 15000 });
      await cdp.click('#btnShowSalarios');
      await sleep(150);

      const st = await cdp.evalInPage(() => ({
        ripteVal: document.getElementById('ripteValue')?.textContent?.trim(),
        ripteDate: document.getElementById('ripteDate')?.textContent?.trim(),
        salariosData: Chart.getChart('indecChart')?.data?.datasets?.[0]?.data || []
      }));

      assert(parseEsArNumber(st.ripteVal) === 1555000, `Expected last valid RIPTE 1555000, got ${st.ripteVal}`);
      assert(st.ripteDate.includes('12/2025'), `Expected RIPTE date 12/2025, got ${st.ripteDate}`);
      assert(!st.ripteVal.includes('NaN'), 'RIPTE rendered NaN');
      cdp.assertNoGlobalViolations();
    }
  },
  {
    id: 'E3-T2-04',
    tier: 2,
    area: 'E3',
    title: 'INDEC inverted manual dates & empty date show warning without breaking chart',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl);
      await cdp.click('.nav-tab-btn[data-tab="indec"]');
      await cdp.waitForFunction(() => document.getElementById('loadingIndecOverlay')?.classList.contains('hidden'), { timeout: 20000 });

      await cdp.fill('#indecStartDate', '2026-01-01');
      await cdp.fill('#indecEndDate', '2024-01-01');
      await cdp.click('#applyIndecDatesBtn');
      await sleep(150);

      let toast = await cdp.evalInPage(() => document.getElementById('toastMessage')?.textContent?.trim() || '');
      assert(toast.toLowerCase().includes('posterior'), `Expected inverted date toast, got: ${toast}`);

      await cdp.fill('#indecStartDate', '');
      await cdp.click('#applyIndecDatesBtn');
      await sleep(150);
      toast = await cdp.evalInPage(() => document.getElementById('toastMessage')?.textContent?.trim() || '');
      assert(toast.toLowerCase().includes('ambas fechas'), `Expected empty date toast, got: ${toast}`);

      const pts = await cdp.evalInPage(() => Chart.getChart('indecChart')?.data?.labels?.length || 0);
      assert(pts > 0, 'Chart should stay intact after invalid date input');
      cdp.assertNoGlobalViolations();
    }
  },
  {
    id: 'E3-T2-05',
    tier: 2,
    area: 'E3',
    title: 'INDEC single-month window (2025-06-01..2025-06-01) renders cleanly with zero NaNs',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl);
      await cdp.click('.nav-tab-btn[data-tab="indec"]');
      await cdp.waitForFunction(() => document.getElementById('loadingIndecOverlay')?.classList.contains('hidden'), { timeout: 20000 });

      await cdp.fill('#indecStartDate', '2025-06-01');
      await cdp.fill('#indecEndDate', '2025-06-01');
      await cdp.click('#applyIndecDatesBtn');
      await sleep(150);

      for (const btn of ['#btnShowIpc', '#btnShowEmae', '#btnShowSalarios']) {
        await cdp.click(btn);
        await sleep(120);
        const check = await cdp.evalInPage(() => {
          const ch = Chart.getChart('indecChart');
          const allVals = (ch?.data?.datasets || []).flatMap((ds) => ds.data || []);
          return {
            len: ch?.data?.labels?.length || 0,
            hasNaN: allVals.some((v) => typeof v === 'number' && Number.isNaN(v))
          };
        });
        assert(check.len === 1 && !check.hasNaN, `Single-month window failed on ${btn}: ${JSON.stringify(check)}`);
      }
      cdp.assertNoGlobalViolations();
    }
  },

  // =========================================================================
  // E4: Tab Dólares & Cripto Boundary & Regression Guards (6 cases)
  // =========================================================================
  {
    id: 'E4-T2-01',
    tier: 2,
    area: 'E4',
    title: 'Dólar CCL parses Data912 CCL_close / CCL_mark instead of falling back to $1.240,00',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl);
      await cdp.setFetchInterceptor(async ({ url }) => {
        if (url.includes('/api/mercado/cotizaciones-live')) {
          return {
            status: 200,
            body: {
              status: 200,
              fetchedAt: new Date().toISOString(),
              isFallback: false,
              live: {
                oficial: 1450,
                mep: 1520,
                ccl: 1715.96,
                blueCompra: 1500,
                blueVenta: 1525,
                mayorista: 1420,
                euro: 1680,
                real: 270,
                cripto: 1550
              },
              sources: { ccl: 'data912' }
            }
          };
        }
        if (url.includes('/api/mercado/live/ccl')) {
          return {
            status: 200,
            body: [{ ticker_usa: 'LOMA', CCL_close: 1708.18, CCL_mark: 1715.96 }]
          };
        }
        return null;
      });

      await cdp.click('.nav-tab-btn[data-tab="dolares"]');
      await cdp.waitForFunction(() => document.getElementById('loadingDolaresOverlay')?.classList.contains('hidden'), { timeout: 20000 });

      const st = await cdp.evalInPage(() => ({
        ccl: document.getElementById('dolarCclValue')?.textContent?.trim(),
        brechaCcl: document.getElementById('brechaCclValue')?.textContent?.trim()
      }));
      const num = parseEsArNumber(st.ccl);
      assert(st.ccl !== '$1.240,00' && (Math.abs(num - 1708.18) < 10 || Math.abs(num - 1715.96) < 10), `Expected CCL ~1708.18 or 1715.96, got ${st.ccl}`);
      assert(!st.brechaCcl.includes('NaN'), `Invalid brechaCcl: ${st.brechaCcl}`);
      cdp.assertNoGlobalViolations();
    }
  },
  {
    id: 'E4-T2-02',
    tier: 2,
    area: 'E4',
    title: 'Dólar Cripto recovers from CriptoYa venta:0 via usdt/ars or MEP fallback (never $0,00)',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl);
      await cdp.setFetchInterceptor(async ({ url }) => {
        if (url.includes('/api/mercado/cotizaciones-live')) {
          return {
            status: 200,
            body: {
              status: 200,
              fetchedAt: new Date().toISOString(),
              isFallback: false,
              live: {
                oficial: 1450,
                mep: 1520,
                ccl: 1545,
                blueCompra: 1500,
                blueVenta: 1525,
                mayorista: 1420,
                euro: 1680,
                real: 270,
                cripto: 0
              },
              sources: {}
            }
          };
        }
        if (url.includes('/api/criptoya/dolar')) {
          return {
            status: 200,
            body: {
              status: 200,
              results: {
                cripto: { compra: 0, venta: 0, precio: 0 },
                brechas: { criptoVsOficial: -100 }
              }
            }
          };
        }
        if (url.includes('/api/criptoya/cripto/usdt/ars')) {
          return {
            status: 200,
            body: { status: 200, results: { ask: 1640, bid: 1610 }, ask: 1640, bid: 1610 }
          };
        }
        return null;
      });

      await cdp.click('.nav-tab-btn[data-tab="dolares"]');
      await cdp.waitForFunction(() => document.getElementById('loadingDolaresOverlay')?.classList.contains('hidden'), { timeout: 20000 });
      await sleep(300);

      const st = await cdp.evalInPage(() => ({
        cripto: document.getElementById('dolarCriptoValue')?.textContent?.trim(),
        brecha: document.getElementById('brechaCriptoValue')?.textContent?.trim()
      }));
      assert(st.cripto !== '$0,00' && parseEsArNumber(st.cripto) > 0, `Dólar Cripto rendered zero: ${st.cripto}`);
      assert(!st.brecha.includes('-100%'), `Dólar Cripto rendered broken brecha: ${st.brecha}`);
      cdp.assertNoGlobalViolations();
    }
  },
  {
    id: 'E4-T2-03',
    tier: 2,
    area: 'E4',
    title: 'Light theme Dólar Oficial BNA chart line stays dark across initial load & renderChart() updates',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl, { theme: 'light' });
      await cdp.click('.nav-tab-btn[data-tab="dolares"]');
      await cdp.waitForFunction(() => document.getElementById('loadingDolaresOverlay')?.classList.contains('hidden'), { timeout: 20000 });

      const getOficialColor = () =>
        cdp.evalInPage(() => {
          const ds = Chart.getChart('dolaresChart')?.data?.datasets?.find((d) => d.label.includes('Oficial'));
          return ds ? ds.borderColor : null;
        });

      const initialColor = await getOficialColor();
      assert(initialColor && initialColor.toLowerCase() !== '#ffffff', `Initial Light theme Oficial borderColor is white: ${initialColor}`);

      // Trigger renderChart() updates via checkbox toggle and range pill
      await cdp.click('#chkMep');
      await sleep(100);
      await cdp.click('#chkMep');
      await sleep(100);
      await cdp.click('#dolaresRanges .range-btn[data-days="365"]');
      await sleep(150);

      const updatedColor = await getOficialColor();
      assert(
        updatedColor && updatedColor.toLowerCase() !== '#ffffff' && updatedColor.toLowerCase() !== '#f8fafc',
        `Light theme Oficial borderColor reverted to white after renderChart() update: ${updatedColor}`
      );

      // Verify Dark theme restores #ffffff
      await cdp.click('#themeToggleBtn');
      await sleep(150);
      const darkColor = await getOficialColor();
      assert(darkColor && darkColor.toLowerCase() === '#ffffff', `Dark theme Oficial borderColor should be #ffffff, got ${darkColor}`);
      cdp.assertNoGlobalViolations();
    }
  },
  {
    id: 'E4-T2-04',
    tier: 2,
    area: 'E4',
    title: 'BYMA historicals delayed 8s do not block Dólares table/chart rendering (<2.5s)',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl);
      await cdp.setFetchInterceptor(async ({ url }) => {
        if (url.includes('/api/byma/historico/')) {
          return { delayMs: 8000 };
        }
        return null;
      });

      const t0 = Date.now();
      await cdp.click('.nav-tab-btn[data-tab="dolares"]');
      await cdp.waitForFunction(
        () =>
          document.getElementById('loadingDolaresOverlay')?.classList.contains('hidden') &&
          document.querySelectorAll('#dolaresTableBody tr').length > 1,
        { timeout: 15000, message: 'Dólares blocked waiting for slow BYMA historicals' }
      );
      const elapsed = Date.now() - t0;
      assert(elapsed < 2500, `Dólares took ${elapsed}ms (>=2500ms) waiting for BYMA historicals`);
      await cdp.clearFetchInterceptor();
      // Do not wait 8s for aborted background BYMA historicals calls
      cdp.assertNoGlobalViolations({ allowAborted: (r) => r.url.includes('/api/byma/historico/') });
    }
  },
  {
    id: 'E4-T2-05',
    tier: 2,
    area: 'E4',
    title: 'Dólares tooltip formats 0 and decimal es-AR values cleanly + inverted date filter warning',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl);
      await cdp.click('.nav-tab-btn[data-tab="dolares"]');
      await cdp.waitForFunction(() => Chart.getChart('dolaresChart') != null, { timeout: 20000 });

      const tip = await cdp.evalInPage(() => {
        const ch = Chart.getChart('dolaresChart');
        const ds = ch.data.datasets[0];
        const cb = ch.options.plugins.tooltip.callbacks.label;
        return {
          zero: cb({ raw: 0, dataIndex: 0, dataset: ds }),
          val: cb({ raw: 1582.68, dataIndex: 0, dataset: ds })
        };
      });

      assert(tip.zero.includes('0,00') && !tip.zero.includes(': -'), `Tooltip formatted raw=0 as '-': "${tip.zero}"`);
      assert(tip.val.includes('1.582,68'), `Tooltip did not use es-AR decimal comma: "${tip.val}"`);

      await cdp.fill('#dolaresStartDate', '2026-12-01');
      await cdp.fill('#dolaresEndDate', '2025-01-01');
      await cdp.click('#applyDolaresDatesBtn');
      await sleep(150);
      const toast = await cdp.evalInPage(() => document.getElementById('toastMessage')?.textContent?.trim() || '');
      assert(toast.toLowerCase().includes('posterior'), `Expected inverted date warning, got: ${toast}`);
      cdp.assertNoGlobalViolations();
    }
  },
  {
    id: 'E4-T2-06',
    tier: 2,
    area: 'E4',
    title: 'Unchecking all 4 Dólares checkboxes renders 0 datasets without Chart plugin crash',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl);
      await cdp.click('.nav-tab-btn[data-tab="dolares"]');
      await cdp.waitForFunction(() => document.getElementById('loadingDolaresOverlay')?.classList.contains('hidden'), { timeout: 20000 });

      for (const id of ['#chkOficial', '#chkMep', '#chkBlueCompra', '#chkBlueVenta']) {
        await cdp.click(id);
      }
      await sleep(150);

      const dsLen = await cdp.evalInPage(() => Chart.getChart('dolaresChart')?.data?.datasets?.length ?? -1);
      assert(dsLen === 0, `Expected 0 datasets when all checkboxes unchecked, got ${dsLen}`);

      await cdp.click('#chkMep');
      await sleep(100);
      cdp.assertNoGlobalViolations();
    }
  },

  // =========================================================================
  // E5: Tab BYMA Boundary & Regression Guards (6 cases)
  // =========================================================================
  {
    id: 'E5-T2-01',
    tier: 2,
    area: 'E5',
    title: 'BYMA Cash Flow excludes expired TX26/S31O4 coupons & keeps only >= today for AL30/TX28',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl);
      await cdp.setFetchInterceptor(async ({ url }) => {
        if (url.includes('/api/byma/panel/public-bonds')) {
          return {
            status: 200,
            body: {
              marketOpen: false,
              isFallback: true,
              data: [
                { symbol: 'AL30', description: 'Bono Rep. Argentina 2030', trade: 75000, imbalance: 0.01, volumeAmount: 900000, denominationCcy: 'ARS', category: 'soberano_usd' },
                { symbol: 'TX26', description: 'Boncer 2026 (Vencido)', trade: 1800, imbalance: 0, volumeAmount: 100000, denominationCcy: 'ARS', category: 'soberano_cer' },
                { symbol: 'S31O4', description: 'Lecap Oct 2024 (Vencida)', trade: 150, imbalance: 0, volumeAmount: 50000, denominationCcy: 'ARS', category: 'lecap' },
                { symbol: 'TX28', description: 'Boncer 2028', trade: 2100, imbalance: 0.02, volumeAmount: 400000, denominationCcy: 'ARS', category: 'soberano_cer' }
              ]
            }
          };
        }
        if (url.includes('/api/byma/bond-info/S31O4') || url.includes('/api/byma/bond-info/TX26') || url.includes('/api/byma/bond-info/TX28')) {
          return { status: 200, body: { data: [] } };
        }
        if (url.includes('/api/byma/historico/S31O4') || url.includes('/api/byma/historico/TX26') || url.includes('/api/byma/historico/TX28')) {
          return { status: 200, body: { s: 'no_data', t: [], c: [] } };
        }
        return null;
      });
      await cdp.click('.nav-tab-btn[data-tab="byma"]');
      await cdp.waitForFunction(() => document.querySelector('#bymaTableBody tr[data-symbol="TX26"]') !== null, { timeout: 20000 });

      const todayIso = new Date().toISOString().slice(0, 10);

      await cdp.click('#bymaTableBody tr[data-symbol="TX26"]');
      await sleep(250);
      const tx26Text = await cdp.evalInPage(() => document.getElementById('bonoCashFlowBody')?.textContent?.trim() || '');
      assert(
        tx26Text.includes('No hay cupones de cobro futuros proyectados'),
        `Expired TX26 (2026-11-09) still displayed cash flows: ${tx26Text}`
      );

      const hasS31 = await cdp.evalInPage(() => !!document.querySelector('#bymaTableBody tr[data-symbol="S31O4"]'));
      assert(hasS31, 'Expected S31O4 row in #bymaTableBody');
      await cdp.click('#bymaTableBody tr[data-symbol="S31O4"]');
      await sleep(200);
      const s31Text = await cdp.evalInPage(() => document.getElementById('bonoCashFlowBody')?.textContent?.trim() || '');
      assert(
        s31Text.includes('No hay cupones de cobro futuros proyectados'),
        `Expired S31O4 (2024-10-31) still displayed cash flows: ${s31Text}`
      );

      await cdp.click('#bymaTableBody tr[data-symbol="TX28"]');
      await sleep(250);
      const tx28Dates = await cdp.evalInPage(() =>
        [...document.querySelectorAll('#bonoCashFlowBody tr td:first-child')].map((td) => td.textContent.trim())
      );
      assert(tx28Dates.length >= 2, 'Expected TX28 future cash flows');
      for (const d of tx28Dates) {
        const [dd, mm, yyyy] = d.split('/');
        const iso = `${yyyy}-${mm}-${dd}`;
        assert(iso >= todayIso, `Cash flow date ${iso} is before today ${todayIso}`);
      }
      cdp.assertNoGlobalViolations();
    }
  },
  {
    id: 'E5-T2-02',
    tier: 2,
    area: 'E5',
    title: 'BYMA empty historical series (S31O4) clears chart & shows Spanish empty-state message',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl);
      await cdp.setFetchInterceptor(async ({ url }) => {
        if (url.includes('/api/byma/panel/public-bonds')) {
          return {
            status: 200,
            body: {
              marketOpen: false,
              isFallback: true,
              data: [
                { symbol: 'AL30', description: 'Bono Rep. Argentina 2030', trade: 75000, imbalance: 0.01, volumeAmount: 900000, denominationCcy: 'ARS', category: 'soberano_usd' },
                { symbol: 'S31O4', description: 'Lecap Oct 2024 (Vencida)', trade: 150, imbalance: 0, volumeAmount: 50000, denominationCcy: 'ARS', category: 'lecap' }
              ]
            }
          };
        }
        if (url.includes('/api/byma/bond-info/S31O4')) {
          return { status: 200, body: { data: [] } };
        }
        if (url.includes('/api/byma/historico/S31O4')) {
          return { status: 200, body: { s: 'no_data', t: [], c: [] } };
        }
        return null;
      });
      await cdp.click('.nav-tab-btn[data-tab="byma"]');
      await cdp.waitForFunction(() => document.querySelector('#bymaTableBody tr[data-symbol="S31O4"]') !== null, { timeout: 20000 });

      // Ensure empty historical from API too if BYMA returns none
      await cdp.click('#bymaTableBody tr[data-symbol="S31O4"]');
      await cdp.waitForFunction(
        () =>
          document.getElementById('bymaBonoName')?.textContent?.trim() === 'S31O4' &&
          !document.getElementById('bymaChartEmptyState')?.classList.contains('hidden'),
        { timeout: 5000 }
      ).catch(() => {});

      const st = await cdp.evalInPage(() => {
        const canvas = document.getElementById('bymaBonoChart');
        const emptyEl = document.getElementById('bymaChartEmptyState');
        const wrapper = canvas?.parentElement;
        const emptyVisible = emptyEl
          ? !emptyEl.classList.contains('hidden') && getComputedStyle(emptyEl).display !== 'none'
          : false;
        const canvasHidden = canvas
          ? canvas.classList.contains('hidden') || getComputedStyle(canvas).display === 'none'
          : false;
        return {
          chartExists: !!Chart.getChart(canvas),
          wrapperText: wrapper?.textContent?.trim() || '',
          emptyVisible,
          canvasHidden,
          emptyText: emptyEl?.textContent?.trim() || ''
        };
      });
      assert(!st.chartExists, 'Previous Chart.js instance should be cleared when history is empty');
      assert(st.canvasHidden, '#bymaBonoChart should be hidden when historical series is empty');
      assert(st.emptyVisible, '#bymaChartEmptyState should be visible when historical series is empty');
      assert(
        /sin (?:datos|serie)|no hay datos|no disponible|hist[oó]ric[ao]/i.test(st.emptyText || st.wrapperText),
        `Expected explicit Spanish empty-state message in chart container, got: "${st.emptyText || st.wrapperText}"`
      );
      cdp.assertNoGlobalViolations();
    }
  },
  {
    id: 'E5-T2-03',
    tier: 2,
    area: 'E5',
    title: 'BYMA chart X-axis labels include year when range > 180d or crosses year boundary',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl);
      await cdp.click('.nav-tab-btn[data-tab="byma"]');
      await cdp.waitForFunction(() => Chart.getChart('bymaBonoChart')?.data?.labels?.length > 0, { timeout: 20000 });

      await cdp.click('#bymaChartRanges button[data-days="365"]');
      await sleep(150);
      const labels = await cdp.evalInPage(() => Chart.getChart('bymaBonoChart')?.data?.labels || []);
      assert(labels.length > 0, 'Expected chart labels');
      assert(labels.some((l) => /\d{2}\/\d{2}\/\d{2,4}/.test(String(l))), `Expected year in >180d X-axis labels, sample: ${labels.slice(0, 5)}`);
      cdp.assertNoGlobalViolations();
    }
  },
  {
    id: 'E5-T2-04',
    tier: 2,
    area: 'E5',
    title: 'BYMA non-matching search shows 0 species & centered Spanish empty-state row',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl);
      await cdp.click('.nav-tab-btn[data-tab="byma"]');
      await cdp.waitForFunction(() => document.querySelectorAll('#bymaTableBody tr[data-symbol]').length > 0, { timeout: 20000 });

      await cdp.fill('#bymaSearchInput', 'BONO_FANTASMA_XYZ');
      await cdp.waitForFunction(
        () => (document.getElementById('bymaCountBadge')?.textContent?.trim() || '').startsWith('0 especies'),
        { timeout: 5000, message: 'Debounced #bymaSearchInput did not update #bymaCountBadge to 0 especies' }
      );

      const st = await cdp.evalInPage(() => {
        const td = document.querySelector('#bymaTableBody td');
        return {
          badge: document.getElementById('bymaCountBadge')?.textContent?.trim() || '',
          text: td?.textContent?.trim() || '',
          align: td ? getComputedStyle(td).textAlign : ''
        };
      });
      assert(st.badge.startsWith('0 especies'), `Expected "0 especies encontradas", got "${st.badge}"`);
      assert(st.text.includes('No se encontraron especies'), `Unexpected empty message: ${st.text}`);
      assert(st.align === 'center', `Expected .text-center computed textAlign=center, got ${st.align}`);
      cdp.assertNoGlobalViolations();
    }
  },
  {
    id: 'E5-T2-05',
    tier: 2,
    area: 'E5',
    title: 'BYMA rapid bond clicks race guard: delayed uncached AE38 does not overwrite TX28 sheet',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl);
      await cdp.click('.nav-tab-btn[data-tab="byma"]');
      await cdp.waitForFunction(
        () =>
          document.querySelector('#bymaTableBody tr[data-symbol="AE38"]') !== null &&
          document.querySelector('#bymaTableBody tr[data-symbol="TX28"]') !== null,
        { timeout: 20000 }
      );

      let interceptCount = 0;
      await cdp.setFetchInterceptor(async ({ url }) => {
        if (url.includes('/api/byma/bond-info/AE38')) {
          interceptCount++;
          return {
            delayMs: 600,
            status: 200,
            body: { data: [{ codigoIsin: 'WRONG_AE38_ISIN', denominacion: 'WRONG AE38' }] }
          };
        }
        return null;
      });

      await cdp.click('#bymaTableBody tr[data-symbol="AE38"]');
      await sleep(25);
      await cdp.click('#bymaTableBody tr[data-symbol="GD30"]');
      await sleep(25);
      await cdp.click('#bymaTableBody tr[data-symbol="TX28"]');
      await sleep(850);

      assert(
        interceptCount >= 1,
        `Expected delayed /api/byma/bond-info/AE38 interceptor to fire (interceptCount=${interceptCount}); cache masked race test`
      );

      const st = await cdp.evalInPage(() => ({
        name: document.getElementById('bymaBonoName')?.textContent?.trim(),
        isin: document.getElementById('bonoIsin')?.textContent?.trim(),
        desc: document.getElementById('bymaBonoDesc')?.textContent?.trim()
      }));
      assert(st.name === 'TX28', `Expected #bymaBonoName=TX28, got ${st.name}`);
      assert(
        st.isin !== 'WRONG_AE38_ISIN' && !st.desc.includes('WRONG AE38'),
        `Delayed AE38 overwrote TX28 technical sheet! ${JSON.stringify(st)}`
      );
      cdp.assertNoGlobalViolations();
    }
  },
  {
    id: 'E5-T2-06',
    tier: 2,
    area: 'E5',
    title: 'BYMA uses valid FA Free icon (not fa-chart-line-up) & no fake hardcoded prices in HTML',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl);
      const htmlRes = await fetch(ctx.baseUrl);
      const rawHtml = await htmlRes.text();

      const hasBrokenFa = rawHtml.includes('fa-chart-line-up');
      const hasFakeStaticPrice = rawHtml.includes('$85.300,00') || rawHtml.includes('490 pts');

      await cdp.click('.nav-tab-btn[data-tab="byma"]');
      await sleep(150);
      const iconClass = await cdp.evalInPage(() => document.querySelector('#cardRiesgoPais i')?.className || '');

      assert(!hasBrokenFa && !iconClass.includes('fa-chart-line-up'), `Broken FA Pro icon fa-chart-line-up present (${iconClass})`);
      assert(!hasFakeStaticPrice, 'Hardcoded fake placeholder prices ($85.300,00 / 490 pts) still in static HTML');
      cdp.assertNoGlobalViolations();
    }
  },

  // =========================================================================
  // E6: Tab Comparador & Hipotecarios Boundary & Regression Guards (5 cases)
  // =========================================================================
  {
    id: 'E6-T2-01',
    tier: 2,
    area: 'E6',
    title: 'Hipotecarios updates #hipoValorUvaLabel dynamically from API valorUvaReferencia (2450.75)',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl);
      await cdp.setFetchInterceptor(async ({ url }) => {
        if (url.includes('/api/transparencia/hipotecarios')) {
          return {
            status: 200,
            body: {
              status: 200,
              valorUvaReferencia: 2450.75,
              results: [{
                id: 'bna',
                entidad: 'Banco de la Nación Argentina (BNA)',
                linea: '+Hogares',
                tipo: 'Público',
                tnaClientes: 4.5,
                tnaNoClientes: 8.0,
                plazoMaxAnos: 30,
                plazoMaxMeses: 360,
                ltvMax: 80,
                montoMaximoTexto: '$ 350.000.000',
                relacionCuotaIngreso: 25,
                sitioWeb: 'https://www.bna.com.ar'
              }]
            }
          };
        }
        return null;
      });

      await cdp.click('.nav-tab-btn[data-tab="hipotecarios"]');
      await cdp.waitForFunction(() => document.getElementById('loadingComparadorOverlay')?.classList.contains('hidden'), { timeout: 15000 });

      const st = await cdp.evalInPage(() => ({
        uvaLabel: document.getElementById('hipoValorUvaLabel')?.textContent?.trim(),
        loanText: document.getElementById('simMontoPrestamo')?.textContent?.trim(),
        uvasText: document.getElementById('simMontoUvas')?.textContent?.trim()
      }));

      assert(Math.abs(parseEsArNumber(st.uvaLabel) - 2450.75) < 0.05, `Expected #hipoValorUvaLabel=$2.450,75, got ${st.uvaLabel}`);
      const expectedUvas = Math.round(parseEsArNumber(st.loanText) / 2450.75);
      const uiUvas = parseEsArNumber(st.uvasText);
      assert(Math.abs(uiUvas - expectedUvas) <= 2, `Expected ~${expectedUvas} UVAs, got ${st.uvasText}`);
      cdp.assertNoGlobalViolations();
    }
  },
  {
    id: 'E6-T2-02',
    tier: 2,
    area: 'E6',
    title: 'Hipotecarios boundary property values (10000, 2000000, empty) avoid NaN/Infinity',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl);
      await cdp.click('.nav-tab-btn[data-tab="hipotecarios"]');
      await cdp.waitForFunction(() => document.querySelectorAll('#hipotecariosTableBody tr').length > 0, { timeout: 20000 });

      for (const val of ['10000', '2000000', '']) {
        await cdp.fill('#hipoValorPropiedad', val);
        await sleep(180);
        const st = await cdp.evalInPage(() => ({
          loan: document.getElementById('simMontoPrestamo')?.textContent?.trim() || '',
          cuota: document.getElementById('simCuotaInicial')?.textContent?.trim() || ''
        }));
        assert(!st.loan.includes('NaN') && !st.loan.includes('Infinity'), `Invalid loan for input="${val}": ${st.loan}`);
        assert(!st.cuota.includes('NaN') && !st.cuota.includes('Infinity'), `Invalid cuota for input="${val}": ${st.cuota}`);
        assert(parseEsArNumber(st.cuota) > 0, `Cuota dropped to 0 for input="${val}": ${st.cuota}`);
      }
      cdp.assertNoGlobalViolations();
    }
  },
  {
    id: 'E6-T2-03',
    tier: 2,
    area: 'E6',
    title: 'Hipotecarios handles 0% TNA (rMensual === 0) without returning $0 cuota',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl);
      await cdp.setFetchInterceptor(async ({ url }) => {
        if (url.includes('/api/transparencia/hipotecarios')) {
          return {
            status: 200,
            body: {
              status: 200,
              valorUvaReferencia: 2200,
              results: [{
                id: 'zero_rate',
                entidad: 'Banco Tasa Cero',
                linea: 'UVA 0%',
                tipo: 'Público',
                tnaClientes: 0,
                tnaNoClientes: 0,
                plazoMaxAnos: 20,
                plazoMaxMeses: 240,
                ltvMax: 80,
                montoMaximoTexto: 'Sin tope',
                relacionCuotaIngreso: 25,
                sitioWeb: 'https://example.com'
              }]
            }
          };
        }
        return null;
      });

      await cdp.click('.nav-tab-btn[data-tab="hipotecarios"]');
      await cdp.waitForFunction(() => document.querySelectorAll('#hipotecariosTableBody tr').length > 0, { timeout: 15000 });

      const cuota = await cdp.evalInPage(() => document.querySelector('#hipotecariosTableBody .hipo-cuota-sim')?.textContent?.trim());
      assert(parseEsArNumber(cuota) > 0, `0% TNA bank returned $0 cuota (${cuota}) due to rMensual === 0 bug`);
      cdp.assertNoGlobalViolations();
    }
  },
  {
    id: 'E6-T2-04',
    tier: 2,
    area: 'E6',
    title: 'Comparador & Hipotecarios empty search renders centered .text-center row across all 5 subtabs',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl);
      await cdp.click('.nav-tab-btn[data-tab="comparador"]');
      await cdp.waitForFunction(() => document.getElementById('loadingComparadorOverlay')?.classList.contains('hidden'), { timeout: 20000 });

      await cdp.fill('#bankSearchInput', 'BANCO_INEXISTENTE_999');
      await cdp.waitForFunction(
        () => {
          const rows = document.querySelectorAll('#plazosFijosTableBody tr');
          return rows.length === 1 && rows[0].querySelector('td')?.hasAttribute('colspan');
        },
        { timeout: 5000, message: 'Debounced #bankSearchInput did not render empty state row' }
      );

      const subtabs = [
        { btn: '#btnShowPlazosFijos', tbody: '#plazosFijosTableBody' },
        { btn: '#btnShowComisiones', tbody: '#comisionesTableBody' },
        { btn: '#btnShowPrestamos', tbody: '#prestamosTableBody' },
        { btn: '#btnShowCuentasRemuneradas', tbody: '#cuentasRemuneradasTableBody' },
        { btn: '#btnShowHipotecarios', tbody: '#hipotecariosTableBody' }
      ];

      for (const st of subtabs) {
        await cdp.click(st.btn);
        await cdp.waitForFunction(
          (tb) => document.querySelector(`${tb} td`) !== null,
          { timeout: 10000, args: [st.tbody], message: `Empty state row did not render in ${st.tbody}` }
        );
        const res = await cdp.evalInPage((tb) => {
          const rows = document.querySelectorAll(`${tb} tr`);
          const td = document.querySelector(`${tb} td`);
          return {
            rowCount: rows.length,
            hasColspan: td?.hasAttribute('colspan') || false,
            text: td?.textContent?.trim() || '',
            align: td ? getComputedStyle(td).textAlign : ''
          };
        }, st.tbody);
        assert(res.rowCount === 1 && res.hasColspan, `Expected single colspan empty-state row in ${st.tbody}, got rowCount=${res.rowCount}`);
        assert(res.text.length > 0, `Empty state missing in ${st.tbody}`);
        assert(res.align === 'center', `Empty state in ${st.tbody} is not text-align:center (got ${res.align})`);
      }
      cdp.assertNoGlobalViolations();
    }
  },
  {
    id: 'E6-T2-05',
    tier: 2,
    area: 'E6',
    title: 'Comparador & Hipotecarios escapeHtml prevents XSS execution from API strings',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl);
      const xss = '<img src=x onerror="window.__xss=1">';
      await cdp.setFetchInterceptor(async ({ url }) => {
        if (url.includes('/api/finanzas/plazos-fijos/panel')) {
          return {
            status: 200,
            body: {
              status: 200,
              results: {
                tradicionales: [{ entidad: xss, tnaClientes: 35, tnaNoClientes: 35, temClientes: 2.88, teaClientes: 41.2 }],
                uvaPrecancelable: [],
                resumen: { promedioTnaClientes: 35, mejorBancoClientes: { entidad: xss, tna: 35 } },
                referenciasBcra: {}
              }
            }
          };
        }
        if (url.includes('/api/bcra-transparencia/PlazosFijos')) {
          return {
            status: 200,
            body: { status: 200, results: [{ entidad: xss, tnaClientes: 35, tnaNoClientes: 35 }] }
          };
        }
        if (url.includes('/api/transparencia/hipotecarios')) {
          return {
            status: 200,
            body: {
              status: 200,
              valorUvaReferencia: 2200,
              results: [{
                id: 'xss_bank',
                entidad: xss,
                linea: 'Linea XSS',
                tipo: 'Privado',
                tnaClientes: 5,
                tnaNoClientes: 7,
                plazoMaxAnos: 20,
                plazoMaxMeses: 240,
                ltvMax: 75,
                montoMaximoTexto: 'Sin tope',
                relacionCuotaIngreso: 25,
                sitioWeb: 'https://example.com'
              }]
            }
          };
        }
        return null;
      });

      await cdp.click('.nav-tab-btn[data-tab="comparador"]');
      await cdp.waitForFunction(() => document.querySelectorAll('#plazosFijosTableBody tr').length > 0, { timeout: 15000 });
      await cdp.click('.nav-tab-btn[data-tab="hipotecarios"]');
      await sleep(200);

      const xssCheck = await cdp.evalInPage(() => ({
        executed: window.__xss === 1,
        pfText: document.querySelector('#plazosFijosTableBody')?.textContent || '',
        hipoText: document.querySelector('#hipotecariosTableBody')?.textContent || ''
      }));
      assert(!xssCheck.executed, 'XSS payload executed via bank entidad!');
      assert(xssCheck.pfText.includes('<img') && xssCheck.hipoText.includes('<img'), 'Expected literal escaped XSS string');
      cdp.assertNoGlobalViolations();
    }
  },

  // =========================================================================
  // E7: Tab Consultas Boundary & Regression Guards (6 cases)
  // =========================================================================
  {
    id: 'E7-T2-01',
    tier: 2,
    area: 'E7',
    title: 'Consultas client-side CUIT validation blocks invalid CUITs with zero API calls',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl);
      await cdp.click('.nav-tab-btn[data-tab="consultas"]');
      await sleep(150);

      const initialApiCount = cdp.apiResponses.filter((r) => r.url.includes('/api/bcra-deudores/')).length;
      for (const bad of ['', '2030', 'abc', '20300000009']) {
        await cdp.evalInPage(() => document.getElementById('cuitErrorText')?.classList.add('hidden'));
        await cdp.fill('#cuitInput', bad);
        await cdp.pressKey('Enter');
        await sleep(100);
        const st = await cdp.evalInPage(() => ({
          errVisible: !document.getElementById('cuitErrorText')?.classList.contains('hidden'),
          resHidden: document.getElementById('deudoresResultContainer')?.classList.contains('hidden')
        }));
        assert(st.errVisible && st.resHidden, `Invalid CUIT "${bad}" was not blocked by client-side validation`);
      }

      const afterApiCount = cdp.apiResponses.filter((r) => r.url.includes('/api/bcra-deudores/')).length;
      assert(afterApiCount === initialApiCount, `Expected 0 /api/bcra-deudores/ requests for invalid CUITs, saw ${afterApiCount - initialApiCount}`);
      cdp.assertNoGlobalViolations();
    }
  },
  {
    id: 'E7-T2-02',
    tier: 2,
    area: 'E7',
    title: 'Consultas Deudores HTTP 503 maintenance shows error card & recovers via #btnCargarDemoDeudor',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl);
      await cdp.setFetchInterceptor(async ({ url }) => {
        if (url.includes('/api/bcra-deudores/')) {
          return {
            status: 503,
            body: { status: 503, error: true, message: 'El servicio se encuentra en mantenimiento (503).' }
          };
        }
        return null;
      });

      await cdp.click('.nav-tab-btn[data-tab="consultas"]');
      await sleep(150);
      await cdp.fill('#cuitInput', '20300000003');
      await cdp.click('#btnConsultarDeudor');

      await cdp.waitForFunction(() => !document.getElementById('deudoresErrorContainer')?.classList.contains('hidden'), { timeout: 10000 });
      const errTitle = await cdp.evalInPage(() => document.getElementById('deudorErrorTitle')?.textContent?.trim() || '');
      assert(errTitle.toLowerCase().includes('mantenimiento'), `Expected maintenance title, got: ${errTitle}`);

      await cdp.click('#btnCargarDemoDeudor');
      await sleep(250);
      const recovered = await cdp.evalInPage(() => ({
        errHidden: document.getElementById('deudoresErrorContainer')?.classList.contains('hidden'),
        resVisible: !document.getElementById('deudoresResultContainer')?.classList.contains('hidden'),
        demoVisible: !document.getElementById('deudorDemoBanner')?.classList.contains('hidden')
      }));
      assert(recovered.errHidden && recovered.resVisible && recovered.demoVisible, 'Demo button failed to recover from 503 error state');
      cdp.assertNoGlobalViolations({
        allowHttp5xx: (r) => r.status === 503 && r.url.includes('/api/bcra-deudores/'),
        allowConsoleErrors: (e) => /503|Deudas|bcra-deudores|Failed to load resource/i.test(e.text)
      });
    }
  },
  {
    id: 'E7-T2-03',
    tier: 2,
    area: 'E7',
    title: 'Consultas PNG capture native canvas fallback works without html2canvas & uses dynamic situation color',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl);
      let html2canvasRequests = 0;
      await cdp.setFetchInterceptor(
        async ({ url }) => {
          if (url.includes('html2canvas')) {
            html2canvasRequests++;
            return { failReason: 'BlockedByClient' };
          }
          if (url.includes('/api/bcra-deudores/Deudas/Historicas/')) {
            return { status: 200, body: { status: 200, results: { periodos: [] } } };
          }
          if (url.includes('/api/bcra-deudores/Deudas/')) {
            return {
              status: 200,
              body: {
                status: 200,
                results: {
                  identificacion: 20300000003,
                  denominacion: 'CONTRIBUYENTE SITUACION 4',
                  peorSituacion: 4,
                  totalDeuda: 500000,
                  periodos: [{
                    periodo: '202601',
                    entidades: [{ entidad: 'BANCO TEST', situacion: 4, monto: 500 }]
                  }]
                }
              }
            };
          }
          return null;
        },
        [
          { urlPattern: '*/api/*', requestStage: 'Request' },
          { urlPattern: '*html2canvas*', requestStage: 'Request' }
        ]
      );

      await cdp.click('.nav-tab-btn[data-tab="consultas"]');
      await sleep(150);
      await cdp.fill('#cuitInput', '20300000003');
      await cdp.click('#btnConsultarDeudor');
      await cdp.waitForFunction(() => !document.getElementById('deudoresResultContainer')?.classList.contains('hidden'), { timeout: 10000 });

      // Remove html2canvas & lazy-load attribute so capturarConCanvasNativo() actually executes,
      // and spy fillStyle colors passed to native canvas 2D context
      await cdp.evalInPage(() => {
        window.html2canvas = undefined;
        document.getElementById('btnCapturarPantallaDeudor')?.removeAttribute('data-html2canvas-src');
        window.__canvasFillStyles = [];
        const origDesc = Object.getOwnPropertyDescriptor(CanvasRenderingContext2D.prototype, 'fillStyle');
        if (origDesc && origDesc.set) {
          Object.defineProperty(CanvasRenderingContext2D.prototype, 'fillStyle', {
            set(v) {
              if (typeof v === 'string') window.__canvasFillStyles.push(v.toLowerCase());
              return origDesc.set.call(this, v);
            },
            get() {
              return origDesc.get.call(this);
            },
            configurable: true
          });
        }
      });

      await cdp.clearRecordedDownloads();
      await cdp.click('#btnCapturarPantallaDeudor');
      await cdp.waitForFunction(
        () => !document.getElementById('btnCapturarPantallaDeudor')?.disabled && (window.__e2eDownloads || []).length > 0,
        { timeout: 10000 }
      );

      const st = await cdp.evalInPage(() => ({
        hasHtml2Canvas: typeof window.html2canvas === 'function',
        fills: window.__canvasFillStyles || [],
        downloads: window.__e2eDownloads || []
      }));
      assert(!st.hasHtml2Canvas && html2canvasRequests === 0, 'Expected native canvas fallback without loading html2canvas CDN');
      assert(st.downloads.length === 1 && st.downloads[0].size > 0, 'Native canvas fallback failed to download PNG');
      const hasSituation4Red = st.fills.some((f) => {
        const norm = f.replace(/\s+/g, '');
        if (norm === '#ff453a' || norm === '#ef4444') return true;
        const c = parseColor(f);
        return Boolean(
          c && c.a > 0.5 &&
          ((c.r === 255 && c.g === 69 && c.b === 58) || (c.r === 239 && c.g === 68 && c.b === 68))
        );
      });
      assert(
        hasSituation4Red,
        `Native canvas capture did not use situation-4 red (#ff453a / #ef4444); fills=${JSON.stringify(st.fills)}`
      );
      cdp.assertNoGlobalViolations({
        allowAborted: (r) => r.url.includes('html2canvas')
      });
    }
  },
  {
    id: 'E7-T2-04',
    tier: 2,
    area: 'E7',
    title: 'Validador de Cheques client-side validation blocks empty bank/number with 0 API calls',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl);
      await cdp.click('.nav-tab-btn[data-tab="consultas"]');
      await sleep(150);
      await cdp.click('#btnShowValidadorCheques');
      await sleep(150);

      const beforeCalls = cdp.apiResponses.filter((r) => r.url.includes('/api/bcra-cheques/')).length;

      await cdp.selectValue('#chequeBancoSelect', '');
      await cdp.fill('#chequeNumeroInput', '');
      await cdp.click('#btnConsultarCheque');
      await sleep(100);
      let errVis = await cdp.evalInPage(() => !document.getElementById('chequeErrorText')?.classList.contains('hidden'));
      assert(errVis, 'Empty bank+number should show #chequeErrorText');

      await cdp.selectValue('#chequeBancoSelect', '011');
      await cdp.fill('#chequeNumeroInput', '');
      await cdp.click('#btnConsultarCheque');
      await sleep(100);
      errVis = await cdp.evalInPage(() => !document.getElementById('chequeErrorText')?.classList.contains('hidden'));
      assert(errVis, 'Empty cheque number should show #chequeErrorText');

      const afterCalls = cdp.apiResponses.filter((r) => r.url.includes('/api/bcra-cheques/')).length;
      assert(afterCalls === beforeCalls, 'Client-side validation should fire zero /api/bcra-cheques/ requests');
      cdp.assertNoGlobalViolations();
    }
  },
  {
    id: 'E7-T2-05',
    tier: 2,
    area: 'E7',
    title: 'Validador de Cheques denunciado=true via Enter key renders red ticket & causal',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl);
      await cdp.setFetchInterceptor(async ({ url }) => {
        if (url.includes('/api/bcra-cheques/denunciados/')) {
          return {
            status: 200,
            body: { status: 200, results: { denunciado: true, causal: 'DENUNCIA POR ROBO' } }
          };
        }
        return null;
      });

      await cdp.click('.nav-tab-btn[data-tab="consultas"]');
      await sleep(150);
      await cdp.click('#btnShowValidadorCheques');
      await sleep(150);

      await cdp.selectValue('#chequeBancoSelect', '011');
      await cdp.fill('#chequeNumeroInput', '99887766');
      await cdp.pressKey('Enter');

      await cdp.waitForFunction(() => !document.getElementById('chequesResultContainer')?.classList.contains('hidden'), { timeout: 10000 });
      const st = await cdp.evalInPage(() => ({
        hasDenunciadoClass: document.getElementById('chequeTicketBg')?.classList.contains('denunciado'),
        title: document.getElementById('chequeResultTitle')?.textContent?.trim() || '',
        desc: document.getElementById('chequeResultDesc')?.textContent?.trim() || '',
        toast: document.getElementById('toastMessage')?.textContent?.trim() || ''
      }));

      assert(st.hasDenunciadoClass, 'Expected .denunciado class on #chequeTicketBg');
      assert(st.title.includes('CHEQUE CON DENUNCIA REGISTRADA'), `Unexpected title: ${st.title}`);
      assert(st.desc.includes('DENUNCIA POR ROBO'), `Causal missing from description: ${st.desc}`);
      assert(st.toast.toLowerCase().includes('denuncias'), `Expected danger toast, got: ${st.toast}`);
      cdp.assertNoGlobalViolations();
    }
  },
  {
    id: 'E7-T2-06',
    tier: 2,
    area: 'E7',
    title: 'Consultas escapeHtml prevents XSS execution in deudor denominacion & entidad',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl);
      const xss = '<img src=x onerror="window.__xss2=1">';
      await cdp.setFetchInterceptor(async ({ url }) => {
        if (url.includes('/api/bcra-deudores/Deudas/Historicas/')) {
          return {
            status: 200,
            body: {
              status: 200,
              results: {
                periodos: [{
                  periodo: '202601',
                  entidades: [{ entidad: xss, situacion: 1, monto: 100 }]
                }]
              }
            }
          };
        }
        if (url.includes('/api/bcra-deudores/Deudas/')) {
          return {
            status: 200,
            body: {
              status: 200,
              results: {
                identificacion: 20300000001,
                denominacion: xss,
                peorSituacion: 1,
                totalDeuda: 100000,
                periodos: [{
                  periodo: '202601',
                  entidades: [{ entidad: xss, situacion: 1, monto: 100 }]
                }]
              }
            }
          };
        }
        return null;
      });

      await cdp.click('.nav-tab-btn[data-tab="consultas"]');
      await sleep(150);
      await cdp.fill('#cuitInput', '20300000003');
      await cdp.click('#btnConsultarDeudor');
      await cdp.waitForFunction(() => !document.getElementById('deudoresResultContainer')?.classList.contains('hidden'), { timeout: 10000 });

      const xssCheck = await cdp.evalInPage(() => ({
        executed: window.__xss2 === 1,
        nombre: document.getElementById('deudorNombre')?.textContent || '',
        tableText: document.getElementById('deudasTableBody')?.textContent || ''
      }));
      assert(!xssCheck.executed, 'XSS payload executed in tabConsultas!');
      assert(xssCheck.nombre.includes('<img') || xssCheck.tableText.includes('<img'), 'Expected escaped literal XSS text');
      cdp.assertNoGlobalViolations();
    }
  }
];
