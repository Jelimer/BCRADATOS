/**
 * cases_tier3_4.mjs
 * Tier 3 — Pairwise Combinatorial Test Catalog (12 Cases: T3-PW-01..12)
 * Tier 4 — Real-World End-to-End User Workload Catalog (6 Cases: T4-WL-01..06)
 */

import { assert, sleep, parseEsArNumber, parseColor, compositeOver, relativeLuminance, contrastRatio } from './cdp_client.mjs';

export const TIER3_CASES = [
  {
    id: 'T3-PW-01',
    tier: 3,
    area: 'E1',
    title: 'Pairwise: Light + Desktop + Direct BCRA + Live/Cached -> bar chart & WCAG table contrast',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl, { theme: 'light' });
      await cdp.waitForFunction(() => document.querySelectorAll('#variablesList li[data-id]').length > 0, { timeout: 20000 });
      await cdp.click('#variablesList li[data-id]');
      await cdp.waitForFunction(() => !document.getElementById('dashboardContent')?.classList.contains('hidden'), { timeout: 20000 });

      await cdp.click('#chartTypeSelector .chart-style-btn[data-type="bar"]');
      await sleep(150);
      await cdp.click('#btnTabTable');
      await sleep(150);

      const check = await cdp.evalInPage(() => {
        const isDark = document.body.classList.contains('dark-theme');
        const overflow = document.documentElement.scrollWidth > window.innerWidth;
        const chartTicksColor = Chart.getChart('monetaryChart')?.options?.scales?.y?.ticks?.color || '';
        const statusCell = document.querySelector('#tableBody td.text-success, #tableBody td.text-danger');
        let cellColor = null;
        let cellBg = null;
        if (statusCell) {
          cellColor = getComputedStyle(statusCell).color;
          let cur = statusCell;
          while (cur && cur.nodeType === 1) {
            const bg = getComputedStyle(cur).backgroundColor;
            if (bg && bg !== 'transparent' && bg !== 'rgba(0, 0, 0, 0)') {
              cellBg = bg;
              break;
            }
            cur = cur.parentElement;
          }
        }
        return { isDark, overflow, chartTicksColor, cellColor, cellBg };
      });

      assert(!check.isDark, 'Expected Light theme active');
      assert(!check.overflow, 'Unexpected horizontal overflow on Light Desktop BCRA');
      assert(check.chartTicksColor && !check.chartTicksColor.includes('#94a3b8'), `Ticks color not light-adapted: ${check.chartTicksColor}`);
      assert(check.cellColor && check.cellBg, 'Expected at least one .text-success or .text-danger cell in #tableBody');
      const ratio = contrastRatio(check.cellColor, check.cellBg);
      assert(ratio >= 4.5, `Table status color contrast < 4.5 WCAG AA in Light theme: ${ratio.toFixed(2)}`);
      cdp.assertNoGlobalViolations();
    }
  },
  {
    id: 'T3-PW-02',
    tier: 3,
    area: 'E4',
    title: 'Pairwise: Light + Mobile 375x812 + Cross-Tab Dólares + BYMA historicals delayed 6s',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl, { theme: 'light' });
      await cdp.setViewport(375, 812, true);
      await sleep(450);
      await cdp.setFetchInterceptor(async ({ url }) => {
        if (url.includes('/api/byma/historico/')) return { delayMs: 6000 };
        return null;
      });

      await cdp.click('#toggleSidebarBtn');
      await sleep(450);
      const t0 = Date.now();
      await cdp.click('.nav-tab-btn[data-tab="dolares"]');
      await cdp.waitForFunction(
        () =>
          document.getElementById('loadingDolaresOverlay')?.classList.contains('hidden') &&
          document.querySelectorAll('#dolaresTableBody tr').length > 1,
        { timeout: 15000 }
      );
      const elapsed = Date.now() - t0;

      const st = await cdp.evalInPage(() => ({
        sidebarActive: document.getElementById('sidebar')?.classList.contains('active'),
        scrollW: document.documentElement.scrollWidth,
        innerW: window.innerWidth,
        oficialColor: Chart.getChart('dolaresChart')?.data?.datasets?.find((d) => d.label.includes('Oficial'))?.borderColor
      }));
      const iconContrast = await cdp.getComputedContrast('#cardDolarOficial .kpi-icon-wrapper', '#cardDolarOficial');

      assert(!st.sidebarActive, 'Mobile sidebar should auto-close after tab click');
      assert(st.scrollW <= st.innerW, `Mobile overflow: ${st.scrollW} > ${st.innerW}`);
      assert(elapsed < 3500, `Dólares stalled ${elapsed}ms waiting for slow BYMA`);
      assert(iconContrast && iconContrast.color !== 'rgb(255, 255, 255)', 'Light mode #cardDolarOficial icon invisible');
      assert(st.oficialColor && st.oficialColor.toLowerCase() !== '#ffffff', `Light mode Oficial line is white: ${st.oficialColor}`);
      await cdp.clearFetchInterceptor();
      cdp.assertNoGlobalViolations({ allowAborted: (r) => r.url.includes('/api/byma/historico/') });
    }
  },
  {
    id: 'T3-PW-03',
    tier: 3,
    area: 'E5',
    title: 'Pairwise: Dark + Mobile 375x812 + Cross-Tab BYMA + Snapshot Fallback (GD30)',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl, { theme: 'dark' });
      await cdp.setViewport(375, 812, true);
      await cdp.click('#toggleSidebarBtn');
      await sleep(150);
      await cdp.click('.nav-tab-btn[data-tab="byma"]');
      await cdp.waitForFunction(() => document.querySelectorAll('#bymaTableBody tr[data-symbol]').length > 0, { timeout: 20000 });

      await cdp.click('#bymaCategoryFilters button[data-cat="soberano_usd"]');
      await sleep(150);
      await cdp.click('#bymaTableBody tr[data-symbol="GD30"]');
      await cdp.waitForFunction(() => document.getElementById('bymaBonoName')?.textContent?.trim() === 'GD30', { timeout: 15000 });

      const panelResp = cdp.apiResponses.find((r) => r.url.includes('/api/byma/panel/public-bonds'));
      const st = await cdp.evalInPage(() => ({
        scrollW: document.documentElement.scrollWidth,
        innerW: window.innerWidth,
        isin: document.getElementById('bonoIsin')?.textContent?.trim(),
        cfRows: document.querySelectorAll('#bonoCashFlowBody tr').length
      }));

      assert(panelResp && panelResp.status === 200, 'BYMA panel did not return 200');
      assert(st.scrollW <= st.innerW, `BYMA mobile overflow: ${st.scrollW} > ${st.innerW}`);
      assert(st.isin && st.isin !== '-', 'GD30 ISIN missing');
      assert(st.cfRows > 0, 'GD30 cash flows missing');
      cdp.assertNoGlobalViolations();
    }
  },
  {
    id: 'T3-PW-04',
    tier: 3,
    area: 'E6',
    title: 'Pairwise: Light + Desktop + hipotecarios->comparador + Live/Cached',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl, { theme: 'light' });
      await cdp.click('.nav-tab-btn[data-tab="hipotecarios"]');
      await cdp.waitForFunction(() => document.querySelectorAll('#hipotecariosTableBody tr').length > 0, { timeout: 20000 });

      const hipoActive = await cdp.evalInPage(() => ({
        btnActive: document.querySelector('.nav-tab-btn[data-tab="hipotecarios"]')?.classList.contains('active'),
        uvaLabel: document.getElementById('hipoValorUvaLabel')?.textContent?.trim()
      }));
      assert(hipoActive.btnActive && hipoActive.uvaLabel.startsWith('$'), 'Hipotecarios active/UVA check failed');

      const bankContrast = await cdp.getComputedContrast('#hipotecariosTableBody .hipo-bank-name');
      assert(bankContrast && bankContrast.ratio >= 4.5, `Light mode .hipo-bank-name contrast < 4.5 WCAG AA: ${bankContrast?.ratio}`);

      await cdp.click('#hipotecariosTableBody .btn-ver-requisitos');
      await sleep(150);
      await cdp.pressKey('Escape');
      await sleep(150);
      const modalClosed = await cdp.evalInPage(() => document.getElementById('hipoRequisitosModal')?.classList.contains('hidden'));
      assert(modalClosed, 'Modal did not close on Escape');

      await cdp.click('.nav-tab-btn[data-tab="comparador"]');
      await sleep(200);
      const hipoHidden = await cdp.evalInPage(() => document.getElementById('subviewHipotecarios')?.classList.contains('hidden'));
      assert(hipoHidden, 'Returning to comparador did not exit #subviewHipotecarios');

      await cdp.click('#btnShowCuentasRemuneradas');
      await cdp.waitForFunction(() => document.querySelectorAll('#cuentasRemuneradasTableBody tr').length > 0, { timeout: 15000 });
      cdp.assertNoGlobalViolations();
    }
  },
  {
    id: 'T3-PW-05',
    tier: 3,
    area: 'E3',
    title: 'Pairwise: Dark + Desktop + Cross-Tab INDEC + Deterministic Negative EMAE & %-IPC',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl, { theme: 'dark' });
      const dates = [];
      const emae = [];
      for (let i = 0; i < 36; i++) {
        const y = 2023 + Math.floor(i / 12);
        const m = String((i % 12) + 1).padStart(2, '0');
        dates.push(`${y}-${m}-01`);
        emae.push(i === 35 ? 96.5 : 100); // -3.5% YoY on last month
      }

      await cdp.setFetchInterceptor(async ({ url }) => {
        if (url.includes('/api/indec/series')) {
          return {
            status: 200,
            body: {
              meta: [
                { field: { id: 'indice_tiempo' } },
                { field: { id: '145.3_INGNACUAL_DICI_M_38' } },
                { field: { id: '148.3_INUCLEONAL_DICI_M_19' } },
                { field: { id: '158.1_REPTE_0_0_5' } },
                { field: { id: '143.3_NO_PR_2004_A_31' } },
                { field: { id: '143.3_NO_PR_2004_A_21' } }
              ],
              data: dates.map((d, i) => [d, 2.8, 1000 + i * 25, 1000000 + i * 15000, emae[i], emae[i]]),
              count: dates.length
            }
          };
        }
        return null;
      });

      await cdp.click('.nav-tab-btn[data-tab="indec"]');
      await cdp.waitForFunction(() => document.getElementById('loadingIndecOverlay')?.classList.contains('hidden'), { timeout: 15000 });
      await cdp.click('#btnShowEmae');
      await sleep(150);
      await cdp.click('#btnShowSalarios');
      await sleep(150);
      await cdp.click('#indecRanges .range-btn[data-days="1095"]');
      await sleep(150);

      const st = await cdp.evalInPage(() => {
        const ch = Chart.getChart('indecChart');
        const vals = (ch?.data?.datasets || []).flatMap((ds) => ds.data || []);
        return {
          ipcM: document.getElementById('ipcMensualValue')?.textContent?.trim(),
          emae: document.getElementById('emaeValue')?.textContent?.trim(),
          datasets: ch?.data?.datasets?.length || 0,
          hasNaN: vals.some((v) => typeof v === 'number' && Number.isNaN(v))
        };
      });

      assert(parseEsArNumber(st.ipcM) < 30, `Percentage-scaled IPC rendered >30%: ${st.ipcM}`);
      assert(st.emae === '-3.5%', `Expected negative EMAE -3.5%, got ${st.emae}`);
      assert(st.datasets === 2 && !st.hasNaN, `Salarios chart invalid: ${JSON.stringify(st)}`);
      cdp.assertNoGlobalViolations();
    }
  },
  {
    id: 'T3-PW-06',
    tier: 3,
    area: 'E7',
    title: 'Pairwise: Light + Mobile 375x812 + Cross-Tab Consultas Demo + Subrow + Info Toast',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl, { theme: 'light' });
      await cdp.setViewport(375, 812, true);
      await cdp.click('#toggleSidebarBtn');
      await sleep(150);
      await cdp.click('.nav-tab-btn[data-tab="consultas"]');
      await sleep(150);
      await cdp.click('#btnEjemploDemoCuit');
      await sleep(250);
      await cdp.click('#btnToggleHistoricoTable');
      await sleep(150);
      await cdp.click('.btn-expand-periodo[data-expand-periodo="202512"]');
      await sleep(150);
      await cdp.selectValue('#deudorPeriodoSelect', '202512');
      await sleep(150);

      const st = await cdp.evalInPage(() => {
        const subrow = document.getElementById('subrow-202512');
        const subcard = subrow?.querySelector('.historico-subcard') || subrow;
        const toastIcon = document.getElementById('toastIcon')?.className || '';
        const expandAria = document.querySelector('.btn-expand-periodo')?.getAttribute('aria-label') || '';
        return {
          exists: !!subrow,
          scrollW: document.documentElement.scrollWidth,
          innerW: window.innerWidth,
          subrowBg: subrow ? getComputedStyle(subrow).backgroundColor : '',
          subcardBg: subcard ? getComputedStyle(subcard).backgroundColor : '',
          subcardColor: subcard ? getComputedStyle(subcard).color : '',
          toastIcon,
          expandAria
        };
      });
      assert(st.scrollW <= st.innerW, `Mobile Consultas overflow: ${st.scrollW} > ${st.innerW}`);
      assert(!st.toastIcon.includes('fa-circle-exclamation'), `Info toast used error icon: ${st.toastIcon}`);
      assert(st.expandAria.length > 0, '.btn-expand-periodo missing aria-label');
      assert(st.exists, '#subrow-202512 not found');
      const rowBg = parseColor(st.subrowBg);
      const baseBg = rowBg && rowBg.a > 0.1
        ? compositeOver(rowBg, { r: 255, g: 255, b: 255, a: 1 })
        : { r: 248, g: 250, b: 252, a: 1 };
      const cardBg = parseColor(st.subcardBg);
      const eff = cardBg && cardBg.a > 0.1 ? compositeOver(cardBg, baseBg) : baseBg;
      const lum = relativeLuminance(eff);
      const txtRatio = contrastRatio(st.subcardColor, eff);
      assert(lum > 0.5, `Light mode .historico-subrow/.historico-subcard is dark (lum=${lum.toFixed(2)}, subrowBg=${st.subrowBg}, subcardBg=${st.subcardBg})`);
      assert(txtRatio >= 4.5, `Light mode .historico-subcard text contrast ${txtRatio.toFixed(2)} < 4.5`);
      cdp.assertNoGlobalViolations();
    }
  },
  {
    id: 'T3-PW-07',
    tier: 3,
    area: 'E6',
    title: 'Pairwise: Dark + Desktop + dolares -> hipotecarios shares live MEP & dynamic UVA',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl, { theme: 'dark' });
      await cdp.click('.nav-tab-btn[data-tab="dolares"]');
      await cdp.waitForFunction(() => document.getElementById('loadingDolaresOverlay')?.classList.contains('hidden'), { timeout: 20000 });

      const mepStr = await cdp.evalInPage(() => document.getElementById('dolarMepValue')?.textContent?.trim());
      const mepNum = parseEsArNumber(mepStr);

      await cdp.click('.nav-tab-btn[data-tab="hipotecarios"]');
      await cdp.waitForFunction(() => document.getElementById('loadingComparadorOverlay')?.classList.contains('hidden'), { timeout: 20000 });

      const apiHipo = await cdp.getApiResponseJson('/api/transparencia/hipotecarios');
      const hipoSt = await cdp.evalInPage(() => ({
        subtext: document.getElementById('hipoValorPesosSubtext')?.textContent?.trim() || '',
        uvaLabel: document.getElementById('hipoValorUvaLabel')?.textContent?.trim() || ''
      }));

      assert(hipoSt.subtext.includes(mepStr.replace('$', '')), `Hipotecarios subtext (${hipoSt.subtext}) did not use live MEP (${mepStr})`);
      const apiUva = apiHipo?.body?.valorUvaReferencia;
      assert(typeof apiUva === 'number' && apiUva > 0, `Expected /api/transparencia/hipotecarios valorUvaReferencia > 0, got ${JSON.stringify(apiHipo)}`);
      assert(
        Math.abs(parseEsArNumber(hipoSt.uvaLabel) - apiUva) < 0.05,
        `UVA label (${hipoSt.uvaLabel}) != API (${apiUva})`
      );
      assert(mepNum > 0, 'Invalid MEP');
      cdp.assertNoGlobalViolations();
    }
  },
  {
    id: 'T3-PW-08',
    tier: 3,
    area: 'E4',
    title: 'Pairwise: Direct Dólares without visiting BCRA checks real Oficial & CCL against API payloads',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl, { theme: 'dark' });
      await cdp.click('.nav-tab-btn[data-tab="dolares"]');
      await cdp.waitForFunction(() => document.getElementById('loadingDolaresOverlay')?.classList.contains('hidden'), { timeout: 20000 });

      const liveApi = await cdp.getApiResponseJson('/api/mercado/cotizaciones-live');
      const st = await cdp.evalInPage(() => ({
        oficial: document.getElementById('dolarOficialValue')?.textContent?.trim(),
        ccl: document.getElementById('dolarCclValue')?.textContent?.trim()
      }));

      assert(st.oficial && st.oficial !== '$950,00' && parseEsArNumber(st.oficial) > 950, `Dólar Oficial fell back to stale $950,00: ${st.oficial}`);
      assert(
        liveApi && liveApi.status === 200 && liveApi.body?.live && liveApi.body.live.ccl > 0,
        `Expected /api/mercado/cotizaciones-live 200 JSON payload with live CCL, got ${JSON.stringify(liveApi)}`
      );
      if (liveApi.body.live.ccl > 0) {
        assert(st.ccl !== '$1.240,00', 'CCL fell back to $1.240,00 despite live CCL');
      }
      cdp.assertNoGlobalViolations();
    }
  },
  {
    id: 'T3-PW-09',
    tier: 3,
    area: 'E5',
    title: 'Pairwise: Light + Desktop + Rapid multi-tab cycle settling on BYMA + double theme toggle',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl, { theme: 'light' });
      for (const tab of ['indec', 'byma', 'consultas', 'byma']) {
        await cdp.click(`.nav-tab-btn[data-tab="${tab}"]`);
        await sleep(60);
      }
      await cdp.waitForFunction(() => document.getElementById('loadingBymaOverlay')?.classList.contains('hidden'), { timeout: 20000 });
      await sleep(400);

      await cdp.click('#themeToggleBtn');
      await sleep(150);
      await cdp.click('#themeToggleBtn');
      await sleep(150);

      const st = await cdp.evalInPage(() => ({
        activeView: document.querySelector('.view-panel.active:not(.hidden)')?.id,
        bymaRows: document.querySelectorAll('#bymaTableBody tr[data-symbol]').length,
        hasChart: !!Chart.getChart('bymaBonoChart')
      }));
      assert(st.activeView === 'viewByma', `Expected viewByma active, got ${st.activeView}`);
      assert(st.bymaRows > 0 && st.bymaRows <= 50, `Unexpected BYMA row count: ${st.bymaRows}`);
      assert(st.hasChart, 'Expected #bymaBonoChart intact after theme toggles');
      cdp.assertNoGlobalViolations();
    }
  },
  {
    id: 'T3-PW-10',
    tier: 3,
    area: 'E3',
    title: 'Pairwise: Dark + Mobile 375x812 + INDEC 6M PNG -> BYMA CER TX26 (expired) & TX28 (future)',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl, { theme: 'dark' });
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
                { symbol: 'TX28', description: 'Boncer 2028', trade: 2100, imbalance: 0.02, volumeAmount: 400000, denominationCcy: 'ARS', category: 'soberano_cer' }
              ]
            }
          };
        }
        if (url.includes('/api/byma/bond-info/TX26') || url.includes('/api/byma/bond-info/TX28')) {
          return { status: 200, body: { data: [] } };
        }
        if (url.includes('/api/byma/historico/TX26') || url.includes('/api/byma/historico/TX28')) {
          return { status: 200, body: { s: 'no_data', t: [], c: [] } };
        }
        return null;
      });
      await cdp.setViewport(375, 812, true);
      await cdp.click('#toggleSidebarBtn');
      await sleep(150);
      await cdp.click('.nav-tab-btn[data-tab="indec"]');
      await cdp.waitForFunction(() => document.getElementById('loadingIndecOverlay')?.classList.contains('hidden'), { timeout: 20000 });

      await cdp.click('#indecRanges .range-btn[data-days="180"]');
      await sleep(150);
      await cdp.clearRecordedDownloads();
      await cdp.click('#btnDownloadIndecChart');
      await sleep(250);
      const downloads = await cdp.getRecordedDownloads();
      assert(downloads.length === 1 && downloads[0].filename === 'indec_ipc.png', `Expected indec_ipc.png, got ${JSON.stringify(downloads)}`);

      await cdp.click('#toggleSidebarBtn');
      await sleep(150);
      await cdp.click('.nav-tab-btn[data-tab="byma"]');
      await cdp.waitForFunction(() => document.querySelectorAll('#bymaTableBody tr[data-symbol]').length > 0, { timeout: 20000 });

      await cdp.click('#bymaCategoryFilters button[data-cat="soberano_cer"]');
      await sleep(150);
      await cdp.click('#bymaTableBody tr[data-symbol="TX26"]');
      await sleep(250);
      const tx26 = await cdp.evalInPage(() => document.getElementById('bonoCashFlowBody')?.textContent?.trim() || '');
      assert(tx26.includes('No hay cupones de cobro futuros'), `TX26 should have empty future cash flow: ${tx26}`);

      await cdp.click('#bymaTableBody tr[data-symbol="TX28"]');
      await sleep(250);
      const tx28 = await cdp.evalInPage(() => ({
        cfText: document.getElementById('bonoCashFlowBody')?.textContent?.trim() || '',
        scrollW: document.documentElement.scrollWidth,
        innerW: window.innerWidth
      }));
      assert(tx28.cfText.includes('2027') || tx28.cfText.includes('2028'), 'TX28 missing 2027/2028 cash flows');
      assert(tx28.scrollW <= tx28.innerW, `Mobile overflow: ${tx28.scrollW} > ${tx28.innerW}`);
      cdp.assertNoGlobalViolations();
    }
  },
  {
    id: 'T3-PW-11',
    tier: 3,
    area: 'E7',
    title: 'Pairwise: Dark + Desktop + Comparador->Consultas with Deudores & Cheques 503 degraded',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl, { theme: 'dark' });
      await cdp.setFetchInterceptor(async ({ url }) => {
        if (url.includes('/api/bcra-deudores/') || url.includes('/api/bcra-cheques/')) {
          return { status: 503, body: { status: 503, error: true, message: 'El servicio se encuentra en mantenimiento (503).' } };
        }
        return null;
      });

      await cdp.click('.nav-tab-btn[data-tab="comparador"]');
      await cdp.waitForFunction(() => document.getElementById('loadingComparadorOverlay')?.classList.contains('hidden'), { timeout: 20000 });
      const pfCountBefore = await cdp.evalInPage(() => document.querySelectorAll('#plazosFijosTableBody tr').length);
      await cdp.fill('#bankSearchInput', 'Nación');
      await cdp.waitForFunction(
        (before) => {
          const rows = document.querySelectorAll('#plazosFijosTableBody tr');
          return rows.length >= 1 && rows.length < before;
        },
        { timeout: 5000, args: [pfCountBefore], message: 'Debounced #bankSearchInput did not filter table' }
      );
      await cdp.click('#btnShowPrestamos');
      await sleep(150);

      await cdp.click('.nav-tab-btn[data-tab="consultas"]');
      await sleep(150);
      await cdp.fill('#cuitInput', '20300000003');
      await cdp.click('#btnConsultarDeudor');
      await cdp.waitForFunction(() => !document.getElementById('deudoresErrorContainer')?.classList.contains('hidden'), { timeout: 10000 });

      await cdp.click('#btnCargarDemoDeudor');
      await sleep(200);
      const demoVisible = await cdp.evalInPage(() => !document.getElementById('deudoresResultContainer')?.classList.contains('hidden'));
      assert(demoVisible, 'Demo recovery failed');

      await cdp.click('#btnShowValidadorCheques');
      await sleep(150);
      await cdp.selectValue('#chequeBancoSelect', '011');
      await cdp.fill('#chequeNumeroInput', '12345678');
      await cdp.click('#btnConsultarCheque');
      await cdp.waitForFunction(() => !document.getElementById('chequesErrorContainer')?.classList.contains('hidden'), { timeout: 10000 });

      const retryVisible = await cdp.evalInPage(() => !document.getElementById('btnReintentarCheque')?.classList.contains('hidden'));
      assert(retryVisible, 'Expected #btnReintentarCheque visible in cheque error card');
      cdp.assertNoGlobalViolations({
        allowHttp5xx: (r) => r.status === 503 && (r.url.includes('/api/bcra-deudores/') || r.url.includes('/api/bcra-cheques/')),
        allowConsoleErrors: (e) => /503|Deudas|Cheques|bcra-deudores|bcra-cheques|Failed to load resource/i.test(e.text)
      });
    }
  },
  {
    id: 'T3-PW-12',
    tier: 3,
    area: 'E1',
    title: 'Pairwise: Light->Dark->Light toggle across active charts in BCRA, INDEC, Dólares',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl, { theme: 'light' });
      await cdp.waitForFunction(() => document.querySelectorAll('#variablesList li[data-id]').length > 0, { timeout: 20000 });
      await cdp.click('#variablesList li[data-id]');
      await cdp.waitForFunction(() => !document.getElementById('dashboardContent')?.classList.contains('hidden'), { timeout: 20000 });

      await cdp.click('.nav-tab-btn[data-tab="indec"]');
      await cdp.waitForFunction(() => document.getElementById('loadingIndecOverlay')?.classList.contains('hidden'), { timeout: 20000 });

      await cdp.click('.nav-tab-btn[data-tab="dolares"]');
      await cdp.waitForFunction(() => document.getElementById('loadingDolaresOverlay')?.classList.contains('hidden'), { timeout: 20000 });

      await cdp.click('#themeToggleBtn'); // -> Dark
      await sleep(150);
      await cdp.click('#themeToggleBtn'); // -> Light
      await sleep(150);

      const oficialColor = await cdp.evalInPage(() =>
        Chart.getChart('dolaresChart')?.data?.datasets?.find((d) => d.label.includes('Oficial'))?.borderColor || null
      );
      assert(oficialColor && oficialColor.toLowerCase() !== '#ffffff', `After Light->Dark->Light, Oficial line became white: ${oficialColor}`);
      cdp.assertNoGlobalViolations();
    }
  }
];

