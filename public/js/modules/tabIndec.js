/**
 * tabIndec.js
 * Controlador de la pestaña de Inflación y Actividad Económica (INDEC):
 * IPC mensual general, núcleo, inflación interanual acumulada (YoY 12 meses),
 * salarios estables RIPTE, estimador mensual de actividad EMAE y gráfico
 * multi-métrica con base 100 Salario vs Inflación.
 */

import { fetchIndecSeries } from './api.js';
import { clientCache, appState } from './state.js';
import { formatValue, formatValueCompact, formatDate, shiftIsoDateDays, getTodayIsoLocal } from './utils.js';
import { maxMinLabelPlugin, registerChart, syncPendingChartTheme, downloadChartPNG, LARGE_DATASET_THRESHOLD } from './charts.js';
import { showToast, updateFreshnessBadge } from './ui.js';

export const tabIndec = {
  initialized: false,
  initPromise: null,
  listenersAttached: false,
  dateIndexMap: new Map(),
  _lastRenderKey: null,

  async init() {
    if (this.initialized) {
      if (appState.indec.chart) {
        syncPendingChartTheme(appState.indec.chart);
      }
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => {
          if (appState.indec.chart) appState.indec.chart.resize();
        });
      }
      return;
    }
    if (this.initPromise) return this.initPromise;

    this.initPromise = (async () => {
      if (!this.listenersAttached) {
        // Configurar event listeners de INDEC
        const indecRanges = document.getElementById('indecRanges');
        if (indecRanges) {
          indecRanges.addEventListener('click', (e) => {
            const btn = e.target.closest('.range-btn');
            if (!btn) return;
            document.querySelectorAll('#indecRanges .range-btn').forEach(b => b.classList.remove('active'));
            btn.classList.add('active');
            appState.indec.days = btn.getAttribute('data-days') === 'all' ? 'all' : parseInt(btn.getAttribute('data-days'), 10);
            this.processAndRender();
          });
        }

        const applyDatesBtn = document.getElementById('applyIndecDatesBtn');
        if (applyDatesBtn) {
          applyDatesBtn.addEventListener('click', () => this.applyManualDatesFilter());
        }

        const btnIpc = document.getElementById('btnShowIpc');
        const btnEmae = document.getElementById('btnShowEmae');
        const btnSalarios = document.getElementById('btnShowSalarios');
        const btnComercio = document.getElementById('btnShowComercio');
        const btnCanastas = document.getElementById('btnShowCanastas');

        if (btnIpc) btnIpc.addEventListener('click', () => this.switchMetric('ipc'));
        if (btnEmae) btnEmae.addEventListener('click', () => this.switchMetric('emae'));
        if (btnSalarios) btnSalarios.addEventListener('click', () => this.switchMetric('salarios'));
        if (btnComercio) btnComercio.addEventListener('click', () => this.switchMetric('comercio'));
        if (btnCanastas) btnCanastas.addEventListener('click', () => this.switchMetric('canastas'));

        const btnDownload = document.getElementById('btnDownloadIndecChart');
        if (btnDownload) {
          btnDownload.addEventListener('click', () => {
            downloadChartPNG(appState.indec.chart, `indec_${appState.indec.activeMetric}.png`);
          });
        }
        this.listenersAttached = true;
      }

      await this.fetchData();
      this.initialized = true;
    })().finally(() => {
      this.initPromise = null;
    });

    return this.initPromise;
  },

  applyManualDatesFilter() {
    const startStr = document.getElementById('indecStartDate').value;
    const endStr = document.getElementById('indecEndDate').value;
    if (!startStr || !endStr) {
      showToast('Selecciona ambas fechas.', 'warning');
      return;
    }
    if (startStr > endStr) {
      showToast('Fecha de inicio posterior a la fecha de fin.', 'warning');
      return;
    }
    document.querySelectorAll('#indecRanges .range-btn').forEach(b => b.classList.remove('active'));
    appState.indec.days = 'manual';
    this.processAndRender();
  },

  rebuildDateIndexMap() {
    this.dateIndexMap = new Map();
    const data = appState.indec.parsedData || [];
    for (let i = 0; i < data.length; i++) {
      this.dateIndexMap.set(data[i].date, i);
    }
  },

  async fetchData() {
    const cached = clientCache.get('indec_series_data');
    if (cached) {
      appState.indec.raw = cached.raw;
      appState.indec.parsedData = cached.parsedData;
      this.rebuildDateIndexMap();
      const dates = appState.indec.parsedData.map(d => d.date);
      if (dates.length > 0) {
        document.getElementById('indecStartDate').value = dates[0];
        document.getElementById('indecEndDate').value = dates[dates.length - 1];
        document.getElementById('indecStartDate').min = dates[0];
        document.getElementById('indecStartDate').max = dates[dates.length - 1];
        document.getElementById('indecEndDate').min = dates[0];
        document.getElementById('indecEndDate').max = dates[dates.length - 1];
      }
      this._lastRenderKey = null;
      this.processAndRender();
      const cachedLoader = document.getElementById('loadingIndecOverlay');
      if (cachedLoader) cachedLoader.classList.add('hidden');
      return;
    }

    const loader = document.getElementById('loadingIndecOverlay');
    if (loader) loader.classList.remove('hidden');

    try {
      const ids = '145.3_INGNACUAL_DICI_M_38,148.3_INUCLEONAL_DICI_M_19,158.1_REPTE_0_0_5,143.3_NO_PR_2004_A_31,143.3_NO_PR_2004_A_21';
      const raw = await fetchIndecSeries(ids, 1000);
      appState.indec.raw = raw;

      const fields = raw.meta.slice(1).map(m => m.field.id);
      appState.indec.parsedData = raw.data.map(row => {
        const entry = { date: row[0] };
        fields.forEach((fid, index) => {
          const rawCell = row[index + 1];
          let val = (rawCell === null || rawCell === undefined || rawCell === '') ? null : parseFloat(rawCell);
          if (val !== null && isNaN(val)) val = null;
          if (fid === '145.3_INGNACUAL_DICI_M_38' && val !== null && !isNaN(val) && Math.abs(val) < 1) {
            val = val * 100;
          }
          entry[fid] = val;
        });
        return entry;
      }).filter(e => e.date).sort((a, b) => (a.date < b.date ? -1 : (a.date > b.date ? 1 : 0)));

      this.rebuildDateIndexMap();

      // Calcular variación mensual de inflación núcleo
      appState.indec.parsedData.forEach((entry, idx, arr) => {
        if (idx === 0) {
          entry['148.3_INUCLEONAL_DICI_M_19_variacion'] = null;
        } else {
          const prev = arr[idx - 1];
          const valPrev = prev['148.3_INUCLEONAL_DICI_M_19'];
          const valAct = entry['148.3_INUCLEONAL_DICI_M_19'];
          if (valPrev !== null && valAct !== null && valPrev > 0 && valAct > 0) {
            entry['148.3_INUCLEONAL_DICI_M_19_variacion'] = ((valAct - valPrev) / valPrev) * 100;
          } else {
            entry['148.3_INUCLEONAL_DICI_M_19_variacion'] = null;
          }
        }
      });

      clientCache.set('indec_series_data', { raw: appState.indec.raw, parsedData: appState.indec.parsedData }, 10 * 60 * 1000);

      const dates = appState.indec.parsedData.map(d => d.date);
      if (dates.length > 0) {
        document.getElementById('indecStartDate').value = dates[0];
        document.getElementById('indecEndDate').value = dates[dates.length - 1];
        document.getElementById('indecStartDate').min = dates[0];
        document.getElementById('indecStartDate').max = dates[dates.length - 1];
        document.getElementById('indecEndDate').min = dates[0];
        document.getElementById('indecEndDate').max = dates[dates.length - 1];
      }

      this._lastRenderKey = null;
      this.processAndRender();
      updateFreshnessBadge(raw?.isFallback ? 'INDEC • Respaldo local' : 'INDEC • En línea', Boolean(raw?.isFallback));
      showToast('Datos del INDEC cargados con éxito.', 'success');
    } catch (error) {
      console.error(error);
      showToast('Error al descargar datos macroeconómicos.', 'danger');
    } finally {
      if (loader) loader.classList.add('hidden');
    }
  },

  processAndRender() {
    const data = appState.indec.parsedData;
    if (data.length === 0) return;

    const len = data.length;

    let latestIpc = null;
    for (let i = len - 1; i >= 0; i--) {
      if (data[i]['145.3_INGNACUAL_DICI_M_38'] !== null && !isNaN(data[i]['145.3_INGNACUAL_DICI_M_38'])) {
        latestIpc = data[i];
        break;
      }
    }

    let latestRipte = null;
    for (let i = len - 1; i >= 0; i--) {
      if (data[i]['158.1_REPTE_0_0_5'] !== null && !isNaN(data[i]['158.1_REPTE_0_0_5'])) {
        latestRipte = data[i];
        break;
      }
    }

    let latestEmae = null;
    let emaeIndexInGeneral = -1;
    for (let i = len - 1; i >= 0; i--) {
      if (data[i]['143.3_NO_PR_2004_A_21'] !== null && !isNaN(data[i]['143.3_NO_PR_2004_A_21'])) {
        latestEmae = data[i];
        emaeIndexInGeneral = i;
        break;
      }
    }

    // 1. Poblar KPIs
    const ipcMensual = latestIpc ? latestIpc['145.3_INGNACUAL_DICI_M_38'] : null;
    document.getElementById('ipcMensualValue').textContent = (ipcMensual !== null && !isNaN(ipcMensual)) ? `${ipcMensual.toFixed(1)}%` : '-';
    document.getElementById('ipcMensualDate').textContent = latestIpc ? formatDate(latestIpc.date) : '-';

    let ipcAnualVal = null;
    const validIpcMonths = [];
    for (let i = len - 1; i >= 0; i--) {
      const val = data[i]['145.3_INGNACUAL_DICI_M_38'];
      if (val !== null && !isNaN(val)) {
        validIpcMonths.unshift(val);
        if (validIpcMonths.length === 12) break;
      }
    }
    if (validIpcMonths.length === 12) {
      let acum = 1;
      for (let i = 0; i < validIpcMonths.length; i++) {
        acum *= (1 + validIpcMonths[i] / 100);
      }
      ipcAnualVal = (acum - 1) * 100;
    }
    document.getElementById('ipcAnualValue').textContent = (ipcAnualVal !== null && !isNaN(ipcAnualVal)) ? `${ipcAnualVal.toFixed(1)}%` : '-';
    document.getElementById('ipcAnualDate').textContent = `Acumulado 12 Meses`;

    const ripte = latestRipte ? latestRipte['158.1_REPTE_0_0_5'] : null;
    document.getElementById('ripteValue').textContent = (ripte !== null && !isNaN(ripte)) ? `$${formatValue(ripte)}` : '-';
    document.getElementById('ripteDate').textContent = latestRipte ? `Salario promedio a ${formatDate(latestRipte.date).slice(3)}` : '-';

    let emaeYoY = null;
    if (emaeIndexInGeneral >= 12 && latestEmae) {
      const emaeAct = latestEmae['143.3_NO_PR_2004_A_21'];
      const [yStr, mStr] = String(latestEmae.date).split('-');
      const targetPrefix = `${Number(yStr) - 1}-${mStr}`;

      let emaePrevObj = null;
      for (let i = emaeIndexInGeneral - 1; i >= 0; i--) {
        if (data[i].date.startsWith(targetPrefix)) {
          emaePrevObj = data[i];
          break;
        }
      }
      const emaePrev = emaePrevObj
        ? emaePrevObj['143.3_NO_PR_2004_A_21']
        : data[emaeIndexInGeneral - 12]['143.3_NO_PR_2004_A_21'];
      if (emaePrev !== null && !isNaN(emaePrev) && emaePrev > 0 && emaeAct !== null && !isNaN(emaeAct)) {
        emaeYoY = ((emaeAct - emaePrev) / emaePrev) * 100;
      }
    }
    document.getElementById('emaeValue').textContent = (emaeYoY !== null && !isNaN(emaeYoY))
      ? `${emaeYoY >= 0 ? '+' : ''}${emaeYoY.toFixed(1)}%`
      : '-';
    if (latestEmae) {
      document.getElementById('emaeDate').textContent = `Var. Interanual a ${formatDate(latestEmae.date).slice(3)}`;
    }

    // 2. Filtrar por rango (UTC-safe)
    const activeMetric = appState.indec.activeMetric;
    const sourceSeries = activeMetric === 'comercio'
      ? (appState.indec.comercioData || [])
      : (activeMetric === 'canastas' ? (appState.indec.canastasData || []) : data);

    let filtered = [...sourceSeries];
    if (appState.indec.days !== 'all' && appState.indec.days !== 'manual') {
      const targetStr = shiftIsoDateDays(getTodayIsoLocal(), -appState.indec.days);
      filtered = sourceSeries.filter(d => d.date >= targetStr);
      if (filtered.length === 0 && sourceSeries.length > 0 && activeMetric !== 'ipc' && activeMetric !== 'emae' && activeMetric !== 'salarios') {
        filtered = sourceSeries.slice(-24);
      }
      if (activeMetric !== 'comercio' && activeMetric !== 'canastas' && filtered.length > 0) {
        document.getElementById('indecStartDate').value = filtered[0].date;
        document.getElementById('indecEndDate').value = filtered[filtered.length - 1].date;
      }
    } else if (appState.indec.days === 'all') {
      if (activeMetric !== 'comercio' && activeMetric !== 'canastas' && data.length > 0) {
        document.getElementById('indecStartDate').value = data[0].date;
        document.getElementById('indecEndDate').value = data[data.length - 1].date;
      }
    } else if (appState.indec.days === 'manual') {
      const startStr = document.getElementById('indecStartDate').value;
      const endStr = document.getElementById('indecEndDate').value;
      filtered = sourceSeries.filter(d => d.date >= startStr && d.date <= endStr);
    }

    // 3. Renderizar gráfico (evitar rebuild si estado e inputs no cambiaron)
    const isDark = Boolean(typeof document !== 'undefined' && document.body?.classList?.contains('dark-theme'));
    const startVal = document.getElementById('indecStartDate')?.value || '';
    const endVal = document.getElementById('indecEndDate')?.value || '';
    const renderKey = `${activeMetric}|${appState.indec.days}|${startVal}|${endVal}|${filtered.length}|${isDark}`;
    if (appState.indec.chart && this._lastRenderKey === renderKey) {
      syncPendingChartTheme(appState.indec.chart);
      return;
    }
    this._lastRenderKey = renderKey;
    this.renderChart(filtered);
  },

  async fetchExtraSeries(metricKey, ids) {
    const cacheKey = `indec_extra_${metricKey}`;
    const stateProp = metricKey === 'comercio' ? 'comercioData' : 'canastasData';
    const cached = clientCache.get(cacheKey);
    if (cached && cached.length > 0) {
      appState.indec[stateProp] = cached;
      if (appState.indec.activeMetric === metricKey) {
        this._lastRenderKey = null;
        this.processAndRender();
      }
      return;
    }

    const loader = document.getElementById('loadingIndecOverlay');
    if (loader) loader.classList.remove('hidden');

    try {
      const raw = await fetchIndecSeries(ids, 1000);
      const fields = Array.isArray(raw?.meta) ? raw.meta.slice(1).map(m => m.field.id) : [];
      const parsed = (Array.isArray(raw?.data) ? raw.data : [])
        .map(row => {
          const entry = { date: row[0] };
          fields.forEach((fid, index) => {
            const rawCell = row[index + 1];
            let val = (rawCell === null || rawCell === undefined || rawCell === '') ? null : parseFloat(rawCell);
            if (val !== null && isNaN(val)) val = null;
            entry[fid] = val;
          });
          return entry;
        })
        .filter(e => e.date)
        .sort((a, b) => (a.date < b.date ? -1 : (a.date > b.date ? 1 : 0)));

      appState.indec[stateProp] = parsed;
      if (parsed.length > 0) {
        clientCache.set(cacheKey, parsed, 10 * 60 * 1000);
      }
      if (appState.indec.activeMetric === metricKey) {
        this._lastRenderKey = null;
        this.processAndRender();
      }
    } catch (error) {
      console.warn(`[INDEC] Error cargando serie ${metricKey}:`, error.message);
      showToast(`No se pudieron cargar los datos de ${metricKey === 'comercio' ? 'Balanza Comercial' : 'SMVM y Canastas'}.`, 'warning');
    } finally {
      if (loader) loader.classList.add('hidden');
    }
  },

  switchMetric(metric) {
    appState.indec.activeMetric = metric;

    const btnMap = {
      ipc: document.getElementById('btnShowIpc'),
      emae: document.getElementById('btnShowEmae'),
      salarios: document.getElementById('btnShowSalarios'),
      comercio: document.getElementById('btnShowComercio'),
      canastas: document.getElementById('btnShowCanastas')
    };

    Object.entries(btnMap).forEach(([key, btn]) => {
      if (!btn) return;
      btn.className = 'btn btn-secondary btn-sm';
      btn.style.backgroundColor = '';
      if (key === metric) {
        btn.classList.add('active', 'btn-primary');
        btn.style.backgroundColor = 'var(--theme-indec)';
      }
    });

    if (metric === 'comercio') {
      this.fetchExtraSeries('comercio', '77.3_IET_0_A_25,78.3_IIT_0_A_25,79.3_ISCT_0_A_27');
      return;
    }
    if (metric === 'canastas') {
      this.fetchExtraSeries('canastas', '57.1_SMVMM_0_M_34,58.1_MP_0_M_13,444.1_CANASTA_BATAL_0_0_20_94,444.1_CANASTA_BARIA_0_0_26_47');
      return;
    }

    this.processAndRender();
  },

  renderChart(chartData) {
    const canvas = document.getElementById('indecChart');
    if (!canvas) return;

    const ctx = canvas.getContext('2d');
    const isDark = document.body.classList.contains('dark-theme');
    const textColor = isDark ? '#94a3b8' : '#64748b';
    const gridColor = isDark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(0, 0, 0, 0.06)';

    const len = chartData.length;
    const labels = new Array(len);
    let datasets = [];

    const buildPointStyles = (arr, maxIdx, minIdx, baseColor, baseRadius = 3.5) => {
      const n = arr.length;
      const defaultR = n > 80 ? 0 : baseRadius;
      const pointRadius = new Array(n);
      const pointBackgroundColor = new Array(n);
      const pointHoverRadius = new Array(n);
      const hoverDefault = baseRadius === 3 ? 5 : 6;
      for (let i = 0; i < n; i++) {
        const isExt = (i === maxIdx || i === minIdx);
        pointRadius[i] = isExt ? 7 : defaultR;
        pointBackgroundColor[i] = isExt ? '#ffd60a' : baseColor;
        pointHoverRadius[i] = isExt ? 9 : hoverDefault;
      }
      return { pointRadius, pointBackgroundColor, pointHoverRadius };
    };

    if (appState.indec.activeMetric === 'ipc') {
      const ipcData = new Array(len);
      const nucleoData = new Array(len);
      let maxIdxG = -1, minIdxG = -1, maxValG = -Infinity, minValG = Infinity;
      let maxIdxN = -1, minIdxN = -1, maxValN = -Infinity, minValN = Infinity;

      for (let i = 0; i < len; i++) {
        const d = chartData[i];
        labels[i] = formatDate(d.date).slice(3);
        const gVal = d['145.3_INGNACUAL_DICI_M_38'];
        const nVal = d['148.3_INUCLEONAL_DICI_M_19_variacion'];
        ipcData[i] = gVal;
        nucleoData[i] = nVal;
        if (gVal !== null && gVal !== undefined && !isNaN(gVal)) {
          if (gVal > maxValG) { maxValG = gVal; maxIdxG = i; }
          if (gVal < minValG) { minValG = gVal; minIdxG = i; }
        }
        if (nVal !== null && nVal !== undefined && !isNaN(nVal)) {
          if (nVal > maxValN) { maxValN = nVal; maxIdxN = i; }
          if (nVal < minValN) { minValN = nVal; minIdxN = i; }
        }
      }

      const stylesG = buildPointStyles(ipcData, maxIdxG, minIdxG, '#bf5af2', 3.5);
      const stylesN = buildPointStyles(nucleoData, maxIdxN, minIdxN, '#f43f5e', 3);

      datasets = [
        {
          label: 'Inflación Mensual General (%)',
          data: ipcData,
          borderColor: '#bf5af2',
          backgroundColor: 'rgba(191, 90, 242, 0.15)',
          fill: true,
          tension: 0.15,
          borderWidth: 2,
          pointRadius: stylesG.pointRadius,
          pointBackgroundColor: stylesG.pointBackgroundColor,
          pointBorderColor: '#ffffff',
          pointBorderWidth: 1.5,
          pointHoverRadius: stylesG.pointHoverRadius,
          maxIdx: maxIdxG,
          minIdx: minIdxG,
          formatLabel: val => (val !== null && val !== undefined && !isNaN(val)) ? val.toFixed(1) + '%' : '-'
        },
        {
          label: 'Inflación Núcleo (%)',
          data: nucleoData,
          borderColor: '#f43f5e',
          borderDash: [5, 5],
          backgroundColor: 'transparent',
          fill: false,
          tension: 0.15,
          borderWidth: 1.5,
          pointRadius: stylesN.pointRadius,
          pointBackgroundColor: stylesN.pointBackgroundColor,
          pointBorderColor: '#ffffff',
          pointBorderWidth: 1.5,
          pointHoverRadius: stylesN.pointHoverRadius,
          maxIdx: maxIdxN,
          minIdx: minIdxN,
          formatLabel: val => (val !== null && val !== undefined && !isNaN(val)) ? val.toFixed(1) + '%' : '-'
        }
      ];
    } else if (appState.indec.activeMetric === 'emae') {
      const emaeYoYList = new Array(len);
      let maxIdx = -1, minIdx = -1, maxVal = -Infinity, minVal = Infinity;
      const parsedAll = appState.indec.parsedData;

      for (let i = 0; i < len; i++) {
        const d = chartData[i];
        labels[i] = formatDate(d.date).slice(3);
        const fullIdx = this.dateIndexMap.get(d.date);
        let yoy = null;
        if (fullIdx !== undefined && fullIdx >= 12) {
          const act = parsedAll[fullIdx]['143.3_NO_PR_2004_A_21'];
          const prev = parsedAll[fullIdx - 12]['143.3_NO_PR_2004_A_21'];
          if (act !== null && !isNaN(act) && prev !== null && !isNaN(prev) && prev > 0) {
            yoy = ((act - prev) / prev) * 100;
          }
        }
        emaeYoYList[i] = yoy;
        if (yoy !== null && !isNaN(yoy)) {
          if (yoy > maxVal) { maxVal = yoy; maxIdx = i; }
          if (yoy < minVal) { minVal = yoy; minIdx = i; }
        }
      }

      const barBgColors = new Array(len);
      const barBorderColors = new Array(len);
      for (let i = 0; i < len; i++) {
        const isExt = (i === maxIdx || i === minIdx);
        barBgColors[i] = isExt ? '#ffd60a' : 'rgba(255, 214, 10, 0.25)';
        barBorderColors[i] = isDark ? '#ffd60a' : '#d97706';
      }

      datasets = [
        {
          label: 'Crecimiento de la Actividad Económica (EMAE Interanual %)',
          data: emaeYoYList,
          borderColor: barBorderColors,
          backgroundColor: barBgColors,
          fill: true,
          type: 'bar',
          borderWidth: 1.5,
          maxIdx: maxIdx,
          minIdx: minIdx,
          formatLabel: val => (val !== null && val !== undefined && !isNaN(val)) ? val.toFixed(1) + '%' : '-'
        }
      ];
    } else if (appState.indec.activeMetric === 'salarios') {
      let baseIpc = 100;
      const ipcAcumulado = new Array(len);
      const ripteAcumulado = new Array(len);

      let ripteBaseVal = null;
      for (let i = 0; i < len; i++) {
        const v = chartData[i]['158.1_REPTE_0_0_5'];
        if (v !== null && v !== undefined && !isNaN(v) && v > 0) {
          ripteBaseVal = v;
          break;
        }
      }

      let maxIdxR = -1, minIdxR = -1, maxValR = -Infinity, minValR = Infinity;
      let maxIdxI = -1, minIdxI = -1, maxValI = -Infinity, minValI = Infinity;

      for (let i = 0; i < len; i++) {
        const d = chartData[i];
        labels[i] = formatDate(d.date).slice(3);

        if (i === 0) {
          ipcAcumulado[i] = 100;
        } else {
          const tasaIpc = d['145.3_INGNACUAL_DICI_M_38'];
          const tasaSafe = (tasaIpc !== null && tasaIpc !== undefined && !isNaN(tasaIpc)) ? tasaIpc : 0;
          baseIpc *= (1 + tasaSafe / 100);
          ipcAcumulado[i] = baseIpc;
        }

        const iVal = ipcAcumulado[i];
        if (iVal !== null && !isNaN(iVal)) {
          if (iVal > maxValI) { maxValI = iVal; maxIdxI = i; }
          if (iVal < minValI) { minValI = iVal; minIdxI = i; }
        }

        const ripteActual = d['158.1_REPTE_0_0_5'];
        const ripteVal = (ripteActual !== null && ripteActual !== undefined && !isNaN(ripteActual) && ripteBaseVal !== null && ripteBaseVal > 0)
          ? (ripteActual / ripteBaseVal) * 100
          : null;
        ripteAcumulado[i] = ripteVal;

        if (ripteVal !== null && !isNaN(ripteVal)) {
          if (ripteVal > maxValR) { maxValR = ripteVal; maxIdxR = i; }
          if (ripteVal < minValR) { minValR = ripteVal; minIdxR = i; }
        }
      }

      const ripteColor = isDark ? '#00f0ff' : '#0284c7';
      const stylesR = buildPointStyles(ripteAcumulado, maxIdxR, minIdxR, ripteColor, 3.5);
      const stylesI = buildPointStyles(ipcAcumulado, maxIdxI, minIdxI, '#bf5af2', 3.5);

      datasets = [
        {
          label: 'Evolución de Salarios RIPTE (Base 100)',
          data: ripteAcumulado,
          borderColor: ripteColor,
          backgroundColor: 'transparent',
          fill: false,
          tension: 0.1,
          borderWidth: 2.5,
          spanGaps: false,
          pointRadius: stylesR.pointRadius,
          pointBackgroundColor: stylesR.pointBackgroundColor,
          pointBorderColor: '#ffffff',
          pointBorderWidth: 1.5,
          pointHoverRadius: stylesR.pointHoverRadius,
          maxIdx: maxIdxR,
          minIdx: minIdxR,
          formatLabel: val => (val !== null && val !== undefined && !isNaN(val)) ? val.toFixed(1) : '-'
        },
        {
          label: 'Evolución del Costo de Vida IPC (Base 100)',
          data: ipcAcumulado,
          borderColor: '#bf5af2',
          backgroundColor: 'transparent',
          fill: false,
          tension: 0.1,
          borderWidth: 2.5,
          pointRadius: stylesI.pointRadius,
          pointBackgroundColor: stylesI.pointBackgroundColor,
          pointBorderColor: '#ffffff',
          pointBorderWidth: 1.5,
          pointHoverRadius: stylesI.pointHoverRadius,
          maxIdx: maxIdxI,
          minIdx: minIdxI,
          formatLabel: val => (val !== null && val !== undefined && !isNaN(val)) ? val.toFixed(1) : '-'
        }
      ];
    } else if (appState.indec.activeMetric === 'comercio') {
      const expData = new Array(len);
      const impData = new Array(len);
      const saldoData = new Array(len);

      for (let i = 0; i < len; i++) {
        const d = chartData[i];
        labels[i] = formatDate(d.date).slice(3);
        expData[i] = d['77.3_IET_0_A_25'] ?? null;
        impData[i] = d['78.3_IIT_0_A_25'] ?? null;
        saldoData[i] = d['79.3_ISCT_0_A_27'] ?? null;
      }

      datasets = [
        {
          label: 'Exportaciones FOB (Mill. USD)',
          data: expData,
          borderColor: '#30d158',
          backgroundColor: 'transparent',
          tension: 0.15,
          borderWidth: 2.5,
          pointRadius: len > 80 ? 0 : 3
        },
        {
          label: 'Importaciones CIF (Mill. USD)',
          data: impData,
          borderColor: '#f43f5e',
          backgroundColor: 'transparent',
          tension: 0.15,
          borderWidth: 2.5,
          pointRadius: len > 80 ? 0 : 3
        },
        {
          label: 'Saldo Comercial (Mill. USD)',
          data: saldoData,
          type: 'bar',
          borderColor: isDark ? '#ffd60a' : '#d97706',
          backgroundColor: isDark ? 'rgba(255, 214, 10, 0.25)' : 'rgba(217, 119, 6, 0.25)',
          borderWidth: 1.5
        }
      ];
    } else if (appState.indec.activeMetric === 'canastas') {
      const smvmData = new Array(len);
      const haberData = new Array(len);
      const cbtData = new Array(len);
      const cbaData = new Array(len);

      for (let i = 0; i < len; i++) {
        const d = chartData[i];
        labels[i] = formatDate(d.date).slice(3);
        smvmData[i] = d['57.1_SMVMM_0_M_34'] ?? null;
        haberData[i] = d['58.1_MP_0_M_13'] ?? null;
        cbtData[i] = d['444.1_CANASTA_BATAL_0_0_20_94'] ?? null;
        cbaData[i] = d['444.1_CANASTA_BARIA_0_0_26_47'] ?? null;
      }

      datasets = [
        {
          label: 'Salario Mínimo Vital y Móvil ($)',
          data: smvmData,
          borderColor: isDark ? '#00f0ff' : '#0284c7',
          backgroundColor: 'transparent',
          tension: 0.15,
          borderWidth: 2.5,
          spanGaps: true,
          pointRadius: len > 80 ? 0 : 3
        },
        {
          label: 'Haber Mínimo Jubilatorio ($)',
          data: haberData,
          borderColor: '#30d158',
          backgroundColor: 'transparent',
          tension: 0.15,
          borderWidth: 2,
          spanGaps: true,
          pointRadius: len > 80 ? 0 : 2.5
        },
        {
          label: 'Canasta Básica Total Adulto ($)',
          data: cbtData,
          borderColor: '#bf5af2',
          backgroundColor: 'transparent',
          tension: 0.15,
          borderWidth: 2.5,
          spanGaps: true,
          pointRadius: len > 80 ? 0 : 3
        },
        {
          label: 'Canasta Básica Alimentaria Adulto ($)',
          data: cbaData,
          borderColor: '#f43f5e',
          borderDash: [5, 4],
          backgroundColor: 'transparent',
          tension: 0.15,
          borderWidth: 2,
          spanGaps: true,
          pointRadius: len > 80 ? 0 : 2.5
        }
      ];
    }

    const isLargeDataset = len > LARGE_DATASET_THRESHOLD;
    const metric = appState.indec.activeMetric;

    const formatIndecTick = (v) => {
      const num = Number(v);
      if (!Number.isFinite(num)) return '-';
      if (metric === 'ipc' || metric === 'emae') {
        return `${num.toLocaleString('es-AR', { minimumFractionDigits: 1, maximumFractionDigits: 1 })}%`;
      }
      if (metric === 'salarios') {
        return num.toLocaleString('es-AR', { minimumFractionDigits: 0, maximumFractionDigits: 1 });
      }
      if (metric === 'comercio') {
        return `US$ ${formatValueCompact(num)} M`;
      }
      if (metric === 'canastas') {
        return `$ ${formatValueCompact(num)}`;
      }
      return formatValueCompact(num);
    };

    const formatIndecTooltip = (ctxItem) => {
      const val = ctxItem.raw;
      const dsLabel = ctxItem.dataset?.label || '';
      if (val === null || val === undefined || isNaN(val)) return ` ${dsLabel}: -`;
      const num = Number(val);
      let formatted;
      if (metric === 'ipc' || metric === 'emae') {
        formatted = `${num.toLocaleString('es-AR', { minimumFractionDigits: 1, maximumFractionDigits: 1 })}%`;
      } else if (metric === 'salarios') {
        formatted = num.toLocaleString('es-AR', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
      } else if (metric === 'comercio') {
        formatted = `US$ ${formatValue(num)} M`;
      } else if (metric === 'canastas') {
        formatted = `$ ${formatValue(num)}`;
      } else {
        formatted = formatValue(num);
      }
      return ` ${dsLabel}: ${formatted}`;
    };

    if (appState.indec.chart) {
      appState.indec.chart._pendingThemeDark = null;
      appState.indec.chart.data.labels = labels;
      appState.indec.chart.data.datasets = datasets;
      appState.indec.chart.options.animation = isLargeDataset ? false : undefined;
      appState.indec.chart.options.interaction = { mode: 'index', intersect: false };
      if (appState.indec.chart.options?.scales?.x?.ticks) {
        appState.indec.chart.options.scales.x.ticks.color = textColor;
      }
      if (appState.indec.chart.options?.scales?.y) {
        if (appState.indec.chart.options.scales.y.ticks) {
          appState.indec.chart.options.scales.y.ticks.color = textColor;
          appState.indec.chart.options.scales.y.ticks.callback = formatIndecTick;
        }
        if (appState.indec.chart.options.scales.y.grid) {
          appState.indec.chart.options.scales.y.grid.color = gridColor;
        }
      }
      if (appState.indec.chart.options?.plugins?.legend?.labels) {
        appState.indec.chart.options.plugins.legend.labels.color = textColor;
      }
      if (appState.indec.chart.options?.plugins?.tooltip) {
        appState.indec.chart.options.plugins.tooltip.backgroundColor = isDark ? '#0f172a' : '#ffffff';
        appState.indec.chart.options.plugins.tooltip.titleColor = isDark ? '#f8fafc' : '#0f172a';
        appState.indec.chart.options.plugins.tooltip.bodyColor = isDark ? '#94a3b8' : '#64748b';
        appState.indec.chart.options.plugins.tooltip.borderColor = gridColor;
        appState.indec.chart.options.plugins.tooltip.callbacks = {
          ...(appState.indec.chart.options.plugins.tooltip.callbacks || {}),
          label: formatIndecTooltip
        };
      }
      appState.indec.chart.update(isLargeDataset ? 'none' : 'active');
      return;
    }

    appState.indec.chart = new Chart(ctx, {
      type: 'line',
      plugins: [maxMinLabelPlugin],
      data: { labels, datasets },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: isLargeDataset ? false : undefined,
        interaction: {
          mode: 'index',
          intersect: false
        },
        plugins: {
          legend: { display: true, labels: { color: textColor, font: { family: 'Inter', size: 11 } } },
          tooltip: {
            backgroundColor: isDark ? '#0f172a' : '#ffffff',
            titleColor: isDark ? '#f8fafc' : '#0f172a',
            bodyColor: isDark ? '#94a3b8' : '#64748b',
            borderColor: gridColor,
            borderWidth: 1,
            callbacks: {
              label: formatIndecTooltip
            }
          }
        },
        scales: {
          x: { grid: { display: false }, ticks: { color: textColor, maxTicksLimit: typeof window !== 'undefined' && window.innerWidth < 600 ? 6 : 12 } },
          y: {
            grid: { color: gridColor },
            ticks: {
              color: textColor,
              callback: formatIndecTick
            }
          }
        }
      }
    });

    registerChart(appState.indec.chart);
  }
};
