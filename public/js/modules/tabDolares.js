/**
 * tabDolares.js
 * Controlador de la pestaña de Mercado Cambiario y Cotizaciones del Dólar:
 * Dólares financieros (Oficial, MEP, CCL, Blue Compra/Venta, Cripto),
 * divisas oficiales (Mayorista A3500, Euro, Real), cálculo dinámico de brechas,
 * gráfico reactivo multivariable, tabla paginada y exportación a CSV.
 */

import { fetchCotizacionesLive, fetchMercadoLive, fetchDolarBlueLive, fetchDivisasCambiarias, fetchBcraDivisas, fetchBcraDivisaHistorico, fetchBcraHistorical, fetchBymaHistorical, fetchDolarBlueHistorical, fetchDolarMepHistorical, fetchDolarOficialHistorical, fetchCriptoYaDolar } from './api.js';
import { clientCache, appState } from './state.js';
import { formatValue, formatValueCompact, formatDate, downloadBlob, escapeHtml, shiftIsoDateDays, getTodayIsoLocal } from './utils.js';
import { maxMinLabelPlugin, registerChart, syncPendingChartTheme, downloadChartPNG, LARGE_DATASET_THRESHOLD } from './charts.js';
import { showToast, updateFreshnessBadge } from './ui.js';
import { tabCripto } from './tabCripto.js';

const LIQUID_TICKERS = new Set(['AL30', 'GD30', 'GGAL', 'YPFD', 'PAMP', 'BMA', 'BBAR']);

