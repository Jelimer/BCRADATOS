/**
 * tabBcra.js
 * Controlador de la pestaña de Estadísticas Monetarias del BCRA:
 * Catálogo interactivo de variables, favoritos, KPIs dinámicos, series temporales,
 * gráfico reactivo (línea/barra), tabla paginada y exportación a CSV.
 */

import { fetchBcraCatalog, fetchMethodologyById, fetchBcraHistorical } from './api.js';
import { clientCache, appState } from './state.js';
import { formatValue, formatValueCompact, formatDate, debounce, downloadBlob, escapeHtml, shiftIsoDateDays } from './utils.js';
import { maxMinLabelPlugin, lineShadowPlugin, registerChart, downloadChartPNG, LARGE_DATASET_THRESHOLD } from './charts.js';
import { showToast, showDataLoader, updateFreshnessBadge } from './ui.js';

const BCRA_LIST_PAGE_SIZE = 150;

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
  _currentMethodology: null,

  // Cache de referencias al DOM del módulo BCRA
  dom: {},

  init() {
    if (this.initialized) return;
    this.cacheDomElements();
    this.setupEventListeners();
    this.fetchCatalog();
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
      kpiPeriodPills: document.getElementById('kpiPeriodPills')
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
    const primaryColor = getComputedStyle(document.body).getPropertyValue('--primary').trim() || '#e31775';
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
    const pointRadii = new Array(len);
    const pointBgColors = new Array(len);
    const pointHoverRadii = new Array(len);
    const pointBorderWidths = new Array(len);

    for (let i = 0; i < len; i++) {
      const isExtremum = (i === maxIdx || i === minIdx);
      pointRadii[i] = isExtremum ? 7 : defaultRadius;
      pointBgColors[i] = isExtremum ? '#ffd60a' : primaryColor;
      pointHoverRadii[i] = isExtremum ? 9 : 6;
      pointBorderWidths[i] = isExtremum ? 2.5 : 1;
    }

    let bgGradient = primaryColor;
    if (appState.bcra.chartType === 'line') {
      const gradient = ctx.createLinearGradient(0, 0, 0, 350);
      gradient.addColorStop(0, isDark ? 'rgba(244, 63, 94, 0.4)' : 'rgba(227, 23, 117, 0.4)');
      gradient.addColorStop(1, isDark ? 'rgba(244, 63, 94, 0.0)' : 'rgba(227, 23, 117, 0.0)');
      bgGradient = gradient;
    }

    const isLargeDataset = len > LARGE_DATASET_THRESHOLD;

    if (appState.bcra.chart && appState.bcra.chart.config.type === appState.bcra.chartType) {
      appState.bcra.chart.data.labels = labels;
      const ds = appState.bcra.chart.data.datasets[0];
      ds.label = appState.bcra.selectedVariable ? (appState.bcra.selectedVariable.descripcion || 'Valor') : 'Valor';
      ds.data = datasetValues;
      ds.borderColor = primaryColor;
      ds.backgroundColor = bgGradient;
      ds.borderWidth = appState.bcra.chartType === 'line' ? 2.5 : 1;
      ds.fill = appState.bcra.chartType === 'line';
      ds.pointRadius = pointRadii;
      ds.pointHoverRadius = pointHoverRadii;
      ds.pointBackgroundColor = pointBgColors;
      ds.pointBorderColor = '#ffffff';
      ds.pointBorderWidth = pointBorderWidths;
      ds.maxIdx = maxIdx;
      ds.minIdx = minIdx;
      ds.formatLabel = val => formatValue(val);
      appState.bcra.chart.options.animation = isLargeDataset ? false : undefined;
      appState.bcra.chart.update(isLargeDataset ? 'none' : 'active');
      return;
    }

    if (appState.bcra.chart) {
      appState.bcra.chart.destroy();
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
          borderWidth: appState.bcra.chartType === 'line' ? 2.5 : 1,
          fill: appState.bcra.chartType === 'line',
          pointRadius: pointRadii,
          pointHoverRadius: pointHoverRadii,
          pointBackgroundColor: pointBgColors,
          pointBorderColor: '#ffffff',
          pointBorderWidth: pointBorderWidths,
          tension: 0.15,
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
          x: { grid: { display: false }, ticks: { color: textColor, maxTicksLimit: window.innerWidth < 600 ? 5 : 10 } },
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
  }
};
