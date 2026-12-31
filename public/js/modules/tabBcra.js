/**
 * tabBcra.js
 * Controlador de la pestaña de Estadísticas Monetarias del BCRA:
 * Catálogo interactivo de variables, favoritos, KPIs dinámicos, series temporales,
 * gráfico reactivo (línea/barra), tabla paginada y exportación a CSV.
 */

import { fetchBcraCatalog, fetchBcraResumen, fetchMethodologyById, fetchBcraHistorical } from './api.js';
import { clientCache, appState } from './state.js';
import { formatValue, formatValueCompact, formatDate, debounce, downloadBlob, escapeHtml, shiftIsoDateDays, getTodayIsoLocal } from './utils.js';
import { maxMinLabelPlugin, lineShadowPlugin, registerChart, unregisterChart, syncPendingChartTheme, downloadChartPNG, LARGE_DATASET_THRESHOLD } from './charts.js';
import { showToast, showDataLoader, updateFreshnessBadge } from './ui.js';

const BCRA_LIST_PAGE_SIZE = 150;

const OVERVIEW_ACCENT_HEX = {
  emerald: '#10b981',
  sky: '#0ea5e9',
  blue: '#3b82f6',
  rose: '#f43f5e',
  amber: '#f59e0b',
  violet: '#8b5cf6',
  indigo: '#6366f1',
  cyan: '#06b6d4',
  teal: '#14b8a6',
  orange: '#f97316',
  purple: '#a855f7',
  pink: '#ec4899'
};

const OVERVIEW_RANGE_LABELS = {
  '30': 'Último mes (1M)',
  '90': 'Últimos 3 meses (3M)',
  '180': 'Últimos 6 meses (6M)',
  '270': 'Últimos 9 meses (9M)',
  ytd: 'Acumulado del año (YtD)',
  '365': 'Último año (1A)',
  all: 'Histórico disponible (Todo)',
  custom: 'Rango personalizado'
};

export function computeOverviewRangeBounds(rangeKey, latestIso = getTodayIsoLocal()) {
  const safeLatest = String(latestIso || getTodayIsoLocal()).slice(0, 10);
  if (!rangeKey || rangeKey === 'all') {
    return { startIso: '', endIso: safeLatest };
  }
  if (rangeKey === 'ytd') {
    return { startIso: `${safeLatest.slice(0, 4)}-01-01`, endIso: safeLatest };
  }
  const days = parseInt(rangeKey, 10);
  if (Number.isFinite(days) && days > 0) {
    return { startIso: shiftIsoDateDays(safeLatest, -days), endIso: safeLatest };
  }
  return { startIso: '', endIso: safeLatest };
}

export function filterOverviewSeries(series, startIso = '', endIso = '') {
  if (!Array.isArray(series) || series.length === 0) return [];
  const safeStart = String(startIso || '').slice(0, 10);
  const safeEnd = String(endIso || '').slice(0, 10);

  let firstIdx = 0;
  if (safeStart) {
    firstIdx = series.findIndex((p) => p[0] >= safeStart);
    if (firstIdx === -1) return [];
  }

  const out = [];
  for (let i = firstIdx; i < series.length; i++) {
    const p = series[i];
    if (safeEnd && p[0] > safeEnd) break;
    out.push(p);
  }

  // En series mensuales (ej. IPC) dentro de rangos cortos (1M), incluir punto previo inmediato para mostrar tendencia
  if (out.length === 1 && firstIdx > 0) {
    out.unshift(series[firstIdx - 1]);
  }
  return out;
}

export function formatOverviewCardValue(val, format) {
  const num = Number(val);
  if (!Number.isFinite(num)) return '-';
  if (format === 'usd_m') {
    return `US$ ${Math.round(num).toLocaleString('es-AR')} M`;
  }
  if (format === 'ars_m') {
    if (Math.abs(num) >= 1_000_000) {
      return `$${(num / 1_000_000).toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} B`;
    }
    return `$${Math.round(num).toLocaleString('es-AR')} M`;
  }
  if (format === 'ars') {
    return `$${formatValue(num)}`;
  }
  if (format === 'pct') {
    return `${num.toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}%`;
  }
  return formatValue(num);
}

function formatSparkShortDate(iso, referenceIso = '') {
  const s = String(iso || '').slice(0, 10);
  if (s.length < 10) return '';
  const dd = s.slice(8, 10);
  const mm = s.slice(5, 7);
  const yy = s.slice(2, 4);
  const refYear = String(referenceIso || '').slice(0, 4);
  return refYear && s.slice(0, 4) !== refYear ? `${dd}/${mm}/${yy}` : `${dd}/${mm}`;
}

export function buildSparklineSvg(points, { id = '0', color = '#0ea5e9', format = '' } = {}) {
  const W = 420;
  const H = 120;
  const padX = 12;
  const padYTop = 28;
  const padYBottom = 28;
  const gradId = `ovGrad_${String(id).replace(/[^a-zA-Z0-9_-]/g, '')}`;

  if (!Array.isArray(points) || points.length < 2) {
    return `<svg class="overview-sparkline-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true">
      <line x1="${padX}" y1="${H / 2}" x2="${W - padX}" y2="${H / 2}" stroke="${color}" stroke-opacity="0.35" stroke-dasharray="4 4" stroke-width="1.5" vector-effect="non-scaling-stroke" />
    </svg>`;
  }

  // Ubicar extremos exactos sobre la serie completa del plazo elegido
  let minIdxFull = 0;
  let maxIdxFull = 0;
  for (let i = 1; i < points.length; i++) {
    const v = points[i][1];
    if (v <= points[minIdxFull][1]) minIdxFull = i;
    if (v >= points[maxIdxFull][1]) maxIdxFull = i;
  }

  // Muestrear suavemente a <= 80 puntos preservando SIEMPRE extremos exactos (MÍN y MÁX) y bordes
  let sampled = points;
  if (points.length > 80) {
    const idxSet = new Set([0, points.length - 1, minIdxFull, maxIdxFull]);
    const step = (points.length - 1) / 77;
    for (let i = 0; i < 78; i++) {
      idxSet.add(Math.min(points.length - 1, Math.round(i * step)));
    }
    sampled = [...idxSet].sort((a, b) => a - b).map((idx) => points[idx]);
  }

  let minSampledIdx = 0;
  let maxSampledIdx = 0;
  for (let i = 1; i < sampled.length; i++) {
    const v = sampled[i][1];
    if (v <= sampled[minSampledIdx][1]) minSampledIdx = i;
    if (v >= sampled[maxSampledIdx][1]) maxSampledIdx = i;
  }

  const minV = sampled[minSampledIdx][1];
  const maxV = sampled[maxSampledIdx][1];
  const span = maxV - minV;
  const usableW = W - padX * 2;
  const usableH = H - padYTop - padYBottom;

  const coords = sampled.map((pt, idx) => {
    const x = padX + (idx / (sampled.length - 1)) * usableW;
    const norm = span > 0 ? (pt[1] - minV) / span : 0.5;
    const y = padYTop + (1 - norm) * usableH;
    return [Number(x.toFixed(1)), Number(y.toFixed(1))];
  });

  const lineD = coords.map((c, idx) => `${idx === 0 ? 'M' : 'L'}${c[0]},${c[1]}`).join(' ');
  const firstC = coords[0];
  const lastC = coords[coords.length - 1];
  const areaBottomY = H - padYBottom + 10;
  const areaD = `${lineD} L${lastC[0]},${areaBottomY} L${firstC[0]},${areaBottomY} Z`;

  let extremaGuidesSvg = '';
  let extremaOverlayHtml = '';
  if (span > 0) {
    const maxC = coords[maxSampledIdx];
    const minC = coords[minSampledIdx];
    const maxPt = sampled[maxSampledIdx];
    const minPt = sampled[minSampledIdx];
    const refIso = sampled[sampled.length - 1][0];

    const maxXPct = (maxC[0] / W) * 100;
    const maxYPct = (maxC[1] / H) * 100;
    const minXPct = (minC[0] / W) * 100;
    const minYPct = (minC[1] / H) * 100;

    const maxAlignClass = maxXPct <= 22 ? 'align-left' : (maxXPct >= 78 ? 'align-right' : '');
    const minAlignClass = minXPct <= 22 ? 'align-left' : (minXPct >= 78 ? 'align-right' : '');
    const maxBadgeStyle = maxAlignClass ? '' : `left:${maxXPct.toFixed(1)}%;transform:translateX(-50%);`;
    const minBadgeStyle = minAlignClass ? '' : `left:${minXPct.toFixed(1)}%;transform:translateX(-50%);`;

    const maxValText = escapeHtml(formatOverviewCardValue(maxPt[1], format));
    const minValText = escapeHtml(formatOverviewCardValue(minPt[1], format));
    const maxShortDate = escapeHtml(formatSparkShortDate(maxPt[0], refIso));
    const minShortDate = escapeHtml(formatSparkShortDate(minPt[0], refIso));

    extremaGuidesSvg = `
      <line class="sparkline-guide-max" x1="${maxC[0]}" y1="${padYTop - 6}" x2="${maxC[0]}" y2="${maxC[1]}" stroke-dasharray="2 2" stroke-width="1" vector-effect="non-scaling-stroke" />
      <line class="sparkline-guide-min" x1="${minC[0]}" y1="${minC[1]}" x2="${minC[0]}" y2="${H - padYBottom + 6}" stroke-dasharray="2 2" stroke-width="1" vector-effect="non-scaling-stroke" />
    `;

    extremaOverlayHtml = `<div class="spark-extrema-layer" aria-hidden="true">
      <span class="spark-extrema-dot spark-dot-max" style="left:${maxXPct.toFixed(2)}%;top:${maxYPct.toFixed(2)}%;"></span>
      <span class="spark-extrema-dot spark-dot-min" style="left:${minXPct.toFixed(2)}%;top:${minYPct.toFixed(2)}%;"></span>
      <span class="spark-extrema-badge spark-badge-max ${maxAlignClass}" style="${maxBadgeStyle}">MÁX ${maxValText}<span class="spark-extrema-date"> · ${maxShortDate}</span></span>
      <span class="spark-extrema-badge spark-badge-min ${minAlignClass}" style="${minBadgeStyle}">MÍN ${minValText}<span class="spark-extrema-date"> · ${minShortDate}</span></span>
    </div>`;
  }

  return `<svg class="overview-sparkline-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true">
    <defs>
      <linearGradient id="${gradId}" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="${color}" stop-opacity="0.32" />
        <stop offset="100%" stop-color="${color}" stop-opacity="0.01" />
      </linearGradient>
    </defs>
    <line x1="${padX}" y1="${firstC[1]}" x2="${W - padX}" y2="${firstC[1]}" stroke="${color}" stroke-opacity="0.22" stroke-dasharray="3 3" stroke-width="1" vector-effect="non-scaling-stroke" />
    ${extremaGuidesSvg}
    <path d="${areaD}" fill="url(#${gradId})" />
    <path class="sparkline-path" d="${lineD}" stroke="${color}" vector-effect="non-scaling-stroke" />
    <circle class="sparkline-dot-halo" cx="${lastC[0]}" cy="${lastC[1]}" r="6.5" fill="${color}" />
    <circle cx="${lastC[0]}" cy="${lastC[1]}" r="3.2" fill="${color}" />
  </svg>${extremaOverlayHtml}`;
}

