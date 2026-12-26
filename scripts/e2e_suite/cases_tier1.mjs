/**
 * cases_tier1.mjs
 * Tier 1 — Category-Partition Test Catalog (35 Cases: 5 per Feature Area E1–E7)
 */

import { assert, sleep, parseEsArNumber } from './cdp_client.mjs';

export const TIER1_CASES = [
  // =========================================================================
  // E1: Shell, Navigation, Theme & Accessibility (5 cases)
  // =========================================================================
  {
    id: 'E1-T1-01',
    tier: 1,
    area: 'E1',
    title: 'Initial shell load, default dark theme, 7 nav buttons, 0 errors',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl);
      await cdp.waitForFunction(() => document.querySelectorAll('#variablesList li[data-id]').length > 0, {
        timeout: 20000,
        message: 'BCRA catalog did not populate on initial load'
      });

      const shell = await cdp.evalInPage(() => {
        const tabs = [...document.querySelectorAll('.nav-tab-btn')].map((el) => ({
          tab: el.getAttribute('data-tab'),
          visible: getComputedStyle(el).display !== 'none'
        }));
        return {
          title: document.title,
          darkTheme: document.body.classList.contains('dark-theme'),
          tabs
        };
      });

      assert(shell.title.includes('Portal Financiero'), `Unexpected document.title: ${shell.title}`);
      assert(shell.darkTheme === true, 'Expected body.dark-theme active by default');
      const expectedTabs = ['bcra', 'indec', 'dolares', 'byma', 'comparador', 'hipotecarios', 'consultas'];
      for (const t of expectedTabs) {
        const found = shell.tabs.find((x) => x.tab === t);
        assert(found && found.visible, `Missing or hidden nav tab: ${t}`);
      }
      cdp.assertNoGlobalViolations();
    }
  },
  {
    id: 'E1-T1-02',
    tier: 1,
    area: 'E1',
    title: 'Sequential navigation across all 7 sidebar tabs & view/subpanel toggling',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl);
      const sequence = [
        { tab: 'indec', viewId: 'viewIndec', subpanelHidden: true },
        { tab: 'dolares', viewId: 'viewDolares', subpanelHidden: true },
        { tab: 'byma', viewId: 'viewByma', subpanelHidden: true },
        { tab: 'comparador', viewId: 'viewComparador', subpanelHidden: true },
        { tab: 'hipotecarios', viewId: 'viewComparador', subviewId: 'subviewHipotecarios', subpanelHidden: true },
        { tab: 'consultas', viewId: 'viewConsultas', subpanelHidden: true },
        { tab: 'bcra', viewId: 'viewBcra', subpanelHidden: false }
      ];

      for (const step of sequence) {
        await cdp.click(`.nav-tab-btn[data-tab="${step.tab}"]`);
        if (step.subviewId) {
          await cdp.waitForFunction(
            (id) => !document.getElementById(id)?.classList.contains('hidden'),
            { timeout: 10000, args: [step.subviewId], message: `Tab ${step.tab}: subview ${step.subviewId} did not become visible` }
          ).catch(() => {});
        } else {
          await sleep(250);
        }
        const state = await cdp.evalInPage((targetTab, targetViewId, targetSubviewId) => {
          const activeBtns = [...document.querySelectorAll('.nav-tab-btn.active')].map((b) => b.getAttribute('data-tab'));
          const activePanels = [...document.querySelectorAll('.view-panel.active:not(.hidden)')].map((p) => p.id);
          const subpanelHidden = document.getElementById('bcraSubpanel')?.classList.contains('hidden');
          const title = document.getElementById('selectedVariableNameTitle')?.textContent?.trim() || '';
          const subviewVisible = targetSubviewId
            ? !document.getElementById(targetSubviewId)?.classList.contains('hidden')
            : true;
          return { activeBtns, activePanels, subpanelHidden, title, subviewVisible };
        }, step.tab, step.viewId, step.subviewId || null);

        assert(
          state.activeBtns.length === 1 && state.activeBtns[0] === step.tab,
          `Tab ${step.tab}: expected active button [${step.tab}], got ${JSON.stringify(state.activeBtns)}`
        );
        assert(
          state.activePanels.length === 1 && state.activePanels[0] === step.viewId,
          `Tab ${step.tab}: expected active panel [${step.viewId}], got ${JSON.stringify(state.activePanels)}`
        );
        assert(
          state.subpanelHidden === step.subpanelHidden,
          `Tab ${step.tab}: expected #bcraSubpanel hidden=${step.subpanelHidden}, got ${state.subpanelHidden}`
        );
        assert(state.subviewVisible, `Tab ${step.tab}: expected subview ${step.subviewId} visible`);
        assert(state.title.length > 0, `Tab ${step.tab}: empty #selectedVariableNameTitle`);
      }

      // Let any in-flight initial tab fetches settle briefly before checking global violations
      await sleep(1000);
      cdp.assertNoGlobalViolations();
    }
  },
  {
    id: 'E1-T1-03',
    tier: 1,
    area: 'E1',
    title: 'Theme toggle Light/Dark persistence across reload',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl);
      await cdp.click('#themeToggleBtn');
      await sleep(150);

      let state = await cdp.evalInPage(() => ({
        isDark: document.body.classList.contains('dark-theme'),
        stored: localStorage.getItem('theme')
      }));
      assert(state.isDark === false, 'First click on #themeToggleBtn should remove dark-theme');
      assert(state.stored === 'light', `Expected localStorage.theme="light", got ${state.stored}`);

      await cdp.navigate(ctx.baseUrl, true);
      state = await cdp.evalInPage(() => ({
        isDark: document.body.classList.contains('dark-theme'),
        stored: localStorage.getItem('theme')
      }));
      assert(state.isDark === false, 'Light theme should persist across page reload');

      await cdp.click('#themeToggleBtn');
      await sleep(150);
      state = await cdp.evalInPage(() => ({
        isDark: document.body.classList.contains('dark-theme'),
        stored: localStorage.getItem('theme')
      }));
      assert(state.isDark === true, 'Second click should restore dark-theme');
      assert(state.stored === 'dark', `Expected localStorage.theme="dark", got ${state.stored}`);
      cdp.assertNoGlobalViolations();
    }
  },
  {
    id: 'E1-T1-04',
    tier: 1,
    area: 'E1',
    title: 'Mobile 375x812 drawer toggle, auto-close on tab click, close button & zero overflow',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl);
      await cdp.setViewport(375, 812, true);
      await sleep(150);

      await cdp.click('#toggleSidebarBtn');
      await sleep(200);
      let mob = await cdp.evalInPage(() => ({
        active: document.getElementById('sidebar')?.classList.contains('active'),
        expanded: document.getElementById('toggleSidebarBtn')?.getAttribute('aria-expanded')
      }));
      assert(mob.active === true, 'Mobile sidebar did not gain .active after clicking #toggleSidebarBtn');
      assert(mob.expanded === 'true', `Expected aria-expanded="true", got ${mob.expanded}`);

      await cdp.click('.nav-tab-btn[data-tab="indec"]');
      await sleep(200);
      mob = await cdp.evalInPage(() => ({
        active: document.getElementById('sidebar')?.classList.contains('active'),
        expanded: document.getElementById('toggleSidebarBtn')?.getAttribute('aria-expanded'),
        scrollW: document.documentElement.scrollWidth,
        innerW: window.innerWidth
      }));
      assert(mob.active === false, 'Sidebar should close after selecting a nav tab on mobile');
      assert(mob.expanded === 'false', `Expected aria-expanded="false", got ${mob.expanded}`);
      assert(mob.scrollW <= mob.innerW, `Horizontal overflow on mobile: ${mob.scrollW} > ${mob.innerW}`);

      await cdp.click('#toggleSidebarBtn');
      await sleep(150);
      await cdp.click('#closeSidebarBtn');
      await sleep(150);
      const closed = await cdp.evalInPage(() => !document.getElementById('sidebar')?.classList.contains('active'));
      assert(closed, 'Clicking #closeSidebarBtn should close mobile sidebar');
      cdp.assertNoGlobalViolations();
    }
  },
  {
    id: 'E1-T1-05',
    tier: 1,
    area: 'E1',
    title: 'Accessible names on all buttons (including 18 icon-only buttons) & :focus-visible outline',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl);
      await cdp.waitForFunction(() => document.querySelectorAll('#variablesList li[data-id]').length > 0);
      await cdp.click('#variablesList li[data-id]');
      await cdp.waitForFunction(() => document.getElementById('loadingDataOverlay')?.classList.contains('hidden'), { timeout: 20000 });

      // Visit Consultas Demo and expand table to render dynamic .btn-expand-periodo buttons
      await cdp.click('.nav-tab-btn[data-tab="consultas"]');
      await sleep(150);
      await cdp.click('#btnEjemploDemoCuit');
      await sleep(250);
      await cdp.click('#btnToggleHistoricoTable');
      await sleep(150);

      const iconBtnIds = [
        'applyDatesBtn', 'btnDownloadBcraChart', 'prevPageBtn', 'nextPageBtn',
        'applyIndecDatesBtn', 'btnDownloadIndecChart',
        'applyDolaresDatesBtn', 'btnDownloadDolaresChart', 'btnPrevDolaresPage', 'btnNextDolaresPage'
      ];

      const audit = await cdp.evalInPage((ids) => {
        const missingNamed = [...document.querySelectorAll('button')]
          .filter((b) => {
            const txt = (b.textContent || '').trim();
            const aria = (b.getAttribute('aria-label') || '').trim();
            return !txt && !aria;
          })
          .map((b) => b.id || b.className);

        const missingSpecificAria = [];
        for (const id of ids) {
          const el = document.getElementById(id);
          if (!el || !(el.getAttribute('aria-label') || '').trim()) {
            missingSpecificAria.push(`#${id}`);
          }
        }
        document.querySelectorAll('.chart-style-btn, .btn-expand-periodo').forEach((el) => {
          if (!(el.getAttribute('aria-label') || '').trim()) {
            missingSpecificAria.push(el.className);
          }
        });

        const hasFocusVisibleRule = [...document.styleSheets].some((ss) => {
          try {
            return [...ss.cssRules].some((r) => r.selectorText && r.selectorText.includes(':focus-visible'));
          } catch {
            return false;
          }
        });

        return { missingNamed, missingSpecificAria, hasFocusVisibleRule };
      }, iconBtnIds);

      assert(
        audit.missingNamed.length === 0,
        `Buttons missing accessible text/aria-label: ${audit.missingNamed.join(', ')}`
      );
      assert(
        audit.missingSpecificAria.length === 0,
        `Icon-only buttons missing aria-label: ${audit.missingSpecificAria.join(', ')}`
      );
      assert(audit.hasFocusVisibleRule, 'Expected :focus-visible CSS rules in stylesheet');
      cdp.assertNoGlobalViolations();
    }
  },

  // =========================================================================
  // E2: Tab BCRA Monetarias (5 cases)
  // =========================================================================
  {
    id: 'E2-T1-01',
    tier: 1,
    area: 'E2',
    title: 'BCRA catalog loads variables and shows welcome screen prior to selection',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl);
      await cdp.waitForFunction(
        () => document.getElementById('loadingVariables')?.classList.contains('hidden') &&
              document.querySelectorAll('#variablesList li[data-id]').length > 0,
        { timeout: 20000, message: 'BCRA catalog did not finish loading' }
      );

      const st = await cdp.evalInPage(() => ({
        count: document.querySelectorAll('#variablesList li[data-id]').length,
        welcomeVisible: !document.getElementById('welcomeScreen')?.classList.contains('hidden'),
        dashboardHidden: document.getElementById('dashboardContent')?.classList.contains('hidden')
      }));

      assert(st.count > 0, `Expected >0 BCRA variables, got ${st.count}`);
      assert(st.welcomeVisible, 'Expected #welcomeScreen visible prior to selection');
      assert(st.dashboardHidden, 'Expected #dashboardContent hidden prior to selection');
      cdp.assertNoGlobalViolations();
    }
  },
  {
    id: 'E2-T1-02',
    tier: 1,
    area: 'E2',
    title: 'Selecting BCRA variable renders KPIs, non-blank chart canvas & methodology',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl);
      await cdp.waitForFunction(() => document.querySelectorAll('#variablesList li[data-id]').length > 0, { timeout: 20000 });

      await cdp.evalInPage(() => {
        const preferred =
          document.querySelector('#variablesList li[data-id="1"]') ||
          document.querySelector('#variablesList li[data-id="4"]') ||
          document.querySelector('#variablesList li[data-id]');
        preferred.click();
      });

      await cdp.waitForFunction(
        () =>
          document.getElementById('loadingDataOverlay')?.classList.contains('hidden') &&
          !document.getElementById('dashboardContent')?.classList.contains('hidden') &&
          document.getElementById('latestValue')?.textContent?.trim() !== '-',
        { timeout: 20000, message: 'BCRA variable dashboard did not populate' }
      );

      const info = await cdp.evalInPage(() => {
        const canvas = document.getElementById('monetaryChart');
        const rect = canvas.getBoundingClientRect();
        const chart = typeof Chart !== 'undefined' ? Chart.getChart(canvas) : null;
        return {
          welcomeHidden: document.getElementById('welcomeScreen')?.classList.contains('hidden'),
          latest: document.getElementById('latestValue')?.textContent?.trim(),
          max: document.getElementById('maxValue')?.textContent?.trim(),
          min: document.getElementById('minValue')?.textContent?.trim(),
          descLen: document.getElementById('variableDescriptionBody')?.textContent?.trim().length || 0,
          cw: canvas.width,
          ch: canvas.height,
          rw: rect.width,
          rh: rect.height,
          points: chart?.data?.datasets?.[0]?.data?.length || 0
        };
      });

      assert(info.welcomeHidden, '#welcomeScreen should hide after selecting variable');
      assert(info.latest !== '-' && !Number.isNaN(parseEsArNumber(info.latest)), `Invalid #latestValue: ${info.latest}`);
      assert(info.max !== '-' && info.min !== '-', 'Expected #maxValue and #minValue populated');
      assert(info.cw > 0 && info.ch > 0 && info.rw > 0 && info.rh > 0, 'Canvas has zero dimensions');
      assert(info.points > 0, 'Chart.js dataset has 0 points');
      assert(info.descLen > 10, 'Expected #variableDescriptionBody populated');
      cdp.assertNoGlobalViolations();
    }
  },
  {
    id: 'E2-T1-03',
    tier: 1,
    area: 'E2',
    title: 'BCRA search filter, favorite toggle under Favoritos section & localStorage persistence',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl);
      await cdp.waitForFunction(() => document.querySelectorAll('#variablesList li[data-id]').length > 0, { timeout: 20000 });

      const totalBefore = await cdp.evalInPage(() => document.querySelectorAll('#variablesList li[data-id]').length);
      const firstDesc = await cdp.evalInPage(() => {
        const first = document.querySelector('#variablesList li[data-id]');
        return first?.textContent?.trim() || '';
      });
      const query = firstDesc.toLowerCase().includes('reservas') ? 'Reservas' : firstDesc.split(/\s+/)[0].slice(0, 6);

      await cdp.fill('#variableSearch', query);
      await cdp.waitForFunction(
        (q) => {
          const items = [...document.querySelectorAll('#variablesList li[data-id]')];
          return items.length > 0 && items.every((li) => li.textContent.toLowerCase().includes(q.toLowerCase()));
        },
        { timeout: 5000, args: [query], message: `Debounced #variableSearch did not filter to "${query}"` }
      );

      const filtered = await cdp.evalInPage(() => {
        const items = [...document.querySelectorAll('#variablesList li[data-id]')];
        return items.map((li) => ({ id: li.getAttribute('data-id'), text: li.textContent.trim() }));
      });
      assert(filtered.length > 0, `Search for "${query}" returned 0 variables`);

      const targetId = filtered[0].id;
      await cdp.click(`#variablesList li[data-id="${targetId}"] .fav-icon`);
      await sleep(200);

      await cdp.fill('#variableSearch', '');
      await cdp.waitForFunction(
        (tot) => document.querySelectorAll('#variablesList li[data-id]').length >= tot,
        { timeout: 5000, args: [totalBefore], message: 'Clearing #variableSearch did not restore catalog' }
      );

      const favState = await cdp.evalInPage((id) => {
        const headers = [...document.querySelectorAll('#variablesList li.list-section-header')].map((h) => h.textContent.trim());
        const li = document.querySelector(`#variablesList li[data-id="${id}"]`);
        const iconActive = li?.querySelector('.fav-icon')?.classList.contains('active');
        const storedFavs = JSON.parse(localStorage.getItem('favorites') || '[]');
        return { headers, iconActive, storedFavs };
      }, targetId);

      assert(favState.iconActive, 'Expected .fav-icon to have .active class');
      assert(favState.headers.some((h) => h.includes('Favoritos')), 'Expected "Favoritos" section header');
      assert(favState.storedFavs.map(String).includes(String(targetId)), 'Favorite ID missing from localStorage.favorites');
      cdp.assertNoGlobalViolations();
    }
  },
  {
    id: 'E2-T1-04',
    tier: 1,
    area: 'E2',
    title: 'BCRA quick range 90d, KPI period pill 90d, and chart style bar/line toggle',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl);
      await cdp.waitForFunction(() => document.querySelectorAll('#variablesList li[data-id]').length > 0, { timeout: 20000 });
      await cdp.evalInPage(() => {
        (document.querySelector('#variablesList li[data-id="1"]') ||
          document.querySelector('#variablesList li[data-id="4"]') ||
          document.querySelector('#variablesList li[data-id]')).click();
      });
      await cdp.waitForFunction(() => !document.getElementById('dashboardContent')?.classList.contains('hidden'), { timeout: 20000 });

      await cdp.click('#quickRanges .range-btn[data-days="90"]');
      await sleep(150);
      await cdp.click('#kpiPeriodPills .pill-btn[data-days="90"]');
      await sleep(150);

      const dates = await cdp.evalInPage(() => ({
        start: document.getElementById('startDate')?.value,
        end: document.getElementById('endDate')?.value,
        changeVal: document.getElementById('changeValue')?.textContent?.trim(),
        changePct: document.getElementById('changePercent')?.textContent?.trim()
      }));
      assert(dates.start && dates.end && dates.start <= dates.end, `Invalid 90d dates: ${JSON.stringify(dates)}`);
      assert(dates.changeVal && dates.changePct && dates.changePct.includes('%'), 'KPI variation did not update');

      await cdp.click('#chartTypeSelector .chart-style-btn[data-type="bar"]');
      await sleep(150);
      let chartType = await cdp.evalInPage(() => Chart.getChart('monetaryChart')?.config?.type);
      assert(chartType === 'bar', `Expected chart type "bar", got ${chartType}`);

      await cdp.click('#chartTypeSelector .chart-style-btn[data-type="line"]');
      await sleep(150);
      chartType = await cdp.evalInPage(() => Chart.getChart('monetaryChart')?.config?.type);
      assert(chartType === 'line', `Expected chart type "line", got ${chartType}`);
      cdp.assertNoGlobalViolations();
    }
  },
  {
    id: 'E2-T1-05',
    tier: 1,
    area: 'E2',
    title: 'BCRA data table pagination and CSV export (semicolon + decimal comma)',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl);
      await cdp.waitForFunction(() => document.querySelectorAll('#variablesList li[data-id]').length > 0, { timeout: 20000 });
      await cdp.evalInPage(() => {
        (document.querySelector('#variablesList li[data-id="1"]') ||
          document.querySelector('#variablesList li[data-id]')).click();
      });
      await cdp.waitForFunction(() => !document.getElementById('dashboardContent')?.classList.contains('hidden'), { timeout: 20000 });

      await cdp.click('#btnTabTable');
      await sleep(150);

      const t1 = await cdp.evalInPage(() => ({
        tabActive: document.getElementById('tabTable')?.classList.contains('active'),
        rows: document.querySelectorAll('#tableBody tr').length,
        info: document.getElementById('paginationInfo')?.textContent?.trim(),
        nextDisabled: document.getElementById('nextPageBtn')?.disabled
      }));

      assert(t1.tabActive, 'Expected #tabTable to be active');
      assert(t1.rows > 0, 'Expected >0 table rows');
      assert(/Mostrando \d+-\d+ de \d+ registros/.test(t1.info), `Unexpected pagination text: ${t1.info}`);

      if (!t1.nextDisabled) {
        await cdp.click('#nextPageBtn');
        await sleep(100);
        const p2 = await cdp.evalInPage(() => document.getElementById('paginationInfo')?.textContent?.trim());
        assert(p2 !== t1.info, 'Pagination text did not change on #nextPageBtn');
        await cdp.click('#prevPageBtn');
        await sleep(100);
      }

      await cdp.clearRecordedDownloads();
      await cdp.click('#exportCsvBtn');
      await sleep(250);
      const downloads = await cdp.getRecordedDownloads();
      assert(downloads.length === 1, `Expected 1 CSV download, got ${downloads.length}`);
      assert(/^bcra_.*\.csv$/i.test(downloads[0].filename), `Unexpected CSV filename: ${downloads[0].filename}`);
      const csv = downloads[0].textPreview || '';
      assert(
        csv.includes('Fecha;Valor') && /\d{4}-\d{2}-\d{2};-?\d+(?:,\d+)?/.test(csv) && !/;\d+\.\d+/.test(csv),
        `CSV should use ';' delimiter and ',' decimal (no '.' decimal): ${csv.slice(0, 300)}`
      );
      cdp.assertNoGlobalViolations();
    }
  },
  {
    id: 'E2-T1-06',
    tier: 1,
    area: 'E2',
    title: 'Initial BCRA overview renders 16 sparkline cards, 1M/9M/YtD/manual date filters & card drill-down',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl);
      await cdp.waitForFunction(
        () => document.querySelectorAll('#bcraOverviewGrid .overview-card[data-id]').length === 16,
        { timeout: 25000, message: 'Expected 16 overview cards on initial screen' }
      );

      const initial = await cdp.evalInPage(() => {
        const grid = document.getElementById('bcraOverviewGrid');
        const gridCols = grid ? getComputedStyle(grid).gridTemplateColumns.trim().split(/\s+/).length : 0;
        return {
          cards: document.querySelectorAll('#bcraOverviewGrid .overview-card[data-id]').length,
          svgs: document.querySelectorAll('#bcraOverviewGrid .overview-sparkline-svg').length,
          maxBadges: document.querySelectorAll('#bcraOverviewGrid .spark-badge-max').length,
          minBadges: document.querySelectorAll('#bcraOverviewGrid .spark-badge-min').length,
          gridCols,
          badge: document.getElementById('bcraOverviewRangeBadge')?.textContent?.trim(),
          firstDelta: document.querySelector('#bcraOverviewGrid .overview-card[data-id="1"] .overview-delta-pill')?.textContent?.trim(),
          firstMaxText: document.querySelector('#bcraOverviewGrid .overview-card[data-id="1"] .spark-badge-max')?.textContent?.trim() || ''
        };
      });
      assert(initial.cards === 16 && initial.svgs === 16, `Expected 16 cards & 16 SVG sparklines: ${JSON.stringify(initial)}`);
      assert(initial.gridCols === 4, `Expected 4 cards per row on desktop, got ${initial.gridCols}`);
      assert(initial.maxBadges >= 12 && initial.minBadges >= 12, `Expected MÁX/MÍN markers on sparklines: ${JSON.stringify(initial)}`);
      assert(initial.firstMaxText.includes('MÁX'), `Expected MÁX label on card #1, got ${initial.firstMaxText}`);
      assert(initial.badge.includes('3M'), `Expected default 3M range badge, got ${initial.badge}`);

      // Test 9M and YtD quick ranges + custom manual dates
      await cdp.click('#overviewQuickRanges button[data-overview-range="270"]');
      await sleep(100);
      const badge9m = await cdp.evalInPage(() => document.getElementById('bcraOverviewRangeBadge')?.textContent?.trim());
      assert(badge9m.includes('9M'), `Expected 9M badge, got ${badge9m}`);

      await cdp.click('#overviewQuickRanges button[data-overview-range="ytd"]');
      await sleep(100);
      const ytdState = await cdp.evalInPage(() => ({
        badge: document.getElementById('bcraOverviewRangeBadge')?.textContent?.trim(),
        startVal: document.getElementById('overviewStartDate')?.value || ''
      }));
      assert(ytdState.badge.includes('YtD') && ytdState.startVal.endsWith('-01-01'), `Invalid YtD state: ${JSON.stringify(ytdState)}`);

      // Filter by group 'tasas' -> 4 cards, then restore 'all' -> 16 cards
      await cdp.click('#overviewGroupPills button[data-overview-group="tasas"]');
      await sleep(100);
      const tasasCount = await cdp.evalInPage(() => document.querySelectorAll('#bcraOverviewGrid .overview-card[data-id]').length);
      assert(tasasCount === 4, `Expected 4 tasas cards, got ${tasasCount}`);
      await cdp.click('#overviewGroupPills button[data-overview-group="all"]');
      await sleep(100);

      // Click card #1 -> opens full BCRA dashboard, then return via #btnBackToBcraOverview
      await cdp.click('#bcraOverviewGrid .overview-card[data-id="1"]');
      await cdp.waitForFunction(
        () => !document.getElementById('dashboardContent')?.classList.contains('hidden') &&
              document.getElementById('welcomeScreen')?.classList.contains('hidden'),
        { timeout: 20000 }
      );
      await cdp.click('#btnBackToBcraOverview');
      await sleep(150);
      const backOk = await cdp.evalInPage(() =>
        !document.getElementById('welcomeScreen')?.classList.contains('hidden') &&
        document.getElementById('dashboardContent')?.classList.contains('hidden')
      );
      assert(backOk, 'Clicking #btnBackToBcraOverview should restore #welcomeScreen');
      cdp.assertNoGlobalViolations();
    }
  },

  // =========================================================================
  // E3: Tab INDEC (5 cases)
  // =========================================================================
  {
    id: 'E3-T1-01',
    tier: 1,
    area: 'E3',
    title: 'INDEC loads KPIs (IPC, Anual, RIPTE, EMAE) and renders #indecChart',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl);
      await cdp.click('.nav-tab-btn[data-tab="indec"]');
      await cdp.waitForFunction(
        () =>
          document.getElementById('loadingIndecOverlay')?.classList.contains('hidden') &&
          document.getElementById('ipcMensualValue')?.textContent?.trim() !== '-',
        { timeout: 20000, message: 'INDEC view did not load' }
      );

      const indec = await cdp.evalInPage(() => {
        const chart = Chart.getChart('indecChart');
        return {
          ipcM: document.getElementById('ipcMensualValue')?.textContent?.trim(),
          ipcA: document.getElementById('ipcAnualValue')?.textContent?.trim(),
          ripte: document.getElementById('ripteValue')?.textContent?.trim(),
          emae: document.getElementById('emaeValue')?.textContent?.trim(),
          datasets: chart?.data?.datasets?.length || 0,
          points: chart?.data?.labels?.length || 0
        };
      });

      assert(indec.ipcM.endsWith('%') && parseEsArNumber(indec.ipcM) < 50, `Invalid #ipcMensualValue: ${indec.ipcM}`);
      assert(indec.ipcA.endsWith('%'), `Invalid #ipcAnualValue: ${indec.ipcA}`);
      assert(indec.ripte.startsWith('$') && parseEsArNumber(indec.ripte) > 0, `Invalid #ripteValue: ${indec.ripte}`);
      assert(indec.emae.endsWith('%'), `Invalid #emaeValue: ${indec.emae}`);
      assert(indec.datasets > 0 && indec.points > 0, 'INDEC chart did not render datasets');
      cdp.assertNoGlobalViolations();
    }
  },
  {
    id: 'E3-T1-02',
    tier: 1,
    area: 'E3',
    title: 'INDEC metric switcher (IPC -> EMAE -> Salarios -> IPC)',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl);
      await cdp.click('.nav-tab-btn[data-tab="indec"]');
      await cdp.waitForFunction(() => document.getElementById('loadingIndecOverlay')?.classList.contains('hidden'), { timeout: 20000 });

      await cdp.click('#btnShowEmae');
      await sleep(150);
      let state = await cdp.evalInPage(() => ({
        active: document.getElementById('btnShowEmae')?.classList.contains('active'),
        labels: Chart.getChart('indecChart')?.data?.datasets?.map((d) => d.label) || []
      }));
      assert(state.active, '#btnShowEmae should be active');
      assert(state.labels.some((l) => l.includes('EMAE')), `Expected EMAE dataset, got ${JSON.stringify(state.labels)}`);

      await cdp.click('#btnShowSalarios');
      await sleep(150);
      state = await cdp.evalInPage(() => ({
        active: document.getElementById('btnShowSalarios')?.classList.contains('active'),
        labels: Chart.getChart('indecChart')?.data?.datasets?.map((d) => d.label) || []
      }));
      assert(state.active, '#btnShowSalarios should be active');
      assert(
        state.labels.some((l) => l.includes('RIPTE')) && state.labels.some((l) => l.includes('IPC')),
        `Expected RIPTE & IPC datasets, got ${JSON.stringify(state.labels)}`
      );

      await cdp.click('#btnShowIpc');
      await sleep(150);
      state = await cdp.evalInPage(() => ({
        active: document.getElementById('btnShowIpc')?.classList.contains('active'),
        labels: Chart.getChart('indecChart')?.data?.datasets?.map((d) => d.label) || []
      }));
      assert(state.active, '#btnShowIpc should be active');
      assert(state.labels.length === 2, `Expected 2 IPC datasets, got ${state.labels.length}`);
      cdp.assertNoGlobalViolations();
    }
  },
  {
    id: 'E3-T1-03',
    tier: 1,
    area: 'E3',
    title: 'INDEC quick ranges (180d -> 1095d -> all) increase point count monotonically',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl);
      await cdp.click('.nav-tab-btn[data-tab="indec"]');
      await cdp.waitForFunction(() => document.getElementById('loadingIndecOverlay')?.classList.contains('hidden'), { timeout: 20000 });

      const counts = {};
      for (const days of ['180', '1095', 'all']) {
        await cdp.click(`#indecRanges .range-btn[data-days="${days}"]`);
        await sleep(150);
        counts[days] = await cdp.evalInPage(() => Chart.getChart('indecChart')?.data?.labels?.length || 0);
      }

      assert(
        counts['180'] <= counts['1095'] && counts['1095'] <= counts['all'] && counts['all'] >= 30,
        `Expected monotonic point counts >=30 for all, got ${JSON.stringify(counts)}`
      );
      cdp.assertNoGlobalViolations();
    }
  },
  {
    id: 'E3-T1-04',
    tier: 1,
    area: 'E3',
    title: 'INDEC manual date filter (2024-01-01 to 2025-01-01) slices chart & clears active pill',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl);
      await cdp.click('.nav-tab-btn[data-tab="indec"]');
      await cdp.waitForFunction(() => document.getElementById('loadingIndecOverlay')?.classList.contains('hidden'), { timeout: 20000 });

      await cdp.fill('#indecStartDate', '2024-01-01');
      await cdp.fill('#indecEndDate', '2025-01-01');
      await cdp.click('#applyIndecDatesBtn');
      await sleep(150);

      const st = await cdp.evalInPage(() => ({
        activePills: document.querySelectorAll('#indecRanges .range-btn.active').length,
        labels: Chart.getChart('indecChart')?.data?.labels || []
      }));
      assert(st.activePills === 0, 'Quick range pills should lose .active after manual filter');
      assert(st.labels.length >= 1 && st.labels.length <= 13, `Expected <=13 monthly points, got ${st.labels.length}`);
      cdp.assertNoGlobalViolations();
    }
  },
  {
    id: 'E3-T1-05',
    tier: 1,
    area: 'E3',
    title: 'INDEC chart PNG download triggers valid PNG blob',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl);
      await cdp.click('.nav-tab-btn[data-tab="indec"]');
      await cdp.waitForFunction(() => document.getElementById('loadingIndecOverlay')?.classList.contains('hidden'), { timeout: 20000 });

      await cdp.clearRecordedDownloads();
      await cdp.click('#btnDownloadIndecChart');
      await cdp.waitForFunction(
        () => (window.__e2eDownloads || []).length >= 1,
        { timeout: 5000, message: 'Timed out waiting for INDEC PNG download' }
      );
      const downloads = await cdp.getRecordedDownloads();
      assert(downloads.length === 1, `Expected 1 PNG download, got ${downloads.length}`);
      assert(/^indec_.*\.png$/i.test(downloads[0].filename), `Unexpected PNG filename: ${downloads[0].filename}`);
      assert(downloads[0].size > 0, 'Downloaded PNG has 0 bytes');
      cdp.assertNoGlobalViolations();
    }
  },

  // =========================================================================
  // E4: Tab Dólares & Cripto (5 cases)
  // =========================================================================
  {
    id: 'E4-T1-01',
    tier: 1,
    area: 'E4',
    title: 'Dólares & Cripto loads all 9 KPI cards, chart & table with valid data',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl);
      await cdp.click('.nav-tab-btn[data-tab="dolares"]');
      await cdp.waitForFunction(
        () =>
          document.getElementById('loadingDolaresOverlay')?.classList.contains('hidden') &&
          document.querySelectorAll('#dolaresTableBody tr').length > 1,
        { timeout: 20000, message: 'Dólares view did not finish loading' }
      );

      const livePayload = await cdp.getApiResponseJson('/api/mercado/cotizaciones-live');

      const st = await cdp.evalInPage(() => {
        const ids = [
          'dolarOficialValue', 'dolarMepValue', 'dolarCclValue',
          'dolarBlueCompraValue', 'dolarBlueVentaValue',
          'dolarMayoristaValue', 'euroOficialValue', 'realOficialValue', 'dolarCriptoValue'
        ];
        const cards = {};
        for (const id of ids) cards[id] = document.getElementById(id)?.textContent?.trim();
        const chartDatasets = Chart.getChart('dolaresChart')?.data?.datasets || [];
        return {
          cards,
          rows: document.querySelectorAll('#dolaresTableBody tr').length,
          datasetsCount: chartDatasets.length,
          hasDataPoints: chartDatasets.some((ds) => (ds.data?.length || 0) > 0),
          liveBarVisible: Boolean(document.getElementById('dolaresLiveBar')),
          lastUpdated: document.getElementById('dolaresLastUpdated')?.textContent?.trim() || ''
        };
      });

      for (const [id, val] of Object.entries(st.cards)) {
        assert(val && val !== '-' && val.includes('$'), `Card #${id} invalid: ${val}`);
      }
      assert(
        livePayload && livePayload.status === 200 && livePayload.body?.live && livePayload.body.live.oficial > 0,
        `Expected /api/mercado/cotizaciones-live 200 JSON payload with live quotes, got ${JSON.stringify(livePayload)}`
      );
      if (livePayload.body.live.ccl > 0) {
        assert(st.cards.dolarCclValue !== '$1.240,00', `Dólar CCL fell back to hardcoded $1.240,00 despite live CCL`);
      }
      assert(st.cards.dolarCriptoValue !== '$0,00', `Dólar Cripto displayed $0,00`);
      assert(st.liveBarVisible && st.lastUpdated.length > 0 && !st.lastUpdated.includes('Actualizando'), `Live bar/timestamp invalid: ${st.lastUpdated}`);
      assert(st.rows > 1, 'Expected >1 row in #dolaresTableBody');
      assert(st.datasetsCount > 0 && st.hasDataPoints, 'Expected non-empty datasets in #dolaresChart');
      cdp.assertNoGlobalViolations();
    }
  },
  {
    id: 'E4-T1-02',
    tier: 1,
    area: 'E4',
    title: 'Dólares view mode switch (Prices <-> Brecha Cambiaria %)',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl);
      await cdp.click('.nav-tab-btn[data-tab="dolares"]');
      await cdp.waitForFunction(() => document.getElementById('loadingDolaresOverlay')?.classList.contains('hidden'), { timeout: 20000 });

      await cdp.click('#btnShowBrechaChart');
      await sleep(150);
      let st = await cdp.evalInPage(() => ({
        selHidden: document.getElementById('dolarSelectorContainer')?.classList.contains('hidden'),
        labels: Chart.getChart('dolaresChart')?.data?.datasets?.map((d) => d.label) || []
      }));
      assert(st.selHidden, '#dolarSelectorContainer should hide in brecha view');
      assert(st.labels.some((l) => l.includes('Brecha')), `Expected Brecha dataset, got ${JSON.stringify(st.labels)}`);

      await cdp.click('#btnShowDolarChart');
      await sleep(150);
      st = await cdp.evalInPage(() => ({
        selHidden: document.getElementById('dolarSelectorContainer')?.classList.contains('hidden'),
        labels: Chart.getChart('dolaresChart')?.data?.datasets?.map((d) => d.label) || []
      }));
      assert(!st.selHidden, '#dolarSelectorContainer should show again in prices view');
      assert(st.labels.length >= 2, 'Expected multi-currency datasets in prices view');
      cdp.assertNoGlobalViolations();
    }
  },
  {
    id: 'E4-T1-03',
    tier: 1,
    area: 'E4',
    title: 'Dólares series checkboxes toggle Chart.js datasets dynamically',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl);
      await cdp.click('.nav-tab-btn[data-tab="dolares"]');
      await cdp.waitForFunction(() => document.getElementById('loadingDolaresOverlay')?.classList.contains('hidden'), { timeout: 20000 });

      await cdp.click('#chkOficial');
      await cdp.click('#chkBlueCompra');
      await sleep(150);
      let labels = await cdp.evalInPage(() => Chart.getChart('dolaresChart')?.data?.datasets?.map((d) => d.label) || []);
      assert(labels.length === 2, `Expected 2 datasets after unchecking Oficial & Blue Compra, got ${labels.length}: ${JSON.stringify(labels)}`);

      await cdp.click('#chkOficial');
      await cdp.click('#chkBlueCompra');
      await sleep(150);
      labels = await cdp.evalInPage(() => Chart.getChart('dolaresChart')?.data?.datasets?.map((d) => d.label) || []);
      assert(labels.length === 4, `Expected 4 datasets after re-checking, got ${labels.length}`);
      cdp.assertNoGlobalViolations();
    }
  },
  {
    id: 'E4-T1-04',
    tier: 1,
    area: 'E4',
    title: 'Dólares range All + table pagination Next/Prev',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl);
      await cdp.click('.nav-tab-btn[data-tab="dolares"]');
      await cdp.waitForFunction(() => document.getElementById('loadingDolaresOverlay')?.classList.contains('hidden'), { timeout: 20000 });

      await cdp.click('#dolaresRanges .range-btn[data-days="all"]');
      await sleep(200);
      const p1 = await cdp.evalInPage(() => ({
        info: document.getElementById('dolaresPaginationInfo')?.textContent?.trim(),
        firstDate: document.querySelector('#dolaresTableBody tr td')?.textContent?.trim() || '',
        nextDisabled: document.getElementById('btnNextDolaresPage')?.disabled
      }));

      assert(/Mostrando 1-\d+ de \d+ registros/.test(p1.info), `Unexpected pagination info: ${p1.info}`);
      assert(/^\d{2}\/\d{2}\/\d{4}$/.test(p1.firstDate), `Invalid DD/MM/YYYY date cell: ${p1.firstDate}`);
      assert(!p1.nextDisabled, 'Expected >1 page when range=all');

      await cdp.click('#btnNextDolaresPage');
      await sleep(150);
      const p2 = await cdp.evalInPage(() => document.getElementById('dolaresPaginationInfo')?.textContent?.trim());
      assert(p2.startsWith('Mostrando 16-'), `Expected page 2 starting at 16, got ${p2}`);

      await cdp.click('#btnPrevDolaresPage');
      await sleep(150);
      const p3 = await cdp.evalInPage(() => document.getElementById('dolaresPaginationInfo')?.textContent?.trim());
      assert(p3.startsWith('Mostrando 1-'), `Expected return to page 1, got ${p3}`);
      cdp.assertNoGlobalViolations();
    }
  },
  {
    id: 'E4-T1-05',
    tier: 1,
    area: 'E4',
    title: 'Dólares CSV export and PNG chart download',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl);
      await cdp.click('.nav-tab-btn[data-tab="dolares"]');
      await cdp.waitForFunction(() => document.getElementById('loadingDolaresOverlay')?.classList.contains('hidden'), { timeout: 20000 });

      await cdp.clearRecordedDownloads();
      await cdp.click('#exportDolaresCsvBtn');
      await cdp.waitForFunction(
        () => (window.__e2eDownloads || []).length >= 1,
        { timeout: 5000, message: 'Timed out waiting for Dólares CSV download' }
      );
      await cdp.click('#btnDownloadDolaresChart');
      await cdp.waitForFunction(
        () => (window.__e2eDownloads || []).length >= 2,
        { timeout: 5000, message: 'Timed out waiting for Dólares PNG download' }
      );

      const downloads = await cdp.getRecordedDownloads();
      assert(downloads.length === 2, `Expected 2 downloads (CSV + PNG), got ${downloads.length}`);
      assert(/\.csv$/i.test(downloads[0].filename), `Expected CSV filename, got ${downloads[0].filename}`);
      assert(/^dolares_.*\.png$/i.test(downloads[1].filename), `Expected dolares PNG filename, got ${downloads[1].filename}`);
      cdp.assertNoGlobalViolations();
    }
  },
  {
    id: 'E4-T1-06',
    tier: 1,
    area: 'E4',
    title: 'Dólares live manual refresh (?nocache=true) and auto-refresh toggle work cleanly',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl);
      await cdp.click('.nav-tab-btn[data-tab="dolares"]');
      await cdp.waitForFunction(() => document.getElementById('loadingDolaresOverlay')?.classList.contains('hidden'), { timeout: 20000 });

      const beforeCalls = cdp.apiResponses.filter((r) => r.url.includes('/api/mercado/cotizaciones-live') && r.url.includes('nocache=true')).length;
      await cdp.click('#btnRefreshDolaresNow');
      await cdp.waitForFunction(
        () => !document.getElementById('btnRefreshDolaresNow')?.disabled,
        { timeout: 15000 }
      );
      await sleep(150);
      const afterCalls = cdp.apiResponses.filter((r) => r.url.includes('/api/mercado/cotizaciones-live') && r.url.includes('nocache=true')).length;
      assert(afterCalls > beforeCalls, `Expected manual refresh to call /api/mercado/cotizaciones-live?nocache=true (before=${beforeCalls}, after=${afterCalls})`);

      const initialAuto = await cdp.evalInPage(() => document.getElementById('toggleDolaresAutoRefresh')?.checked);
      await cdp.click('#toggleDolaresAutoRefresh');
      await sleep(100);
      const toggledAuto = await cdp.evalInPage(() => document.getElementById('toggleDolaresAutoRefresh')?.checked);
      assert(toggledAuto === !initialAuto, 'Auto-refresh checkbox did not toggle');
      await cdp.click('#toggleDolaresAutoRefresh');
      cdp.assertNoGlobalViolations();
    }
  },

  // =========================================================================
  // E5: Tab BYMA Bonos (5 cases)
  // =========================================================================
  {
    id: 'E5-T1-01',
    tier: 1,
    area: 'E5',
    title: 'BYMA panel returns HTTP 200 (0 ERR_ABORTED), populates bonds table & macro KPIs',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl);
      await cdp.click('.nav-tab-btn[data-tab="byma"]');
      await cdp.waitForFunction(
        () => document.getElementById('loadingBymaOverlay')?.classList.contains('hidden'),
        { timeout: 20000, message: 'BYMA overlay did not hide' }
      );

      const panelResp = cdp.apiResponses.find((r) => r.url.includes('/api/byma/panel/public-bonds'));
      assert(panelResp && panelResp.status === 200, `Expected /api/byma/panel/public-bonds HTTP 200, got ${panelResp?.status}`);

      const st = await cdp.evalInPage(() => ({
        rows: document.querySelectorAll('#bymaTableBody tr[data-symbol]').length,
        statusText: document.getElementById('bymaMarketStatusText')?.textContent?.trim(),
        rp: document.getElementById('bymaRiesgoPaisValue')?.textContent?.trim(),
        mepAl30: document.getElementById('bymaMepAl30Value')?.textContent?.trim(),
        mepGd30: document.getElementById('bymaMepGd30Value')?.textContent?.trim()
      }));

      assert(st.rows >= 10, `Expected >=10 BYMA bond rows, got ${st.rows}`);
      assert(/Mercado (Abierto|Cerrado)/.test(st.statusText), `Unexpected market status: ${st.statusText}`);
      assert(st.rp && st.rp !== '-', `Expected Riesgo Pais value, got ${st.rp}`);
      assert(st.mepAl30 && st.mepAl30 !== '-', `Expected MEP AL30 value, got ${st.mepAl30}`);
      assert(st.mepGd30 && st.mepGd30 !== '-', `Expected MEP GD30 value, got ${st.mepGd30}`);
      cdp.assertNoGlobalViolations();
    }
  },
  {
    id: 'E5-T1-02',
    tier: 1,
    area: 'E5',
    title: 'BYMA category filter pills (soberano_usd, soberano_cer, lecap, all)',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl);
      await cdp.click('.nav-tab-btn[data-tab="byma"]');
      await cdp.waitForFunction(() => document.querySelectorAll('#bymaTableBody tr[data-symbol]').length > 0, { timeout: 20000 });

      const counts = {};
      for (const cat of ['soberano_usd', 'soberano_cer', 'lecap', 'all']) {
        await cdp.click(`#bymaCategoryFilters button[data-cat="${cat}"]`);
        await sleep(100);
        const res = await cdp.evalInPage(() => ({
          badge: document.getElementById('bymaCountBadge')?.textContent?.trim(),
          symbols: [...document.querySelectorAll('#bymaTableBody tr[data-symbol]')].map((tr) => tr.getAttribute('data-symbol'))
        }));
        counts[cat] = res;
        assert(res.symbols.length > 0, `Category ${cat} returned 0 bonds`);
      }

      assert(counts.soberano_usd.symbols.every((s) => /^(AL|GD|AE)\d{2}D?$/i.test(s)), `Non-USD bond in soberano_usd: ${counts.soberano_usd.symbols}`);
      assert(counts.lecap.symbols.every((s) => /^[SBT]/i.test(s)), `Non-LECAP/BONCAP in lecap: ${counts.lecap.symbols}`);
      assert(counts.all.symbols.length >= counts.soberano_usd.symbols.length, 'Expected all >= soberano_usd');
      cdp.assertNoGlobalViolations();
    }
  },
  {
    id: 'E5-T1-03',
    tier: 1,
    area: 'E5',
    title: 'BYMA search for GD30 and select row to load technical sheet, chart & cash flow',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl);
      await cdp.click('.nav-tab-btn[data-tab="byma"]');
      await cdp.waitForFunction(() => document.querySelectorAll('#bymaTableBody tr[data-symbol]').length > 0, { timeout: 20000 });

      await cdp.fill('#bymaSearchInput', 'GD30');
      await cdp.waitForFunction(
        () => {
          const rows = [...document.querySelectorAll('#bymaTableBody tr[data-symbol]')];
          return rows.length > 0 && rows.every((r) => (r.getAttribute('data-symbol') || '').includes('GD30'));
        },
        { timeout: 5000, message: 'Debounced #bymaSearchInput did not filter to GD30' }
      );
      await cdp.click('#bymaTableBody tr[data-symbol="GD30"]');
      await cdp.waitForFunction(
        () => document.getElementById('bymaBonoName')?.textContent?.trim() === 'GD30' &&
              document.getElementById('bonoIsin')?.textContent?.trim() !== '-',
        { timeout: 15000, message: 'GD30 detail sheet did not load' }
      );

      const st = await cdp.evalInPage(() => ({
        name: document.getElementById('bymaBonoName')?.textContent?.trim(),
        isin: document.getElementById('bonoIsin')?.textContent?.trim(),
        ley: document.getElementById('bonoLey')?.textContent?.trim(),
        cfRows: document.querySelectorAll('#bonoCashFlowBody tr').length,
        chartPts: Chart.getChart('bymaBonoChart')?.data?.datasets?.[0]?.data?.length || 0
      }));

      assert(st.name === 'GD30', `Expected #bymaBonoName=GD30, got ${st.name}`);
      assert(st.isin && st.isin !== '-', 'Expected valid ISIN');
      assert(st.ley && st.ley !== '-', 'Expected valid Ley');
      assert(st.cfRows > 0, 'Expected GD30 cash flow rows');
      assert(st.chartPts > 0, 'Expected GD30 chart points');
      cdp.assertNoGlobalViolations();
    }
  },
  {
    id: 'E5-T1-04',
    tier: 1,
    area: 'E5',
    title: 'BYMA bond historical chart ranges (30d -> 365d -> all)',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl);
      await cdp.click('.nav-tab-btn[data-tab="byma"]');
      await cdp.waitForFunction(() => Chart.getChart('bymaBonoChart')?.data?.datasets?.[0]?.data?.length > 0, { timeout: 20000 });

      const pts = {};
      for (const days of ['30', '365', 'all']) {
        await cdp.click(`#bymaChartRanges button[data-days="${days}"]`);
        await sleep(150);
        pts[days] = await cdp.evalInPage(() => Chart.getChart('bymaBonoChart')?.data?.datasets?.[0]?.data?.length || 0);
      }
      assert(pts['30'] > 0 && pts['30'] <= pts['365'] && pts['365'] <= pts['all'], `Invalid BYMA range counts: ${JSON.stringify(pts)}`);
      cdp.assertNoGlobalViolations();
    }
  },
  {
    id: 'E5-T1-05',
    tier: 1,
    area: 'E5',
    title: 'Selecting AL30D strips D suffix to fetch AL30 sheet & renders USD price + coupons',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl);
      await cdp.click('.nav-tab-btn[data-tab="byma"]');
      await cdp.waitForFunction(() => document.querySelector('#bymaTableBody tr[data-symbol="AL30D"]') !== null, { timeout: 20000 });

      await cdp.click('#bymaTableBody tr[data-symbol="AL30D"]');
      await cdp.waitForFunction(
        () =>
          document.getElementById('bymaBonoName')?.textContent?.trim() === 'AL30D' &&
          document.getElementById('bonoIsin')?.textContent?.trim() !== '-' &&
          document.querySelectorAll('#bonoCashFlowBody tr').length > 0,
        { timeout: 15000 }
      );

      const st = await cdp.evalInPage(() => ({
        badge: document.getElementById('bymaBonoCcyBadge')?.textContent?.trim(),
        price: document.getElementById('bymaBonoPriceDisplay')?.textContent?.trim(),
        isin: document.getElementById('bonoIsin')?.textContent?.trim(),
        cfRows: document.querySelectorAll('#bonoCashFlowBody tr').length
      }));
      const badReq = cdp.apiResponses.find((r) => r.url.includes('/api/byma/bond-info/AL30D'));
      const goodReq = cdp.apiResponses.find((r) => r.url.endsWith('/api/byma/bond-info/AL30'));
      assert(!badReq, `Should strip D suffix rather than requesting /bond-info/AL30D`);
      assert(goodReq, `Expected /api/byma/bond-info/AL30 request`);
      assert(st.badge.includes('USD'), `Expected USD badge, got ${st.badge}`);
      assert(st.price.startsWith('US$'), `Expected US$ prefix, got ${st.price}`);
      assert(st.isin && st.isin !== '-', 'Expected ISIN populated');
      assert(st.cfRows > 0, 'Expected AL30 future cash flows');
      cdp.assertNoGlobalViolations();
    }
  },
  {
    id: 'E5-T1-06',
    tier: 1,
    area: 'E5',
    title: 'Desktop collapsible sidebar, red negative Var %, LECAP TNA/TEA/Vto & BYMA investment simulator',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl);
      await cdp.setViewport(1440, 900);

      // 1. Desktop sidebar collapse / expand + persistence
      const beforeW = await cdp.evalInPage(() => document.getElementById('sidebar')?.getBoundingClientRect().width || 0);
      await cdp.click('#collapseSidebarBtn');
      await sleep(320);
      const collapsedSt = await cdp.evalInPage(() => ({
        hasClass: document.getElementById('sidebar')?.classList.contains('collapsed'),
        width: document.getElementById('sidebar')?.getBoundingClientRect().width || 0,
        expanded: document.getElementById('collapseSidebarBtn')?.getAttribute('aria-expanded'),
        stored: localStorage.getItem('sidebar_collapsed')
      }));
      assert(collapsedSt.hasClass && collapsedSt.width < beforeW - 100, `Sidebar did not collapse: before=${beforeW}, after=${JSON.stringify(collapsedSt)}`);
      assert(collapsedSt.expanded === 'false' && collapsedSt.stored === 'true', `Sidebar aria/storage mismatch: ${JSON.stringify(collapsedSt)}`);
      await cdp.click('#collapseSidebarBtn');
      await sleep(320);

      // 2. Open BYMA tab and verify negative Var % is rendered in red
      await cdp.click('.nav-tab-btn[data-tab="byma"]');
      await cdp.waitForFunction(() => document.querySelectorAll('#bymaTableBody tr[data-symbol]').length > 0, { timeout: 20000 });
      const negInfo = await cdp.evalInPage(() => {
        const negCell = document.querySelector('#bymaTableBody td.byma-var-neg');
        if (!negCell) return null;
        return { text: negCell.textContent.trim(), color: getComputedStyle(negCell).color };
      });
      if (negInfo) {
        const rgb = negInfo.color.match(/\d+/g)?.map(Number) || [];
        assert(rgb.length >= 3 && rgb[0] > 180 && rgb[0] > rgb[1] * 1.4, `Expected reddish color for negative Var % (${negInfo.text}), got ${negInfo.color}`);
      }

      // 3. Switch to Letras (LECAP) -> verify Vto., TNA, TEA columns and metrics strip
      await cdp.click('#bymaCategoryFilters button[data-cat="lecap"]');
      await sleep(150);
      const lecapTbl = await cdp.evalInPage(() => {
        const headers = [...document.querySelectorAll('#bymaTableHead th')].map((th) => th.textContent.trim());
        const firstRow = document.querySelector('#bymaTableBody tr[data-symbol]');
        const cells = firstRow ? [...firstRow.querySelectorAll('td')].map((td) => td.textContent.trim()) : [];
        return { headers, sym: firstRow?.getAttribute('data-symbol'), cells };
      });
      assert(lecapTbl.headers.includes('Vto.') && lecapTbl.headers.includes('TNA') && lecapTbl.headers.includes('TEA'), `Missing LECAP columns: ${JSON.stringify(lecapTbl.headers)}`);
      assert(lecapTbl.cells.length === 6 && lecapTbl.cells[4].includes('%') && lecapTbl.cells[5].includes('%'), `Invalid LECAP TNA/TEA cells: ${JSON.stringify(lecapTbl)}`);

      // Click first LECAP and verify metrics box + investment simulator
      await cdp.click(`#bymaTableBody tr[data-symbol="${lecapTbl.sym}"]`);
      await sleep(200);
      const simLecap = await cdp.evalInPage(() => ({
        metricsVisible: !document.getElementById('bymaLecapMetricsBox')?.classList.contains('hidden'),
        tna: document.getElementById('lecapTnaVal')?.textContent?.trim(),
        tea: document.getElementById('lecapTeaVal')?.textContent?.trim(),
        vto: document.getElementById('lecapVencimientoVal')?.textContent?.trim(),
        simTotal: document.getElementById('bymaSimTotalCobrar')?.textContent?.trim(),
        simRows: document.querySelectorAll('#bymaSimFlowBody tr').length
      }));
      assert(simLecap.metricsVisible && simLecap.tna.includes('%') && simLecap.tea.includes('%') && simLecap.vto !== '-', `LECAP metrics missing: ${JSON.stringify(simLecap)}`);
      assert(simLecap.simRows === 1 && simLecap.simTotal.includes('$'), `LECAP simulator flow invalid: ${JSON.stringify(simLecap)}`);

      // 4. Switch to nominales mode and recalculate
      await cdp.click('#btnBymaSimModoNominales');
      await sleep(100);
      await cdp.fill('#bymaSimInput', '50000');
      await sleep(150);
      const simNom = await cdp.evalInPage(() => ({
        nominales: document.getElementById('bymaSimNominales')?.textContent?.trim(),
        total: document.getElementById('bymaSimTotalCobrar')?.textContent?.trim()
      }));
      assert(simNom.nominales.includes('50.000') && simNom.total !== simLecap.simTotal, `Simulator nominales mode did not recalculate: ${JSON.stringify(simNom)}`);

      // 5. Select AL30D -> verify timeline & date filter AND verify background refresh does NOT revert AL30D to AL30
      await cdp.click('#bymaCategoryFilters button[data-cat="soberano_usd"]');
      await sleep(150);
      await cdp.click('#bymaTableBody tr[data-symbol="AL30D"]');
      await cdp.waitForFunction(() => document.getElementById('bymaBonoName')?.textContent?.trim() === 'AL30D', { timeout: 15000 });
      await sleep(150);

      const tlFull = await cdp.evalInPage(() => ({
        nodes: document.querySelectorAll('#bymaSimTimelineTrack .timeline-milestone').length,
        total: document.getElementById('bymaSimTotalCobrar')?.textContent?.trim()
      }));
      assert(tlFull.nodes >= 6, `Expected >=6 timeline milestones for AL30D, got ${tlFull.nodes}`);

      // Filter to 1A and verify timeline nodes & total decrease, then reset
      await cdp.click('#bymaSimDatePresets button[data-sim-range="365"]');
      await sleep(150);
      const tl1y = await cdp.evalInPage(() => ({
        nodes: document.querySelectorAll('#bymaSimTimelineTrack .timeline-milestone').length,
        total: document.getElementById('bymaSimTotalCobrar')?.textContent?.trim(),
        resetVisible: !document.getElementById('btnBymaSimResetDates')?.classList.contains('hidden')
      }));
      assert(tl1y.nodes > 0 && tl1y.nodes < tlFull.nodes, `Expected 1A filter to reduce timeline nodes (${tl1y.nodes} vs ${tlFull.nodes})`);
      assert(tl1y.total !== tlFull.total && tl1y.resetVisible, `Expected 1A filter to adjust total and reveal reset button: ${JSON.stringify(tl1y)}`);

      await cdp.click('#btnBymaSimResetDates');
      await sleep(150);
      const tlRestored = await cdp.evalInPage(() => document.querySelectorAll('#bymaSimTimelineTrack .timeline-milestone').length);
      assert(tlRestored === tlFull.nodes, `Resetting dates did not restore timeline nodes (${tlRestored} vs ${tlFull.nodes})`);

      // Trigger visibilitychange + refresh button to ensure AL30D stays selected (regression guard)
      await cdp.evalInPage(() => document.dispatchEvent(new Event('visibilitychange')));
      await sleep(250);
      await cdp.click('#btnRefreshActiveView');
      await sleep(400);
      const stayedSymbol = await cdp.evalInPage(() => document.getElementById('bymaBonoName')?.textContent?.trim());
      assert(stayedSymbol === 'AL30D', `Selected bond reverted after refresh! Expected AL30D, got ${stayedSymbol}`);
      cdp.assertNoGlobalViolations();
    }
  },

  // =========================================================================
  // E6: Tab Comparador & Hipotecarios (5 cases)
  // =========================================================================
  {
    id: 'E6-T1-01',
    tier: 1,
    area: 'E6',
    title: 'Comparador loads and switches across Plazos Fijos, Comisiones, Préstamos, Billeteras',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl);
      await cdp.click('.nav-tab-btn[data-tab="comparador"]');
      await cdp.waitForFunction(() => document.getElementById('loadingComparadorOverlay')?.classList.contains('hidden'), { timeout: 20000 });

      const subtabs = [
        { btn: '#btnShowComisiones', view: 'subviewComisiones', tbody: '#comisionesTableBody' },
        { btn: '#btnShowPrestamos', view: 'subviewPrestamos', tbody: '#prestamosTableBody' },
        { btn: '#btnShowCuentasRemuneradas', view: 'subviewCuentasRemuneradas', tbody: '#cuentasRemuneradasTableBody' },
        { btn: '#btnShowPlazosFijos', view: 'subviewPlazosFijos', tbody: '#plazosFijosTableBody' }
      ];

      for (const st of subtabs) {
        await cdp.click(st.btn);
        await cdp.waitForFunction((tb) => document.querySelectorAll(`${tb} tr`).length > 0, { timeout: 15000, args: [st.tbody] });
        const check = await cdp.evalInPage((vId, tb) => ({
          visible: !document.getElementById(vId)?.classList.contains('hidden'),
          rows: document.querySelectorAll(`${tb} tr`).length
        }), st.view, st.tbody);
        assert(check.visible && check.rows > 0, `Subtab ${st.view} failed to render rows`);
      }
      cdp.assertNoGlobalViolations();
    }
  },
  {
    id: 'E6-T1-02',
    tier: 1,
    area: 'E6',
    title: 'Comparador bank search filters table and clearing restores full list',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl);
      await cdp.click('.nav-tab-btn[data-tab="comparador"]');
      await cdp.waitForFunction(() => document.querySelectorAll('#plazosFijosTableBody tr').length > 0, { timeout: 20000 });

      const totalRows = await cdp.evalInPage(() => document.querySelectorAll('#plazosFijosTableBody tr').length);
      await cdp.fill('#bankSearchInput', 'Nación');
      await cdp.waitForFunction(
        (tot) => {
          const n = document.querySelectorAll('#plazosFijosTableBody tr').length;
          return n >= 1 && n < tot;
        },
        { timeout: 5000, args: [totalRows], message: 'Debounced #bankSearchInput did not filter Plazos Fijos' }
      );
      const filteredRows = await cdp.evalInPage(() => document.querySelectorAll('#plazosFijosTableBody tr').length);
      assert(filteredRows >= 1 && filteredRows <= totalRows, `Expected filtered rows between 1 and ${totalRows}, got ${filteredRows}`);

      await cdp.fill('#bankSearchInput', '');
      await cdp.waitForFunction(
        (tot) => document.querySelectorAll('#plazosFijosTableBody tr').length === tot,
        { timeout: 5000, args: [totalRows], message: 'Clearing #bankSearchInput did not restore Plazos Fijos rows' }
      );
      const restoredRows = await cdp.evalInPage(() => document.querySelectorAll('#plazosFijosTableBody tr').length);
      assert(restoredRows === totalRows, `Expected restored ${totalRows} rows, got ${restoredRows}`);
      cdp.assertNoGlobalViolations();
    }
  },
  {
    id: 'E6-T1-03',
    tier: 1,
    area: 'E6',
    title: 'Hipotecarios renders live BCRA bank rows, dynamic KPIs & #hipoValorUvaLabel matching API',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl);
      await cdp.click('.nav-tab-btn[data-tab="hipotecarios"]');
      await cdp.waitForFunction(
        () =>
          document.getElementById('loadingComparadorOverlay')?.classList.contains('hidden') &&
          document.querySelectorAll('#hipotecariosTableBody tr').length >= 10,
        { timeout: 20000 }
      );

      const apiData = await cdp.getApiResponseJson('/api/transparencia/hipotecarios');
      const st = await cdp.evalInPage(() => ({
        rows: document.querySelectorAll('#hipotecariosTableBody tr').length,
        uvaLabel: document.getElementById('hipoValorUvaLabel')?.textContent?.trim(),
        kpiMinTasa: document.getElementById('hipoKpiMinTasa')?.textContent?.trim() || '',
        kpiEntidades: document.getElementById('hipoKpiEntidades')?.textContent?.trim() || '',
        sourceBadge: document.getElementById('hipoSourceBadge')?.textContent?.trim() || ''
      }));

      const apiRows = Array.isArray(apiData?.body?.results) ? apiData.body.results.length : 0;
      assert(st.rows >= 10 && st.rows === apiRows, `Expected >=10 hipotecarios rows matching API (${apiRows}), got ${st.rows}`);
      assert(st.kpiMinTasa.includes('UVA +'), `Expected dynamic #hipoKpiMinTasa, got ${st.kpiMinTasa}`);
      assert(st.kpiEntidades.includes(String(st.rows)), `Expected #hipoKpiEntidades to include ${st.rows}, got ${st.kpiEntidades}`);
      assert(st.sourceBadge.length > 0, 'Expected #hipoSourceBadge to show data source');
      const apiUva = apiData?.body?.valorUvaReferencia;
      assert(typeof apiUva === 'number' && apiUva > 0, `Expected /api/transparencia/hipotecarios valorUvaReferencia > 0, got ${JSON.stringify(apiData)}`);
      const uiUva = parseEsArNumber(st.uvaLabel);
      assert(Math.abs(uiUva - apiUva) < 0.05, `#hipoValorUvaLabel (${uiUva}) does not match API valorUvaReferencia (${apiUva})`);
      cdp.assertNoGlobalViolations();
    }
  },
  {
    id: 'E6-T1-04',
    tier: 1,
    area: 'E6',
    title: 'Hipotecarios simulator recalculates loan, UVAs, down payment & monthly installment',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl);
      await cdp.click('.nav-tab-btn[data-tab="hipotecarios"]');
      await cdp.waitForFunction(() => document.querySelectorAll('#hipotecariosTableBody tr').length > 0, { timeout: 20000 });

      const before = await cdp.evalInPage(() => ({
        loan: document.getElementById('simMontoPrestamo')?.textContent?.trim(),
        cuota: document.getElementById('simCuotaInicial')?.textContent?.trim()
      }));

      await cdp.fill('#hipoValorPropiedad', '120000');
      await cdp.selectValue('#hipoLtvSelect', '80');
      await cdp.selectValue('#hipoPlazoSelect', '30');
      await cdp.selectValue('#hipoCondicionSelect', 'cliente');
      await sleep(200);
      const asClient = await cdp.evalInPage(() => ({
        loan: document.getElementById('simMontoPrestamo')?.textContent?.trim(),
        cuota: document.getElementById('simCuotaInicial')?.textContent?.trim()
      }));

      await cdp.selectValue('#hipoCondicionSelect', 'no_cliente');
      await sleep(150);
      const asNoClient = await cdp.evalInPage(() => ({
        cuota: document.getElementById('simCuotaInicial')?.textContent?.trim(),
        ingreso: document.getElementById('simIngresoRequerido')?.textContent?.trim(),
        firstBankCuota: document.querySelector('#hipotecariosTableBody .hipo-cuota-sim')?.textContent?.trim()
      }));

      assert(parseEsArNumber(asClient.loan) > parseEsArNumber(before.loan), 'Loan amount should increase for $120k @ 80% LTV');
      assert(parseEsArNumber(asNoClient.cuota) > parseEsArNumber(asClient.cuota), 'no_cliente installment should exceed cliente installment');
      assert(parseEsArNumber(asNoClient.ingreso) > 0, 'Required income should be > 0');
      assert(parseEsArNumber(asNoClient.firstBankCuota) > 0, 'Table bank simulated cuota should be > 0');
      cdp.assertNoGlobalViolations();
    }
  },
  {
    id: 'E6-T1-05',
    tier: 1,
    area: 'E6',
    title: 'Hipotecarios quick filters and Requisitos modal open/close',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl);
      await cdp.click('.nav-tab-btn[data-tab="hipotecarios"]');
      await cdp.waitForFunction(() => document.querySelectorAll('#hipotecariosTableBody tr').length > 0, { timeout: 20000 });

      await cdp.click('#btnHipoFiltro30Anos');
      await sleep(100);
      const rows30 = await cdp.evalInPage(() =>
        [...document.querySelectorAll('#hipotecariosTableBody tr')].map((tr) => tr.children[4]?.textContent?.trim())
      );
      assert(rows30.length > 0 && rows30.every((t) => parseInt(t, 10) >= 30), `Expected only >=30y rows: ${rows30}`);

      await cdp.click('#btnHipoFiltro80Ltv');
      await sleep(100);
      const rows80 = await cdp.evalInPage(() =>
        [...document.querySelectorAll('#hipotecariosTableBody tr')].map((tr) => tr.children[5]?.textContent?.trim())
      );
      assert(rows80.length > 0 && rows80.every((t) => parseInt(t, 10) >= 80), `Expected only >=80% LTV rows: ${rows80}`);

      await cdp.click('#btnHipoFiltroTasaBaja');
      await sleep(100);
      const rowsTasaBaja = await cdp.evalInPage(() => document.querySelectorAll('#hipotecariosTableBody tr').length);
      assert(rowsTasaBaja > 0, 'Expected >=1 row for Tasa <= 8% filter');

      await cdp.click('#btnHipoFiltroTodos');
      await sleep(100);
      await cdp.selectValue('#hipoDestinoSelect', 'construccion');
      await sleep(100);
      const rowsConst = await cdp.evalInPage(() => document.querySelectorAll('#hipotecariosTableBody tr').length);
      assert(rowsConst > 0, 'Expected >=1 row for destino=construccion');
      await cdp.selectValue('#hipoDestinoSelect', 'todos');
      await sleep(100);
      await cdp.click('#hipotecariosTableBody .btn-ver-requisitos');
      await sleep(150);

      const modal = await cdp.evalInPage(() => {
        const m = document.getElementById('hipoRequisitosModal');
        return {
          hidden: m?.classList.contains('hidden'),
          role: m?.getAttribute('role'),
          ariaModal: m?.getAttribute('aria-modal'),
          bank: document.getElementById('modalHipoBancoNombre')?.textContent?.trim()
        };
      });
      assert(modal.hidden === false, 'Modal should be visible');
      assert(modal.role === 'dialog' && modal.ariaModal === 'true', `Expected role="dialog" aria-modal="true", got ${JSON.stringify(modal)}`);
      assert(modal.bank && modal.bank.length > 0, 'Modal bank name empty');

      await cdp.click('#btnCloseHipoModal');
      await sleep(100);
      const hiddenAfter = await cdp.evalInPage(() => document.getElementById('hipoRequisitosModal')?.classList.contains('hidden'));
      assert(hiddenAfter === true, 'Modal should hide after clicking #btnCloseHipoModal');
      cdp.assertNoGlobalViolations();
    }
  },
  {
    id: 'E6-T1-06',
    tier: 1,
    area: 'E6',
    title: 'Plazos Fijos 360° renders 4 KPIs, historical Chart.js (Tasas <-> Tasa Real), simulator & UVA Precancelable',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl);
      await cdp.click('.nav-tab-btn[data-tab="comparador"]');
      await cdp.waitForFunction(
        () =>
          document.getElementById('loadingComparadorOverlay')?.classList.contains('hidden') &&
          document.querySelectorAll('#plazosFijosTableBody tr').length >= 10 &&
          Boolean(Chart.getChart('plazosFijosHistChart')?.data?.datasets?.length),
        { timeout: 25000, message: 'Plazos Fijos 360° chart or table did not load' }
      );

      const stTasas = await cdp.evalInPage(() => {
        const ch = Chart.getChart('plazosFijosHistChart');
        return {
          kpiProm: document.getElementById('pfKpiPromedio30d')?.textContent?.trim() || '',
          kpiMejor: document.getElementById('pfKpiMejorBanco')?.textContent?.trim() || '',
          kpiBadlar: document.getElementById('pfKpiBadlarTamar')?.textContent?.trim() || '',
          kpiReal: document.getElementById('pfKpiTasaReal')?.textContent?.trim() || '',
          datasets: ch?.data?.datasets?.length || 0,
          points: ch?.data?.labels?.length || 0,
          firstGain: document.querySelector('#plazosFijosTableBody tr .hipo-cuota-sim')?.textContent?.trim() || ''
        };
      });
      assert(stTasas.kpiProm.includes('%'), `Invalid #pfKpiPromedio30d: ${stTasas.kpiProm}`);
      assert(stTasas.kpiMejor.includes('%'), `Invalid #pfKpiMejorBanco: ${stTasas.kpiMejor}`);
      assert(stTasas.kpiBadlar.includes('%'), `Invalid #pfKpiBadlarTamar: ${stTasas.kpiBadlar}`);
      assert(stTasas.kpiReal.includes('%') || stTasas.kpiReal.includes('p.p.'), `Invalid #pfKpiTasaReal: ${stTasas.kpiReal}`);
      assert(stTasas.datasets >= 1 && stTasas.points >= 20, `Expected historical PF chart datasets/points, got ${JSON.stringify(stTasas)}`);

      await cdp.click('#btnPfModeReal');
      await sleep(150);
      const stReal = await cdp.evalInPage(() => {
        const ch = Chart.getChart('plazosFijosHistChart');
        return {
          labels: (ch?.data?.datasets || []).map((d) => d.label),
          points: ch?.data?.labels?.length || 0
        };
      });
      assert(stReal.points > 0 && stReal.labels.some((l) => /IPC|Inflaci|Real/i.test(l)), `Expected TEM vs IPC real datasets, got ${JSON.stringify(stReal)}`);
      await cdp.click('#btnPfModeTasas');
      await sleep(100);

      await cdp.fill('#pfSimCapital', '2000000');
      await sleep(220);
      const updatedGain = await cdp.evalInPage(() => document.querySelector('#plazosFijosTableBody tr .hipo-cuota-sim')?.textContent?.trim() || '');
      assert(updatedGain && updatedGain !== stTasas.firstGain, `PF simulator did not recalculate gain (before=${stTasas.firstGain}, after=${updatedGain})`);

      await cdp.click('#btnPfTablaUva');
      await sleep(150);
      const uvaSt = await cdp.evalInPage(() => ({
        visible: !document.getElementById('pfUvaTableWrapper')?.classList.contains('hidden'),
        rows: document.querySelectorAll('#plazosFijosUvaTableBody tr').length
      }));
      assert(uvaSt.visible && uvaSt.rows >= 1, `UVA Precancelable table failed to show rows: ${JSON.stringify(uvaSt)}`);
      await cdp.click('#btnPfTablaTradicional');
      cdp.assertNoGlobalViolations();
    }
  },

  // =========================================================================
  // E7: Tab Consultas (Deudores & Cheques) (5 cases)
  // =========================================================================
  {
    id: 'E7-T1-01',
    tier: 1,
    area: 'E7',
    title: 'Consultas Demo Deudor populates CUIT, banner, 3 entities, 24m chart & stat pills',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl);
      await cdp.click('.nav-tab-btn[data-tab="consultas"]');
      await sleep(150);
      await cdp.click('#btnEjemploDemoCuit');
      await sleep(300);

      const st = await cdp.evalInPage(() => ({
        cuitVal: document.getElementById('cuitInput')?.value,
        bannerVisible: !document.getElementById('deudorDemoBanner')?.classList.contains('hidden'),
        resultVisible: !document.getElementById('deudoresResultContainer')?.classList.contains('hidden'),
        nombre: document.getElementById('deudorNombre')?.textContent?.trim(),
        rows: document.querySelectorAll('#deudasTableBody tr').length,
        pillMax: document.getElementById('pillMaxDeuda')?.textContent?.trim(),
        pillMin: document.getElementById('pillMinDeuda')?.textContent?.trim(),
        pillAvg: document.getElementById('pillAvgDeuda')?.textContent?.trim(),
        chartPts: Chart.getChart('deudorHistoryChart')?.data?.datasets?.[0]?.data?.length || 0
      }));

      assert(st.cuitVal === '20301234567', `Expected demo CUIT 20301234567, got ${st.cuitVal}`);
      assert(st.bannerVisible && st.resultVisible, 'Expected demo banner & results visible');
      assert(st.nombre.includes('GARCÍA RODRÍGUEZ'), `Unexpected #deudorNombre: ${st.nombre}`);
      assert(st.rows === 3, `Expected 3 entities, got ${st.rows}`);
      assert(st.chartPts > 0, 'Expected #deudorHistoryChart data points');
      assert(st.pillMax !== '-' && st.pillMin !== '-' && st.pillAvg !== '-', 'Expected stat pills populated');
      cdp.assertNoGlobalViolations();
    }
  },
  {
    id: 'E7-T1-02',
    tier: 1,
    area: 'E7',
    title: 'Consultas period switch (202512), monthly table toggle, expand subrow & non-danger info toast',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl);
      await cdp.click('.nav-tab-btn[data-tab="consultas"]');
      await sleep(150);
      await cdp.click('#btnEjemploDemoCuit');
      await sleep(250);

      await cdp.selectValue('#deudorPeriodoSelect', '202512');
      await sleep(150);

      const toastCheck = await cdp.evalInPage(() => {
        const toast = document.getElementById('toast');
        const icon = document.getElementById('toastIcon');
        const dangerColor = getComputedStyle(document.body).getPropertyValue('--danger').trim();
        return {
          hidden: toast?.classList.contains('hidden'),
          borderLeftColor: toast?.style?.borderLeftColor || '',
          iconClass: icon?.className || '',
          dangerColor,
          firstEntityPeriodo: document.querySelector('#deudasTableBody tr td:nth-child(3)')?.textContent?.trim() || ''
        };
      });
      assert(!toastCheck.hidden, 'Expected toast visible after changing #deudorPeriodoSelect');
      assert(!toastCheck.iconClass.includes('fa-circle-exclamation'), `Info toast used error icon: ${toastCheck.iconClass}`);
      assert(!toastCheck.borderLeftColor.includes('danger'), `Info toast used danger border: ${toastCheck.borderLeftColor}`);

      await cdp.click('#btnToggleHistoricoTable');
      await sleep(150);
      await cdp.click('.btn-expand-periodo[data-expand-periodo="202512"]');
      await sleep(150);

      const subrow = await cdp.evalInPage(() => {
        const row = document.getElementById('subrow-202512');
        return {
          exists: !!row,
          visible: row ? !row.classList.contains('hidden') : false,
          textLen: row?.textContent?.trim().length || 0
        };
      });
      assert(subrow.exists && subrow.visible && subrow.textLen > 20, 'Expected #subrow-202512 expanded with bank details');
      cdp.assertNoGlobalViolations();
    }
  },
  {
    id: 'E7-T1-03',
    tier: 1,
    area: 'E7',
    title: 'Consultas PNG capture button triggers PNG download and re-enables cleanly',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl);
      await cdp.click('.nav-tab-btn[data-tab="consultas"]');
      await sleep(150);
      await cdp.click('#btnEjemploDemoCuit');
      await sleep(300);

      await cdp.clearRecordedDownloads();
      await cdp.click('#btnCapturarPantallaDeudor');
      await cdp.waitForFunction(
        () => !document.getElementById('btnCapturarPantallaDeudor')?.disabled && (window.__e2eDownloads || []).length > 0,
        { timeout: 10000, message: 'PNG capture did not finish or trigger download' }
      );

      const downloads = await cdp.getRecordedDownloads();
      assert(/^situacion_crediticia_(20301234567|reporte)?_\d+\.png$/i.test(downloads[0].filename), `Unexpected PNG name: ${downloads[0].filename}`);
      assert(downloads[0].size > 0, 'Captured PNG is empty');
      cdp.assertNoGlobalViolations();
    }
  },
  {
    id: 'E7-T1-04',
    tier: 1,
    area: 'E7',
    title: 'Consultas live CUIT 20300000003 query renders valid result or controlled maintenance UI',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl);
      await cdp.click('.nav-tab-btn[data-tab="consultas"]');
      await sleep(150);

      await cdp.fill('#cuitInput', '20300000003');
      await cdp.click('#btnConsultarDeudor');

      await cdp.waitForFunction(
        () =>
          document.getElementById('loadingDeudores')?.classList.contains('hidden') &&
          (!document.getElementById('deudoresResultContainer')?.classList.contains('hidden') ||
           !document.getElementById('deudoresErrorContainer')?.classList.contains('hidden')),
        { timeout: 22000, message: 'Deudor query neither rendered result nor error card' }
      );

      const st = await cdp.evalInPage(() => ({
        hasResult: !document.getElementById('deudoresResultContainer')?.classList.contains('hidden'),
        hasError: !document.getElementById('deudoresErrorContainer')?.classList.contains('hidden'),
        statusText: document.getElementById('deudorBadgeStatus')?.textContent?.trim() || '',
        errTitle: document.getElementById('deudorErrorTitle')?.textContent?.trim() || ''
      }));
      assert(st.hasResult || st.hasError, 'Neither result nor error container visible');
      if (st.hasResult) {
        assert(st.statusText.length > 0, 'Expected non-empty #deudorBadgeStatus');
      } else {
        assert(st.errTitle.length > 0, 'Expected non-empty #deudorErrorTitle');
      }
      // Allow upstream BCRA 429/502/503 if handled cleanly into #deudoresErrorContainer, but zero pageErrors
      cdp.assertNoGlobalViolations({
        allowHttp5xx: (r) => st.hasError && r.url.includes('/api/bcra-deudores/'),
        allowHttp4xx: (r) => st.hasError && r.status === 429 && r.url.includes('/api/bcra-deudores/'),
        allowConsoleErrors: (e) => st.hasError && /deudor|Deudas|bcra-deudores|429|5\d\d|Failed to load resource/i.test(e.text)
      });
    }
  },
  {
    id: 'E7-T1-05',
    tier: 1,
    area: 'E7',
    title: 'Consultas Validador de Cheques (011 / 12345678) renders ticket or controlled retry card',
    async run(cdp, ctx) {
      await cdp.clearBrowserState(ctx.baseUrl);
      await cdp.click('.nav-tab-btn[data-tab="consultas"]');
      await sleep(150);
      await cdp.click('#btnShowValidadorCheques');
      await sleep(150);

      await cdp.selectValue('#chequeBancoSelect', '011');
      await cdp.fill('#chequeNumeroInput', '12345678');
      await cdp.click('#btnConsultarCheque');

      await cdp.waitForFunction(
        () =>
          document.getElementById('loadingCheques')?.classList.contains('hidden') &&
          (!document.getElementById('chequesResultContainer')?.classList.contains('hidden') ||
           !document.getElementById('chequesErrorContainer')?.classList.contains('hidden')),
        { timeout: 20000, message: 'Cheques query did not resolve to result or error card' }
      );

      const st = await cdp.evalInPage(() => ({
        subviewVisible: !document.getElementById('subviewValidadorCheques')?.classList.contains('hidden'),
        hasResult: !document.getElementById('chequesResultContainer')?.classList.contains('hidden'),
        hasError: !document.getElementById('chequesErrorContainer')?.classList.contains('hidden'),
        title: document.getElementById('chequeResultTitle')?.textContent?.trim() || ''
      }));
      assert(st.subviewVisible, '#subviewValidadorCheques should be visible');
      assert(st.hasResult || st.hasError, 'Expected cheque result or controlled error container');
      if (st.hasResult) {
        assert(/CHEQUE (SIN DENUNCIAS|CON DENUNCIA)/i.test(st.title), `Unexpected cheque title: ${st.title}`);
      }
      cdp.assertNoGlobalViolations({
        allowHttp5xx: (r) => st.hasError && r.url.includes('/api/bcra-cheques/'),
        allowConsoleErrors: (e) => st.hasError && /cheques|bcra-cheques|5\d\d|429|Failed to load resource/i.test(e.text)
      });
    }
  }
];