export const TIER4_CASES = [
  {
    id: 'T4-WL-01',
    tier: 4,
    area: 'E2',
    title: 'Workload 1: Macro Analyst Morning Brief (BCRA search/fav/1A/CSV -> INDEC -> Light Theme)',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl);
      await cdp.waitForFunction(() => document.querySelectorAll('#variablesList li[data-id]').length > 0, { timeout: 20000 });

      const initialVars = await cdp.evalInPage(() => document.querySelectorAll('#variablesList li[data-id]').length);
      await cdp.fill('#variableSearch', 'Reservas');
      await cdp.waitForFunction(
        (tot) =>
          document.querySelectorAll('#variablesList li[data-id]').length < tot ||
          document.querySelectorAll('#variablesList li.no-results').length > 0,
        { timeout: 5000, args: [initialVars], message: 'Debounced #variableSearch did not update list' }
      );
      const hasRes = await cdp.evalInPage(() => document.querySelectorAll('#variablesList li[data-id]').length > 0);
      if (!hasRes) {
        await cdp.fill('#variableSearch', '');
        await cdp.waitForFunction(
          (tot) => document.querySelectorAll('#variablesList li[data-id]').length === tot,
          { timeout: 5000, args: [initialVars] }
        );
      }

      await cdp.click('#variablesList li[data-id] .fav-icon');
      await sleep(100);
      await cdp.click('#variablesList li[data-id]');
      await cdp.waitForFunction(() => !document.getElementById('dashboardContent')?.classList.contains('hidden'), { timeout: 20000 });

      await cdp.click('#quickRanges .range-btn[data-days="365"]');
      await sleep(150);
      await cdp.clearRecordedDownloads();
      await cdp.click('#exportCsvBtn');
      await sleep(200);

      await cdp.click('.nav-tab-btn[data-tab="indec"]');
      await cdp.waitForFunction(() => document.getElementById('loadingIndecOverlay')?.classList.contains('hidden'), { timeout: 20000 });
      await cdp.click('#btnShowEmae');
      await sleep(150);
      await cdp.click('#btnShowSalarios');
      await sleep(150);
      await cdp.click('#btnDownloadIndecChart');
      await cdp.waitForFunction(
        () => (window.__e2eDownloads || []).some((d) => /^indec_.*\.png$/i.test(d.filename)),
        { timeout: 4000, message: 'Timed out waiting for INDEC PNG blob download' }
      );

      await cdp.click('#themeToggleBtn');
      await sleep(150);

      const downloads = await cdp.getRecordedDownloads();
      const isLight = await cdp.evalInPage(() => !document.body.classList.contains('dark-theme'));
      assert(downloads.some((d) => /^bcra_.*\.csv$/i.test(d.filename)), `Missing BCRA CSV download: ${JSON.stringify(downloads)}`);
      assert(downloads.some((d) => /^indec_.*\.png$/i.test(d.filename)), `Missing INDEC PNG download: ${JSON.stringify(downloads)}`);
      assert(isLight, 'Light theme toggle failed');
      cdp.assertNoGlobalViolations();
    }
  },
  {
    id: 'T4-WL-02',
    tier: 4,
    area: 'E4',
    title: 'Workload 2: FX & Sovereign Bond Trader Desk (Dólares 9 cards/brecha/table -> BYMA AL30/AL30D)',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl);
      await cdp.click('.nav-tab-btn[data-tab="dolares"]');
      await cdp.waitForFunction(
        () => document.getElementById('loadingDolaresOverlay')?.classList.contains('hidden') &&
              document.querySelectorAll('#dolaresTableBody tr').length > 1,
        { timeout: 20000 }
      );

      const livePayload = await cdp.getApiResponseJson('/api/mercado/cotizaciones-live');
      await cdp.click('#btnShowBrechaChart');
      await sleep(150);
      await cdp.click('#btnShowDolarChart');
      await sleep(150);
      await cdp.click('#chkBlueCompra');
      await sleep(150);
      if (!(await cdp.evalInPage(() => document.getElementById('btnNextDolaresPage')?.disabled))) {
        await cdp.click('#btnNextDolaresPage');
        await sleep(150);
      }

      const fxVals = await cdp.evalInPage(() => ({
        ccl: document.getElementById('dolarCclValue')?.textContent?.trim(),
        cripto: document.getElementById('dolarCriptoValue')?.textContent?.trim()
      }));
      assert(
        livePayload && livePayload.status === 200 && livePayload.body?.live && livePayload.body.live.ccl > 0,
        `Expected /api/mercado/cotizaciones-live 200 JSON payload, got ${JSON.stringify(livePayload)}`
      );
      if (livePayload.body.live.ccl > 0) {
        assert(fxVals.ccl !== '$1.240,00', 'CCL fell back to $1.240,00');
      }
      assert(fxVals.cripto !== '$0,00' && fxVals.cripto !== '-', `Cripto invalid: ${fxVals.cripto}`);

      await cdp.click('.nav-tab-btn[data-tab="byma"]');
      await cdp.waitForFunction(() => document.getElementById('loadingBymaOverlay')?.classList.contains('hidden'), { timeout: 20000 });
      await cdp.click('#bymaCategoryFilters button[data-cat="soberano_usd"]');
      await sleep(150);
      await cdp.click('#bymaTableBody tr[data-symbol="AL30D"]');
      await cdp.waitForFunction(() => document.getElementById('bymaBonoName')?.textContent?.trim() === 'AL30D', { timeout: 15000 });
      await cdp.click('#bymaChartRanges button[data-days="all"]');
      await sleep(200);

      const todayIso = new Date().toISOString().slice(0, 10);
      const cfDates = await cdp.evalInPage(() =>
        [...document.querySelectorAll('#bonoCashFlowBody tr td:first-child')].map((td) => td.textContent.trim())
      );
      assert(cfDates.length > 0, 'AL30D should have future cash flows');
      for (const d of cfDates) {
        const [dd, mm, yyyy] = d.split('/');
        assert(`${yyyy}-${mm}-${dd}` >= todayIso, `AL30D cash flow ${d} is in the past`);
      }
      cdp.assertNoGlobalViolations();
    }
  },
  {
    id: 'T4-WL-03',
    tier: 4,
    area: 'E6',
    title: 'Workload 3: Homebuyer UVA Mortgage Planning (Dólares MEP -> Hipotecarios -> Modal Esc -> Comparador)',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl);
      await cdp.click('.nav-tab-btn[data-tab="dolares"]');
      await cdp.waitForFunction(() => document.getElementById('loadingDolaresOverlay')?.classList.contains('hidden'), { timeout: 20000 });
      const liveMep = await cdp.evalInPage(() => document.getElementById('dolarMepValue')?.textContent?.trim());

      await cdp.click('.nav-tab-btn[data-tab="hipotecarios"]');
      await cdp.waitForFunction(() => document.querySelectorAll('#hipotecariosTableBody tr').length >= 10, { timeout: 20000 });
      const apiHipo = await cdp.getApiResponseJson('/api/transparencia/hipotecarios');

      await cdp.fill('#hipoValorPropiedad', '150000');
      await cdp.selectValue('#hipoLtvSelect', '80');
      await cdp.selectValue('#hipoPlazoSelect', '30');
      await cdp.selectValue('#hipoCondicionSelect', 'no_cliente');
      await sleep(200);
      await cdp.click('#btnHipoFiltro30Anos');
      await sleep(150);

      await cdp.click('#hipotecariosTableBody .btn-ver-requisitos');
      await sleep(150);
      assert(
        await cdp.evalInPage(() => !document.getElementById('hipoRequisitosModal')?.classList.contains('hidden')),
        'Requirements modal did not open'
      );
      await cdp.pressKey('Escape');
      await sleep(150);
      assert(
        await cdp.evalInPage(() => document.getElementById('hipoRequisitosModal')?.classList.contains('hidden')),
        'Requirements modal did not close on Escape'
      );

      const hipoCheck = await cdp.evalInPage(() => ({
        subtext: document.getElementById('hipoValorPesosSubtext')?.textContent?.trim() || '',
        uvaLabel: document.getElementById('hipoValorUvaLabel')?.textContent?.trim() || ''
      }));
      assert(hipoCheck.subtext.includes(liveMep.replace('$', '')), 'Simulator did not use live MEP');
      const apiUva = apiHipo?.body?.valorUvaReferencia;
      assert(typeof apiUva === 'number' && apiUva > 0, `Expected /api/transparencia/hipotecarios valorUvaReferencia > 0, got ${JSON.stringify(apiHipo)}`);
      assert(Math.abs(parseEsArNumber(hipoCheck.uvaLabel) - apiUva) < 0.05, 'UVA label mismatch');

      await cdp.click('.nav-tab-btn[data-tab="comparador"]');
      await sleep(200);
      assert(
        await cdp.evalInPage(() => document.getElementById('subviewHipotecarios')?.classList.contains('hidden')),
        'Navigating to comparador did not exit #subviewHipotecarios'
      );
      await cdp.click('#btnShowCuentasRemuneradas');
      await cdp.waitForFunction(() => document.querySelectorAll('#cuentasRemuneradasTableBody tr').length > 0, { timeout: 15000 });
      cdp.assertNoGlobalViolations();
    }
  },
  {
    id: 'T4-WL-04',
    tier: 4,
    area: 'E7',
    title: 'Workload 4: Credit Risk & Check Compliance Officer (Light -> Consultas Demo -> Subrow -> PNG -> Cheques)',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl, { theme: 'light' });
      await cdp.click('.nav-tab-btn[data-tab="consultas"]');
      await sleep(150);

      await cdp.fill('#cuitInput', '123');
      await cdp.click('#btnConsultarDeudor');
      await sleep(100);
      assert(await cdp.evalInPage(() => !document.getElementById('cuitErrorText')?.classList.contains('hidden')), 'Invalid CUIT 123 not blocked');

      await cdp.click('#btnEjemploDemoCuit');
      await sleep(250);
      await cdp.selectValue('#deudorPeriodoSelect', '202512');
      await sleep(150);
      const toastIcon = await cdp.evalInPage(() => document.getElementById('toastIcon')?.className || '');
      assert(!toastIcon.includes('fa-circle-exclamation'), `Info toast styled as danger: ${toastIcon}`);

      await cdp.click('#btnToggleHistoricoTable');
      await sleep(150);
      await cdp.click('.btn-expand-periodo[data-expand-periodo="202512"]');
      await sleep(150);
      assert(await cdp.evalInPage(() => !document.getElementById('subrow-202512')?.classList.contains('hidden')), 'Subrow 202512 not expanded');

      await cdp.clearRecordedDownloads();
      await cdp.click('#btnCapturarPantallaDeudor');
      await cdp.waitForFunction(
        () => !document.getElementById('btnCapturarPantallaDeudor')?.disabled && (window.__e2eDownloads || []).length > 0,
        { timeout: 10000 }
      );

      await cdp.click('#btnShowValidadorCheques');
      await sleep(150);
      await cdp.selectValue('#chequeBancoSelect', '011');
      await cdp.fill('#chequeNumeroInput', '12345678');
      await cdp.click('#btnConsultarCheque');
      await cdp.waitForFunction(
        () => document.getElementById('loadingCheques')?.classList.contains('hidden') &&
              (!document.getElementById('chequesResultContainer')?.classList.contains('hidden') ||
               !document.getElementById('chequesErrorContainer')?.classList.contains('hidden')),
        { timeout: 20000 }
      );
      const hasErr = await cdp.evalInPage(() => !document.getElementById('chequesErrorContainer')?.classList.contains('hidden'));
      cdp.assertNoGlobalViolations({
        allowHttp5xx: (r) => hasErr && r.url.includes('/api/bcra-cheques/'),
        allowConsoleErrors: (e) => hasErr && /cheques|bcra-cheques|5\d\d|429|Failed to load resource/i.test(e.text)
      });
    }
  },
  {
    id: 'T4-WL-05',
    tier: 4,
    area: 'E1',
    title: 'Workload 5: Mobile Commuter Full Tour at 375x812 across all 7 tabs & interactions',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl);
      await cdp.setViewport(375, 812, true);
      await sleep(150);

      const assertNoMobileOverflow = async (label) => {
        const m = await cdp.evalInPage(() => ({
          scrollW: document.documentElement.scrollWidth,
          innerW: window.innerWidth,
          sidebarOpen: document.getElementById('sidebar')?.classList.contains('active')
        }));
        assert(!m.sidebarOpen, `Mobile drawer stayed open at ${label}`);
        assert(m.scrollW <= m.innerW, `Mobile overflow at ${label}: ${m.scrollW} > ${m.innerW}`);
      };

      // 1. BCRA
      await cdp.waitForFunction(() => document.querySelectorAll('#variablesList li[data-id]').length > 0, { timeout: 20000 });
      const totalVars = await cdp.evalInPage(() => document.querySelectorAll('#variablesList li[data-id]').length);
      await cdp.click('#toggleSidebarBtn');
      await sleep(150);
      await cdp.fill('#variableSearch', 'Base');
      await cdp.waitForFunction(
        (tot) => document.querySelectorAll('#variablesList li[data-id]').length < tot,
        { timeout: 5000, args: [totalVars], message: 'Debounced #variableSearch did not filter for Base' }
      );
      await cdp.evalInPage(() => (document.querySelector('#variablesList li[data-id]') || {}).click?.());
      await sleep(200);
      await cdp.evalInPage(() => document.getElementById('closeSidebarBtn')?.click());
      await sleep(150);
      await assertNoMobileOverflow('bcra');

      // 2-7. Remaining tabs
      const steps = [
        { tab: 'indec', waitSel: '#loadingIndecOverlay.hidden', act: () => cdp.click('#btnShowEmae') },
        { tab: 'dolares', waitSel: '#loadingDolaresOverlay.hidden', act: () => cdp.click('#dolaresRanges .range-btn[data-days="30"]') },
        { tab: 'byma', waitSel: '#loadingBymaOverlay.hidden', act: () => cdp.click('#bymaTableBody tr[data-symbol]') },
        { tab: 'comparador', waitSel: '#loadingComparadorOverlay.hidden', act: () => cdp.click('#btnShowComisiones') },
        { tab: 'hipotecarios', waitSel: '#subviewHipotecarios:not(.hidden)', act: () => cdp.selectValue('#hipoPlazoSelect', '25') },
        { tab: 'consultas', waitSel: '#subviewDeudores:not(.hidden)', act: () => cdp.click('#btnEjemploDemoCuit') }
      ];

      for (const s of steps) {
        await cdp.click('#toggleSidebarBtn');
        await sleep(150);
        await cdp.click(`.nav-tab-btn[data-tab="${s.tab}"]`);
        await cdp.waitForSelector(s.waitSel, { timeout: 20000 });
        await s.act();
        await sleep(250);
        await assertNoMobileOverflow(s.tab);
      }
      cdp.assertNoGlobalViolations();
    }
  },
  {
    id: 'T4-WL-06',
    tier: 4,
    area: 'E1',
    title: 'Workload 6: Resilience & Recovery Under Upstream Chaos (BYMA slow, Cripto 0, Deudores 503->200)',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl);
      let deudoresCalls = 0;
      await cdp.setFetchInterceptor(async ({ url }) => {
        if (url.includes('/api/byma/historico/')) {
          return { delayMs: 5000 };
        }
        if (url.includes('/api/mercado/cotizaciones-live')) {
          return {
            status: 200,
            body: {
              status: 200,
              fetchedAt: new Date().toISOString(),
              isFallback: false,
              live: { oficial: 1450, mep: 1520, ccl: 1545, blueCompra: 1500, blueVenta: 1525, mayorista: 1420, euro: 1680, real: 270, cripto: 0 },
              sources: {}
            }
          };
        }
        if (url.includes('/api/criptoya/dolar')) {
          return {
            status: 200,
            body: { status: 200, results: { cripto: { compra: 0, venta: 0, precio: 0 }, brechas: { criptoVsOficial: -100 } } }
          };
        }
        if (url.includes('/api/criptoya/cripto/usdt/ars')) {
          return { status: 200, body: { status: 200, results: { ask: 1625, bid: 1600 }, ask: 1625, bid: 1600 } };
        }
        if (url.includes('/api/bcra-deudores/Deudas/20300000003')) {
          deudoresCalls++;
          if (deudoresCalls === 1) {
            return { status: 503, body: { status: 503, error: true, message: 'Mantenimiento temporal (503).' } };
          }
          return {
            status: 200,
            body: {
              status: 200,
              results: {
                identificacion: 20300000003,
                denominacion: 'RECUPERADO OK',
                peorSituacion: 1,
                totalDeuda: 50000,
                periodos: [{ periodo: '202601', entidades: [{ entidad: 'BANCO NACION', situacion: 1, monto: 50 }] }]
              }
            }
          };
        }
        if (url.includes('/api/bcra-deudores/Deudas/Historicas/20300000003')) {
          return { status: 200, body: { status: 200, results: { periodos: [] } } };
        }
        return null;
      });

      // 1. Dólares must not stall on slow BYMA & must not show $0,00 on Cripto
      const t0 = Date.now();
      await cdp.click('.nav-tab-btn[data-tab="dolares"]');
      await cdp.waitForFunction(() => document.getElementById('loadingDolaresOverlay')?.classList.contains('hidden'), { timeout: 15000 });
      assert(Date.now() - t0 < 3500, 'Dólares froze under slow BYMA');
      const criptoVal = await cdp.evalInPage(() => document.getElementById('dolarCriptoValue')?.textContent?.trim());
      assert(criptoVal !== '$0,00' && parseEsArNumber(criptoVal) > 0, `Cripto showed $0,00 under chaos: ${criptoVal}`);
      cdp.assertNoGlobalViolations({ allowAborted: (r) => r.url.includes('/api/byma/historico/') });

      // 2. BYMA panel loads 200
      await cdp.click('.nav-tab-btn[data-tab="byma"]');
      await cdp.waitForFunction(() => document.getElementById('loadingBymaOverlay')?.classList.contains('hidden'), { timeout: 20000 });
      cdp.assertNoGlobalViolations({ allowAborted: (r) => r.url.includes('/api/byma/historico/') });

      // 3. Comparador loads
      await cdp.click('.nav-tab-btn[data-tab="comparador"]');
      await cdp.waitForFunction(() => document.getElementById('loadingComparadorOverlay')?.classList.contains('hidden'), { timeout: 20000 });
      cdp.assertNoGlobalViolations({ allowAborted: (r) => r.url.includes('/api/byma/historico/') });
      cdp.resetTelemetry();

      // 4. Consultas 503 -> Retry -> 200 recovery
      await cdp.click('.nav-tab-btn[data-tab="consultas"]');
      await sleep(150);
      await cdp.fill('#cuitInput', '20300000003');
      await cdp.click('#btnConsultarDeudor');
      await cdp.waitForFunction(() => !document.getElementById('deudoresErrorContainer')?.classList.contains('hidden'), { timeout: 10000 });

      await cdp.click('#btnReintentarDeudor');
      await cdp.waitForFunction(() => !document.getElementById('deudoresResultContainer')?.classList.contains('hidden'), { timeout: 10000 });
      const nombre = await cdp.evalInPage(() => document.getElementById('deudorNombre')?.textContent?.trim());
      assert(nombre.includes('RECUPERADO OK'), `Retry recovery failed: ${nombre}`);

      await cdp.clearFetchInterceptor();
      cdp.assertNoGlobalViolations({
        allowHttp5xx: (r) => r.status === 503 && r.url.includes('/api/bcra-deudores/Deudas/20300000003'),
        allowConsoleErrors: (e) => /503|Deudas|Failed to load resource/i.test(e.text),
        allowAborted: (r) => r.url.includes('/api/byma/historico/')
      });
    }
  }
];