function normalizeSearchText(str) {
  return String(str || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

export const tabBcra = {
  initialized: false,
  _historicalReqSeq: 0,
  _methodologyReqSeq: 0,
  _historicalAbortController: null,
  _methodologyAbortController: null,
  _variableById: new Map(),
  _overviewFilteredMap: new Map(),
  _overviewCardNodes: new Map(),
  _overviewCardKeys: new Map(),
  _lastOverviewMountSig: '',
  _lastMountedIdsSig: '',
  _sparkRectCache: new WeakMap(),
  _hoverRafId: null,
  _pendingHoverData: null,
  _currentMethodology: null,

  // Cache de referencias al DOM del módulo BCRA
  dom: {},

  init() {
    if (this.initialized) return;
    this.cacheDomElements();
    this.setupEventListeners();
    this.fetchCatalog();
    this.fetchOverview();
    this.initialized = true;
  },

  cacheDomElements() {
    this.dom = {
      sidebar: document.getElementById('sidebar'),
      toggleSidebarBtn: document.getElementById('toggleSidebarBtn'),
      variableSearch: document.getElementById('variableSearch'),
      clearBcraSearchBtn: document.getElementById('clearBcraSearchBtn'),
      bcraCategoryFilter: document.getElementById('bcraCategoryFilter'),
      variablesList: document.getElementById('variablesList'),
      bcraVariablesMoreWrap: document.getElementById('bcraVariablesMoreWrap'),
      bcraCatalogCountInfo: document.getElementById('bcraCatalogCountInfo'),
      btnBcraShowMore: document.getElementById('btnBcraShowMore'),
      loadingVariables: document.getElementById('loadingVariables'),
      errorVariables: document.getElementById('errorVariables'),
      retryVariablesBtn: document.getElementById('retryVariablesBtn'),
      selectedVariableNameTitle: document.getElementById('selectedVariableNameTitle'),
      welcomeScreen: document.getElementById('welcomeScreen'),
      dashboardContent: document.getElementById('dashboardContent'),
      startBtn: document.getElementById('startBtn'),
      latestValue: document.getElementById('latestValue'),
      latestDate: document.getElementById('latestDate'),
      changeValue: document.getElementById('changeValue'),
      changePercent: document.getElementById('changePercent'),
      kpiChangeIconWrapper: document.getElementById('kpiChangeIconWrapper'),
      kpiChangeIcon: document.getElementById('kpiChangeIcon'),
      maxValue: document.getElementById('maxValue'),
      maxDate: document.getElementById('maxDate'),
      minValue: document.getElementById('minValue'),
      minDate: document.getElementById('minDate'),
      quickRanges: document.getElementById('quickRanges'),
      startDate: document.getElementById('startDate'),
      endDate: document.getElementById('endDate'),
      applyDatesBtn: document.getElementById('applyDatesBtn'),
      exportCsvBtn: document.getElementById('exportCsvBtn'),
      btnTabChart: document.getElementById('btnTabChart'),
      btnTabTable: document.getElementById('btnTabTable'),
      chartTypeSelector: document.getElementById('chartTypeSelector'),
      tableBody: document.getElementById('tableBody'),
      paginationInfo: document.getElementById('paginationInfo'),
      prevPageBtn: document.getElementById('prevPageBtn'),
      nextPageBtn: document.getElementById('nextPageBtn'),
      variableDescriptionBody: document.getElementById('variableDescriptionBody'),
      btnDownloadBcraChart: document.getElementById('btnDownloadBcraChart'),
      kpiPeriodPills: document.getElementById('kpiPeriodPills'),
      overviewQuickRanges: document.getElementById('overviewQuickRanges'),
      overviewStartDate: document.getElementById('overviewStartDate'),
      overviewEndDate: document.getElementById('overviewEndDate'),
      btnApplyOverviewDates: document.getElementById('btnApplyOverviewDates'),
      overviewGroupPills: document.getElementById('overviewGroupPills'),
      bcraOverviewRangeBadge: document.getElementById('bcraOverviewRangeBadge'),
      bcraOverviewSubtitle: document.getElementById('bcraOverviewSubtitle'),
      bcraOverviewGrid: document.getElementById('bcraOverviewGrid'),
      btnBackToBcraOverview: document.getElementById('btnBackToBcraOverview')
    };
  },

  setupEventListeners() {
    if (!this.dom.variablesList) return;

    // Buscador con debounce de 150ms
    this.dom.variableSearch.addEventListener('input', debounce((e) => this.handleVariableSearch(e), 150));

    // Delegación de eventos para la lista de variables (evita crear miles de listeners anónimos)
    this.dom.variablesList.addEventListener('click', (e) => {
      const star = e.target.closest('.fav-icon');
      if (star) {
        e.stopPropagation();
        const li = star.closest('li[data-id]');
        if (li) {
          const id = li.getAttribute('data-id');
          this.toggleFavorite(id);
        }
        return;
      }
      const li = e.target.closest('li[data-id]');
      if (li) {
        const id = li.getAttribute('data-id');
        const v = this._variableById.get(id) || appState.bcra.variables.find(item => String(item.idVariable || item.id || item.codigo) === id);
        if (v) this.handleVariableSelect(v);
      }
    });

    if (this.dom.retryVariablesBtn) {
      this.dom.retryVariablesBtn.addEventListener('click', () => this.fetchCatalog());
    }

    if (this.dom.startBtn) {
      this.dom.startBtn.addEventListener('click', () => {
        if (window.innerWidth <= 992 && this.dom.sidebar && this.dom.toggleSidebarBtn) {
          this.dom.sidebar.classList.add('active');
          this.dom.toggleSidebarBtn.setAttribute('aria-expanded', 'true');
        }
      });
    }

    if (this.dom.quickRanges) {
      this.dom.quickRanges.addEventListener('click', (e) => this.handleQuickRangeClick(e));
    }

    if (this.dom.applyDatesBtn) {
      this.dom.applyDatesBtn.addEventListener('click', () => this.applyManualDatesFilter());
    }

    if (this.dom.exportCsvBtn) {
      this.dom.exportCsvBtn.addEventListener('click', () => this.exportToCsv());
    }

    if (this.dom.chartTypeSelector) {
      this.dom.chartTypeSelector.addEventListener('click', (e) => this.handleChartTypeClick(e));
    }

    if (this.dom.btnTabChart) {
      this.dom.btnTabChart.addEventListener('click', () => this.switchSubTab('tabChart'));
    }

    if (this.dom.btnTabTable) {
      this.dom.btnTabTable.addEventListener('click', () => this.switchSubTab('tabTable'));
    }

    if (this.dom.prevPageBtn) {
      this.dom.prevPageBtn.addEventListener('click', () => this.changeTablePage(-1));
    }

    if (this.dom.nextPageBtn) {
      this.dom.nextPageBtn.addEventListener('click', () => this.changeTablePage(1));
    }

    if (this.dom.btnDownloadBcraChart) {
      this.dom.btnDownloadBcraChart.addEventListener('click', () => {
        const vId = appState.bcra.selectedVariable 
          ? (appState.bcra.selectedVariable.idVariable || appState.bcra.selectedVariable.id)
          : 'variable';
        downloadChartPNG(appState.bcra.chart, `bcra_${vId}.png`);
      });
    }

    if (this.dom.kpiPeriodPills) {
      this.dom.kpiPeriodPills.addEventListener('click', (e) => {
        const btn = e.target.closest('.pill-btn');
        if (!btn) return;
        document.querySelectorAll('#kpiPeriodPills .pill-btn').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        appState.bcra.kpiPeriodDays = parseInt(btn.getAttribute('data-days'), 10);
        this.calculateVariationKPI();
      });
    }

    if (this.dom.clearBcraSearchBtn) {
      this.dom.clearBcraSearchBtn.addEventListener('click', () => {
        if (this.dom.variableSearch) {
          this.dom.variableSearch.value = '';
          this.dom.variableSearch.focus();
        }
        this.dom.clearBcraSearchBtn.classList.add('hidden');
        this.applyCatalogFilters(true);
      });
    }

    if (this.dom.bcraCategoryFilter) {
      this.dom.bcraCategoryFilter.addEventListener('change', (e) => {
        appState.bcra.selectedCategory = e?.target?.value || '';
        this.applyCatalogFilters(true);
      });
    }

    if (this.dom.btnBcraShowMore) {
      this.dom.btnBcraShowMore.addEventListener('click', () => {
        appState.bcra.listDisplayLimit = (appState.bcra.listDisplayLimit || BCRA_LIST_PAGE_SIZE) + BCRA_LIST_PAGE_SIZE;
        this.renderVariablesList();
      });
    }

    // Controles del Resumen Monetario Inicial (1M, 3M, 6M, 9M, YtD, 1A, Todo + fechas manuales + grupos)
    if (this.dom.overviewQuickRanges) {
      this.dom.overviewQuickRanges.addEventListener('click', (e) => {
        const btn = e.target.closest('button[data-overview-range]');
        if (!btn) return;
        const rangeKey = btn.getAttribute('data-overview-range') || '90';
        this.applyOverviewRange(rangeKey);
      });
    }

    if (this.dom.btnApplyOverviewDates) {
      this.dom.btnApplyOverviewDates.addEventListener('click', () => this.applyOverviewCustomDates());
    }

    const onOverviewDateEnter = (e) => {
      if (e.key === 'Enter') this.applyOverviewCustomDates();
    };
    if (this.dom.overviewStartDate) this.dom.overviewStartDate.addEventListener('keydown', onOverviewDateEnter);
    if (this.dom.overviewEndDate) this.dom.overviewEndDate.addEventListener('keydown', onOverviewDateEnter);

    if (this.dom.overviewGroupPills) {
      this.dom.overviewGroupPills.addEventListener('click', (e) => {
        const btn = e.target.closest('button[data-overview-group]');
        if (!btn) return;
        this.dom.overviewGroupPills.querySelectorAll('button[data-overview-group]').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        appState.bcra.overviewGroup = btn.getAttribute('data-overview-group') || 'all';
        this.renderOverviewCards();
      });
    }

    if (this.dom.bcraOverviewGrid) {
      this.dom.bcraOverviewGrid.addEventListener('click', (e) => {
        const card = e.target.closest('.overview-card[data-id]');
        if (!card) return;
        const id = card.getAttribute('data-id');
        if (!id) return;
        const v = this._variableById.get(id)
          || appState.bcra.variables.find(item => String(item.idVariable || item.id || item.codigo) === id)
          || appState.bcra.overviewItems.find(item => String(item.idVariable) === id);
        if (v) this.handleVariableSelect(v);
      });

      // Tooltip ligero interactivo al pasar el mouse sobre el mini-gráfico SVG (caché rect + throttle rAF)
      const updateHoverTooltip = (wrap, clientX) => {
        if (!wrap || !this._overviewFilteredMap) return;
        const varId = wrap.getAttribute('data-var-id');
        const entry = this._overviewFilteredMap.get(varId);
        const hoverEl = wrap.querySelector('.overview-spark-hover');
        if (!entry || !entry.points || entry.points.length === 0 || !hoverEl) return;
        let rect = this._sparkRectCache.get(wrap);
        if (!rect || rect.width <= 0) {
          rect = wrap.getBoundingClientRect();
          if (rect.width > 0) this._sparkRectCache.set(wrap, rect);
        }
        if (!rect || rect.width <= 0) return;
        const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
        const idx = Math.min(entry.points.length - 1, Math.round(ratio * (entry.points.length - 1)));
        const pt = entry.points[idx];
        hoverEl.textContent = `${formatDate(pt[0])}: ${formatOverviewCardValue(pt[1], entry.format)}`;
        hoverEl.classList.add('visible');
        wrap.classList.add('is-hovering');
      };

      this.dom.bcraOverviewGrid.addEventListener('mouseover', (e) => {
        const wrap = e.target.closest('.overview-sparkline-wrap[data-var-id]');
        if (!wrap) return;
        if (e.relatedTarget && wrap.contains(e.relatedTarget)) return;
        const rect = wrap.getBoundingClientRect();
        if (rect.width > 0) this._sparkRectCache.set(wrap, rect);
      });

      this.dom.bcraOverviewGrid.addEventListener('mousemove', (e) => {
        const wrap = e.target.closest('.overview-sparkline-wrap[data-var-id]');
        if (!wrap) return;
        this._pendingHoverData = { wrap, clientX: e.clientX };
        if (this._hoverRafId !== null) return;
        if (typeof requestAnimationFrame === 'function') {
          this._hoverRafId = requestAnimationFrame(() => {
            this._hoverRafId = null;
            const pending = this._pendingHoverData;
            this._pendingHoverData = null;
            if (pending) updateHoverTooltip(pending.wrap, pending.clientX);
          });
        } else {
          const pending = this._pendingHoverData;
          this._pendingHoverData = null;
          if (pending) updateHoverTooltip(pending.wrap, pending.clientX);
        }
      });

      this.dom.bcraOverviewGrid.addEventListener('mouseout', (e) => {
        const wrap = e.target.closest('.overview-sparkline-wrap[data-var-id]');
        if (!wrap) return;
        if (e.relatedTarget && wrap.contains(e.relatedTarget)) return;
        if (this._pendingHoverData && this._pendingHoverData.wrap === wrap) {
          this._pendingHoverData = null;
        }
        const hoverEl = wrap.querySelector('.overview-spark-hover');
        if (hoverEl) hoverEl.classList.remove('visible');
        wrap.classList.remove('is-hovering');
      });

      if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        window.addEventListener('resize', () => {
          this._sparkRectCache = new WeakMap();
        }, { passive: true });
      }
    }

    if (this.dom.btnBackToBcraOverview) {
      this.dom.btnBackToBcraOverview.addEventListener('click', () => this.showOverview());
    }
  },

  _indexCatalog(list) {
    this._variableById = new Map();
    const categories = new Set();
    for (let i = 0; i < list.length; i++) {
      const v = list[i];
      const id = String(v.idVariable || v.id || v.codigo || '');
      const desc = String(v.descripcion || v.name || '');
      const cat = String(v.categoria || '').trim();
      v._searchText = normalizeSearchText(`${id} ${desc} ${cat}`);
      if (id) this._variableById.set(id, v);
      if (cat) categories.add(cat);
    }

    if (this.dom.bcraCategoryFilter && typeof document !== 'undefined' && typeof document.createElement === 'function') {
      const prev = appState.bcra.selectedCategory || this.dom.bcraCategoryFilter.value || '';
      const sortedCats = Array.from(categories).sort((a, b) => a.localeCompare(b, 'es'));
      const frag = document.createDocumentFragment();
      const allOpt = document.createElement('option');
      allOpt.value = '';
      allOpt.textContent = `Todas las categorías (${list.length})`;
      frag.appendChild(allOpt);
      for (let i = 0; i < sortedCats.length; i++) {
        const opt = document.createElement('option');
        opt.value = sortedCats[i];
        opt.textContent = sortedCats[i];
        frag.appendChild(opt);
      }
      this.dom.bcraCategoryFilter.innerHTML = '';
      this.dom.bcraCategoryFilter.appendChild(frag);
      this.dom.bcraCategoryFilter.value = categories.has(prev) ? prev : '';
      appState.bcra.selectedCategory = this.dom.bcraCategoryFilter.value;
    }
  },

  applyCatalogFilters(resetLimit = true) {
    const query = normalizeSearchText(this.dom.variableSearch?.value || '').trim();
    const category = appState.bcra.selectedCategory || '';
    if (resetLimit) {
      appState.bcra.listDisplayLimit = BCRA_LIST_PAGE_SIZE;
    }

    if (!query && !category) {
      appState.bcra.filteredVariables = [...appState.bcra.variables];
    } else {
      const filtered = [];
      const vars = appState.bcra.variables;
      for (let i = 0; i < vars.length; i++) {
        const v = vars[i];
        if (category && String(v.categoria || '').trim() !== category) continue;
        if (query) {
          const hay = v._searchText || normalizeSearchText(`${v.idVariable || v.id || ''} ${v.descripcion || ''}`);
          if (!hay.includes(query)) continue;
        }
        filtered.push(v);
      }
      appState.bcra.filteredVariables = filtered;
    }
    this.renderVariablesList();
  },

  async fetchCatalog() {
    const cached = clientCache.get('bcra_catalog');
    if (cached && cached.length > 0) {
      appState.bcra.variables = cached;
      this._indexCatalog(cached);
      this.applyCatalogFilters(true);
      return;
    }

    if (this.dom.loadingVariables) this.dom.loadingVariables.classList.remove('hidden');
    if (this.dom.errorVariables) this.dom.errorVariables.classList.add('hidden');
    if (this.dom.variablesList) this.dom.variablesList.innerHTML = '';

    try {
      const list = await fetchBcraCatalog();
      appState.bcra.variables = list;
      this._indexCatalog(list);
      clientCache.set('bcra_catalog', list, 10 * 60 * 1000);
      this.applyCatalogFilters(true);
      updateFreshnessBadge('BCRA • Catálogo actualizado', false);
    } catch (error) {
      console.error('Error cargando variables del BCRA:', error);
      if (this.dom.errorVariables) this.dom.errorVariables.classList.remove('hidden');
      showToast('Error al conectar con la API de estadísticas.', 'danger');
    } finally {
      if (this.dom.loadingVariables) this.dom.loadingVariables.classList.add('hidden');
    }
  },

  async loadVariableMethodology(idVariable) {
    const reqSeq = ++this._methodologyReqSeq;
    const cacheKey = `bcra_methodology_${idVariable}`;
    const cached = clientCache.get(cacheKey);
    if (cached !== null) {
      if (reqSeq !== this._methodologyReqSeq) return;
      this._currentMethodology = cached;
      this.renderMethodology();
      return;
    }

    if (this._methodologyAbortController) {
      try { this._methodologyAbortController.abort(); } catch (_) {}
    }
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    this._methodologyAbortController = controller;

    try {
      const item = await fetchMethodologyById(idVariable, { signal: controller?.signal });
      if (reqSeq !== this._methodologyReqSeq) return;
      if (item) {
        clientCache.set(cacheKey, item, 30 * 60 * 1000);
        this._currentMethodology = item;
        this.renderMethodology();
      }
    } catch (error) {
      if (error?.name === 'AbortError' || reqSeq !== this._methodologyReqSeq) return;
      console.warn(`No se pudo cargar metodología bajo demanda para variable ${idVariable}:`, error.message);
    }
  },

  async fetchHistoricalData(idVariable, reqSeq = ++this._historicalReqSeq) {
    const cacheKey = `bcra_history_${idVariable}`;
    const cachedData = clientCache.get(cacheKey);

    if (cachedData && cachedData.length > 0) {
      if (reqSeq !== this._historicalReqSeq) return;
      appState.bcra.historicalData = cachedData;
      this.dom.welcomeScreen.classList.add('hidden');
      this.dom.dashboardContent.classList.remove('hidden');
      if (appState.bcra.chart) syncPendingChartTheme(appState.bcra.chart);

      this.dom.startDate.value = cachedData[0].date;
      this.dom.endDate.value = cachedData[cachedData.length - 1].date;

      this.resetQuickRangeButtons();
      const allBtn = document.querySelector('#quickRanges [data-days="all"]');
      if (allBtn) allBtn.classList.add('active');

      appState.bcra.filteredData = [...appState.bcra.historicalData];
      this.updateDashboard();
      return;
    }

    if (this._historicalAbortController) {
      try { this._historicalAbortController.abort(); } catch (_) {}
    }
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    this._historicalAbortController = controller;

    showDataLoader(true, 'Consultando datos históricos en la API del BCRA...');
    try {
      const data = await fetchBcraHistorical(idVariable, { signal: controller?.signal });
      if (reqSeq !== this._historicalReqSeq) return;

      appState.bcra.historicalData = data;

      if (appState.bcra.historicalData.length === 0) {
        showToast('No se encontraron registros históricos.', 'warning');
        this.dom.welcomeScreen.classList.remove('hidden');
        this.dom.dashboardContent.classList.add('hidden');
      } else {
        clientCache.set(cacheKey, appState.bcra.historicalData, 5 * 60 * 1000);
        this.dom.welcomeScreen.classList.add('hidden');
        this.dom.dashboardContent.classList.remove('hidden');
        if (appState.bcra.chart) syncPendingChartTheme(appState.bcra.chart);

        this.dom.startDate.value = appState.bcra.historicalData[0].date;
        this.dom.endDate.value = appState.bcra.historicalData[appState.bcra.historicalData.length - 1].date;

        this.resetQuickRangeButtons();
        const allBtn = document.querySelector('#quickRanges [data-days="all"]');
        if (allBtn) allBtn.classList.add('active');

        appState.bcra.filteredData = [...appState.bcra.historicalData];
        this.updateDashboard();
        updateFreshnessBadge('BCRA • Serie actualizada', false);
        showToast('Datos históricos actualizados.', 'success');
      }
    } catch (error) {
      if (error?.name === 'AbortError' || reqSeq !== this._historicalReqSeq) return;
      console.error(error);
      showToast('Error al descargar históricos de la variable.', 'danger');
    } finally {
      if (reqSeq === this._historicalReqSeq) {
        showDataLoader(false);
      }
    }
  },

  renderVariablesList() {
    if (!this.dom.variablesList) return;
    this.dom.variablesList.innerHTML = '';

    if (appState.bcra.filteredVariables.length === 0) {
      this.dom.variablesList.innerHTML = '<li class="no-results">No se encontraron variables.</li>';
      if (this.dom.bcraVariablesMoreWrap) this.dom.bcraVariablesMoreWrap.classList.add('hidden');
      return;
    }

    const favSet = new Set(appState.bcra.favorites || []);
    const favoritesList = [];
    const othersList = [];

    for (let i = 0; i < appState.bcra.filteredVariables.length; i++) {
      const v = appState.bcra.filteredVariables[i];
      const id = String(v.idVariable || v.id || v.codigo);
      if (favSet.has(id)) {
        favoritesList.push(v);
      } else {
        othersList.push(v);
      }
    }

    const selectedId = appState.bcra.selectedVariable
      ? String(appState.bcra.selectedVariable.idVariable || appState.bcra.selectedVariable.id || appState.bcra.selectedVariable.codigo)
      : null;

    const createItem = (v) => {
      const li = document.createElement('li');
      const id = String(v.idVariable || v.id || v.codigo);
      const desc = v.descripcion || v.name || '';
      const isFav = favSet.has(id);

      const selectBtn = document.createElement('button');
      selectBtn.type = 'button';
      selectBtn.className = 'var-item-text';
      selectBtn.textContent = `${id} - ${desc}`;

      const starBtn = document.createElement('button');
      starBtn.type = 'button';
      starBtn.className = isFav ? 'fa-solid fa-star fav-icon active' : 'fa-regular fa-star fav-icon';
      starBtn.setAttribute('aria-label', isFav ? `Quitar ${desc} de favoritos` : `Agregar ${desc} a favoritos`);
      starBtn.setAttribute('aria-pressed', String(isFav));

      li.appendChild(selectBtn);
      li.appendChild(starBtn);
      li.setAttribute('data-id', id);

      if (selectedId && selectedId === id) {
        li.classList.add('active');
      }

      return li;
    };

    const fragment = document.createDocumentFragment();
    if (favoritesList.length > 0) {
      const favHeader = document.createElement('li');
      favHeader.className = 'list-section-header';
      favHeader.innerHTML = '<i class="fa-solid fa-star" aria-hidden="true"></i> Favoritos';
      fragment.appendChild(favHeader);
      for (let i = 0; i < favoritesList.length; i++) {
        fragment.appendChild(createItem(favoritesList[i]));
      }
    }

    const displayLimit = Math.max(BCRA_LIST_PAGE_SIZE, Number(appState.bcra.listDisplayLimit) || BCRA_LIST_PAGE_SIZE);
    const visibleOthersCount = Math.min(othersList.length, displayLimit);

    if (othersList.length > 0) {
      const othersHeader = document.createElement('li');
      othersHeader.className = 'list-section-header';
      if (favoritesList.length > 0) othersHeader.classList.add('mt-spaced');
      othersHeader.innerHTML = '<i class="fa-solid fa-chart-simple" aria-hidden="true"></i> Conceptos';
      fragment.appendChild(othersHeader);

      for (let i = 0; i < visibleOthersCount; i++) {
        fragment.appendChild(createItem(othersList[i]));
      }
    }

    this.dom.variablesList.appendChild(fragment);

    if (this.dom.bcraVariablesMoreWrap) {
      const hasMore = othersList.length > visibleOthersCount;
      this.dom.bcraVariablesMoreWrap.classList.toggle('hidden', !hasMore);
      if (hasMore && this.dom.bcraCatalogCountInfo) {
        const shownTotal = favoritesList.length + visibleOthersCount;
        const totalFiltered = appState.bcra.filteredVariables.length;
        this.dom.bcraCatalogCountInfo.textContent = `Mostrando ${shownTotal} de ${totalFiltered} variables`;
      }
    }
  },

  toggleFavorite(id) {
    const idStr = String(id);
    const favs = appState.bcra.favorites;
    const index = favs.indexOf(idStr);
    if (index === -1) {
      favs.push(idStr);
      showToast('Variable agregada a favoritos.', 'success');
    } else {
      favs.splice(index, 1);
      showToast('Variable eliminada de favoritos.', 'success');
    }
    localStorage.setItem('favorites', JSON.stringify(favs));
    this.renderVariablesList();
  },

  handleVariableSearch(e) {
    const rawVal = e?.target?.value ?? '';
    if (this.dom.clearBcraSearchBtn) {
      this.dom.clearBcraSearchBtn.classList.toggle('hidden', rawVal.length === 0);
    }
    this.applyCatalogFilters(true);
  },

  handleVariableSelect(variable) {
    appState.bcra.selectedVariable = variable;
    this._currentMethodology = null;
    const targetId = String(variable.idVariable || variable.id || variable.codigo);
    const listEl = this.dom.variablesList;
    if (listEl && typeof listEl.querySelector === 'function') {
      const prevActive = listEl.querySelector('li.active');
      if (prevActive) prevActive.classList.remove('active');
      const escapedId = (typeof CSS !== 'undefined' && typeof CSS.escape === 'function')
        ? CSS.escape(targetId)
        : targetId.replace(/"/g, '\\"');
      const nextActive = listEl.querySelector(`li[data-id="${escapedId}"]`);
      if (nextActive) nextActive.classList.add('active');
    }

    if (window.innerWidth <= 992 && this.dom.sidebar && this.dom.toggleSidebarBtn) {
      this.dom.sidebar.classList.remove('active');
      this.dom.toggleSidebarBtn.setAttribute('aria-expanded', 'false');
    }

    if (this.dom.selectedVariableNameTitle) {
      this.dom.selectedVariableNameTitle.textContent = variable.descripcion || `Variable ${variable.idVariable}`;
    }

    const reqSeq = ++this._historicalReqSeq;
    this.loadVariableMethodology(targetId);
    this.fetchHistoricalData(variable.idVariable || variable.id, reqSeq);
  },

  updateDashboard() {
    if (appState.bcra.filteredData.length === 0) {
      if (this.dom.latestValue) this.dom.latestValue.textContent = '-';
      if (this.dom.latestDate) this.dom.latestDate.textContent = '-';
      if (this.dom.changeValue) this.dom.changeValue.textContent = '-';
      if (this.dom.changePercent) this.dom.changePercent.textContent = '-';
      if (this.dom.maxValue) this.dom.maxValue.textContent = '-';
      if (this.dom.maxDate) this.dom.maxDate.textContent = '-';
      if (this.dom.minValue) this.dom.minValue.textContent = '-';
      if (this.dom.minDate) this.dom.minDate.textContent = '-';
      if (this.dom.kpiChangeIconWrapper) this.dom.kpiChangeIconWrapper.className = 'kpi-icon-wrapper change-color';
      if (this.dom.kpiChangeIcon) this.dom.kpiChangeIcon.className = 'fa-solid fa-minus';

      if (appState.bcra.chart) {
        appState.bcra.chart.data.labels = [];
        const ds = appState.bcra.chart.data.datasets[0];
        if (ds) {
          ds.data = [];
          ds.maxIdx = -1;
          ds.minIdx = -1;
        }
        appState.bcra.chart.update('none');
      }
      appState.bcra.tablePage = 1;
      this.renderTable();
      this.renderMethodology();
      return;
    }
    this.calculateKPIs();
    this.renderChart();
    appState.bcra.tablePage = 1;
    this.renderTable();
    this.renderMethodology();
  },

  calculateKPIs() {
    const data = appState.bcra.filteredData;
    const len = data.length;
    const latest = data[len - 1];

    this.dom.latestValue.textContent = formatValue(latest.value);
    this.dom.latestDate.textContent = formatDate(latest.date);
    this.calculateVariationKPI();

    let max = data[0];
    let min = data[0];
    for (let i = 1; i < len; i++) {
      if (data[i].value > max.value) max = data[i];
      if (data[i].value < min.value) min = data[i];
    }

    this.dom.maxValue.textContent = formatValue(max.value);
    this.dom.maxDate.textContent = formatDate(max.date);
    this.dom.minValue.textContent = formatValue(min.value);
    this.dom.minDate.textContent = formatDate(min.date);
  },

  calculateVariationKPI() {
    const data = appState.bcra.filteredData;
    const len = data.length;
    let changeVal = 0;
    let changePct = 0;

    if (len > 1) {
      const targetDateStr = shiftIsoDateDays(data[len - 1].date, -appState.bcra.kpiPeriodDays);

      let prevData = data[0];
      for (let i = len - 1; i >= 0; i--) {
        if (data[i].date <= targetDateStr) {
          prevData = data[i];
          break;
        }
      }

      const latest = data[len - 1];
      changeVal = latest.value - prevData.value;
      changePct = prevData.value !== 0 ? (changeVal / prevData.value) * 100 : 0;
    }

    this.dom.changeValue.textContent = (changeVal >= 0 ? '+' : '') + formatValue(changeVal);
    this.dom.changePercent.textContent = (changeVal >= 0 ? '+' : '') + changePct.toFixed(2) + '%';

    this.dom.kpiChangeIconWrapper.className = 'kpi-icon-wrapper';
    if (changeVal > 0) {
      this.dom.kpiChangeIconWrapper.classList.add('change-color', 'positive');
      this.dom.kpiChangeIcon.className = 'fa-solid fa-arrow-up';
    } else if (changeVal < 0) {
      this.dom.kpiChangeIconWrapper.classList.add('change-color', 'negative');
      this.dom.kpiChangeIcon.className = 'fa-solid fa-arrow-down';
    } else {
      this.dom.kpiChangeIconWrapper.classList.add('change-color');
      this.dom.kpiChangeIcon.className = 'fa-solid fa-minus';
    }
  },

  renderChart() {
    const canvas = document.getElementById('monetaryChart');
    if (!canvas) return;

    const ctx = canvas.getContext('2d');
    const isDark = document.body.classList.contains('dark-theme');
    const primaryColor = (typeof getComputedStyle === 'function' ? getComputedStyle(document.body)?.getPropertyValue?.('--primary')?.trim() : '') || (isDark ? '#f43f5e' : '#e31775');
    const textColor = isDark ? '#94a3b8' : '#64748b';
    const gridColor = isDark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(0, 0, 0, 0.06)';

    const filtered = appState.bcra.filteredData;
    const len = filtered.length;
    const labels = new Array(len);
    const datasetValues = new Array(len);
    let maxIdx = -1;
    let minIdx = -1;
    let maxVal = -Infinity;
    let minVal = Infinity;

    for (let i = 0; i < len; i++) {
      const item = filtered[i];
      labels[i] = formatDate(item.date);
      datasetValues[i] = item.value;
      if (item.value > maxVal) { maxVal = item.value; maxIdx = i; }
      if (item.value < minVal) { minVal = item.value; minIdx = i; }
    }

    const defaultRadius = len > 80 ? 0 : 3.5;
    const isLargeDataset = len > LARGE_DATASET_THRESHOLD;
    const pointRadii = new Array(len);
    const pointBgColors = new Array(len);
    const pointHoverRadii = isLargeDataset ? 4 : new Array(len);
    const pointBorderWidths = isLargeDataset ? 1 : new Array(len);

    for (let i = 0; i < len; i++) {
      const isExtremum = (i === maxIdx || i === minIdx);
      pointRadii[i] = isExtremum ? 7 : defaultRadius;
      pointBgColors[i] = isExtremum ? '#ffd60a' : primaryColor;
      if (!isLargeDataset) {
        pointHoverRadii[i] = isExtremum ? 9 : 6;
        pointBorderWidths[i] = isExtremum ? 2.5 : 1;
      }
    }

    const themeGradientFactory = (chartCtx, dark) => {
      const gradient = chartCtx.createLinearGradient(0, 0, 0, 350);
      gradient.addColorStop(0, dark ? 'rgba(244, 63, 94, 0.4)' : 'rgba(227, 23, 117, 0.4)');
      gradient.addColorStop(1, dark ? 'rgba(244, 63, 94, 0.0)' : 'rgba(227, 23, 117, 0.0)');
      return gradient;
    };

    let bgGradient = primaryColor;
    if (appState.bcra.chartType === 'line') {
      bgGradient = themeGradientFactory(ctx, isDark);
    }

    if (appState.bcra.chart && appState.bcra.chart.config.type === appState.bcra.chartType) {
      appState.bcra.chart._pendingThemeDark = null;
      appState.bcra.chart.data.labels = labels;
      const ds = appState.bcra.chart.data.datasets[0];
      ds.label = appState.bcra.selectedVariable ? (appState.bcra.selectedVariable.descripcion || 'Valor') : 'Valor';
      ds.data = datasetValues;
      ds.borderColor = primaryColor;
      ds.backgroundColor = bgGradient;
      ds._themeGradientFactory = appState.bcra.chartType === 'line' ? themeGradientFactory : null;
      ds.borderWidth = appState.bcra.chartType === 'line' ? 2.5 : 1;
      ds.fill = appState.bcra.chartType === 'line';
      ds.tension = isLargeDataset ? 0 : 0.15;
      ds.pointRadius = pointRadii;
      ds.pointHoverRadius = pointHoverRadii;
      ds.pointBackgroundColor = pointBgColors;
      ds.pointBorderColor = '#ffffff';
      ds.pointBorderWidth = pointBorderWidths;
      ds.maxIdx = maxIdx;
      ds.minIdx = minIdx;
      ds.formatLabel = val => formatValue(val);
      if (appState.bcra.chart.options?.scales?.x?.ticks) {
        appState.bcra.chart.options.scales.x.ticks.color = textColor;
      }
      if (appState.bcra.chart.options?.scales?.y) {
        if (appState.bcra.chart.options.scales.y.ticks) appState.bcra.chart.options.scales.y.ticks.color = textColor;
        if (appState.bcra.chart.options.scales.y.grid) appState.bcra.chart.options.scales.y.grid.color = gridColor;
      }
      if (appState.bcra.chart.options?.plugins?.tooltip) {
        appState.bcra.chart.options.plugins.tooltip.backgroundColor = isDark ? '#0f172a' : '#ffffff';
        appState.bcra.chart.options.plugins.tooltip.titleColor = isDark ? '#f8fafc' : '#0f172a';
        appState.bcra.chart.options.plugins.tooltip.bodyColor = isDark ? '#94a3b8' : '#64748b';
        appState.bcra.chart.options.plugins.tooltip.borderColor = gridColor;
      }
      appState.bcra.chart.options.animation = isLargeDataset ? false : undefined;
      appState.bcra.chart.update(isLargeDataset ? 'none' : 'active');
      return;
    }

    if (appState.bcra.chart) {
      unregisterChart(appState.bcra.chart);
      appState.bcra.chart = null;
    }

    appState.bcra.chart = new Chart(ctx, {
      type: appState.bcra.chartType,
      plugins: [lineShadowPlugin, maxMinLabelPlugin],
      data: {
        labels: labels,
        datasets: [{
          label: appState.bcra.selectedVariable ? (appState.bcra.selectedVariable.descripcion || 'Valor') : 'Valor',
          data: datasetValues,
          borderColor: primaryColor,
          backgroundColor: bgGradient,
          _themeGradientFactory: appState.bcra.chartType === 'line' ? themeGradientFactory : null,
          borderWidth: appState.bcra.chartType === 'line' ? 2.5 : 1,
          fill: appState.bcra.chartType === 'line',
          pointRadius: pointRadii,
          pointHoverRadius: pointHoverRadii,
          pointBackgroundColor: pointBgColors,
          pointBorderColor: '#ffffff',
          pointBorderWidth: pointBorderWidths,
          tension: isLargeDataset ? 0 : 0.15,
          maxIdx: maxIdx,
          minIdx: minIdx,
          formatLabel: val => formatValue(val)
        }]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: isLargeDataset ? false : undefined,
        plugins: {
          legend: { display: false },
          tooltip: {
            mode: 'index',
            intersect: false,
            backgroundColor: isDark ? '#0f172a' : '#ffffff',
            titleColor: isDark ? '#f8fafc' : '#0f172a',
            bodyColor: isDark ? '#94a3b8' : '#64748b',
            borderColor: gridColor,
            borderWidth: 1,
            padding: 12,
            callbacks: {
              label: function(context) {
                let valText = ' Valor: ' + formatValue(context.raw);
                const dsMaxIdx = context.dataset?.maxIdx;
                const dsMinIdx = context.dataset?.minIdx;
                if (context.dataIndex === dsMaxIdx) valText += ' 📈 (MÁX)';
                if (context.dataIndex === dsMinIdx) valText += ' 📉 (MÍN)';
                return valText;
              }
            }
          }
        },
        scales: {
          x: { grid: { display: false }, ticks: { color: textColor, maxTicksLimit: typeof window !== 'undefined' && window.innerWidth < 600 ? 5 : 10 } },
          y: { grid: { color: gridColor }, ticks: { color: textColor, callback: value => formatValueCompact(value) } }
        }
      }
    });

    registerChart(appState.bcra.chart);
  },

  renderTable() {
    const totalLen = appState.bcra.filteredData.length;
    const pageSize = appState.bcra.tablePageSize;
    const startIndex = (appState.bcra.tablePage - 1) * pageSize;
    const endIndex = Math.min(startIndex + pageSize, totalLen);

    // Extraer directamente los elementos en orden inverso sin clonar ni revertir el array completo
    const pageData = [];
    for (let i = startIndex; i < endIndex; i++) {
      pageData.push(appState.bcra.filteredData[totalLen - 1 - i]);
    }

    this.dom.tableBody.innerHTML = '';
    if (pageData.length === 0) {
      this.dom.tableBody.innerHTML = '<tr><td colspan="3" class="text-center">No hay registros para mostrar.</td></tr>';
      this.updatePaginationControls(0, 0, 0);
      return;
    }

    const fragment = document.createDocumentFragment();
    pageData.forEach((item, pageIdx) => {
      const tr = document.createElement('tr');
      const originalIndex = totalLen - 1 - (startIndex + pageIdx);
      let varText = '-';
      let varClass = '';

      if (originalIndex > 0 && originalIndex < totalLen) {
        const prev = appState.bcra.filteredData[originalIndex - 1];
        const diff = item.value - prev.value;
        const diffPct = prev.value !== 0 ? (diff / prev.value) * 100 : 0;
        varText = `${diff >= 0 ? '+' : ''}${diffPct.toFixed(2)}%`;
        varClass = diff > 0 ? 'text-success' : (diff < 0 ? 'text-danger' : '');
      }

      tr.innerHTML = `
        <td>${formatDate(item.date)}</td>
        <td class="text-right font-medium">${formatValue(item.value)}</td>
        <td class="text-right ${varClass}">${varText}</td>
      `;
      fragment.appendChild(tr);
    });

    this.dom.tableBody.appendChild(fragment);
    this.updatePaginationControls(startIndex + 1, endIndex, totalLen);
  },

  updatePaginationControls(start, end, total) {
    this.dom.paginationInfo.textContent = `Mostrando ${start}-${end} de ${total} registros`;
    this.dom.prevPageBtn.disabled = appState.bcra.tablePage <= 1;
    this.dom.nextPageBtn.disabled = end >= total;
  },

  changeTablePage(direction) {
    appState.bcra.tablePage += direction;
    this.renderTable();
  },

  renderMethodology() {
    if (!this.dom.variableDescriptionBody) return;
    this.dom.variableDescriptionBody.innerHTML = '';
    const v = appState.bcra.selectedVariable;
    if (!v) return;

    const idVar = v.idVariable || v.id;
    const method = this._currentMethodology ||
      (appState.bcra.methodologies || []).find(m => String(m.idVariable || m.id || m.codigoVariable) === String(idVar));

    if (method && (method.detalle || method.descripcion || method.observaciones)) {
      const textoDesc = method.detalle || method.descripcion || 'Sin descripción metodológica cargada.';
      this.dom.variableDescriptionBody.innerHTML = `
        <p><strong>Descripción Técnica:</strong> ${escapeHtml(textoDesc)}</p>
        <p><strong>Periodicidad:</strong> ${escapeHtml(method.periodicidad || v.periodicidad || this.detectPeriodicidad(v.descripcion || ''))}</p>
        ${v.categoria ? `<p><strong>Categoría:</strong> ${escapeHtml(v.categoria)}</p>` : ''}
        ${v.unidadExpresion ? `<p><strong>Unidad de Expresión:</strong> ${escapeHtml(v.unidadExpresion)}</p>` : ''}
        ${method.observaciones ? `<p><strong>Observaciones:</strong> ${escapeHtml(method.observaciones)}</p>` : ''}
      `;
    } else {
      const desc = v.descripcion || 'No especificado';
      const periodicidad = v.periodicidad || this.detectPeriodicidad(desc);
      this.dom.variableDescriptionBody.innerHTML = `
        <p>Esta variable monetaria corresponde al código identificador <strong>${escapeHtml(idVar)}</strong> dentro del sistema del Banco Central de la República Argentina (BCRA).</p>
        <ul>
          <li><strong>Identificador:</strong> Variable ${escapeHtml(idVar)}</li>
          <li><strong>Nombre Oficial:</strong> ${escapeHtml(desc)}</li>
          ${v.categoria ? `<li><strong>Categoría:</strong> ${escapeHtml(v.categoria)}</li>` : ''}
          ${v.unidadExpresion ? `<li><strong>Unidad de Expresión:</strong> ${escapeHtml(v.unidadExpresion)}</li>` : ''}
          <li><strong>Frecuencia de actualización:</strong> ${escapeHtml(periodicidad)}</li>
          <li><strong>Origen de datos:</strong> Base de datos de Estadísticas Monetarias del BCRA (API v4.0).</li>
        </ul>
      `;
    }
  },

  detectPeriodicidad(desc) {
    const d = desc.toLowerCase();
    if (d.includes('mensual')) return 'Mensual';
    if (d.includes('anual')) return 'Anual';
    if (d.includes('semanal')) return 'Semanal';
    return 'Diaria (Días hábiles)';
  },

  handleQuickRangeClick(e) {
    const btn = e.target.closest('.range-btn');
    if (!btn) return;
    this.resetQuickRangeButtons();
    btn.classList.add('active');

    const days = btn.getAttribute('data-days');
    const len = appState.bcra.historicalData.length;
    if (len === 0) return;

    if (days === 'all') {
      appState.bcra.filteredData = [...appState.bcra.historicalData];
      this.dom.startDate.value = appState.bcra.historicalData[0].date;
      this.dom.endDate.value = appState.bcra.historicalData[len - 1].date;
    } else {
      const numDays = parseInt(days, 10);
      const endStr = appState.bcra.historicalData[len - 1].date;
      const startStr = shiftIsoDateDays(endStr, -numDays);
      this.dom.startDate.value = startStr;
      this.dom.endDate.value = endStr;
      appState.bcra.filteredData = appState.bcra.historicalData.filter(d => d.date >= startStr && d.date <= endStr);
    }
    this.updateDashboard();
  },

  resetQuickRangeButtons() {
    document.querySelectorAll('#quickRanges .range-btn').forEach(btn => btn.classList.remove('active'));
  },

  applyManualDatesFilter() {
    const startStr = this.dom.startDate.value;
    const endStr = this.dom.endDate.value;
    if (!startStr || !endStr) {
      showToast('Selecciona ambas fechas.', 'warning');
      return;
    }
    if (startStr > endStr) {
      showToast('Fecha de inicio posterior a la fecha de fin.', 'warning');
      return;
    }
    this.resetQuickRangeButtons();
    appState.bcra.filteredData = appState.bcra.historicalData.filter(d => d.date >= startStr && d.date <= endStr);
    if (appState.bcra.filteredData.length === 0) showToast('No existen registros en ese período.', 'warning');
    this.updateDashboard();
  },

  handleChartTypeClick(e) {
    const btn = e.target.closest('.chart-style-btn');
    if (!btn) return;
    document.querySelectorAll('#chartTypeSelector .chart-style-btn').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    appState.bcra.chartType = btn.getAttribute('data-type');
    this.renderChart();
  },

  switchSubTab(tabId) {
    appState.bcra.currentTab = tabId;
    this.dom.btnTabChart.classList.toggle('active', tabId === 'tabChart');
    this.dom.btnTabTable.classList.toggle('active', tabId === 'tabTable');
    document.getElementById('tabChart').classList.toggle('active', tabId === 'tabChart');
    document.getElementById('tabTable').classList.toggle('active', tabId === 'tabTable');
  },

  exportToCsv() {
    if (appState.bcra.filteredData.length === 0) return;
    const varId = appState.bcra.selectedVariable 
      ? (appState.bcra.selectedVariable.idVariable || appState.bcra.selectedVariable.id)
      : 'variable';
    const varDesc = appState.bcra.selectedVariable ? appState.bcra.selectedVariable.descripcion : 'Estadística';
    let csvContent = `ID Variable: ${varId}\nDescripción: ${varDesc}\nFecha;Valor\n`;
    appState.bcra.filteredData.forEach(d => {
      csvContent += `${d.date};${String(d.value).replace('.', ',')}\n`;
    });
    downloadBlob(csvContent, `bcra_${varId}.csv`, 'text/csv;charset=utf-8;');
  },

  _clearOverviewHoverState() {
    this._pendingHoverData = null;
    if (this._hoverRafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this._hoverRafId);
      this._hoverRafId = null;
    }
    for (const record of this._overviewCardNodes.values()) {
      if (record?.sparkWrapEl) {
        record.sparkWrapEl.classList?.remove('is-hovering');
        const hoverEl = record.sparkWrapEl.querySelector?.('.overview-spark-hover');
        if (hoverEl) {
          hoverEl.classList?.remove('visible');
          hoverEl.textContent = '';
        }
      }
    }
  },

  showOverview() {
    appState.bcra.selectedVariable = null;
    this._clearOverviewHoverState();
    if (this.dom.dashboardContent) this.dom.dashboardContent.classList.add('hidden');
    if (this.dom.welcomeScreen) this.dom.welcomeScreen.classList.remove('hidden');
    if (this.dom.selectedVariableNameTitle) {
      this.dom.selectedVariableNameTitle.textContent = 'Estadísticas Monetarias (BCRA)';
    }
    if (this.dom.variablesList && typeof this.dom.variablesList.querySelectorAll === 'function') {
      this.dom.variablesList.querySelectorAll('li.active').forEach(li => li.classList.remove('active'));
    }
    if (!appState.bcra.overviewItems || appState.bcra.overviewItems.length === 0) {
      this.fetchOverview();
    } else {
      this.renderOverviewCards();
    }
  },

  getOverviewLatestIso() {
    const items = appState.bcra.overviewItems || [];
    let latest = '';
    for (let i = 0; i < items.length; i++) {
      const f = items[i]?.ultFecha ? String(items[i].ultFecha).slice(0, 10) : '';
      if (f && f > latest) latest = f;
    }
    return latest || getTodayIsoLocal();
  },

  applyOverviewRange(rangeKey = '90') {
    appState.bcra.overviewRange = rangeKey;
    const latestIso = this.getOverviewLatestIso();
    const bounds = computeOverviewRangeBounds(rangeKey, latestIso);
    appState.bcra.overviewDateFrom = bounds.startIso;
    appState.bcra.overviewDateTo = bounds.endIso;

    if (this.dom.overviewQuickRanges && typeof this.dom.overviewQuickRanges.querySelectorAll === 'function') {
      this.dom.overviewQuickRanges.querySelectorAll('button[data-overview-range]').forEach((btn) => {
        btn.classList.toggle('active', btn.getAttribute('data-overview-range') === rangeKey);
      });
    }
    if (this.dom.overviewStartDate) this.dom.overviewStartDate.value = bounds.startIso;
    if (this.dom.overviewEndDate) this.dom.overviewEndDate.value = bounds.endIso;

    this.renderOverviewCards();
  },

  applyOverviewCustomDates() {
    const startVal = this.dom.overviewStartDate?.value || '';
    const endVal = this.dom.overviewEndDate?.value || '';
    if (!startVal || !endVal) {
      showToast('Seleccioná las fechas Desde y Hasta para filtrar el resumen.', 'warning');
      return;
    }
    if (startVal > endVal) {
      showToast('La fecha Desde no puede ser posterior a Hasta.', 'warning');
      return;
    }
    appState.bcra.overviewRange = 'custom';
    appState.bcra.overviewDateFrom = startVal;
    appState.bcra.overviewDateTo = endVal;
    if (this.dom.overviewQuickRanges && typeof this.dom.overviewQuickRanges.querySelectorAll === 'function') {
      this.dom.overviewQuickRanges.querySelectorAll('button[data-overview-range]').forEach((btn) => btn.classList.remove('active'));
    }
    this.renderOverviewCards();
  },

  async fetchOverview({ forceRefresh = false } = {}) {
    if (!this.dom.bcraOverviewGrid) return;
    const cached = !forceRefresh ? clientCache.get('bcra_overview_resumen') : null;
    if (cached && Array.isArray(cached) && cached.length > 0) {
      appState.bcra.overviewItems = cached;
      this.applyOverviewRange(appState.bcra.overviewRange || '90');
      return;
    }

    try {
      const items = await fetchBcraResumen({ forceRefresh });
      if (Array.isArray(items) && items.length > 0) {
        appState.bcra.overviewItems = items;
        clientCache.set('bcra_overview_resumen', items, 15 * 60 * 1000);
        if (!appState.bcra.selectedVariable && appState.activeTab === 'bcra') {
          this.applyOverviewRange(appState.bcra.overviewRange || '90');
        }
      } else if (!appState.bcra.selectedVariable && appState.activeTab === 'bcra') {
        this.renderOverviewCards();
      }
    } catch (_) {
      // Silencioso para no contaminar consola si el entorno simula error de catálogo
      this.renderOverviewCards();
    }
  },

  renderOverviewCards() {
    const grid = this.dom.bcraOverviewGrid;
    if (!grid) return;

    const allItems = appState.bcra.overviewItems || [];
    const activeGroup = appState.bcra.overviewGroup || 'all';
    const rangeKey = appState.bcra.overviewRange || '90';
    const startIso = appState.bcra.overviewDateFrom || '';
    const endIso = appState.bcra.overviewDateTo || '';

    if (this.dom.bcraOverviewRangeBadge) {
      if (rangeKey === 'custom' && startIso && endIso) {
        this.dom.bcraOverviewRangeBadge.textContent = `Período: ${formatDate(startIso)} – ${formatDate(endIso)}`;
      } else {
        this.dom.bcraOverviewRangeBadge.textContent = `Período: ${OVERVIEW_RANGE_LABELS[rangeKey] || 'Últimos 3 meses (3M)'}`;
      }
    }

    const items = activeGroup === 'all'
      ? allItems
      : allItems.filter((it) => it.group === activeGroup);

    if (this.dom.bcraOverviewSubtitle && allItems.length > 0) {
      this.dom.bcraOverviewSubtitle.textContent = `${items.length} indicadores oficiales del BCRA visibles • Hacé clic en cualquier tarjeta para abrir el gráfico completo y su tabla.`;
    }

    if (items.length === 0) {
      grid.innerHTML = '<div class="overview-empty-state">No hay indicadores disponibles para mostrar en este momento. Seleccioná una variable desde el catálogo izquierdo.</div>';
      this._overviewFilteredMap.clear();
      this._lastOverviewMountSig = 'empty';
      this._lastMountedIdsSig = 'empty';
      this._sparkRectCache = new WeakMap();
      this._pendingHoverData = null;
      return;
    }

    const rangeSignature = `${rangeKey}|${startIso}|${endIso}`;
    const mountedIdsSig = `${activeGroup}|${items.map((it) => it.idVariable).join(',')}`;
    const hasExistingDomCards = this._overviewCardNodes.size > 0
      && (grid.children ? grid.children.length === items.length : true)
      && (typeof grid.querySelectorAll === 'function' ? grid.querySelectorAll('.overview-card[data-id]').length === items.length : true);
    const reuseMountedOrder = this._lastMountedIdsSig === mountedIdsSig && hasExistingDomCards;

    let anyCardUpdated = false;
    const fragment = reuseMountedOrder ? null : document.createDocumentFragment();

    items.forEach((item, index) => {
      const varIdStr = String(item.idVariable);
      const itemDataSig = `${rangeSignature}|${item.ultFecha || ''}|${item.ultValor ?? ''}|${Array.isArray(item.series) ? item.series.length : 0}`;
      let record = this._overviewCardNodes.get(varIdStr);
      const prevItemSig = this._overviewCardKeys.get(varIdStr);

      if (!record || prevItemSig !== itemDataSig) {
        anyCardUpdated = true;
        const series = Array.isArray(item.series) ? item.series : [];
        const filtered = filterOverviewSeries(series, startIso, endIso);
        const activePts = filtered.length > 0 ? filtered : series.slice(-2);

        const firstPt = activePts.length > 0 ? activePts[0] : null;
        const lastPt = activePts.length > 0 ? activePts[activePts.length - 1] : null;
        const displayVal = lastPt ? lastPt[1] : item.ultValor;
        const displayDate = lastPt ? lastPt[0] : item.ultFecha;

        let deltaText = '0,00%';
        let deltaClass = 'delta-flat';
        if (firstPt && lastPt && activePts.length >= 2) {
          const diff = lastPt[1] - firstPt[1];
          if (item.format === 'pct') {
            if (Math.abs(diff) >= 0.005) {
              deltaText = `${diff > 0 ? '+' : ''}${diff.toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} p.p.`;
              deltaClass = diff > 0 ? 'delta-up' : 'delta-down';
            } else {
              deltaText = '0,00 p.p.';
            }
          } else if (firstPt[1] !== 0) {
            const pct = (diff / Math.abs(firstPt[1])) * 100;
            if (Math.abs(pct) >= 0.005) {
              deltaText = `${pct > 0 ? '+' : ''}${pct.toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}%`;
              deltaClass = pct > 0 ? 'delta-up' : 'delta-down';
            }
          }
        }

        let minVal = null;
        let maxVal = null;
        for (let i = 0; i < activePts.length; i++) {
          const v = activePts[i][1];
          if (minVal === null || v < minVal) minVal = v;
          if (maxVal === null || v > maxVal) maxVal = v;
        }

        const accentKey = OVERVIEW_ACCENT_HEX[item.accent] ? item.accent : 'sky';
        const accentHex = OVERVIEW_ACCENT_HEX[accentKey];
        this._overviewFilteredMap.set(varIdStr, { points: activePts, format: item.format });

        const sparkSvg = buildSparklineSvg(activePts, { id: varIdStr, color: accentHex, format: item.format });
        const formattedVal = formatOverviewCardValue(displayVal, item.format);
        const minMaxText = (minVal !== null && maxVal !== null)
          ? `Mín ${formatOverviewCardValue(minVal, item.format)} • Máx ${formatOverviewCardValue(maxVal, item.format)}`
          : 'Sin serie en el rango';
        const dateLabel = displayDate ? `Al ${formatDate(displayDate)}` : 'BCRA';

        if (!record) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'overview-card';
          btn.setAttribute('data-id', varIdStr);
          btn.setAttribute('data-accent', accentKey);
          btn.style.animationDelay = `${Math.min(index * 32, 420)}ms`;
          btn.innerHTML = `
            <div class="overview-card-top">
              <div class="overview-card-id-group">
                <span class="overview-card-icon" aria-hidden="true">
                  <i class="fa-solid ${escapeHtml(item.icon || 'fa-chart-line')}"></i>
                </span>
                <div>
                  <span class="overview-card-title">${escapeHtml(item.title)}</span>
                  <span class="overview-card-date"></span>
                </div>
              </div>
              <span class="overview-delta-pill"></span>
            </div>
            <div class="overview-card-value-row">
              <strong class="overview-card-value"></strong>
              <span class="overview-card-unit">${escapeHtml(item.unit || '')}</span>
            </div>
            <div class="overview-sparkline-wrap" data-var-id="${escapeHtml(varIdStr)}"></div>
            <div class="overview-card-footer">
              <span class="overview-card-minmax"></span>
              <span class="overview-card-cta">Ver detalle <i class="fa-solid fa-arrow-right" aria-hidden="true"></i></span>
            </div>
          `;
          record = {
            btn,
            dateEl: btn.querySelector('.overview-card-date'),
            deltaEl: btn.querySelector('.overview-delta-pill'),
            valueEl: btn.querySelector('.overview-card-value'),
            sparkWrapEl: btn.querySelector('.overview-sparkline-wrap'),
            minMaxEl: btn.querySelector('.overview-card-minmax')
          };
          this._overviewCardNodes.set(varIdStr, record);
        }

        record.btn.setAttribute('aria-label', `${item.title}: ${formattedVal} (${deltaText}). Abrir análisis detallado.`);
        if (record.dateEl) record.dateEl.textContent = dateLabel;
        if (record.deltaEl) {
          record.deltaEl.className = `overview-delta-pill ${deltaClass}`;
          record.deltaEl.textContent = deltaText;
        }
        if (record.valueEl) record.valueEl.textContent = formattedVal;
        if (record.sparkWrapEl) {
          record.sparkWrapEl.classList?.remove('is-hovering');
          record.sparkWrapEl.innerHTML = `${sparkSvg}<span class="overview-spark-hover" aria-hidden="true"></span>`;
          const hoverEl = record.sparkWrapEl.querySelector?.('.overview-spark-hover');
          if (hoverEl) {
            hoverEl.classList?.remove('visible');
            hoverEl.textContent = '';
          }
        }
        if (record.minMaxEl) record.minMaxEl.textContent = minMaxText;
        this._overviewCardKeys.set(varIdStr, itemDataSig);
      }

      if (fragment) {
        fragment.appendChild(record.btn);
      }
    });

    if (anyCardUpdated || !reuseMountedOrder) {
      this._sparkRectCache = new WeakMap();
      this._pendingHoverData = null;
    }

    if (fragment) {
      grid.innerHTML = '';
      grid.appendChild(fragment);
    }
    this._lastMountedIdsSig = mountedIdsSig;
    this._lastOverviewMountSig = `${mountedIdsSig}|${rangeSignature}`;
  }
};