function computeMedian(nums) {
  if (!nums || nums.length === 0) return 0;
  const sorted = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 !== 0 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function extractNumericPrice(item) {
  if (typeof item === 'number') return isNaN(item) ? 0 : item;
  if (typeof item === 'string') {
    const n = parseFloat(item);
    return isNaN(n) ? 0 : n;
  }
  if (!item || typeof item !== 'object') return 0;
  const candidates = [
    item.CCL_mark,
    item.CCL_close,
    item.MEP_mark,
    item.MEP_close,
    item.mark,
    item.close,
    item.price,
    item.valor,
    item.value,
    item.ask,
    item.bid,
    item.CCL_ask,
    item.CCL_bid
  ];
  for (let i = 0; i < candidates.length; i++) {
    const v = parseFloat(candidates[i]);
    if (!isNaN(v) && v > 0) return v;
  }
  return 0;
}

export function parseMarketPrice(data) {
  if (Array.isArray(data)) {
    const liquidPrices = [];
    const allPrices = [];
    for (let i = 0; i < data.length; i++) {
      const row = data[i];
      const p = extractNumericPrice(row);
      if (p > 0) {
        allPrices.push(p);
        const ticker = String(row?.ticker || row?.symbol || '').toUpperCase().replace(/\s+.*$/, '');
        if (LIQUID_TICKERS.has(ticker)) {
          liquidPrices.push(p);
        }
      }
    }
    if (liquidPrices.length > 0) return Number(computeMedian(liquidPrices).toFixed(2));
    if (allPrices.length > 0) return Number(computeMedian(allPrices).toFixed(2));
    return 0;
  }
  return extractNumericPrice(data);
}

const LIVE_REFRESH_INTERVAL_MS = 30 * 1000;
const LIVE_CLIENT_CACHE_TTL_MS = 15 * 1000;
const HIST_CLIENT_CACHE_TTL_MS = 15 * 60 * 1000;

function formatLocalTimeNow(isoOrDate = null) {
  const d = isoOrDate ? new Date(isoOrDate) : new Date();
  if (isNaN(d.getTime())) return '';
  return d.toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

export const tabDolares = {
  initialized: false,
  _initPromise: null,
  _listenersBound: false,
  _autoRefreshTimer: null,
  _liveRefreshInFlight: false,
  _flashRafId: null,

  async init() {
    if (this.initialized) {
      if (appState.dolares.chart) {
        syncPendingChartTheme(appState.dolares.chart);
      }
      this.renderLiveCards();
      this.startAutoRefresh();
      if (!clientCache.has('dolares_live_quotes')) {
        this.refreshLiveQuotes({ silent: true });
      }
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => {
          if (appState.dolares.chart) appState.dolares.chart.resize();
        });
      }
      return;
    }
    if (this._initPromise) return this._initPromise;

    this._initPromise = (async () => {
      if (!this._listenersBound) {
        // Rango rápido de dólares
        const ranges = document.getElementById('dolaresRanges');
        if (ranges) {
          ranges.addEventListener('click', (e) => {
            const btn = e.target.closest('.range-btn');
            if (!btn) return;
            document.querySelectorAll('#dolaresRanges .range-btn').forEach(b => b.classList.remove('active'));
            btn.classList.add('active');
            appState.dolares.days = btn.getAttribute('data-days') === 'all' ? 'all' : parseInt(btn.getAttribute('data-days'), 10);
            appState.dolares.tablePage = 1;
            this.renderChart();
          });
        }

        const applyDatesBtn = document.getElementById('applyDolaresDatesBtn');
        if (applyDatesBtn) {
          applyDatesBtn.addEventListener('click', () => this.applyManualDatesFilter());
        }

        const btnPrices = document.getElementById('btnShowDolarChart');
        const btnBrecha = document.getElementById('btnShowBrechaChart');
        const btnExport = document.getElementById('exportDolaresCsvBtn');
        const btnDownload = document.getElementById('btnDownloadDolaresChart');
        const btnRefreshNow = document.getElementById('btnRefreshDolaresNow');
        const toggleAuto = document.getElementById('toggleDolaresAutoRefresh');

        if (btnPrices) btnPrices.addEventListener('click', () => this.switchView('prices'));
        if (btnBrecha) btnBrecha.addEventListener('click', () => this.switchView('brecha'));
        if (btnExport) btnExport.addEventListener('click', () => this.exportToCsv());
        if (btnDownload) {
          btnDownload.addEventListener('click', () => {
            downloadChartPNG(appState.dolares.chart, `dolares_${appState.dolares.activeView}.png`);
          });
        }
        if (btnRefreshNow) {
          btnRefreshNow.addEventListener('click', () => this.refreshLiveQuotes({ forceRefresh: true, silent: false }));
        }
        if (toggleAuto) {
          toggleAuto.checked = appState.dolares.autoRefresh !== false;
          toggleAuto.addEventListener('change', () => {
            appState.dolares.autoRefresh = Boolean(toggleAuto.checked);
            if (appState.dolares.autoRefresh) {
              this.startAutoRefresh();
              showToast('Actualización automática de cotizaciones activada (cada 30 s).', 'info');
            } else {
              this.stopAutoRefresh();
              showToast('Actualización automática pausada. Usa "Actualizar ahora" cuando necesites.', 'info');
            }
          });
        }

        // Checkboxes de visualización
        ['chkOficial', 'chkMep', 'chkBlueCompra', 'chkBlueVenta'].forEach(id => {
          const el = document.getElementById(id);
          if (el) el.addEventListener('change', () => this.renderChart());
        });

        // Paginación
        const btnPrev = document.getElementById('btnPrevDolaresPage');
        const btnNext = document.getElementById('btnNextDolaresPage');
        if (btnPrev) btnPrev.addEventListener('click', () => this.changeTablePage(-1));
        if (btnNext) btnNext.addEventListener('click', () => this.changeTablePage(1));

        // Panel bajo demanda de Divisas Internacionales BCRA (Cambiarias v1.0)
        const btnLoadDivisas = document.getElementById('btnLoadBcraDivisas');
        const selDivisa = document.getElementById('bcraDivisaSelect');
        if (btnLoadDivisas) {
          btnLoadDivisas.addEventListener('click', () => this.loadBcraDivisasCatalog());
        }
        if (selDivisa) {
          selDivisa.addEventListener('change', (e) => {
            const code = e?.target?.value || '';
            if (code) this.loadBcraDivisaHistory(code);
          });
        }

        this._listenersBound = true;
      }

      await this.fetchData();
      this.initialized = true;
      this.startAutoRefresh();
    })().finally(() => {
      this._initPromise = null;
    });

    return this._initPromise;
  },

  startAutoRefresh() {
    this.stopAutoRefresh();
    if (!appState.dolares.autoRefresh) return;
    if (typeof setInterval !== 'function') return;

    this._autoRefreshTimer = setInterval(() => {
      const isHidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
      if (isHidden || appState.activeTab !== 'dolares' || !appState.dolares.autoRefresh) {
        return;
      }
      this.refreshLiveQuotes({ forceRefresh: false, silent: true });
    }, LIVE_REFRESH_INTERVAL_MS);
    if (this._autoRefreshTimer && typeof this._autoRefreshTimer.unref === 'function') {
      this._autoRefreshTimer.unref();
    }
  },

  stopAutoRefresh() {
    if (this._autoRefreshTimer) {
      clearInterval(this._autoRefreshTimer);
      this._autoRefreshTimer = null;
    }
  },

  updateLiveTimestampUI(fetchedAt = null, isFallback = false) {
    const timeStr = formatLocalTimeNow(fetchedAt || appState.dolares.liveFetchedAt || new Date());
    const elUpdated = document.getElementById('dolaresLastUpdated');
    if (elUpdated) {
      elUpdated.textContent = isFallback
        ? `Respaldo • ${timeStr}`
        : `Actualizado ${timeStr}`;
    }
    this.updateDolaresFreshness(
      isFallback ? `Mercado • Respaldo (${timeStr})` : `Mercado • En vivo (${timeStr})`,
      isFallback
    );
  },

  async refreshLiveQuotes({ forceRefresh = false, silent = false } = {}) {
    if (this._liveRefreshInFlight) return;
    if (!forceRefresh) {
      const cachedLive = clientCache.get('dolares_live_quotes');
      if (cachedLive) {
        appState.dolares.live = { ...appState.dolares.live, ...cachedLive.live };
        appState.dolares.liveSources = cachedLive.sources || {};
        appState.dolares.liveFetchedAt = cachedLive.fetchedAt;
        this.renderLiveCards();
        this.updateLiveTimestampUI(cachedLive.fetchedAt, Boolean(cachedLive.isFallback));
        return;
      }
    }

    this._liveRefreshInFlight = true;
    const btnRefresh = document.getElementById('btnRefreshDolaresNow');
    if (btnRefresh) {
      btnRefresh.disabled = true;
      btnRefresh.classList.add('is-refreshing');
    }

    const prevLive = { ...appState.dolares.live };
    let usedFallback = false;

    try {
      const res = await fetchCotizacionesLive({ forceRefresh });
      if (res && res.live) {
        const l = res.live;
        if (l.oficial > 0) appState.dolares.live.oficial = l.oficial;
        if (l.mep > 0) appState.dolares.live.mep = l.mep;
        if (l.ccl > 0) appState.dolares.live.ccl = l.ccl;
        if (l.blueCompra > 0) appState.dolares.live.blueCompra = l.blueCompra;
        if (l.blueVenta > 0) {
          appState.dolares.live.blueVenta = l.blueVenta;
          appState.dolares.live.blue = l.blueVenta;
        }
        if (l.mayorista > 0) appState.dolares.live.mayorista = l.mayorista;
        if (l.euro > 0) appState.dolares.live.euro = l.euro;
        if (l.real > 0) appState.dolares.live.real = l.real;
        if (l.cripto > 0) appState.dolares.live.cripto = l.cripto;
        appState.dolares.liveSources = res.sources || {};
        appState.dolares.liveUpdatedAt = res.updatedAt || null;
        appState.dolares.liveFetchedAt = res.fetchedAt || new Date().toISOString();
        usedFallback = Boolean(res.isFallback);

        clientCache.set('dolares_live_quotes', {
          live: { ...appState.dolares.live },
          sources: appState.dolares.liveSources,
          updatedAt: appState.dolares.liveUpdatedAt,
          fetchedAt: appState.dolares.liveFetchedAt,
          isFallback: usedFallback
        }, LIVE_CLIENT_CACHE_TTL_MS);

        this.renderLiveCards(prevLive);
        if (l.cripto > 0) {
          tabCripto.updateDolarCriptoCard({
            oficial: { venta: appState.dolares.live.oficial, precio: appState.dolares.live.oficial },
            cripto: { venta: l.cripto, precio: l.cripto },
            mep: { venta: appState.dolares.live.mep }
          });
        } else {
          tabCripto.updateDolarCriptoCard();
        }
        this.updateLiveTimestampUI(appState.dolares.liveFetchedAt, usedFallback);

        if (!silent) {
          showToast('Cotizaciones en vivo actualizadas.', 'success');
        }
      }
    } catch (err) {
      console.warn('[Dólares Live] Error en actualización rápida:', err.message);
      if (!silent) {
        showToast('No se pudieron refrescar todas las cotizaciones en vivo.', 'warning');
      }
    } finally {
      this._liveRefreshInFlight = false;
      if (btnRefresh) {
        btnRefresh.disabled = false;
        btnRefresh.classList.remove('is-refreshing');
      }
    }
  },

  applyManualDatesFilter() {
    const startStr = document.getElementById('dolaresStartDate').value;
    const endStr = document.getElementById('dolaresEndDate').value;
    if (!startStr || !endStr) {
      showToast('Selecciona ambas fechas.', 'warning');
      return;
    }
    if (startStr > endStr) {
      showToast('Fecha de inicio posterior a la fecha de fin.', 'warning');
      return;
    }
    document.querySelectorAll('#dolaresRanges .range-btn').forEach(b => b.classList.remove('active'));
    appState.dolares.days = 'manual';
    appState.dolares.tablePage = 1;
    this.renderChart();
  },

  rebuildHistoricalIndex() {
    const hist = appState.dolares.historical;
    const mepData = hist.mep || [];
    const oficialData = hist.oficial || [];
    const blueData = hist.blue || [];

    const allDatesSet = new Set();
    const mepMap = new Map();
    const mepIndexMap = new Map();
    for (let i = 0; i < mepData.length; i++) {
      const d = mepData[i];
      allDatesSet.add(d.date);
      mepMap.set(d.date, d.value);
      mepIndexMap.set(d.date, i);
    }

    const oficialMap = new Map();
    const oficialIndexMap = new Map();
    for (let i = 0; i < oficialData.length; i++) {
      const d = oficialData[i];
      allDatesSet.add(d.date);
      oficialMap.set(d.date, d.value);
      oficialIndexMap.set(d.date, i);
    }

    const blueMap = new Map();
    for (let i = 0; i < blueData.length; i++) {
      const d = blueData[i];
      allDatesSet.add(d.date);
      blueMap.set(d.date, { compra: d.compra, venta: d.venta });
    }

    hist.dates = Array.from(allDatesSet).sort();
    hist.mepMap = mepMap;
    hist.oficialMap = oficialMap;
    hist.blueMap = blueMap;
    hist.mepIndexMap = mepIndexMap;
    hist.oficialIndexMap = oficialIndexMap;
  },

  updateDolaresFreshness(text, isFallback = false) {
    const badge = document.getElementById('dolaresFreshnessBadge');
    const txt = document.getElementById('dolaresFreshnessText');
    if (badge && txt) {
      txt.textContent = text;
      badge.classList.toggle('fallback', Boolean(isFallback));
      badge.classList.remove('hidden');
    }
    updateFreshnessBadge(text, isFallback);
  },

  applyDateInputsFromCache() {
    const allAvailableDates = appState.dolares.historical.dates || [];
    if (allAvailableDates.length > 0) {
      const startInput = document.getElementById('dolaresStartDate');
      const endInput = document.getElementById('dolaresEndDate');
      if (startInput && endInput) {
        startInput.min = allAvailableDates[0];
        startInput.max = allAvailableDates[allAvailableDates.length - 1];
        endInput.min = allAvailableDates[0];
        endInput.max = allAvailableDates[allAvailableDates.length - 1];

        const daysCount = typeof appState.dolares.days === 'number' ? appState.dolares.days : 90;
        const tStr = shiftIsoDateDays(getTodayIsoLocal(), -daysCount);
        const validStart = allAvailableDates.find(d => d >= tStr) || allAvailableDates[0];
        startInput.value = validStart;
        endInput.value = allAvailableDates[allAvailableDates.length - 1];
      }
    }
  },

  async fetchData({ forceRefresh = false } = {}) {
    const cachedHist = !forceRefresh ? clientCache.get('dolares_historical_series') : null;
    const cachedLive = !forceRefresh ? clientCache.get('dolares_live_quotes') : null;

    if (cachedHist && cachedLive) {
      appState.dolares.live = { ...appState.dolares.live, ...cachedLive.live };
      appState.dolares.historical = cachedHist;
      if (!appState.dolares.historical.mepMap || !appState.dolares.historical.dates?.length) {
        this.rebuildHistoricalIndex();
      }
      this.renderLiveCards();
      tabCripto.updateDolarCriptoCard(
        appState.dolares.live.cripto > 0
          ? { oficial: { venta: appState.dolares.live.oficial }, cripto: { venta: appState.dolares.live.cripto } }
          : null
      );
      this.applyDateInputsFromCache();
      this.renderChart();
      this.updateLiveTimestampUI(cachedLive.fetchedAt, Boolean(cachedLive.isFallback));
      const cachedLoader = document.getElementById('loadingDolaresOverlay');
      if (cachedLoader) cachedLoader.classList.add('hidden');
      return;
    }

    const loader = document.getElementById('loadingDolaresOverlay');
    if (loader) loader.classList.remove('hidden');

    try {
      const to = Math.floor(Date.now() / 1000);
      const from = to - (365 * 24 * 60 * 60);

      // Disparar endpoint consolidado de cotizaciones vivas + históricos en paralelo
      const [
        liveConsolidadoRes,
        oficialHistBcraRes,
        blueHistRes,
        mepHistArgRes,
        oficialHistArgRes
      ] = await Promise.allSettled([
        fetchCotizacionesLive({ forceRefresh }),
        cachedHist ? Promise.resolve(null) : fetchBcraHistorical(4),
        cachedHist ? Promise.resolve(null) : fetchDolarBlueHistorical(),
        cachedHist ? Promise.resolve(null) : fetchDolarMepHistorical(),
        cachedHist ? Promise.resolve(null) : fetchDolarOficialHistorical()
      ]);

      let parsedOficial = cachedHist ? cachedHist.oficial : [];
      let parsedMep = cachedHist ? cachedHist.mep : [];
      let parsedBlue = cachedHist ? cachedHist.blue : [];
      const mepDateMap = new Map();

      if (!cachedHist) {
        const oficialHistBcra = oficialHistBcraRes.status === 'fulfilled' ? oficialHistBcraRes.value : [];
        const blueHist = blueHistRes.status === 'fulfilled' ? blueHistRes.value : [];
        const mepHistArg = mepHistArgRes.status === 'fulfilled' ? mepHistArgRes.value : [];
        const oficialHistArg = oficialHistArgRes.status === 'fulfilled' ? oficialHistArgRes.value : [];

        const oficialDateMap = new Map();
        if (Array.isArray(oficialHistArg)) {
          oficialHistArg.forEach(item => {
            const val = parseFloat(item.venta || item.compra || item.valor || 0);
            if (item.fecha && !isNaN(val) && val > 0) {
              oficialDateMap.set(item.fecha, val);
            }
          });
        }
        if (Array.isArray(oficialHistBcra)) {
          oficialHistBcra.forEach(item => {
            if (item.date && item.value > 0) {
              oficialDateMap.set(item.date, item.value);
            }
          });
        }
        parsedOficial = [];
        oficialDateMap.forEach((value, date) => parsedOficial.push({ date, value }));
        parsedOficial.sort((a, b) => (a.date < b.date ? -1 : (a.date > b.date ? 1 : 0)));

        if (Array.isArray(mepHistArg)) {
          mepHistArg.forEach(item => {
            const val = parseFloat(item.venta || item.compra || item.valor || 0);
            if (item.fecha && !isNaN(val) && val > 0) {
              mepDateMap.set(item.fecha, val);
            }
          });
        }
        parsedMep = [];
        mepDateMap.forEach((value, date) => parsedMep.push({ date, value }));
        parsedMep.sort((a, b) => (a.date < b.date ? -1 : (a.date > b.date ? 1 : 0)));

        parsedBlue = [];
        const rawBlue = Array.isArray(blueHist) ? blueHist : [];
        rawBlue.forEach(item => {
          const valCompra = parseFloat(item.compra);
          const valVenta = parseFloat(item.venta);
          if (item.fecha && !isNaN(valVenta)) {
            parsedBlue.push({
              date: item.fecha,
              compra: isNaN(valCompra) ? valVenta * 0.985 : valCompra,
              venta: valVenta
            });
          }
        });
        parsedBlue.sort((a, b) => (a.date < b.date ? -1 : (a.date > b.date ? 1 : 0)));
      }

      const latestOficialHist = parsedOficial.length > 0 ? parsedOficial[parsedOficial.length - 1].value : 0;
      const latestMepHist = parsedMep.length > 0 ? parsedMep[parsedMep.length - 1].value : 0;
      const latestBlueHist = parsedBlue.length > 0 ? parsedBlue[parsedBlue.length - 1] : null;

      let usedFallback = false;
      let criptoCardPayload = null;

      if (liveConsolidadoRes.status === 'fulfilled' && liveConsolidadoRes.value?.live) {
        const res = liveConsolidadoRes.value;
        const l = res.live;
        usedFallback = Boolean(res.isFallback);

        appState.dolares.live.oficial = l.oficial > 0 ? l.oficial : latestOficialHist;
        appState.dolares.live.mep = l.mep > 0 ? l.mep : latestMepHist;
        appState.dolares.live.ccl = l.ccl > 0 ? l.ccl : 0;
        appState.dolares.live.blueCompra = l.blueCompra > 0 ? l.blueCompra : (latestBlueHist?.compra || 0);
        appState.dolares.live.blueVenta = l.blueVenta > 0 ? l.blueVenta : (latestBlueHist?.venta || 0);
        appState.dolares.live.blue = appState.dolares.live.blueVenta;
        appState.dolares.live.mayorista = l.mayorista > 0 ? l.mayorista : 0;
        appState.dolares.live.euro = l.euro > 0 ? l.euro : 0;
        appState.dolares.live.real = l.real > 0 ? l.real : 0;
        appState.dolares.live.cripto = l.cripto > 0 ? l.cripto : 0;
        appState.dolares.liveSources = res.sources || {};
        appState.dolares.liveUpdatedAt = res.updatedAt || null;
        appState.dolares.liveFetchedAt = res.fetchedAt || new Date().toISOString();

        if (l.cripto > 0) {
          criptoCardPayload = {
            oficial: { venta: appState.dolares.live.oficial, precio: appState.dolares.live.oficial },
            cripto: { venta: l.cripto, precio: l.cripto },
            mep: { venta: appState.dolares.live.mep }
          };
        }
      } else {
        // Fallback legado individual si el endpoint consolidado fallara
        usedFallback = true;
        const [mepRes, cclRes, blueRes, cambRes, criptoRes] = await Promise.allSettled([
          fetchMercadoLive('mep', { forceRefresh }),
          fetchMercadoLive('ccl', { forceRefresh }),
          fetchDolarBlueLive({ forceRefresh }),
          fetchDivisasCambiarias({ forceRefresh }),
          fetchCriptoYaDolar({ forceRefresh })
        ]);
        const mepRaw = mepRes.status === 'fulfilled' ? mepRes.value : null;
        const cclRaw = cclRes.status === 'fulfilled' ? cclRes.value : null;
        const blueData = blueRes.status === 'fulfilled' ? blueRes.value : null;
        const cambData = cambRes.status === 'fulfilled' ? cambRes.value : null;
        const criptoRaw = criptoRes.status === 'fulfilled' ? (criptoRes.value?.results || criptoRes.value) : null;
        criptoCardPayload = criptoRaw;

        const oficialVar = appState.bcra.variables.find(v => String(v.idVariable || v.id) === '4');
        const liveOficial = Number(criptoRaw?.oficial?.venta || criptoRaw?.oficial?.precio || 0) || parseFloat(oficialVar?.ultValorInformado) || latestOficialHist || 0;
        appState.dolares.live.oficial = liveOficial;
        appState.dolares.live.mep = parseMarketPrice(mepRaw) || Number(criptoRaw?.mep?.venta || criptoRaw?.mep?.precio || 0) || latestMepHist || 0;
        appState.dolares.live.ccl = parseMarketPrice(cclRaw) || Number(criptoRaw?.ccl?.venta || criptoRaw?.ccl?.precio || 0) || 0;
        appState.dolares.live.blueCompra = parseFloat(blueData?.compra || criptoRaw?.blue?.compra || latestBlueHist?.compra || 0);
        appState.dolares.live.blueVenta = parseFloat(blueData?.venta || criptoRaw?.blue?.venta || latestBlueHist?.venta || 0);
        appState.dolares.live.blue = appState.dolares.live.blueVenta;

        const results = Array.isArray(cambData?.results?.detalle) ? cambData.results.detalle : (Array.isArray(cambData?.results) ? cambData.results : []);
        const usdMay = results.find(d => d.codigoMoneda === 'USD' || d.codigo === 'A3500');
        const eurOf = results.find(d => d.codigoMoneda === 'EUR');
        const brlOf = results.find(d => d.codigoMoneda === 'BRL');
        appState.dolares.live.mayorista = parseFloat(usdMay?.tipoCotizacion || usdMay?.tipoCambioVendedor || 0);
        appState.dolares.live.euro = parseFloat(eurOf?.tipoCotizacion || eurOf?.tipoCambioVendedor || 0);
        appState.dolares.live.real = parseFloat(brlOf?.tipoCotizacion || brlOf?.tipoCambioVendedor || 0);
        appState.dolares.liveFetchedAt = new Date().toISOString();
      }

      if (!cachedHist) {
        appState.dolares.historical.oficial = parsedOficial;
        appState.dolares.historical.mep = parsedMep;
        appState.dolares.historical.blue = parsedBlue;
        this.rebuildHistoricalIndex();
        clientCache.set('dolares_historical_series', appState.dolares.historical, HIST_CLIENT_CACHE_TTL_MS);
      }

      clientCache.set('dolares_live_quotes', {
        live: { ...appState.dolares.live },
        sources: appState.dolares.liveSources,
        updatedAt: appState.dolares.liveUpdatedAt,
        fetchedAt: appState.dolares.liveFetchedAt,
        isFallback: usedFallback
      }, LIVE_CLIENT_CACHE_TTL_MS);

      this.renderLiveCards();
      await Promise.resolve(tabCripto.updateDolarCriptoCard(criptoCardPayload)).catch(() => {});
      this.applyDateInputsFromCache();
      this.renderChart();
      this.updateLiveTimestampUI(appState.dolares.liveFetchedAt, usedFallback);
      showToast('Cotizaciones y brecha cambiaria actualizadas.', 'success');

      if (!cachedHist) {
        this.enrichWithBymaHistorical(mepDateMap, from, to);
      }
    } catch (error) {
      console.error(error);
      showToast('Error al obtener cotizaciones del mercado.', 'danger');
    } finally {
      if (loader) loader.classList.add('hidden');
    }
  },

  async enrichWithBymaHistorical(mepDateMap, from, to) {
    try {
      const [al30Res, al30dRes] = await Promise.allSettled([
        fetchBymaHistorical('AL30 24HS', from, to),
        fetchBymaHistorical('AL30D 24HS', from, to)
      ]);
      const al30Hist = al30Res.status === 'fulfilled' ? al30Res.value : null;
      const al30dHist = al30dRes.status === 'fulfilled' ? al30dRes.value : null;

      if (al30Hist?.t?.length && al30dHist?.t?.length) {
        const al30dByDate = new Map();
        al30dHist.t.forEach((ts, idx) => {
          const dStr = new Date(ts * 1000).toISOString().split('T')[0];
          const val = al30dHist.c[idx];
          if (val && val > 0) al30dByDate.set(dStr, val);
        });

        let enrichedCount = 0;
        al30Hist.t.forEach((ts, idx) => {
          const dStr = new Date(ts * 1000).toISOString().split('T')[0];
          const pes = al30Hist.c[idx];
          const usd = al30dByDate.get(dStr);
          if (pes && usd && usd > 0) {
            mepDateMap.set(dStr, pes / usd);
            enrichedCount++;
          }
        });

        if (enrichedCount > 0) {
          const updatedMep = [];
          mepDateMap.forEach((value, date) => updatedMep.push({ date, value }));
          updatedMep.sort((a, b) => (a.date < b.date ? -1 : (a.date > b.date ? 1 : 0)));
          appState.dolares.historical.mep = updatedMep;
          this.rebuildHistoricalIndex();
          clientCache.set('dolares_historical_series', appState.dolares.historical, HIST_CLIENT_CACHE_TTL_MS);
          if (appState.activeTab === 'dolares') {
            this.renderChart();
          }
        }
      }
    } catch (_) {
      // Enriquecimiento opcional silencioso
    }
  },

  renderLiveCards(prevLive = null) {
    const live = appState.dolares.live;

    const elOficial = document.getElementById('dolarOficialValue');
    const elMep = document.getElementById('dolarMepValue');
    const elCcl = document.getElementById('dolarCclValue');
    const elBlueCompra = document.getElementById('dolarBlueCompraValue');
    const elBlueVenta = document.getElementById('dolarBlueVentaValue');
    const elMayorista = document.getElementById('dolarMayoristaValue');
    const elEuro = document.getElementById('euroOficialValue');
    const elReal = document.getElementById('realOficialValue');

    const toFlash = [];
    const queueFlashIfChanged = (el, oldVal, newVal) => {
      if (!el || !prevLive || !oldVal || !newVal || oldVal === newVal) return;
      if (el.classList) {
        toFlash.push(el);
      }
    };

    const fmtPrice = (v) => (v && v > 0 ? `$${formatValue(v)}` : '-');
    if (elOficial) { elOficial.textContent = fmtPrice(live.oficial); queueFlashIfChanged(elOficial, prevLive?.oficial, live.oficial); }
    if (elMep) { elMep.textContent = fmtPrice(live.mep); queueFlashIfChanged(elMep, prevLive?.mep, live.mep); }
    if (elCcl) { elCcl.textContent = fmtPrice(live.ccl); queueFlashIfChanged(elCcl, prevLive?.ccl, live.ccl); }
    if (elBlueCompra) { elBlueCompra.textContent = fmtPrice(live.blueCompra); queueFlashIfChanged(elBlueCompra, prevLive?.blueCompra, live.blueCompra); }
    if (elBlueVenta) { elBlueVenta.textContent = fmtPrice(live.blueVenta); queueFlashIfChanged(elBlueVenta, prevLive?.blueVenta, live.blueVenta); }
    if (elMayorista) { elMayorista.textContent = fmtPrice(live.mayorista); queueFlashIfChanged(elMayorista, prevLive?.mayorista, live.mayorista); }
    if (elEuro) { elEuro.textContent = fmtPrice(live.euro); queueFlashIfChanged(elEuro, prevLive?.euro, live.euro); }
    if (elReal) { elReal.textContent = fmtPrice(live.real); queueFlashIfChanged(elReal, prevLive?.real, live.real); }

    if (toFlash.length > 0) {
      if (this._flashRafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(this._flashRafId);
        this._flashRafId = null;
      }
      for (let i = 0; i < toFlash.length; i++) {
        toFlash[i].classList.remove('kpi-value-flash');
      }
      if (typeof requestAnimationFrame === 'function') {
        this._flashRafId = requestAnimationFrame(() => {
          this._flashRafId = null;
          for (let i = 0; i < toFlash.length; i++) {
            toFlash[i].classList.add('kpi-value-flash');
          }
        });
      } else {
        for (let i = 0; i < toFlash.length; i++) {
          toFlash[i].classList.add('kpi-value-flash');
        }
      }
    }

    const fmtBrecha = (target) => (live.oficial > 0 && target > 0)
      ? `Brecha: ${(((target - live.oficial) / live.oficial) * 100).toFixed(1)}%`
      : 'Brecha: -%';

    const elBrechaMep = document.getElementById('brechaMepValue');
    const elBrechaCcl = document.getElementById('brechaCclValue');
    const elBrechaBlue = document.getElementById('brechaBlueValue');

    if (elBrechaMep) elBrechaMep.textContent = fmtBrecha(live.mep);
    if (elBrechaCcl) elBrechaCcl.textContent = fmtBrecha(live.ccl);
    if (elBrechaBlue) elBrechaBlue.textContent = fmtBrecha(live.blueVenta);
  },

  switchView(view) {
    appState.dolares.activeView = view;

    const btnPrices = document.getElementById('btnShowDolarChart');
    const btnBrecha = document.getElementById('btnShowBrechaChart');
    const selectorContainer = document.getElementById('dolarSelectorContainer');

    if (btnPrices) {
      btnPrices.className = 'btn btn-secondary btn-sm';
      btnPrices.style.backgroundColor = '';
    }
    if (btnBrecha) {
      btnBrecha.className = 'btn btn-secondary btn-sm';
      btnBrecha.style.backgroundColor = '';
    }

    if (view === 'prices') {
      if (btnPrices) {
        btnPrices.classList.add('active', 'btn-primary');
        btnPrices.style.backgroundColor = 'var(--theme-dolares)';
      }
      if (selectorContainer) selectorContainer.classList.remove('hidden');
    } else {
      if (btnBrecha) {
        btnBrecha.classList.add('active', 'btn-primary');
        btnBrecha.style.backgroundColor = 'var(--theme-dolares)';
      }
      if (selectorContainer) selectorContainer.classList.add('hidden');
    }

    appState.dolares.tablePage = 1;
    this.renderChart();
  },

  renderChart() {
    const canvas = document.getElementById('dolaresChart');
    if (!canvas) return;

    const ctx = canvas.getContext('2d');
    const isDark = document.body.classList.contains('dark-theme');
    const textColor = isDark ? '#94a3b8' : '#64748b';
    const gridColor = isDark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(0, 0, 0, 0.06)';
    const oficialColor = isDark ? '#ffffff' : '#0f172a';

    const hist = appState.dolares.historical;
    if (!hist.mepMap || !hist.dates?.length) {
      this.rebuildHistoricalIndex();
    }

    const allChronologicalDates = hist.dates || [];
    if (allChronologicalDates.length === 0) {
      this.renderTable([], new Map(), new Map(), new Map());
      return;
    }

    let startStr = document.getElementById('dolaresStartDate')?.value;
    let endStr = document.getElementById('dolaresEndDate')?.value;

    if (appState.dolares.days !== 'all' && appState.dolares.days !== 'manual') {
      const targetStr = shiftIsoDateDays(getTodayIsoLocal(), -appState.dolares.days);
      startStr = allChronologicalDates.find(d => d >= targetStr) || allChronologicalDates[0];
      endStr = allChronologicalDates[allChronologicalDates.length - 1];
      const startEl = document.getElementById('dolaresStartDate');
      const endEl = document.getElementById('dolaresEndDate');
      if (startEl) startEl.value = startStr;
      if (endEl) endEl.value = endStr;
    } else if (appState.dolares.days === 'all') {
      startStr = allChronologicalDates[0];
      endStr = allChronologicalDates[allChronologicalDates.length - 1];
      const startEl = document.getElementById('dolaresStartDate');
      const endEl = document.getElementById('dolaresEndDate');
      if (startEl) startEl.value = startStr;
      if (endEl) endEl.value = endStr;
    }

    const dates = [];
    for (let i = 0; i < allChronologicalDates.length; i++) {
      const d = allChronologicalDates[i];
      if (startStr && d < startStr) continue;
      if (endStr && d > endStr) continue;
      dates.push(d);
    }

    const mepMap = hist.mepMap;
    const oficialMap = hist.oficialMap;
    const blueMap = hist.blueMap;

    this.renderTable(dates, mepMap, oficialMap, blueMap);

    const len = dates.length;
    const labels = new Array(len);
    for (let i = 0; i < len; i++) {
      labels[i] = formatDate(dates[i]);
    }

    const buildSeriesStats = (getter, baseColor, defaultRadius = 3.5) => {
      const data = new Array(len);
      let maxIdx = -1;
      let minIdx = -1;
      let maxVal = -Infinity;
      let minVal = Infinity;

      for (let i = 0; i < len; i++) {
        const val = getter(dates[i]);
        data[i] = val;
        if (val !== null && val !== undefined && !isNaN(val)) {
          if (val > maxVal) { maxVal = val; maxIdx = i; }
          if (val < minVal) { minVal = val; minIdx = i; }
        }
      }

      const normalR = len > 80 ? 0 : defaultRadius;
      const hoverNormalR = defaultRadius === 3 ? 5 : 6;
      const pointRadius = new Array(len);
      const pointBackgroundColor = new Array(len);
      const pointHoverRadius = new Array(len);

      for (let i = 0; i < len; i++) {
        const isExt = (i === maxIdx || i === minIdx);
        pointRadius[i] = isExt ? 7 : normalR;
        pointBackgroundColor[i] = isExt ? '#ffd60a' : baseColor;
        pointHoverRadius[i] = isExt ? 9 : hoverNormalR;
      }

      return { data, maxIdx, minIdx, pointRadius, pointBackgroundColor, pointHoverRadius };
    };

    let datasets = [];

    const showOficial = document.getElementById('chkOficial')?.checked ?? true;
    const showMep = document.getElementById('chkMep')?.checked ?? true;
    const showBlueCompra = document.getElementById('chkBlueCompra')?.checked ?? true;
    const showBlueVenta = document.getElementById('chkBlueVenta')?.checked ?? true;

    if (appState.dolares.activeView === 'prices') {
      if (showMep) {
        const s = buildSeriesStats(d => mepMap.has(d) ? mepMap.get(d) : null, '#30d158', 3.5);
        datasets.push({
          label: 'Dólar MEP ($)',
          data: s.data,
          borderColor: '#30d158',
          backgroundColor: 'rgba(48, 209, 88, 0.1)',
          fill: true,
          tension: 0.1,
          borderWidth: 2.5,
          spanGaps: true,
          pointRadius: s.pointRadius,
          pointBackgroundColor: s.pointBackgroundColor,
          pointBorderColor: '#ffffff',
          pointBorderWidth: 1.5,
          pointHoverRadius: s.pointHoverRadius,
          maxIdx: s.maxIdx,
          minIdx: s.minIdx,
          formatLabel: val => '$' + formatValue(val)
        });
      }

      if (showOficial) {
        const s = buildSeriesStats(d => oficialMap.has(d) ? oficialMap.get(d) : null, oficialColor, 3);
        datasets.push({
          label: 'Dólar Oficial BNA ($)',
          data: s.data,
          borderColor: oficialColor,
          backgroundColor: 'transparent',
          fill: false,
          tension: 0.1,
          borderWidth: 2,
          spanGaps: true,
          pointRadius: s.pointRadius,
          pointBackgroundColor: s.pointBackgroundColor,
          pointBorderColor: '#ffffff',
          pointBorderWidth: 1.5,
          pointHoverRadius: s.pointHoverRadius,
          maxIdx: s.maxIdx,
          minIdx: s.minIdx,
          formatLabel: val => '$' + formatValue(val)
        });
      }

      if (showBlueCompra) {
        const s = buildSeriesStats(d => blueMap.has(d) ? blueMap.get(d).compra : null, '#0a84ff', 3);
        datasets.push({
          label: 'Dólar Blue Compra ($)',
          data: s.data,
          borderColor: '#0a84ff',
          backgroundColor: 'transparent',
          fill: false,
          tension: 0.1,
          borderWidth: 2,
          spanGaps: true,
          pointRadius: s.pointRadius,
          pointBackgroundColor: s.pointBackgroundColor,
          pointBorderColor: '#ffffff',
          pointBorderWidth: 1.5,
          pointHoverRadius: s.pointHoverRadius,
          maxIdx: s.maxIdx,
          minIdx: s.minIdx,
          formatLabel: val => '$' + formatValue(val)
        });
      }

      if (showBlueVenta) {
        const s = buildSeriesStats(d => blueMap.has(d) ? blueMap.get(d).venta : null, '#5e5ce6', 3.5);
        datasets.push({
          label: 'Dólar Blue Venta ($)',
          data: s.data,
          borderColor: '#5e5ce6',
          backgroundColor: 'rgba(94, 92, 230, 0.1)',
          fill: true,
          tension: 0.1,
          borderWidth: 2.5,
          spanGaps: true,
          pointRadius: s.pointRadius,
          pointBackgroundColor: s.pointBackgroundColor,
          pointBorderColor: '#ffffff',
          pointBorderWidth: 1.5,
          pointHoverRadius: s.pointHoverRadius,
          maxIdx: s.maxIdx,
          minIdx: s.minIdx,
          formatLabel: val => '$' + formatValue(val)
        });
      }
    } else {
      const brechaColor = isDark ? '#ffd60a' : '#d97706';
      const s = buildSeriesStats(d => {
        const mepVal = mepMap.get(d);
        const oficialPrice = oficialMap.get(d);
        if (mepVal > 0 && oficialPrice > 0) {
          return ((mepVal - oficialPrice) / oficialPrice) * 100;
        }
        return null;
      }, brechaColor, 3.5);

      datasets = [
        {
          label: 'Brecha Cambiaria (%)',
          data: s.data,
          borderColor: brechaColor,
          backgroundColor: isDark ? 'rgba(255, 214, 10, 0.15)' : 'rgba(217, 119, 6, 0.15)',
          fill: true,
          tension: 0.1,
          borderWidth: 2,
          spanGaps: true,
          pointRadius: s.pointRadius,
          pointBackgroundColor: s.pointBackgroundColor,
          pointBorderColor: '#ffffff',
          pointBorderWidth: 1.5,
          pointHoverRadius: s.pointHoverRadius,
          maxIdx: s.maxIdx,
          minIdx: s.minIdx,
          formatLabel: val => val.toFixed(1) + '%'
        }
      ];
    }

    const isLargeDataset = len > LARGE_DATASET_THRESHOLD;
    const isBrechaView = appState.dolares.activeView === 'brecha';

    const formatDolaresTick = (v) => {
      const num = Number(v);
      if (!Number.isFinite(num)) return '-';
      return isBrechaView ? `${num.toFixed(0)}%` : `$ ${formatValueCompact(num)}`;
    };

    const formatDolaresTooltip = (context) => {
      const rawVal = context.raw;
      let formatted = '-';
      if (rawVal !== null && rawVal !== undefined && !isNaN(rawVal)) {
        formatted = isBrechaView
          ? `${formatValue(Number(rawVal))}%`
          : `$ ${formatValue(Number(rawVal))}`;
      }
      let labelText = ` ${context.dataset.label}: ${formatted} `;
      const maxIdx = context.dataset.maxIdx;
      const minIdx = context.dataset.minIdx;
      if (context.dataIndex === maxIdx) labelText += ' 📈 (MÁX)';
      if (context.dataIndex === minIdx) labelText += ' 📉 (MÍN)';
      return labelText;
    };

    if (appState.dolares.chart) {
      appState.dolares.chart._pendingThemeDark = null;
      appState.dolares.chart.data.labels = labels;
      appState.dolares.chart.data.datasets = datasets;
      appState.dolares.chart.options.animation = isLargeDataset ? false : undefined;
      appState.dolares.chart.options.interaction = { mode: 'index', intersect: false };
      if (appState.dolares.chart.options?.scales?.x?.ticks) {
        appState.dolares.chart.options.scales.x.ticks.color = textColor;
      }
      if (appState.dolares.chart.options?.scales?.y) {
        if (appState.dolares.chart.options.scales.y.ticks) {
          appState.dolares.chart.options.scales.y.ticks.color = textColor;
          appState.dolares.chart.options.scales.y.ticks.callback = formatDolaresTick;
        }
        if (appState.dolares.chart.options.scales.y.grid) appState.dolares.chart.options.scales.y.grid.color = gridColor;
      }
      if (appState.dolares.chart.options?.plugins?.legend?.labels) {
        appState.dolares.chart.options.plugins.legend.labels.color = textColor;
      }
      if (appState.dolares.chart.options?.plugins?.tooltip) {
        appState.dolares.chart.options.plugins.tooltip.backgroundColor = isDark ? '#0f172a' : '#ffffff';
        appState.dolares.chart.options.plugins.tooltip.titleColor = isDark ? '#f8fafc' : '#0f172a';
        appState.dolares.chart.options.plugins.tooltip.bodyColor = isDark ? '#94a3b8' : '#64748b';
        appState.dolares.chart.options.plugins.tooltip.borderColor = gridColor;
        appState.dolares.chart.options.plugins.tooltip.callbacks = {
          ...(appState.dolares.chart.options.plugins.tooltip.callbacks || {}),
          label: formatDolaresTooltip
        };
      }
      appState.dolares.chart.update(isLargeDataset ? 'none' : 'active');
      return;
    }

    appState.dolares.chart = new Chart(ctx, {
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
          legend: { display: true, labels: { color: textColor } },
          tooltip: {
            backgroundColor: isDark ? '#0f172a' : '#ffffff',
            titleColor: isDark ? '#f8fafc' : '#0f172a',
            bodyColor: isDark ? '#94a3b8' : '#64748b',
            borderColor: gridColor,
            borderWidth: 1,
            callbacks: {
              label: formatDolaresTooltip
            }
          }
        },
        scales: {
          x: { grid: { display: false }, ticks: { color: textColor, maxTicksLimit: 10 } },
          y: {
            grid: { color: gridColor },
            ticks: {
              color: textColor,
              callback: formatDolaresTick
            }
          }
        }
      }
    });

    registerChart(appState.dolares.chart);
  },

  changeTablePage(direction) {
    appState.dolares.tablePage += direction;
    this.renderTable();
  },

  renderTable(dates, mepMap, oficialMap, blueMap) {
    if (dates && mepMap && oficialMap && blueMap) {
      appState.dolares.currentDates = dates;
      appState.dolares.currentMepMap = mepMap;
      appState.dolares.currentOficialMap = oficialMap;
      appState.dolares.currentBlueMap = blueMap;
    }

    const tbody = document.getElementById('dolaresTableBody');
    const paginationInfo = document.getElementById('dolaresPaginationInfo');
    const btnPrev = document.getElementById('btnPrevDolaresPage');
    const btnNext = document.getElementById('btnNextDolaresPage');

    if (!tbody) return;
    tbody.innerHTML = '';

    const currentDates = appState.dolares.currentDates || [];
    const currentMepMap = appState.dolares.currentMepMap || new Map();
    const currentOficialMap = appState.dolares.currentOficialMap || new Map();
    const currentBlueMap = appState.dolares.currentBlueMap || new Map();

    if (currentDates.length === 0) {
      tbody.innerHTML = '<tr><td colspan="8" class="text-center">No hay registros para mostrar en el período seleccionado.</td></tr>';
      if (paginationInfo) paginationInfo.textContent = 'Mostrando 0-0 de 0 registros';
      if (btnPrev) btnPrev.disabled = true;
      if (btnNext) btnNext.disabled = true;
      return;
    }

    const total = currentDates.length;
    const pageSize = appState.dolares.tablePageSize;
    const totalPages = Math.ceil(total / pageSize);

    if (appState.dolares.tablePage > totalPages) appState.dolares.tablePage = totalPages;
    if (appState.dolares.tablePage < 1) appState.dolares.tablePage = 1;

    const startIndex = (appState.dolares.tablePage - 1) * pageSize;
    const endIndex = Math.min(startIndex + pageSize, total);

    const pageDates = [];
    for (let i = startIndex; i < endIndex; i++) {
      pageDates.push(currentDates[total - 1 - i]);
    }

    const hist = appState.dolares.historical;
    const fullMep = hist.mep || [];
    const fullOficial = hist.oficial || [];
    const mepIndexMap = hist.mepIndexMap || new Map();
    const oficialIndexMap = hist.oficialIndexMap || new Map();

    const fragment = document.createDocumentFragment();
    pageDates.forEach(date => {
      const mepVal = currentMepMap instanceof Map ? currentMepMap.get(date) : currentMepMap[date] || null;
      const oficialVal = currentOficialMap instanceof Map ? currentOficialMap.get(date) : currentOficialMap[date] || null;
      const blueItem = currentBlueMap instanceof Map ? currentBlueMap.get(date) : currentBlueMap[date] || null;
      const blueCompraVal = blueItem ? blueItem.compra : null;
      const blueVentaVal = blueItem ? blueItem.venta : null;

      let mepVarText = '-';
      let mepVarClass = '';
      if (mepVal !== null && mepVal !== undefined) {
        const fullIdx = mepIndexMap.get(date);
        if (fullIdx !== undefined && fullIdx > 0) {
          const prevVal = fullMep[fullIdx - 1].value;
          const diff = mepVal - prevVal;
          const diffPct = (diff / prevVal) * 100;
          mepVarText = `${diff >= 0 ? '+' : ''}${diffPct.toFixed(2)}%`;
          mepVarClass = diff > 0 ? 'text-success' : (diff < 0 ? 'text-danger' : '');
        }
      }

      let oficialVarText = '-';
      let oficialVarClass = '';
      if (oficialVal !== null && oficialVal !== undefined) {
        const fullIdx = oficialIndexMap.get(date);
        if (fullIdx !== undefined && fullIdx > 0) {
          const prevVal = fullOficial[fullIdx - 1].value;
          const diff = oficialVal - prevVal;
          const diffPct = (diff / prevVal) * 100;
          oficialVarText = `${diff >= 0 ? '+' : ''}${diffPct.toFixed(2)}%`;
          oficialVarClass = diff > 0 ? 'text-success' : (diff < 0 ? 'text-danger' : '');
        }
      }

      let brechaMepText = '-';
      if (mepVal && oficialVal && oficialVal > 0) {
        const brechaVal = ((mepVal - oficialVal) / oficialVal) * 100;
        brechaMepText = `${brechaVal.toFixed(2)}%`;
      }

      let brechaBlueText = '-';
      if (blueVentaVal && oficialVal && oficialVal > 0) {
        const brechaVal = ((blueVentaVal - oficialVal) / oficialVal) * 100;
        brechaBlueText = `${brechaVal.toFixed(2)}%`;
      }

      const tr = document.createElement('tr');
      tr.innerHTML = `
        <td>${formatDate(date)}</td>
        <td class="text-right font-medium">${mepVal ? formatValue(mepVal) : '-'}</td>
        <td class="text-right ${mepVarClass}">${mepVarText}</td>
        <td class="text-right font-medium">${oficialVal ? formatValue(oficialVal) : '-'}</td>
        <td class="text-right font-medium text-info">${blueCompraVal ? formatValue(blueCompraVal) : '-'}</td>
        <td class="text-right font-medium text-purple-indec">${blueVentaVal ? formatValue(blueVentaVal) : '-'}</td>
        <td class="text-right font-medium text-success">${brechaMepText}</td>
        <td class="text-right font-medium text-warning">${brechaBlueText}</td>
      `;
      fragment.appendChild(tr);
    });
    tbody.appendChild(fragment);

    if (paginationInfo) paginationInfo.textContent = `Mostrando ${startIndex + 1}-${endIndex} de ${total} registros`;
    if (btnPrev) btnPrev.disabled = appState.dolares.tablePage <= 1;
    if (btnNext) btnNext.disabled = endIndex >= total;
  },

  exportToCsv() {
    const dates = appState.dolares.currentDates || [];
    const currentMepMap = appState.dolares.currentMepMap || new Map();
    const currentOficialMap = appState.dolares.currentOficialMap || new Map();
    const currentBlueMap = appState.dolares.currentBlueMap || new Map();

    if (dates.length === 0) {
      showToast('No hay datos para exportar.', 'warning');
      return;
    }

    const showOficial = document.getElementById('chkOficial')?.checked ?? true;
    const showMep = document.getElementById('chkMep')?.checked ?? true;
    const showBlueCompra = document.getElementById('chkBlueCompra')?.checked ?? true;
    const showBlueVenta = document.getElementById('chkBlueVenta')?.checked ?? true;

    if (!showOficial && !showMep && !showBlueCompra && !showBlueVenta) {
      showToast('Debes seleccionar al menos un tipo de dólar para exportar.', 'warning');
      return;
    }

    const hist = appState.dolares.historical;
    const fullMep = hist.mep || [];
    const fullOficial = hist.oficial || [];
    const mepIndexMap = hist.mepIndexMap || new Map();
    const oficialIndexMap = hist.oficialIndexMap || new Map();

    let csvHeader = "Fecha";
    if (showMep) csvHeader += ";Dolar MEP;Variacion MEP %;Brecha MEP %";
    if (showOficial) csvHeader += ";Dolar Oficial BNA;Variacion Oficial %";
    if (showBlueCompra) csvHeader += ";Dolar Blue Compra";
    if (showBlueVenta) csvHeader += ";Dolar Blue Venta;Brecha Blue %";
    csvHeader += "\n";

    let csvContent = csvHeader;

    dates.forEach(date => {
      let row = formatDate(date);

      if (showMep) {
        const mepVal = currentMepMap instanceof Map ? currentMepMap.get(date) : currentMepMap[date] || null;
        const oficialVal = currentOficialMap instanceof Map ? currentOficialMap.get(date) : currentOficialMap[date] || null;
        let mepVarText = '-';
        if (mepVal !== null && mepVal !== undefined) {
          const fullIdx = mepIndexMap.get(date);
          if (fullIdx !== undefined && fullIdx > 0) {
            const prevVal = fullMep[fullIdx - 1].value;
            const diff = mepVal - prevVal;
            const diffPct = (diff / prevVal) * 100;
            mepVarText = `${diff >= 0 ? '+' : ''}${diffPct.toFixed(2)}%`;
          }
        }
        let brechaMepText = '-';
        if (mepVal && oficialVal && oficialVal > 0) {
          brechaMepText = `${(((mepVal - oficialVal) / oficialVal) * 100).toFixed(2)}%`;
        }
        const mepValStr = mepVal ? String(mepVal.toFixed(2)).replace('.', ',') : '-';
        row += `;${mepValStr};${mepVarText};${brechaMepText}`;
      }

      if (showOficial) {
        const oficialVal = currentOficialMap instanceof Map ? currentOficialMap.get(date) : currentOficialMap[date] || null;
        let oficialVarText = '-';
        if (oficialVal !== null && oficialVal !== undefined) {
          const fullIdx = oficialIndexMap.get(date);
          if (fullIdx !== undefined && fullIdx > 0) {
            const prevVal = fullOficial[fullIdx - 1].value;
            const diff = oficialVal - prevVal;
            const diffPct = (diff / prevVal) * 100;
            oficialVarText = `${diff >= 0 ? '+' : ''}${diffPct.toFixed(2)}%`;
          }
        }
        const oficialValStr = oficialVal ? String(oficialVal.toFixed(2)).replace('.', ',') : '-';
        row += `;${oficialValStr};${oficialVarText}`;
      }

      if (showBlueCompra) {
        const blueItem = currentBlueMap instanceof Map ? currentBlueMap.get(date) : currentBlueMap[date] || null;
        const blueCompraVal = blueItem ? blueItem.compra : null;
        const blueCompraValStr = blueCompraVal ? String(blueCompraVal.toFixed(2)).replace('.', ',') : '-';
        row += `;${blueCompraValStr}`;
      }

      if (showBlueVenta) {
        const blueItem = currentBlueMap instanceof Map ? currentBlueMap.get(date) : currentBlueMap[date] || null;
        const blueVentaVal = blueItem ? blueItem.venta : null;
        const oficialVal = currentOficialMap instanceof Map ? currentOficialMap.get(date) : currentOficialMap[date] || null;
        let brechaBlueText = '-';
        if (blueVentaVal && oficialVal && oficialVal > 0) {
          brechaBlueText = `${(((blueVentaVal - oficialVal) / oficialVal) * 100).toFixed(2)}%`;
        }
        const blueVentaValStr = blueVentaVal ? String(blueVentaVal.toFixed(2)).replace('.', ',') : '-';
        row += `;${blueVentaValStr};${brechaBlueText}`;
      }

      csvContent += row + "\n";
    });

    downloadBlob(csvContent, `mercado_cambios_${dates[0]}_a_${dates[dates.length - 1]}.csv`, 'text/csv;charset=utf-8;');
  },

  async loadBcraDivisasCatalog() {
    const btnLoad = document.getElementById('btnLoadBcraDivisas');
    const selectEl = document.getElementById('bcraDivisaSelect');
    const statusEl = document.getElementById('bcraDivisaStatus');
    if (btnLoad) btnLoad.disabled = true;
    if (statusEl) statusEl.textContent = 'Consultando catálogo oficial de divisas en BCRA...';

    try {
      let catalog = clientCache.get('bcra_divisas_maestro');
      if (!catalog) {
        const list = await fetchBcraDivisas();
        catalog = Array.isArray(list) ? list : [];
        if (catalog.length > 0) {
          clientCache.set('bcra_divisas_maestro', catalog, 30 * 60 * 1000);
        }
      }

      const filtered = catalog
        .filter(item => item && (item.codigo || item.codigoMoneda) && String(item.codigo || item.codigoMoneda).toUpperCase() !== 'ARS')
        .map(item => ({
          codigo: String(item.codigo || item.codigoMoneda).toUpperCase(),
          denominacion: String(item.denominacion || item.descripcion || item.codigo || item.codigoMoneda)
        }))
        .sort((a, b) => a.codigo.localeCompare(b.codigo, 'es'));

      appState.dolares.divisasCatalog = filtered;

      if (selectEl && typeof document !== 'undefined' && typeof document.createElement === 'function') {
        const frag = document.createDocumentFragment();
        const defaultOpt = document.createElement('option');
        defaultOpt.value = '';
        defaultOpt.textContent = 'Seleccionar moneda...';
        frag.appendChild(defaultOpt);
        filtered.forEach(d => {
          const opt = document.createElement('option');
          opt.value = d.codigo;
          opt.textContent = `${d.codigo} — ${d.denominacion}`;
          frag.appendChild(opt);
        });
        selectEl.innerHTML = '';
        selectEl.appendChild(frag);
        selectEl.classList.remove('hidden');

        const preferred = filtered.find(d => d.codigo === 'EUR') || filtered.find(d => d.codigo === 'USD') || filtered[0];
        if (preferred) {
          selectEl.value = preferred.codigo;
          await this.loadBcraDivisaHistory(preferred.codigo);
        } else if (statusEl) {
          statusEl.textContent = 'No se encontraron divisas disponibles en el maestro del BCRA.';
        }
      }
      if (btnLoad && filtered.length > 0) btnLoad.classList.add('hidden');
    } catch (err) {
      console.warn('[BCRA Divisas] Error cargando maestro de divisas:', err.message);
      if (statusEl) statusEl.textContent = 'No se pudo cargar el maestro de divisas del BCRA en este momento.';
      showToast('Error al consultar divisas del BCRA.', 'warning');
    } finally {
      if (btnLoad) btnLoad.disabled = false;
    }
  },

  async loadBcraDivisaHistory(codMoneda) {
    const code = String(codMoneda || '').trim().toUpperCase();
    if (!code) return;
    appState.dolares.selectedDivisa = code;

    const statusEl = document.getElementById('bcraDivisaStatus');
    const bodyEl = document.getElementById('bcraDivisaPanelBody');
    const tbody = document.getElementById('bcraDivisaTableBody');
    if (statusEl) statusEl.textContent = `Consultando últimos 30 registros de ${code}...`;

    try {
      const cacheKey = `bcra_divisa_hist_${code}`;
      let rows = clientCache.get(cacheKey);
      if (!rows) {
        const res = await fetchBcraDivisaHistorico(code, 30);
        const rawResults = res?.results;
        const parsed = [];
        const list = Array.isArray(rawResults) ? rawResults : (rawResults ? [rawResults] : []);
        list.forEach(entry => {
          const fecha = entry?.fecha || '';
          const detalles = Array.isArray(entry?.detalle) ? entry.detalle : [];
          const match = detalles.find(d => String(d?.codigoMoneda || '').toUpperCase() === code) || detalles[0];
          if (fecha && match) {
            parsed.push({
              fecha,
              moneda: match.descripcion || code,
              codigo: match.codigoMoneda || code,
              tipoPase: Number(match.tipoPase || 0),
              tipoCotizacion: Number(match.tipoCotizacion || 0)
            });
          }
        });
        parsed.sort((a, b) => (a.fecha > b.fecha ? -1 : (a.fecha < b.fecha ? 1 : 0)));
        rows = parsed;
        if (rows.length > 0) {
          clientCache.set(cacheKey, rows, 5 * 60 * 1000);
        }
      }

      appState.dolares.divisaHistorico = rows;
      if (bodyEl) bodyEl.classList.remove('hidden');

      const latestEl = document.getElementById('bcraDivisaLatestVal');
      const latestDateEl = document.getElementById('bcraDivisaLatestDate');

      if (rows.length === 0) {
        if (latestEl) latestEl.textContent = '-';
        if (latestDateEl) latestDateEl.textContent = 'Sin datos disponibles';
        if (tbody) tbody.innerHTML = '<tr><td colspan="4" class="text-center py-4 text-muted">Sin cotizaciones históricas disponibles para esta moneda.</td></tr>';
        if (statusEl) statusEl.textContent = `Sin registros recientes para ${code}.`;
        return;
      }

      const latest = rows[0];
      if (latestEl) latestEl.textContent = `$${formatValue(latest.tipoCotizacion)}`;
      if (latestDateEl) latestDateEl.textContent = `${latest.codigo} • Al ${formatDate(latest.fecha)}`;
      if (statusEl) statusEl.textContent = `Mostrando últimos ${rows.length} días hábiles para ${latest.moneda} (${latest.codigo}).`;

      if (tbody) {
        tbody.innerHTML = rows.map(r => `<tr>
          <td>${escapeHtml(formatDate(r.fecha))}</td>
          <td>${escapeHtml(r.moneda)} (${escapeHtml(r.codigo)})</td>
          <td class="text-right text-muted">${r.tipoPase > 0 ? r.tipoPase.toFixed(4) : '-'}</td>
          <td class="text-right font-semibold">$${formatValue(r.tipoCotizacion)}</td>
        </tr>`).join('');
      }
    } catch (err) {
      console.warn(`[BCRA Divisas] Error cargando histórico de ${code}:`, err.message);
      if (statusEl) statusEl.textContent = `No se pudieron obtener cotizaciones históricas para ${code}.`;
      showToast(`Error al consultar histórico de ${code}.`, 'warning');
    }
  }
};
