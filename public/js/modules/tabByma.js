/**
 * tabByma.js
 * Controlador de la pestaña de Títulos y Bonos Soberanos (BYMA / Mercado Argentino):
 * Panel en tiempo real de títulos públicos y letras (LECAPs), buscador dinámico,
 * filtros por categoría (USD, CER, LECAP), gráfico interactivo de evolución de precios,
 * indicadores macroeconómicos (Riesgo País, MEP implícito, spread de arbitraje),
 * ficha técnica ISIN oficial y motor de proyección de flujo de fondos (Cash Flow).
 */

import { fetchBymaPanel, fetchBymaBondInfo, fetchBymaHistorical, fetchBymaIndicadores, fetchRiesgoPaisHistorico } from './api.js';
import { clientCache, appState } from './state.js';
import { formatValue, formatValueCompact, formatDate, debounce, downloadBlob, escapeHtml, getTodayIsoLocal, shiftIsoDateDays } from './utils.js';
import { showToast, updateFreshnessBadge } from './ui.js';
import { maxMinLabelPlugin, registerChart, unregisterChart, syncPendingChartTheme, downloadChartPNG, LARGE_DATASET_THRESHOLD } from './charts.js';

// Precomputar mapa de prioridad para búsquedas O(1) en ordenamiento de bonos
const PRIORITY_MAP = new Map([
  ['AL30', 0], ['AL30D', 1], ['GD30', 2], ['GD30D', 3],
  ['AE38', 4], ['AE38D', 5], ['AL35', 6], ['AL35D', 7],
  ['GD35', 8], ['GD35D', 9], ['AL29', 10], ['AL29D', 11],
  ['GD29', 12], ['GD29D', 13], ['TX28', 14], ['DICP', 15], ['PARP', 16],
  ['S29E7', 17], ['S16F7', 18], ['S26F7', 19], ['S16A7', 20], ['S16L7', 21], ['S31G7', 22],
  ['T15E7', 23], ['T30A7', 24], ['T31Y7', 25], ['T30J7', 26]
]);

// Metadatos oficiales verificados de pago final por cada 100 VN y vencimiento para LECAPs / BONCAPs
const LECAP_BONCAP_META = {
  S29E7: { maturityDate: '2027-01-29', pagoFinal: 111.685, tipo: 'LECAP' },
  S16F7: { maturityDate: '2027-02-16', pagoFinal: 105.668, tipo: 'LECAP' },
  S26F7: { maturityDate: '2027-02-26', pagoFinal: 108.368, tipo: 'LECAP' },
  S16A7: { maturityDate: '2027-04-16', pagoFinal: 109.865, tipo: 'LECAP' },
  S16L7: { maturityDate: '2027-07-16', pagoFinal: 120.444, tipo: 'LECAP' },
  S31G7: { maturityDate: '2027-08-31', pagoFinal: 124.487, tipo: 'LECAP' },
  T15E7: { maturityDate: '2027-01-15', pagoFinal: 161.10, tipo: 'BONCAP' },
  T30A7: { maturityDate: '2027-04-30', pagoFinal: 157.34, tipo: 'BONCAP' },
  T31Y7: { maturityDate: '2027-05-31', pagoFinal: 151.56, tipo: 'BONCAP' },
  T30J7: { maturityDate: '2027-06-30', pagoFinal: 156.04, tipo: 'BONCAP' }
};

const BYMA_PAGE_SIZE = 50;

function formatShortDate(isoDate) {
  if (!isoDate) return '-';
  const parts = String(isoDate).slice(0, 10).split('-');
  if (parts.length !== 3) return String(isoDate);
  return `${parts[2]}/${parts[1]}/${parts[0].slice(2)}`;
}

function parseTemFromInterestText(text) {
  if (!text) return null;
  const match = String(text).match(/(\d+(?:[.,]\d+)?)\s*%/);
  if (!match) return null;
  const val = parseFloat(match[1].replace(',', '.'));
  return Number.isFinite(val) && val > 0 && val < 25 ? val : null;
}

export function computeBymaVariationPct(bond) {
  if (!bond || typeof bond !== 'object') return 0;
  const imb = Number(bond.imbalance);
  if (Number.isFinite(imb) && imb !== 0) {
    return imb * 100;
  }
  const trade = Number(bond.trade || 0);
  const prev = Number(bond.previousSettlementPrice || 0);
  if (trade > 0 && prev > 0 && trade !== prev) {
    return ((trade - prev) / prev) * 100;
  }
  const directVar = Number(bond.variation);
  if (Number.isFinite(directVar) && directVar !== 0) {
    return directVar;
  }
  return 0;
}

export function isLecapOrBoncapBond(bond) {
  if (!bond) return false;
  const sym = String(typeof bond === 'string' ? bond : (bond.symbol || '')).toUpperCase().trim();
  if (!sym) return false;
  if (typeof bond === 'object' && bond.category === 'lecap') return true;
  if (LECAP_BONCAP_META[sym]) return true;
  return /^S\d{2}[A-Z]\d$/i.test(sym) || /^T\d{2}[A-Z]\d$/i.test(sym);
}

export function computeLecapMetrics(bond, hoyIso = getTodayIsoLocal(), techSheet = null) {
  if (!bond) return null;
  const sym = String(bond.symbol || '').toUpperCase().trim();
  const meta = LECAP_BONCAP_META[sym] || null;
  const matRaw = bond.maturityDate || techSheet?.fechaVencimiento || meta?.maturityDate || '';
  const maturityDate = matRaw ? String(matRaw).slice(0, 10) : '';
  const price = Number(bond.trade || bond.previousSettlementPrice || 0);

  let pagoFinal = Number(bond.pagoFinal || meta?.pagoFinal || 0);
  if (pagoFinal <= 0 && techSheet && maturityDate) {
    const emRaw = techSheet.fechaEmision ? String(techSheet.fechaEmision).slice(0, 10) : '';
    const temEmision = parseTemFromInterestText(techSheet.interes);
    if (emRaw && temEmision) {
      const emMs = Date.parse(`${emRaw}T00:00:00Z`);
      const matMs = Date.parse(`${maturityDate}T00:00:00Z`);
      if (Number.isFinite(emMs) && Number.isFinite(matMs) && matMs > emMs) {
        const months = (matMs - emMs) / (30.4375 * 86400000);
        pagoFinal = Number((100 * Math.pow(1 + temEmision / 100, months)).toFixed(3));
      }
    }
  }

  let daysToMaturity = Number.isFinite(Number(bond.daysToMaturity)) ? Number(bond.daysToMaturity) : null;
  if (maturityDate) {
    const matMs = Date.parse(`${maturityDate}T00:00:00Z`);
    const todayMs = Date.parse(`${hoyIso}T00:00:00Z`);
    if (Number.isFinite(matMs) && Number.isFinite(todayMs)) {
      daysToMaturity = Math.round((matMs - todayMs) / 86400000);
    }
  }

  let tna = Number.isFinite(Number(bond.tna)) ? Number(bond.tna) : null;
  let tea = Number.isFinite(Number(bond.tea)) ? Number(bond.tea) : null;
  let tem = Number.isFinite(Number(bond.tem)) ? Number(bond.tem) : null;

  if (price > 0 && pagoFinal > 0 && daysToMaturity !== null && daysToMaturity > 0) {
    const ratio = pagoFinal / price;
    tna = Number((((ratio - 1) * (365 / daysToMaturity)) * 100).toFixed(2));
    tea = Number(((Math.pow(ratio, 365 / daysToMaturity) - 1) * 100).toFixed(2));
    tem = Number(((Math.pow(ratio, 30 / daysToMaturity) - 1) * 100).toFixed(2));
  } else if (daysToMaturity !== null && daysToMaturity <= 0) {
    tna = null;
    tea = null;
    tem = null;
  }

  return {
    symbol: sym,
    maturityDate,
    daysToMaturity,
    pagoFinal: pagoFinal > 0 ? pagoFinal : null,
    tna,
    tea,
    tem
  };
}

export const tabByma = {
  initialized: false,
  _initPromise: null,
  _listenersBound: false,
  _autoRefreshTimer: null,
  _bondBySymbol: new Map(),
  _lastTheadMode: null,
  _bondDetailAbortController: null,
  selectRequestSeq: 0,

  async init() {
    if (this.initialized) {
      if (appState.byma.chart) syncPendingChartTheme(appState.byma.chart);
      if (appState.byma.riesgoPaisChart) syncPendingChartTheme(appState.byma.riesgoPaisChart);
      this.startAutoRefresh();
      if (!clientCache.has('byma_panel_bonds')) {
        this.refreshLive({ silent: true });
      }
      return;
    }
    if (this._initPromise) return this._initPromise;

    this._initPromise = (async () => {
      if (!this._listenersBound) {
        // Buscador por ticker o descripción
        const searchInput = document.getElementById('bymaSearchInput');
        const clearBtn = document.getElementById('clearBymaSearchBtn');
        if (searchInput) {
          searchInput.addEventListener('input', debounce((e) => {
            const rawVal = e.target.value || '';
            if (clearBtn) clearBtn.classList.toggle('hidden', rawVal.length === 0);
            appState.byma.searchQuery = rawVal.toUpperCase().trim();
            appState.byma.page = 1;
            this.renderTable();
          }, 150));
        }

        if (clearBtn) {
          clearBtn.addEventListener('click', () => {
            if (searchInput) {
              searchInput.value = '';
              searchInput.focus();
            }
            clearBtn.classList.add('hidden');
            appState.byma.searchQuery = '';
            appState.byma.page = 1;
            this.renderTable();
          });
        }

        // Filtros de categoría (Todos, Soberanos USD, CER/Pesos, LECAP)
        const catContainer = document.getElementById('bymaCategoryFilters');
        if (catContainer) {
          catContainer.addEventListener('click', (e) => {
            const btn = e.target.closest('button[data-cat]');
            if (btn) {
              catContainer.querySelectorAll('button').forEach(b => b.classList.remove('active'));
              btn.classList.add('active');
              appState.byma.category = btn.getAttribute('data-cat') || 'all';
              appState.byma.page = 1;
              this.renderTable();
            }
          });
        }

        const prevPageBtn = document.getElementById('btnBymaPrevPage');
        const nextPageBtn = document.getElementById('btnBymaNextPage');
        if (prevPageBtn) {
          prevPageBtn.addEventListener('click', () => {
            if ((appState.byma.page || 1) > 1) {
              appState.byma.page -= 1;
              this.renderTable();
            }
          });
        }
        if (nextPageBtn) {
          nextPageBtn.addEventListener('click', () => {
            appState.byma.page = (appState.byma.page || 1) + 1;
            this.renderTable();
          });
        }

        // Selector de rango temporal para el gráfico histórico del bono
        const chartRanges = document.getElementById('bymaChartRanges');
        if (chartRanges) {
          chartRanges.addEventListener('click', (e) => {
            const btn = e.target.closest('button[data-days]');
            if (btn) {
              chartRanges.querySelectorAll('button').forEach(b => b.classList.remove('active'));
              btn.classList.add('active');
              appState.byma.chartRange = btn.getAttribute('data-days') || '180';
              if (appState.byma.selectedBond) {
                this.loadAndRenderChart(appState.byma.selectedBond, this.selectRequestSeq);
              }
            }
          });
        }

        const btnDownloadByma = document.getElementById('btnDownloadBymaChart');
        if (btnDownloadByma) {
          btnDownloadByma.addEventListener('click', () => {
            const sym = appState.byma.selectedBond?.symbol || 'bono';
            downloadChartPNG(appState.byma.chart, `byma_${sym.replace(/\s+/g, '_')}.png`);
          });
        }

        // Controles de Riesgo País Histórico (EMBI+)
        const rpRanges = document.getElementById('bymaRiesgoPaisRanges');
        if (rpRanges) {
          rpRanges.addEventListener('click', (e) => {
            const btn = e.target.closest('button[data-range], button[data-days], button[data-rp-range]');
            if (!btn) return;
            rpRanges.querySelectorAll('button').forEach(b => b.classList.remove('active'));
            btn.classList.add('active');
            const rawRange = btn.getAttribute('data-range') || btn.getAttribute('data-days') || btn.getAttribute('data-rp-range') || '1A';
            appState.byma.riesgoPaisRange = (rawRange.toLowerCase() === 'all' || rawRange === 'Todo') ? 'Todo' : rawRange;
            this.loadAndRenderRiesgoPaisChart();
          });
        }

        const btnDownloadRp = document.getElementById('btnDownloadRiesgoChart');
        if (btnDownloadRp) {
          btnDownloadRp.addEventListener('click', () => {
            downloadChartPNG(appState.byma.riesgoPaisChart, `riesgo_pais_${appState.byma.riesgoPaisRange || '1A'}.png`);
          });
        }

        const btnExportRpCsv = document.getElementById('exportRiesgoPaisCsvBtn');
        if (btnExportRpCsv) {
          btnExportRpCsv.addEventListener('click', () => this.exportRiesgoPaisCsv());
        }

        // Delegación de eventos en tabla de bonos
        const tableBody = document.getElementById('bymaTableBody');
        if (tableBody) {
          tableBody.addEventListener('click', (e) => {
            const tr = e.target.closest('tr[data-symbol]');
            if (tr) {
              const sym = tr.getAttribute('data-symbol');
              const bond = this._bondBySymbol.get(sym) || appState.byma.bonds.find(b => b.symbol === sym);
              if (bond) this.handleSelectBond(bond, tr);
            }
          });
        }

        // Controles del Simulador de Inversión y Flujo de Cobros
        const simModeToggle = document.getElementById('bymaSimModeToggle');
        if (simModeToggle) {
          simModeToggle.addEventListener('click', (e) => {
            const btn = e.target.closest('button[data-sim-mode]');
            if (!btn) return;
            const mode = btn.getAttribute('data-sim-mode');
            if (mode !== 'monto' && mode !== 'nominales') return;
            appState.byma.simMode = mode;
            this.syncSimulatorControlsUI();
            this.renderInvestmentSimulator();
          });
        }

        const simInput = document.getElementById('bymaSimInput');
        if (simInput) {
          simInput.addEventListener('input', () => {
            const val = parseFloat(simInput.value);
            if (appState.byma.simMode === 'nominales') {
              appState.byma.simQuantity = Number.isFinite(val) && val >= 0 ? val : 0;
            } else {
              appState.byma.simAmount = Number.isFinite(val) && val >= 0 ? val : 0;
            }
            this.renderInvestmentSimulator();
          });
        }

        const simQuickWrap = document.getElementById('bymaSimQuickAmounts');
        if (simQuickWrap) {
          simQuickWrap.addEventListener('click', (e) => {
            const btn = e.target.closest('button[data-quick-val]');
            if (!btn) return;
            const val = parseFloat(btn.getAttribute('data-quick-val'));
            if (!Number.isFinite(val) || val <= 0) return;
            if (appState.byma.simMode === 'nominales') {
              appState.byma.simQuantity = val;
            } else {
              appState.byma.simAmount = val;
            }
            if (simInput) simInput.value = String(val);
            this.renderInvestmentSimulator();
          });
        }

        const simComision = document.getElementById('bymaSimComision');
        if (simComision) {
          simComision.addEventListener('change', () => {
            const val = parseFloat(simComision.value);
            appState.byma.simCommission = Number.isFinite(val) && val >= 0 ? val : 0;
            this.renderInvestmentSimulator();
          });
        }

        // Filtros de fecha y línea de tiempo del Simulador
        const simDatePresets = document.getElementById('bymaSimDatePresets');
        if (simDatePresets) {
          simDatePresets.addEventListener('click', (e) => {
            const btn = e.target.closest('button[data-sim-range]');
            if (!btn) return;
            const range = btn.getAttribute('data-sim-range') || 'all';
            this.applySimDatePreset(range);
          });
        }

        const simDateFrom = document.getElementById('bymaSimDateFrom');
        const simDateTo = document.getElementById('bymaSimDateTo');
        const onCustomDateChange = () => {
          appState.byma.simDatePreset = 'custom';
          appState.byma.simDateFrom = simDateFrom?.value || '';
          appState.byma.simDateTo = simDateTo?.value || '';
          this.syncSimDateControlsUI();
          this.renderInvestmentSimulator();
        };
        if (simDateFrom) simDateFrom.addEventListener('change', onCustomDateChange);
        if (simDateTo) simDateTo.addEventListener('change', onCustomDateChange);

        const btnResetSimDates = document.getElementById('btnBymaSimResetDates');
        if (btnResetSimDates) {
          btnResetSimDates.addEventListener('click', () => {
            this.applySimDatePreset('all');
          });
        }

        const simTimelineTrack = document.getElementById('bymaSimTimelineTrack');
        if (simTimelineTrack) {
          simTimelineTrack.addEventListener('click', (e) => {
            const node = e.target.closest('.timeline-milestone[data-fecha-iso]');
            if (!node) return;
            const clickedIso = node.getAttribute('data-fecha-iso') || '';
            if (!clickedIso) return;
            // Si ya estaba cortado en esa misma fecha, volver a mostrar todo el flujo
            if (appState.byma.simDateTo === clickedIso && appState.byma.simDatePreset === 'custom') {
              this.applySimDatePreset('all');
              return;
            }
            appState.byma.simDatePreset = 'custom';
            appState.byma.simDateTo = clickedIso;
            this.syncSimDateControlsUI();
            this.renderInvestmentSimulator();
          });
        }

        this._listenersBound = true;
      }

      // Cargar panel, indicadores macroeconómicos e histórico de Riesgo País concurrentemente
      await Promise.all([
        this.fetchPanel(),
        this.fetchIndicadores(),
        this.loadAndRenderRiesgoPaisChart()
      ]);

      this.initialized = true;
      this.startAutoRefresh();
    })().finally(() => {
      this._initPromise = null;
    });

    return this._initPromise;
  },

  startAutoRefresh() {
    this.stopAutoRefresh();
    if (typeof setInterval !== 'function') return;
    this._autoRefreshTimer = setInterval(() => {
      const isHidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
      if (isHidden || appState.activeTab !== 'byma') return;
      this.refreshLive({ forceRefresh: false, silent: true });
    }, 30 * 1000);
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

  async refreshLive({ forceRefresh = false, silent = false } = {}) {
    await Promise.all([
      this.fetchPanel({ forceRefresh, silent }),
      this.fetchIndicadores({ forceRefresh }),
      this.loadAndRenderRiesgoPaisChart({ forceRefresh })
    ]);
  },

  async fetchIndicadores({ forceRefresh = false } = {}) {
    try {
      const data = await fetchBymaIndicadores({ forceRefresh });
      if (data) {
        appState.byma.indicadores = data;
        const rpEl = document.getElementById('bymaRiesgoPaisValue');
        const rpSub = document.getElementById('bymaRiesgoPaisSubtext');
        const mepAl30El = document.getElementById('bymaMepAl30Value');
        const mepGd30El = document.getElementById('bymaMepGd30Value');
        const spreadSub = document.getElementById('bymaSpreadSubtext');

        if (rpEl && data.riesgoPais?.valor) {
          rpEl.textContent = `${data.riesgoPais.valor} pts`;
        }
        if (rpSub && data.riesgoPais) {
          const varPctRaw = data.riesgoPais.variacionPorcentual;
          const hasVar = varPctRaw !== undefined && varPctRaw !== null && Number.isFinite(Number(varPctRaw));
          const varTxt = hasVar
            ? `Var: ${Number(varPctRaw) > 0 ? '+' : ''}${Number(varPctRaw).toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}% • `
            : '';
          const fechaTxt = data.riesgoPais.fecha ? `Al ${formatDate(data.riesgoPais.fecha)} • ` : '';
          rpSub.textContent = `${varTxt}${fechaTxt}JP Morgan / ArgentinaDatos`;
        }
        if (mepAl30El && data.mepAl30) {
          mepAl30El.textContent = `$${data.mepAl30.toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
        }
        if (mepGd30El && data.mepGd30) {
          mepGd30El.textContent = `$${data.mepGd30.toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
        }
        if (spreadSub && data.spreadCanje !== undefined) {
          spreadSub.textContent = `Arbitraje GD30/AL30: ${data.spreadCanje >= 0 ? '+' : ''}${data.spreadCanje.toFixed(2)}%`;
        }
      }
    } catch (e) {
      console.warn('[BYMA] Error cargando indicadores macro:', e.message);
    }
  },

  async syncSelectedBondAfterPanelUpdate() {
    const current = appState.byma.selectedBond;
    if (!current || !current.symbol) {
      return await this.autoSelectFirstBond();
    }

    const updated = this._bondBySymbol.get(current.symbol) || appState.byma.bonds.find(b => b.symbol === current.symbol);
    if (!updated) return;

    appState.byma.selectedBond = updated;

    const isUsd = updated.denominationCcy === 'USD' || updated.symbol.endsWith('D');
    const ccyPrefix = isUsd ? 'US$' : '$';
    const priceDisplayEl = document.getElementById('bymaBonoPriceDisplay');
    const varDisplayEl = document.getElementById('bymaBonoVarDisplay');
    if (priceDisplayEl) {
      priceDisplayEl.textContent = `${ccyPrefix} ${formatValue(updated.trade || updated.previousSettlementPrice || 0)}`;
    }
    if (varDisplayEl) {
      const varPct = computeBymaVariationPct(updated);
      varDisplayEl.className = varPct > 0.005
        ? 'byma-var-display text-success font-semibold'
        : (varPct < -0.005 ? 'byma-var-display text-danger font-semibold' : 'byma-var-display text-muted font-semibold');
      varDisplayEl.textContent = Math.abs(varPct) >= 0.005 ? `${varPct > 0 ? '+' : ''}${varPct.toFixed(2)}%` : '0.00%';
    }
    this.renderLecapMetrics(updated);
    this.renderInvestmentSimulator();

    if (!appState.byma.chart) {
      await this.loadAndRenderChart(updated, this.selectRequestSeq).catch(() => {});
    }
  },

  async fetchPanel({ forceRefresh = false, silent = false } = {}) {
    const cached = !forceRefresh ? clientCache.get('byma_panel_bonds') : null;
    if (cached) {
      appState.byma.bonds = cached.bonds;
      this._indexBonds(cached.bonds);
      appState.byma.marketOpen = cached.marketOpen;
      appState.byma.isFallback = cached.isFallback;
      this.updateMarketStatusUI();
      this.renderTable();
      await this.syncSelectedBondAfterPanelUpdate().catch(() => {});
      const cachedLoader = document.getElementById('loadingBymaOverlay');
      if (cachedLoader) cachedLoader.classList.add('hidden');
      return;
    }

    const loader = !silent ? document.getElementById('loadingBymaOverlay') : null;
    if (loader) loader.classList.remove('hidden');

    try {
      const result = await fetchBymaPanel({ forceRefresh });
      const bondList = Array.isArray(result) ? result : (result.data || []);
      appState.byma.bonds = bondList;
      this._indexBonds(bondList);
      appState.byma.marketOpen = result.marketOpen !== undefined ? result.marketOpen : false;
      appState.byma.isFallback = result.isFallback || false;

      clientCache.set('byma_panel_bonds', {
        bonds: appState.byma.bonds,
        marketOpen: appState.byma.marketOpen,
        isFallback: appState.byma.isFallback
      }, 30 * 1000);

      this.updateMarketStatusUI();
      this.renderTable();
      await this.syncSelectedBondAfterPanelUpdate().catch(() => {});
      const timeStr = new Date().toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
      updateFreshnessBadge(
        appState.byma.isFallback ? `BYMA • Último cierre (${timeStr})` : `BYMA • En vivo (${timeStr})`,
        Boolean(appState.byma.isFallback)
      );

      if (!silent) {
        if (appState.byma.marketOpen === false || appState.byma.isFallback === true) {
          showToast('Panel de bonos BYMA cargado (Mercado cerrado — Precios de último cierre oficial).', 'warning');
        } else {
          showToast('Panel de bonos de BYMA conectado en vivo.', 'success');
        }
      }
    } catch (error) {
      console.error('[BYMA] Error al conectar con panel:', error);
      if (!silent) showToast('Error al conectar con BYMA.', 'danger');
    } finally {
      if (loader) loader.classList.add('hidden');
    }
  },

  updateMarketStatusUI() {
    const statusText = document.getElementById('bymaMarketStatusText');
    const statusSubtext = document.getElementById('bymaMarketStatusSubtext');
    const statusIconWrapper = document.querySelector('#cardMercadoStatus .kpi-icon-wrapper');

    if (statusText) {
      if (appState.byma.marketOpen === true) {
        statusText.textContent = 'Mercado Abierto';
        statusText.className = 'kpi-value kpi-value-sm text-success';
        if (statusSubtext) statusSubtext.textContent = 'Rueda bursátil BYMA en vivo';
        if (statusIconWrapper) {
          statusIconWrapper.className = 'kpi-icon-wrapper kpi-icon-green';
        }
      } else {
        statusText.textContent = 'Mercado Cerrado';
        statusText.className = 'kpi-value kpi-value-sm text-warning';
        if (statusSubtext) statusSubtext.textContent = 'Mostrando último cierre oficial';
        if (statusIconWrapper) {
          statusIconWrapper.className = 'kpi-icon-wrapper kpi-icon-amber';
        }
      }
    }
  },

  _indexBonds(bonds) {
    this._bondBySymbol = new Map();
    if (!Array.isArray(bonds)) return;
    for (let i = 0; i < bonds.length; i++) {
      const b = bonds[i];
      if (b && b.symbol) {
        this._bondBySymbol.set(b.symbol, b);
      }
    }
  },

  renderTable() {
    const tableEl = document.getElementById('bymaTable');
    const thead = document.getElementById('bymaTableHead');
    const tbody = document.getElementById('bymaTableBody');
    const badge = document.getElementById('bymaCountBadge');
    const pagBar = document.getElementById('bymaPaginationBar');
    const pageInfo = document.getElementById('bymaPageInfo');
    const prevBtn = document.getElementById('btnBymaPrevPage');
    const nextBtn = document.getElementById('btnBymaNextPage');
    if (!tbody) return;
    tbody.innerHTML = '';

    const query = (appState.byma.searchQuery || '').toUpperCase().trim();
    const category = appState.byma.category || 'all';
    const isLecapTab = category === 'lecap';
    const hoyIso = getTodayIsoLocal();

    if (tableEl) {
      tableEl.classList.toggle('is-lecap-mode', isLecapTab);
    }
    if (thead && this._lastTheadMode !== isLecapTab) {
      this._lastTheadMode = isLecapTab;
      thead.innerHTML = isLecapTab
        ? `<tr>
            <th scope="col">Letra</th>
            <th scope="col" class="text-right">Precio</th>
            <th scope="col" class="text-right">Var %</th>
            <th scope="col" class="text-right">Vto.</th>
            <th scope="col" class="text-right">TNA</th>
            <th scope="col" class="text-right">TEA</th>
          </tr>`
        : `<tr>
            <th scope="col">Especie / Ticker</th>
            <th scope="col" class="text-right">Precio</th>
            <th scope="col" class="text-right">Var %</th>
            <th scope="col" class="text-right">Volumen</th>
          </tr>`;
    }

    const filtered = appState.byma.bonds.filter(b => {
      // Filtrar por categoría
      if (category === 'soberano_usd') {
        const isUsd = b.category === 'soberano_usd' || /^(AL|GD|AE)[0-9]{2}D?$/i.test(b.symbol);
        if (!isUsd) return false;
      } else if (category === 'soberano_cer') {
        const isCer = b.category === 'soberano_cer' || /^(TX|TZX|DICP|PARP|TO|T2)[0-9]*/i.test(b.symbol);
        if (!isCer) return false;
      } else if (isLecapTab) {
        if (!isLecapOrBoncapBond(b)) return false;
      }

      // Filtrar por búsqueda de texto
      if (query) {
        const matchSym = b.symbol.toUpperCase().includes(query);
        const matchDesc = (b.description || '').toUpperCase().includes(query);
        const matchIsin = (b.codigoIsin || '').toUpperCase().includes(query);
        return matchSym || matchDesc || matchIsin;
      }

      return true;
    });

    if (isLecapTab) {
      // En Letras (LECAP/BONCAP) ordenar por fecha de vencimiento ascendente (curva de tasas)
      filtered.sort((a, b) => {
        const mA = (computeLecapMetrics(a, hoyIso)?.maturityDate) || '9999-12-31';
        const mB = (computeLecapMetrics(b, hoyIso)?.maturityDate) || '9999-12-31';
        if (mA !== mB) return mA < mB ? -1 : 1;
        return a.symbol < b.symbol ? -1 : (a.symbol > b.symbol ? 1 : 0);
      });
    } else {
      // Ordenamiento representativo O(1): prioridad oficial -> volumen descendente -> alfabético
      filtered.sort((a, b) => {
        const pA = PRIORITY_MAP.get(a.symbol);
        const pB = PRIORITY_MAP.get(b.symbol);
        if (pA !== undefined && pB !== undefined) return pA - pB;
        if (pA !== undefined) return -1;
        if (pB !== undefined) return 1;
        const volA = Number(a.volumeAmount || a.tradeVolume || 0);
        const volB = Number(b.volumeAmount || b.tradeVolume || 0);
        if (volA !== volB) return volB - volA;
        return a.symbol < b.symbol ? -1 : (a.symbol > b.symbol ? 1 : 0);
      });
    }

    if (badge) {
      badge.textContent = `${filtered.length} especie${filtered.length === 1 ? '' : 's'} encontrada${filtered.length === 1 ? '' : 's'}`;
    }

    const colCount = isLecapTab ? 6 : 4;
    if (filtered.length === 0) {
      tbody.innerHTML = `<tr><td colspan="${colCount}" class="text-center py-4 text-muted">No se encontraron especies con los filtros aplicados.</td></tr>`;
      if (pagBar) pagBar.classList.add('hidden');
      return;
    }

    const pageSize = Math.min(BYMA_PAGE_SIZE, Number(appState.byma.pageSize) || BYMA_PAGE_SIZE);
    const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
    let currentPage = Math.max(1, Number(appState.byma.page) || 1);
    if (currentPage > totalPages) currentPage = totalPages;
    appState.byma.page = currentPage;

    const startIdx = (currentPage - 1) * pageSize;
    const endIdx = Math.min(startIdx + pageSize, filtered.length);
    const pageItems = filtered.slice(startIdx, endIdx);

    if (pagBar) {
      pagBar.classList.toggle('hidden', filtered.length <= pageSize);
      if (pageInfo) {
        pageInfo.textContent = `Mostrando ${startIdx + 1}-${endIdx} de ${filtered.length} (Pág. ${currentPage}/${totalPages})`;
      }
      if (prevBtn) prevBtn.disabled = currentPage <= 1;
      if (nextBtn) nextBtn.disabled = currentPage >= totalPages;
    }

    const fragment = document.createDocumentFragment();
    const selectedSymbol = appState.byma.selectedBond?.symbol;

    pageItems.forEach(b => {
      const tr = document.createElement('tr');
      const varPct = computeBymaVariationPct(b);
      const varClass = varPct > 0.005
        ? 'text-success byma-var-pos'
        : (varPct < -0.005 ? 'text-danger byma-var-neg' : 'text-muted byma-var-flat');
      const varText = Math.abs(varPct) >= 0.005 ? `${varPct > 0 ? '+' : ''}${varPct.toFixed(2)}%` : '0.00%';

      const isUsd = b.denominationCcy === 'USD' || b.symbol.endsWith('D');
      const ccySymbol = isUsd ? 'US$' : '$';
      const refPrice = Number(b.trade || b.previousSettlementPrice || 0);
      const formattedPrice = `${ccySymbol} ${formatValue(refPrice)}`;
      const safeSymbol = escapeHtml(b.symbol);
      const lecapMeta = isLecapOrBoncapBond(b) ? computeLecapMetrics(b, hoyIso) : null;

      tr.setAttribute('data-symbol', b.symbol);
      tr.className = selectedSymbol === b.symbol ? 'byma-row active' : 'byma-row';

      if (isLecapTab) {
        const vtoTxt = lecapMeta?.maturityDate ? formatShortDate(lecapMeta.maturityDate) : '-';
        const tnaTxt = lecapMeta?.tna !== null && lecapMeta?.tna !== undefined ? `${lecapMeta.tna.toFixed(1)}%` : '-';
        const teaTxt = lecapMeta?.tea !== null && lecapMeta?.tea !== undefined ? `${lecapMeta.tea.toFixed(1)}%` : '-';
        tr.innerHTML = `
          <td>
            <div class="byma-symbol-cell">
              <span class="font-bold byma-symbol-text">${safeSymbol}</span>
            </div>
          </td>
          <td class="text-right font-medium cell-sm">${formattedPrice}</td>
          <td class="text-right font-semibold ${varClass}">${varText}</td>
          <td class="text-right text-muted cell-xs">${escapeHtml(vtoTxt)}</td>
          <td class="text-right font-semibold text-success">${escapeHtml(tnaTxt)}</td>
          <td class="text-right font-semibold text-success">${escapeHtml(teaTxt)}</td>
        `;
      } else {
        const inlineLecap = lecapMeta && lecapMeta.maturityDate
          ? `<span class="byma-lecap-inline-meta">Vto ${escapeHtml(formatShortDate(lecapMeta.maturityDate))}${lecapMeta.tna !== null ? ` • TNA ${lecapMeta.tna.toFixed(1)}% • TEA ${lecapMeta.tea.toFixed(1)}%` : ''}</span>`
          : '';
        tr.innerHTML = `
          <td>
            <div class="byma-symbol-cell">
              <span class="font-bold byma-symbol-text">${safeSymbol}</span>
              <span class="byma-ccy-pill ${isUsd ? 'ccy-usd' : 'ccy-ars'}">${isUsd ? 'USD' : 'ARS'}</span>
            </div>
            ${inlineLecap}
          </td>
          <td class="text-right font-medium cell-sm">${formattedPrice}</td>
          <td class="text-right font-semibold ${varClass}">${varText}</td>
          <td class="text-right text-muted cell-xs">${formatValueCompact(b.volumeAmount || b.tradeVolume)}</td>
        `;
      }

      fragment.appendChild(tr);
    });
    tbody.appendChild(fragment);
  },

  async autoSelectFirstBond() {
    if (appState.byma.bonds.length === 0) return;
    const defaultBond = appState.byma.bonds.find(b => b.symbol === 'AL30') || appState.byma.bonds[0];
    if (defaultBond) {
      const tr = document.querySelector(`#bymaTableBody tr[data-symbol="${defaultBond.symbol}"]`);
      return await this.handleSelectBond(defaultBond, tr);
    }
  },

  async handleSelectBond(bond, rowElement) {
    const seq = ++this.selectRequestSeq;
    const signal = undefined;

    const changedSymbol = appState.byma.selectedBond?.symbol !== bond?.symbol;
    appState.byma.selectedBond = bond;

    if (changedSymbol) {
      appState.byma.simDatePreset = 'all';
      appState.byma.simDateFrom = '';
      appState.byma.simDateTo = '';
    }

    const tableBody = document.getElementById('bymaTableBody');
    if (tableBody && typeof tableBody.querySelector === 'function') {
      const prevActive = tableBody.querySelector('tr.active');
      if (prevActive) prevActive.classList.remove('active');
    }
    if (rowElement) {
      rowElement.classList.add('active');
    }

    const noSelection = document.getElementById('bymaNoSelection');
    const dataContainer = document.getElementById('bymaBonoData');
    const nameEl = document.getElementById('bymaBonoName');
    const ccyBadgeEl = document.getElementById('bymaBonoCcyBadge');
    const priceDisplayEl = document.getElementById('bymaBonoPriceDisplay');
    const varDisplayEl = document.getElementById('bymaBonoVarDisplay');
    const descEl = document.getElementById('bymaBonoDesc');

    if (noSelection) noSelection.classList.add('hidden');
    if (dataContainer) dataContainer.classList.remove('hidden');

    const isUsd = bond.denominationCcy === 'USD' || bond.symbol.endsWith('D');
    const ccyPrefix = isUsd ? 'US$' : '$';

    if (nameEl) nameEl.textContent = bond.symbol;
    if (ccyBadgeEl) {
      ccyBadgeEl.textContent = isUsd ? 'USD Cable / MEP' : 'Pesos (ARS)';
      ccyBadgeEl.className = `badge byma-ccy-pill ${isUsd ? 'ccy-usd' : 'ccy-ars'}`;
    }
    if (priceDisplayEl) {
      priceDisplayEl.textContent = `${ccyPrefix} ${formatValue(bond.trade)}`;
    }
    if (varDisplayEl) {
      const varPct = computeBymaVariationPct(bond);
      varDisplayEl.className = varPct > 0.005
        ? 'byma-var-display text-success font-semibold'
        : (varPct < -0.005 ? 'byma-var-display text-danger font-semibold' : 'byma-var-display text-muted font-semibold');
      varDisplayEl.textContent = Math.abs(varPct) >= 0.005 ? `${varPct > 0 ? '+' : ''}${varPct.toFixed(2)}%` : '0.00%';
    }
    if (descEl) {
      descEl.textContent = bond.description || 'Título Público Soberano';
    }

    // Métricas específicas de Letras (LECAP/BONCAP), flujo y simulador inmediatos
    this.renderLecapMetrics(bond);
    this.renderCashFlow(bond.symbol);
    this.syncSimulatorControlsUI();
    this.syncSimDateControlsUI();
    this.renderInvestmentSimulator();

    // Ficha técnica y gráfico histórico en paralelo con guarda de secuencia y cancelación previa
    await Promise.all([
      this.loadTechnicalSheet(bond, seq, signal),
      this.loadAndRenderChart(bond, seq, signal)
    ]);
  },

  async loadTechnicalSheet(bond, seq = this.selectRequestSeq, signal = undefined) {
    const cleanSymbol = bond.symbol.toUpperCase().replace(/\s+(24HS|CI|48HS|72HS)$/i, '').replace(/[DCXYZ]$/i, '').trim();
    const cacheKey = `byma_bond_info_${cleanSymbol}`;
    let info = clientCache.get(cacheKey);

    if (!info && bond.technicalSheet && typeof bond.technicalSheet === 'object') {
      info = bond.technicalSheet;
      clientCache.set(cacheKey, info, 10 * 60 * 1000);
    }

    if (!info) {
      try {
        const result = await fetchBymaBondInfo(cleanSymbol, { signal });
        info = (result && result.data && result.data.length > 0) ? result.data[0] : (Array.isArray(result) ? result[0] : null);
        if (!info && bond.technicalSheet) {
          info = bond.technicalSheet;
        }
        if (info) {
          clientCache.set(cacheKey, info, 10 * 60 * 1000);
        }
      } catch (e) {
        if (e?.name === 'AbortError' || seq !== this.selectRequestSeq) return;
        console.warn(`[BYMA] Error al cargar ficha ${bond.symbol}:`, e.message);
        info = bond.technicalSheet || null;
      }
    }

    if (seq !== this.selectRequestSeq) return;

    const descEl = document.getElementById('bymaBonoDesc');
    const isinEl = document.getElementById('bonoIsin');
    const monedaEl = document.getElementById('bonoMoneda');
    const leyEl = document.getElementById('bonoLey');
    const emisorEl = document.getElementById('bonoEmisor');
    const nominalEl = document.getElementById('bonoMontoNominal');
    const residualEl = document.getElementById('bonoMontoResidual');
    const amortEl = document.getElementById('bonoAmortizacion');
    const interesEl = document.getElementById('bonoInteres');

    if (info) {
      if (descEl && info.denominacion) descEl.textContent = info.denominacion;
      if (isinEl) isinEl.textContent = info.codigoIsin || bond.codigoIsin || '-';
      if (monedaEl) monedaEl.textContent = info.moneda || (bond.denominationCcy === 'USD' ? 'Dólares' : 'Pesos');
      if (leyEl) leyEl.textContent = info.ley || bond.ley || '-';
      if (emisorEl) emisorEl.textContent = info.emisor || 'Gobierno Nacional';
      if (nominalEl) nominalEl.textContent = formatValueCompact(info.montoNominal);
      if (residualEl) {
        if (typeof info.montoResidual === 'number') {
          residualEl.textContent = formatValueCompact(info.montoResidual);
        } else {
          residualEl.textContent = info.montoResidual || '-';
        }
      }
      if (amortEl) amortEl.textContent = info.formaAmortizacion || 'Al vencimiento (Bullet).';
      if (interesEl) interesEl.textContent = info.interes || 'Esquema de cupones no especificado.';
      if (isLecapOrBoncapBond(bond)) {
        this.renderLecapMetrics(bond, info);
        this.renderInvestmentSimulator(info);
      }
    } else {
      if (isinEl) isinEl.textContent = bond.codigoIsin || '-';
      if (monedaEl) monedaEl.textContent = bond.denominationCcy || '-';
      if (leyEl) leyEl.textContent = bond.ley || '-';
      if (emisorEl) emisorEl.textContent = 'Gobierno Nacional';
      if (nominalEl) nominalEl.textContent = '-';
      if (residualEl) residualEl.textContent = '-';
      if (amortEl) amortEl.textContent = 'Amortización semestral / al vencimiento.';
      if (interesEl) interesEl.textContent = 'Cupones fijos o flotantes según condiciones de emisión.';
    }
  },

  async loadAndRenderChart(bond, seq = this.selectRequestSeq, signal = undefined) {
    const canvas = document.getElementById('bymaBonoChart');
    const emptyEl = document.getElementById('bymaChartEmptyState');
    if (!canvas) return;

    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let historyData = null;
    const cacheKey = `byma_hist_${bond.symbol}`;
    const cachedHist = clientCache.get(cacheKey);

    if (cachedHist) {
      historyData = cachedHist;
    } else if (bond.historicalSeries && bond.historicalSeries.s === 'ok' && Array.isArray(bond.historicalSeries.c) && bond.historicalSeries.c.length > 0) {
      historyData = bond.historicalSeries;
      clientCache.set(cacheKey, historyData, 5 * 60 * 1000);
    } else {
      try {
        const nowUnix = Math.floor(Date.now() / 1000);
        const fromUnix = nowUnix - 365 * 24 * 3600;
        const res = await fetchBymaHistorical(bond.symbol, fromUnix, nowUnix, { signal });
        if (res && res.s === 'ok' && Array.isArray(res.c) && res.c.length > 0) {
          historyData = res;
          clientCache.set(cacheKey, historyData, 5 * 60 * 1000);
        } else if (bond.historicalSeries && bond.historicalSeries.c && bond.historicalSeries.c.length > 0) {
          historyData = bond.historicalSeries;
        }
      } catch (e) {
        if (e?.name === 'AbortError' || seq !== this.selectRequestSeq) return;
        console.warn(`[BYMA] Error en histórico de ${bond.symbol}:`, e.message);
        if (bond.historicalSeries && bond.historicalSeries.c) {
          historyData = bond.historicalSeries;
        }
      }
    }

    if (seq !== this.selectRequestSeq) return;

    if (!historyData || !Array.isArray(historyData.c) || historyData.c.length === 0) {
      if (appState.byma.chart) {
        unregisterChart(appState.byma.chart);
        appState.byma.chart = null;
      }
      canvas.classList.add('hidden');
      if (emptyEl) emptyEl.classList.remove('hidden');
      return;
    }

    canvas.classList.remove('hidden');
    if (emptyEl) emptyEl.classList.add('hidden');

    // Filtrar por rango temporal
    const daysRange = appState.byma.chartRange || '180';
    let count = historyData.c.length;
    if (daysRange !== 'all') {
      const targetDays = parseInt(daysRange, 10);
      // Asumir ~21 días bursátiles por mes
      const points = Math.min(count, Math.round(targetDays * (21 / 30)));
      count = points > 5 ? points : count;
    }

    const tSlice = historyData.t.slice(-count);
    const cSlice = historyData.c.slice(-count);

    const includeYear = daysRange === 'all' || parseInt(daysRange, 10) > 180 || (
      tSlice.length > 1 &&
      new Date(tSlice[0] * 1000).getFullYear() !== new Date(tSlice[tSlice.length - 1] * 1000).getFullYear()
    );
    const labelFormatOpts = includeYear
      ? { day: '2-digit', month: '2-digit', year: '2-digit' }
      : { day: '2-digit', month: '2-digit' };

    const labels = tSlice.map(ts => {
      const d = new Date(ts * 1000);
      return d.toLocaleDateString('es-AR', labelFormatOpts);
    });

    const isUsd = bond.denominationCcy === 'USD' || bond.symbol.endsWith('D');
    const lineColor = isUsd ? '#0a84ff' : '#30d158';

    // Gradiente de fondo
    const gradient = ctx.createLinearGradient(0, 0, 0, 260);
    gradient.addColorStop(0, isUsd ? 'rgba(10, 132, 255, 0.28)' : 'rgba(48, 209, 88, 0.28)');
    gradient.addColorStop(1, 'rgba(0, 0, 0, 0)');

    const isDark = document.body.classList.contains('dark-theme');
    const textColor = isDark ? '#94a3b8' : '#64748b';
    const gridColor = isDark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(0, 0, 0, 0.06)';
    const isLarge = cSlice.length > LARGE_DATASET_THRESHOLD;

    let maxIdx = -1;
    let minIdx = -1;
    let maxVal = -Infinity;
    let minVal = Infinity;
    for (let i = 0; i < cSlice.length; i++) {
      const v = Number(cSlice[i]);
      if (Number.isFinite(v)) {
        if (v > maxVal) { maxVal = v; maxIdx = i; }
        if (v < minVal) { minVal = v; minIdx = i; }
      }
    }

    const defaultRadius = cSlice.length > 60 ? 0 : 2.5;
    const pointRadii = cSlice.map((_, i) => (i === maxIdx || i === minIdx ? 6 : defaultRadius));
    const pointBgColors = cSlice.map((_, i) => (i === maxIdx || i === minIdx ? '#ffd60a' : lineColor));
    const pointHoverRadii = cSlice.map((_, i) => (i === maxIdx || i === minIdx ? 8 : 5));
    const formatBondLabel = (val) => (isUsd ? `US$ ${Number(val).toFixed(2)}` : `$ ${formatValue(val)}`);

    // Actualización in-place si la instancia de Chart.js ya existe (cero parpadeo de canvas)
    if (appState.byma.chart) {
      syncPendingChartTheme(appState.byma.chart, { skipUpdate: true });
      appState.byma.chart.data.labels = labels;
      const ds = appState.byma.chart.data.datasets[0];
      ds.data = cSlice;
      ds.label = `Precio Cierre (${isUsd ? 'USD' : 'ARS'})`;
      ds.borderColor = lineColor;
      ds.backgroundColor = gradient;
      ds.pointBackgroundColor = pointBgColors;
      ds.pointRadius = pointRadii;
      ds.pointHoverRadius = pointHoverRadii;
      ds.maxIdx = maxIdx;
      ds.minIdx = minIdx;
      ds.formatLabel = formatBondLabel;
      appState.byma.chart.options.animation = isLarge ? false : undefined;
      if (appState.byma.chart.options?.scales?.y?.ticks) {
        appState.byma.chart.options.scales.y.ticks.callback = (v) => isUsd ? `US$ ${v}` : `$ ${formatValueCompact(v)}`;
      }
      if (appState.byma.chart.options?.plugins?.tooltip?.callbacks) {
        appState.byma.chart.options.plugins.tooltip.callbacks.label = (item) => {
          const val = item.raw;
          const formatted = isUsd ? `US$ ${val.toFixed(2)}` : `$ ${formatValue(val)}`;
          let txt = ` Cotización: ${formatted}`;
          if (item.dataIndex === maxIdx) txt += ' 📈 (MÁX)';
          if (item.dataIndex === minIdx) txt += ' 📉 (MÍN)';
          return txt;
        };
      }
      appState.byma.chart.update('active');
      return;
    }

    appState.byma.chart = new Chart(ctx, {
      type: 'line',
      plugins: [maxMinLabelPlugin],
      data: {
        labels,
        datasets: [{
          label: `Precio Cierre (${isUsd ? 'USD' : 'ARS'})`,
          data: cSlice,
          borderColor: lineColor,
          backgroundColor: gradient,
          fill: true,
          tension: 0.25,
          borderWidth: 2,
          pointRadius: pointRadii,
          pointHoverRadius: pointHoverRadii,
          pointBackgroundColor: pointBgColors,
          maxIdx,
          minIdx,
          formatLabel: formatBondLabel
        }]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: isLarge ? false : undefined,
        interaction: {
          mode: 'index',
          intersect: false
        },
        plugins: {
          legend: { display: false },
          tooltip: {
            backgroundColor: isDark ? '#0f172a' : '#ffffff',
            titleColor: isDark ? '#f8fafc' : '#0f172a',
            bodyColor: isDark ? '#94a3b8' : '#64748b',
            borderColor: gridColor,
            borderWidth: 1,
            callbacks: {
              label: (item) => {
                const val = item.raw;
                const formatted = isUsd ? `US$ ${val.toFixed(2)}` : `$ ${formatValue(val)}`;
                const dsMax = item.dataset?.maxIdx;
                const dsMin = item.dataset?.minIdx;
                let txt = ` Cotización: ${formatted}`;
                if (item.dataIndex === dsMax) txt += ' 📈 (MÁX)';
                if (item.dataIndex === dsMin) txt += ' 📉 (MÍN)';
                return txt;
              }
            }
          }
        },
        scales: {
          x: {
            grid: {
              color: gridColor,
              drawBorder: false
            },
            ticks: {
              color: textColor,
              font: { size: 11 },
              maxTicksLimit: 8
            }
          },
          y: {
            grid: {
              color: gridColor,
              drawBorder: false
            },
            ticks: {
              color: textColor,
              font: { size: 11 },
              callback: (v) => isUsd ? `US$ ${v}` : `$ ${formatValueCompact(v)}`
            }
          }
        }
      }
    });

    registerChart(appState.byma.chart);
  },

  renderCashFlow(symbol) {
    const cashFlowBody = document.getElementById('bonoCashFlowBody');
    if (!cashFlowBody) return;
    cashFlowBody.innerHTML = '';

    const flows = this.calculateBonoCashFlow(symbol);
    if (flows.length > 0) {
      const fragment = document.createDocumentFragment();
      flows.forEach(f => {
        const tr = document.createElement('tr');
        const amountClass = f.concepto === 'Amortización' ? 'text-right font-bold byma-amort-cell' : 'text-right font-medium';
        tr.innerHTML = `
          <td>${escapeHtml(f.fecha)}</td>
          <td>${escapeHtml(f.concepto)}</td>
          <td class="${amountClass}">${escapeHtml(f.monto)}</td>
        `;
        fragment.appendChild(tr);
      });
      cashFlowBody.appendChild(fragment);
    } else {
      cashFlowBody.innerHTML = '<tr><td colspan="3" class="text-center text-muted py-3">No hay cupones de cobro futuros proyectados.</td></tr>';
    }
  },

  calculateBonoCashFlow(symbol, hoyIso = getTodayIsoLocal()) {
    const clean = String(symbol || '')
      .toUpperCase()
      .replace(/\s+(24HS|CI|48HS|72HS)$/i, '')
      .replace(/[DCXYZ]$/i, '');
    const flows = [];

    if (clean === 'AL30' || clean === 'GD30') {
      const cronograma = [
        { fecha: '2027-01-09', amort: 8.0, int: 0.375 },
        { fecha: '2027-07-09', amort: 8.0, int: 0.875 },
        { fecha: '2028-01-09', amort: 8.0, int: 0.875 },
        { fecha: '2028-07-09', amort: 8.5, int: 0.875 },
        { fecha: '2029-01-09', amort: 8.5, int: 0.875 },
        { fecha: '2029-07-09', amort: 9.0, int: 0.875 },
        { fecha: '2030-01-09', amort: 9.0, int: 0.875 },
        { fecha: '2030-07-09', amort: 9.0, int: 0.875 }
      ];
      cronograma.forEach(c => {
        if (c.fecha >= hoyIso) {
          const f = formatDate(c.fecha);
          flows.push({ fecha: f, concepto: 'Interés', monto: `${c.int.toFixed(3)}%` });
          flows.push({ fecha: f, concepto: 'Amortización', monto: `${c.amort.toFixed(1)}%` });
        }
      });
    } else if (clean === 'AE38' || clean === 'GD38') {
      const cronograma = [
        { fecha: '2027-01-09', amort: 0.0, int: 2.125 },
        { fecha: '2027-07-09', amort: 4.54, int: 2.50 },
        { fecha: '2028-01-09', amort: 4.54, int: 2.50 }
      ];
      for (let anio = 2028; anio <= 2037; anio++) {
        cronograma.push({ fecha: `${anio}-07-09`, amort: 4.54, int: 2.50 });
        cronograma.push({ fecha: `${anio + 1}-01-09`, amort: 4.54, int: 2.50 });
      }
      cronograma.forEach(c => {
        if (c.fecha >= hoyIso) {
          const f = formatDate(c.fecha);
          flows.push({ fecha: f, concepto: 'Interés', monto: `${c.int.toFixed(3)}%` });
          if (c.amort > 0) {
            flows.push({ fecha: f, concepto: 'Amortización', monto: `${c.amort.toFixed(2)}%` });
          }
        }
      });
    } else if (clean === 'GD35' || clean === 'AL35') {
      const cronograma = [
        { fecha: '2027-01-09', amort: 0.0, int: 1.75 },
        { fecha: '2027-07-09', amort: 0.0, int: 1.75 },
        { fecha: '2028-01-09', amort: 0.0, int: 1.75 },
        { fecha: '2028-07-09', amort: 6.66, int: 2.00 }
      ];
      for (let anio = 2028; anio <= 2034; anio++) {
        cronograma.push({ fecha: `${anio}-07-09`, amort: 6.66, int: 2.00 });
        cronograma.push({ fecha: `${anio + 1}-01-09`, amort: 6.66, int: 2.00 });
      }
      cronograma.forEach(c => {
        if (c.fecha >= hoyIso) {
          const f = formatDate(c.fecha);
          flows.push({ fecha: f, concepto: 'Interés', monto: `${c.int.toFixed(3)}%` });
          if (c.amort > 0) {
            flows.push({ fecha: f, concepto: 'Amortización', monto: `${c.amort.toFixed(2)}%` });
          }
        }
      });
    } else if (clean === 'AL29' || clean === 'GD29') {
      const cronograma = [
        { fecha: '2027-01-09', amort: 10.0, int: 0.50 },
        { fecha: '2027-07-09', amort: 10.0, int: 0.875 },
        { fecha: '2028-01-09', amort: 10.0, int: 0.875 },
        { fecha: '2028-07-09', amort: 10.0, int: 0.875 },
        { fecha: '2029-01-09', amort: 10.0, int: 0.875 },
        { fecha: '2029-07-09', amort: 10.0, int: 0.875 }
      ];
      cronograma.forEach(c => {
        if (c.fecha >= hoyIso) {
          const f = formatDate(c.fecha);
          flows.push({ fecha: f, concepto: 'Interés', monto: `${c.int.toFixed(3)}%` });
          flows.push({ fecha: f, concepto: 'Amortización', monto: `${c.amort.toFixed(1)}%` });
        }
      });
    } else if (clean === 'TX26') {
      if ('2026-11-09' >= hoyIso) {
        flows.push({ fecha: '09/11/2026', concepto: 'Amortización Final + CER', monto: '100% + CER' });
      }
    } else if (clean === 'TX28') {
      if ('2027-11-09' >= hoyIso) {
        flows.push({ fecha: '09/11/2027', concepto: 'Amortización Cuota 1 + CER', monto: '50% + CER' });
      }
      if ('2028-11-09' >= hoyIso) {
        flows.push({ fecha: '09/11/2028', concepto: 'Amortización Final + CER', monto: '50% + CER' });
      }
    }

    if (clean.startsWith('S') || clean.startsWith('B') || /^T\d{2}[A-Z]\d$/i.test(clean)) {
      const bondInfo = appState.byma.bonds.find(b => b.symbol === symbol);
      const metrics = bondInfo ? computeLecapMetrics(bondInfo, hoyIso) : null;
      const maturity = (metrics?.maturityDate || (bondInfo?.maturityDate ? String(bondInfo.maturityDate).split('T')[0] : ''));
      if (maturity && maturity >= hoyIso) {
        const pagoTxt = metrics?.pagoFinal
          ? `$${formatValue(metrics.pagoFinal)} c/100 VN`
          : '100% (Liquidación al Vencimiento)';
        flows.push({
          fecha: formatDate(maturity),
          concepto: 'Amortización + Rendimiento Capitalizable',
          monto: pagoTxt
        });
      }
    }

    return flows;
  },

  renderLecapMetrics(bond, techSheet = null) {
    const box = document.getElementById('bymaLecapMetricsBox');
    if (!box) return;
    if (!bond || !isLecapOrBoncapBond(bond)) {
      box.classList.add('hidden');
      return;
    }

    const metrics = computeLecapMetrics(bond, getTodayIsoLocal(), techSheet);
    if (!metrics || !metrics.maturityDate) {
      box.classList.add('hidden');
      return;
    }

    box.classList.remove('hidden');
    const vtoEl = document.getElementById('lecapVencimientoVal');
    const diasEl = document.getElementById('lecapDiasRestantesSub');
    const pagoEl = document.getElementById('lecapPagoFinalVal');
    const tnaEl = document.getElementById('lecapTnaVal');
    const teaEl = document.getElementById('lecapTeaVal');
    const temEl = document.getElementById('lecapTemSub');

    if (vtoEl) vtoEl.textContent = formatDate(metrics.maturityDate);
    if (diasEl) {
      diasEl.textContent = metrics.daysToMaturity !== null
        ? (metrics.daysToMaturity > 0 ? `Faltan ${metrics.daysToMaturity} días` : 'Vencida')
        : '-';
    }
    if (pagoEl) pagoEl.textContent = metrics.pagoFinal ? `$ ${formatValue(metrics.pagoFinal)}` : 'Al vencimiento';
    if (tnaEl) tnaEl.textContent = metrics.tna !== null ? `${metrics.tna.toFixed(2)}%` : '-';
    if (teaEl) teaEl.textContent = metrics.tea !== null ? `${metrics.tea.toFixed(2)}%` : '-';
    if (temEl) temEl.textContent = metrics.tem !== null ? `TEM: ${metrics.tem.toFixed(2)}%` : 'TEM: -';
  },

  /**
   * Construye los flujos futuros numéricos por cada 100 VN para el Simulador de Inversión.
   * Devuelve { paymentCcy, isCerAdjusted, items: [{ fechaIso, fecha, concepto, pagoPor100Vn }] }.
   */
  getStructuredCashFlow(bond, hoyIso = getTodayIsoLocal(), techSheet = null) {
    if (!bond || !bond.symbol) return { paymentCcy: 'ARS', isCerAdjusted: false, items: [] };
    const clean = String(bond.symbol)
      .toUpperCase()
      .replace(/\s+(24HS|CI|48HS|72HS)$/i, '')
      .replace(/[DCXYZ]$/i, '');

    const buildStepUpUsd = (schedule) => {
      const items = [];
      let residual = 100;
      schedule.forEach((step) => {
        if (step.fecha < hoyIso) {
          residual = Math.max(0, Number((residual - step.amort).toFixed(6)));
          return;
        }
        const intPer100 = Number(((residual * (step.tasaAnual / 100)) / 2).toFixed(4));
        const amortPer100 = Number(step.amort.toFixed(4));
        const f = formatDate(step.fecha);
        if (intPer100 > 0) {
          items.push({ fechaIso: step.fecha, fecha: f, concepto: 'Renta (Interés)', pagoPor100Vn: intPer100 });
        }
        if (amortPer100 > 0) {
          items.push({ fechaIso: step.fecha, fecha: f, concepto: 'Amortización Capital', pagoPor100Vn: amortPer100 });
        }
        residual = Math.max(0, Number((residual - step.amort).toFixed(6)));
      });
      return { paymentCcy: 'USD', isCerAdjusted: false, items };
    };

    // Bonares y Globales 2030 (Res. 381/2020): 1ra cuota 4% Jul-24, 12 cuotas 8% Ene-25..Jul-30
    if (clean === 'AL30' || clean === 'GD30') {
      const sched = [
        { fecha: '2024-07-09', amort: 4, tasaAnual: 0.75 },
        { fecha: '2025-01-09', amort: 8, tasaAnual: 0.75 },
        { fecha: '2025-07-09', amort: 8, tasaAnual: 0.75 },
        { fecha: '2026-01-09', amort: 8, tasaAnual: 0.75 },
        { fecha: '2026-07-09', amort: 8, tasaAnual: 0.75 },
        { fecha: '2027-01-09', amort: 8, tasaAnual: 0.75 },
        { fecha: '2027-07-09', amort: 8, tasaAnual: 0.75 },
        { fecha: '2028-01-09', amort: 8, tasaAnual: 1.75 },
        { fecha: '2028-07-09', amort: 8, tasaAnual: 1.75 },
        { fecha: '2029-01-09', amort: 8, tasaAnual: 1.75 },
        { fecha: '2029-07-09', amort: 8, tasaAnual: 1.75 },
        { fecha: '2030-01-09', amort: 8, tasaAnual: 1.75 },
        { fecha: '2030-07-09', amort: 8, tasaAnual: 1.75 }
      ];
      return buildStepUpUsd(sched);
    }

    // Bonares y Globales 2029: 10 cuotas de 10% Ene-25..Jul-29, interés 1% anual
    if (clean === 'AL29' || clean === 'GD29') {
      const sched = [];
      for (let y = 2025; y <= 2029; y++) {
        sched.push({ fecha: `${y}-01-09`, amort: 10, tasaAnual: 1.0 });
        sched.push({ fecha: `${y}-07-09`, amort: 10, tasaAnual: 1.0 });
      }
      return buildStepUpUsd(sched);
    }

    // Bonares y Globales 2038: 22 cuotas semestrales desde Jul-27 a Ene-38, interés 5% anual desde Jul-24
    if (clean === 'AE38' || clean === 'GD38') {
      const sched = [];
      for (let y = 2027; y <= 2038; y++) {
        if (y === 2027) {
          sched.push({ fecha: '2027-01-09', amort: 0, tasaAnual: 5.0 });
          sched.push({ fecha: '2027-07-09', amort: 100 / 22, tasaAnual: 5.0 });
        } else if (y === 2038) {
          sched.push({ fecha: '2038-01-09', amort: 100 / 22, tasaAnual: 5.0 });
        } else {
          sched.push({ fecha: `${y}-01-09`, amort: 100 / 22, tasaAnual: 5.0 });
          sched.push({ fecha: `${y}-07-09`, amort: 100 / 22, tasaAnual: 5.0 });
        }
      }
      return buildStepUpUsd(sched);
    }

    // Bonares y Globales 2035: 10 cuotas semestrales 10% desde Ene-31 a Jul-35
    if (clean === 'AL35' || clean === 'GD35') {
      const sched = [];
      for (let y = 2027; y <= 2035; y++) {
        const rate = y < 2028 ? 4.125 : (y === 2028 ? 4.125 : 4.75);
        const rateH2 = y < 2027 ? 4.125 : (y === 2027 ? 4.125 : (y === 2028 ? 4.75 : 5.0));
        sched.push({ fecha: `${y}-01-09`, amort: y >= 2031 ? 10 : 0, tasaAnual: y >= 2029 ? 5.0 : rate });
        sched.push({ fecha: `${y}-07-09`, amort: y >= 2031 ? 10 : 0, tasaAnual: y >= 2029 ? 5.0 : rateH2 });
      }
      return buildStepUpUsd(sched);
    }

    // Global 2046: 44 cuotas semestrales de 2.2727% desde Ene-25 a Jul-46
    if (clean === 'GD46') {
      const sched = [];
      for (let y = 2025; y <= 2046; y++) {
        const rate = y <= 2027 ? 4.125 : (y <= 2029 ? 4.375 : 5.0);
        sched.push({ fecha: `${y}-01-09`, amort: 100 / 44, tasaAnual: rate });
        sched.push({ fecha: `${y}-07-09`, amort: 100 / 44, tasaAnual: rate });
      }
      return buildStepUpUsd(sched);
    }

    // Letras y Bonos Capitalizables en Pesos (LECAP / BONCAP)
    if (isLecapOrBoncapBond(bond)) {
      const metrics = computeLecapMetrics(bond, hoyIso, techSheet);
      if (metrics && metrics.maturityDate && metrics.maturityDate >= hoyIso && metrics.pagoFinal > 0) {
        return {
          paymentCcy: 'ARS',
          isCerAdjusted: false,
          lecapMetrics: metrics,
          items: [{
            fechaIso: metrics.maturityDate,
            fecha: formatDate(metrics.maturityDate),
            concepto: 'Amortización + Interés Capitalizado (Vencimiento)',
            pagoPor100Vn: metrics.pagoFinal
          }]
        };
      }
      return { paymentCcy: 'ARS', isCerAdjusted: false, lecapMetrics: metrics, items: [] };
    }

    // Bonos ajustados por CER (estimación a CER vigente / base precio actual)
    const refPx = Number(bond.trade || bond.previousSettlementPrice || 0);
    if (clean === 'TX28' && refPx > 0) {
      const items = [];
      if ('2027-11-09' >= hoyIso) {
        items.push({ fechaIso: '2027-11-09', fecha: '09/11/2027', concepto: 'Amortización Cuota 1 (50% + CER)', pagoPor100Vn: Number((refPx * 0.51).toFixed(2)) });
      }
      if ('2028-11-09' >= hoyIso) {
        items.push({ fechaIso: '2028-11-09', fecha: '09/11/2028', concepto: 'Amortización Final (50% + CER)', pagoPor100Vn: Number((refPx * 0.51).toFixed(2)) });
      }
      return { paymentCcy: 'ARS', isCerAdjusted: true, items };
    }

    if ((clean === 'TZX28' || clean === 'TZXM7') && refPx > 0) {
      const mat = bond.maturityDate ? String(bond.maturityDate).slice(0, 10) : (clean === 'TZX28' ? '2028-06-30' : '2027-03-31');
      if (mat >= hoyIso) {
        return {
          paymentCcy: 'ARS',
          isCerAdjusted: true,
          items: [{
            fechaIso: mat,
            fecha: formatDate(mat),
            concepto: 'Amortización Única Cero Cupón + CER',
            pagoPor100Vn: Number((refPx * 1.05).toFixed(2))
          }]
        };
      }
    }

    return { paymentCcy: bond.denominationCcy === 'USD' ? 'USD' : 'ARS', isCerAdjusted: false, items: [] };
  },

  resolveImpliedMepRate() {
    const ind = appState.byma.indicadores;
    if (ind && Number(ind.mepAl30) > 0) return Number(ind.mepAl30);
    const al30 = this._bondBySymbol.get('AL30');
    const al30d = this._bondBySymbol.get('AL30D');
    if (al30 && al30d && Number(al30.trade) > 0 && Number(al30d.trade) > 0) {
      return Number(al30.trade) / Number(al30d.trade);
    }
    if (appState.dolares?.live?.mep > 0) return Number(appState.dolares.live.mep);
    return 0;
  },

  syncSimulatorControlsUI() {
    const bond = appState.byma.selectedBond;
    const mode = appState.byma.simMode || 'monto';
    const isUsdQuote = Boolean(bond && (bond.denominationCcy === 'USD' || String(bond.symbol || '').endsWith('D')));

    const btnMonto = document.getElementById('btnBymaSimModoMonto');
    const btnNom = document.getElementById('btnBymaSimModoNominales');
    const inputLabel = document.getElementById('bymaSimInputLabel');
    const inputEl = document.getElementById('bymaSimInput');
    const quickWrap = document.getElementById('bymaSimQuickAmounts');

    if (btnMonto) btnMonto.classList.toggle('active', mode === 'monto');
    if (btnNom) btnNom.classList.toggle('active', mode === 'nominales');

    if (inputLabel) {
      if (mode === 'nominales') {
        inputLabel.textContent = 'Cantidad de bonos / letras (VN)';
      } else {
        inputLabel.textContent = isUsdQuote ? 'Monto a invertir (US$)' : 'Monto a invertir (ARS)';
      }
    }

    if (inputEl) {
      if (mode === 'nominales') {
        inputEl.value = String(appState.byma.simQuantity || 1000);
      } else {
        if (isUsdQuote && (appState.byma.simAmount || 0) >= 100000) {
          appState.byma.simAmount = 1000;
        } else if (!isUsdQuote && (appState.byma.simAmount || 0) <= 5000) {
          appState.byma.simAmount = 1000000;
        }
        inputEl.value = String(appState.byma.simAmount || (isUsdQuote ? 1000 : 1000000));
      }
    }

    if (quickWrap) {
      const presets = mode === 'nominales'
        ? [
            { val: 100, label: '100 VN' },
            { val: 1000, label: '1.000 VN' },
            { val: 10000, label: '10.000 VN' },
            { val: 100000, label: '100.000 VN' }
          ]
        : (isUsdQuote
            ? [
                { val: 500, label: 'US$ 500' },
                { val: 1000, label: 'US$ 1.000' },
                { val: 5000, label: 'US$ 5.000' },
                { val: 10000, label: 'US$ 10.000' }
              ]
            : [
                { val: 100000, label: '$100 mil' },
                { val: 500000, label: '$500 mil' },
                { val: 1000000, label: '$1 M' },
                { val: 5000000, label: '$5 M' }
              ]);
      quickWrap.innerHTML = presets
        .map((p) => `<button type="button" class="range-btn" data-quick-val="${p.val}">${escapeHtml(p.label)}</button>`)
        .join('');
    }
  },

  applySimDatePreset(range = 'all', hoyIso = getTodayIsoLocal()) {
    appState.byma.simDatePreset = range;
    if (range === 'all') {
      appState.byma.simDateFrom = '';
      appState.byma.simDateTo = '';
    } else {
      const days = parseInt(range, 10);
      if (Number.isFinite(days) && days > 0) {
        appState.byma.simDateFrom = hoyIso;
        appState.byma.simDateTo = shiftIsoDateDays(hoyIso, days);
      }
    }
    this.syncSimDateControlsUI();
    this.renderInvestmentSimulator();
  },

  syncSimDateControlsUI() {
    const preset = appState.byma.simDatePreset || 'all';
    const dateFrom = appState.byma.simDateFrom || '';
    const dateTo = appState.byma.simDateTo || '';

    const presetsEl = document.getElementById('bymaSimDatePresets');
    if (presetsEl && typeof presetsEl.querySelectorAll === 'function') {
      presetsEl.querySelectorAll('button[data-sim-range]').forEach((btn) => {
        btn.classList.toggle('active', btn.getAttribute('data-sim-range') === preset);
      });
    }

    const fromInput = document.getElementById('bymaSimDateFrom');
    const toInput = document.getElementById('bymaSimDateTo');
    const resetBtn = document.getElementById('btnBymaSimResetDates');
    if (fromInput && fromInput.value !== dateFrom) fromInput.value = dateFrom;
    if (toInput && toInput.value !== dateTo) toInput.value = dateTo;
    if (resetBtn) {
      const hasFilter = Boolean(dateFrom || dateTo || preset !== 'all');
      resetBtn.classList.toggle('hidden', !hasFilter);
    }
  },

  simulateInvestment(bond, {
    mode = appState.byma.simMode || 'monto',
    amount = appState.byma.simAmount || 1000000,
    quantity = appState.byma.simQuantity || 1000,
    commissionPct = appState.byma.simCommission || 0,
    dateFrom = appState.byma.simDateFrom || '',
    dateTo = appState.byma.simDateTo || '',
    hoyIso = getTodayIsoLocal(),
    techSheet = null
  } = {}) {
    if (!bond) return null;
    const pricePer100 = Number(bond.trade || bond.previousSettlementPrice || 0);
    if (pricePer100 <= 0) return null;

    const isUsdQuote = bond.denominationCcy === 'USD' || String(bond.symbol || '').endsWith('D');
    const quoteCcy = isUsdQuote ? 'USD' : 'ARS';
    const pricePerUnit = pricePer100 / 100;
    const commFactor = 1 + Math.max(0, Number(commissionPct) || 0) / 100;

    let nominales = 0;
    let totalInvested = 0;
    let netInvested = 0;

    if (mode === 'nominales') {
      nominales = Math.max(0, Math.floor(Number(quantity) || 0));
      netInvested = nominales * pricePerUnit;
      totalInvested = netInvested * commFactor;
    } else {
      const targetGross = Math.max(0, Number(amount) || 0);
      const netBudget = targetGross / commFactor;
      nominales = Math.floor(netBudget / pricePerUnit);
      netInvested = nominales * pricePerUnit;
      totalInvested = netInvested * commFactor;
    }

    const structured = this.getStructuredCashFlow(bond, hoyIso, techSheet);
    const paymentCcy = structured.paymentCcy;
    const mepRate = this.resolveImpliedMepRate();

    const allItems = structured.items || [];
    const safeFrom = String(dateFrom || '').slice(0, 10);
    const safeTo = String(dateTo || '').slice(0, 10);
    const hasDateFilter = Boolean(safeFrom || safeTo);

    const filteredItems = allItems.filter((item) => {
      if (safeFrom && item.fechaIso < safeFrom) return false;
      if (safeTo && item.fechaIso > safeTo) return false;
      return true;
    });

    let cumulative = 0;
    const rows = filteredItems.map((item) => {
      const cobro = (nominales / 100) * item.pagoPor100Vn;
      cumulative += cobro;
      return {
        ...item,
        cobro,
        acumulado: cumulative
      };
    });

    const totalCobrar = cumulative;
    // Calcular ganancia comparable en la misma moneda (o convirtiendo ARS->USD vía MEP si compra ARS y cobra USD)
    let gainAmount = null;
    let gainPct = null;
    let gainCcy = paymentCcy;
    let investedInPaymentCcy = totalInvested;

    if (rows.length > 0 && totalInvested > 0) {
      if (quoteCcy === paymentCcy) {
        gainAmount = totalCobrar - totalInvested;
        gainPct = (gainAmount / totalInvested) * 100;
        gainCcy = paymentCcy;
      } else if (quoteCcy === 'ARS' && paymentCcy === 'USD' && mepRate > 0) {
        investedInPaymentCcy = totalInvested / mepRate;
        gainAmount = totalCobrar - investedInPaymentCcy;
        gainPct = investedInPaymentCcy > 0 ? (gainAmount / investedInPaymentCcy) * 100 : null;
        gainCcy = 'USD';
      }
    }

    // Agrupar cobros por fecha para la Línea de Tiempo visual
    const timelineMap = new Map();
    rows.forEach((r) => {
      let node = timelineMap.get(r.fechaIso);
      if (!node) {
        node = {
          fechaIso: r.fechaIso,
          fecha: r.fecha,
          renta: 0,
          amortizacion: 0,
          totalFecha: 0,
          acumulado: 0,
          conceptos: []
        };
        timelineMap.set(r.fechaIso, node);
      }
      if (/Amortizaci/i.test(r.concepto)) {
        node.amortizacion += r.cobro;
      } else {
        node.renta += r.cobro;
      }
      node.totalFecha += r.cobro;
      node.acumulado = r.acumulado;
      node.conceptos.push(r.concepto);
    });

    const lastFullIso = allItems.length > 0 ? allItems[allItems.length - 1].fechaIso : '';
    const denomForProgress = totalCobrar > 0 ? totalCobrar : 1;
    const timelineNodes = Array.from(timelineMap.values()).map((node) => {
      const recoveryPct = investedInPaymentCcy > 0
        ? Number(((node.acumulado / investedInPaymentCcy) * 100).toFixed(1))
        : null;
      const sharePct = Math.min(100, Math.max(4, Math.round((node.acumulado / denomForProgress) * 100)));
      const isFinalMaturity = Boolean(lastFullIso && node.fechaIso === lastFullIso);
      return {
        ...node,
        recoveryPct,
        sharePct,
        isFinalMaturity
      };
    });

    return {
      symbol: bond.symbol,
      mode,
      quoteCcy,
      paymentCcy,
      isCerAdjusted: Boolean(structured.isCerAdjusted),
      lecapMetrics: structured.lecapMetrics || null,
      pricePer100,
      commissionPct: Math.max(0, Number(commissionPct) || 0),
      nominales,
      netInvested,
      totalInvested,
      investedInPaymentCcy,
      mepRate,
      totalCobrar,
      gainAmount,
      gainPct,
      gainCcy,
      hasDateFilter,
      dateFrom: safeFrom,
      dateTo: safeTo,
      totalAvailableCount: allItems.length,
      minAvailableIso: allItems.length > 0 ? allItems[0].fechaIso : '',
      maxAvailableIso: lastFullIso,
      rows,
      timelineNodes
    };
  },

  renderSimTimeline(sim, fmtMoney) {
    const section = document.getElementById('bymaSimTimelineSection');
    const summaryEl = document.getElementById('bymaSimTimelineSummary');
    const track = document.getElementById('bymaSimTimelineTrack');
    const fromInput = document.getElementById('bymaSimDateFrom');
    const toInput = document.getElementById('bymaSimDateTo');
    if (!track) return;

    if (!sim || sim.totalAvailableCount === 0) {
      if (section) section.classList.add('hidden');
      return;
    }

    if (section) section.classList.remove('hidden');
    if (fromInput && sim.minAvailableIso) {
      fromInput.min = sim.minAvailableIso;
      fromInput.max = sim.maxAvailableIso;
    }
    if (toInput && sim.minAvailableIso) {
      toInput.min = sim.minAvailableIso;
      toInput.max = sim.maxAvailableIso;
    }

    const nodes = sim.timelineNodes || [];
    if (summaryEl) {
      if (nodes.length === 0) {
        summaryEl.textContent = '0 fechas en el rango seleccionado';
      } else if (nodes.length === 1) {
        summaryEl.textContent = `1 cobro • ${nodes[0].fecha}`;
      } else {
        summaryEl.textContent = `${nodes.length} fechas • ${nodes[0].fecha} al ${nodes[nodes.length - 1].fecha}`;
      }
    }

    track.innerHTML = '';
    if (nodes.length === 0) {
      track.classList.add('is-empty');
      track.innerHTML = '<div class="timeline-empty-msg">No hay cobros proyectados dentro del rango de fechas seleccionado. Probá ampliar el horizonte o tocar "Restablecer".</div>';
      return;
    }

    track.classList.remove('is-empty');
    const frag = document.createDocumentFragment();
    nodes.forEach((n) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.setAttribute('data-fecha-iso', n.fechaIso);
      btn.setAttribute('title', `Hacé clic para ajustar el flujo acumulado hasta el ${n.fecha}`);
      const isSelectedCutoff = Boolean(sim.dateTo && sim.dateTo === n.fechaIso);
      btn.className = `timeline-milestone${n.isFinalMaturity ? ' is-final-maturity' : ''}${isSelectedCutoff ? ' is-selected-cutoff' : ''}`;

      let tagText = 'Renta';
      if (n.isFinalMaturity) {
        tagText = 'Vencimiento';
      } else if (n.amortizacion > 0 && n.renta > 0) {
        tagText = 'Renta + Amort.';
      } else if (n.amortizacion > 0) {
        tagText = 'Amortización';
      }

      const parts = [];
      if (n.renta > 0) parts.push(`Renta: ${fmtMoney(n.renta, sim.paymentCcy)}`);
      if (n.amortizacion > 0) parts.push(`Amort.: ${fmtMoney(n.amortizacion, sim.paymentCcy)}`);
      const breakdownText = parts.length > 0 ? parts.join(' • ') : 'Liquidación final';
      const recTxt = n.recoveryPct !== null ? `${n.recoveryPct.toFixed(0)}% cap.` : '';

      btn.innerHTML = `
        <span class="timeline-node-dot" aria-hidden="true"></span>
        <div class="timeline-node-date">
          <span>${escapeHtml(n.fecha)}</span>
          <span class="timeline-node-tag">${escapeHtml(tagText)}</span>
        </div>
        <div class="timeline-node-amount">${escapeHtml(fmtMoney(n.totalFecha, sim.paymentCcy))}</div>
        <div class="timeline-node-breakdown">${escapeHtml(breakdownText)}</div>
        <div class="timeline-node-accum">
          <span>Acum: ${escapeHtml(fmtMoney(n.acumulado, sim.paymentCcy))}</span>
          <span>${escapeHtml(recTxt)}</span>
        </div>
        <div class="timeline-progress-track" aria-hidden="true">
          <div class="timeline-progress-fill" style="width: ${n.sharePct}%;"></div>
        </div>
      `;
      frag.appendChild(btn);
    });
    track.appendChild(frag);
  },

  renderInvestmentSimulator(techSheet = null) {
    const bond = appState.byma.selectedBond;
    const symTitle = document.getElementById('bymaSimSymbolTitle');
    const priceSub = document.getElementById('bymaSimPriceSubtitle');
    const elInvertido = document.getElementById('bymaSimInvertido');
    const elInvertidoSub = document.getElementById('bymaSimInvertidoSub');
    const elNominales = document.getElementById('bymaSimNominales');
    const elNominalesSub = document.getElementById('bymaSimNominalesSub');
    const elTotal = document.getElementById('bymaSimTotalCobrar');
    const elTotalSub = document.getElementById('bymaSimTotalCobrarSub');
    const elGanancia = document.getElementById('bymaSimGanancia');
    const elGananciaSub = document.getElementById('bymaSimGananciaSub');
    const elNota = document.getElementById('bymaSimNota');
    const tbody = document.getElementById('bymaSimFlowBody');
    const tfoot = document.getElementById('bymaSimFlowFoot');

    if (!tbody) return;

    const sim = this.simulateInvestment(bond, { techSheet });
    if (!sim) {
      if (symTitle) symTitle.textContent = bond?.symbol || '-';
      if (elInvertido) elInvertido.textContent = '-';
      if (elNominales) elNominales.textContent = '-';
      if (elTotal) elTotal.textContent = '-';
      if (elGanancia) elGanancia.textContent = '-';
      this.renderSimTimeline(null, () => '-');
      tbody.innerHTML = '<tr><td colspan="5" class="text-center text-muted py-3">Sin cotización disponible para simular esta especie.</td></tr>';
      if (tfoot) tfoot.innerHTML = '';
      return;
    }

    const fmtMoney = (val, ccy) => `${ccy === 'USD' ? 'US$' : '$'} ${formatValue(val)}`;

    if (symTitle) symTitle.textContent = sim.symbol;
    if (priceSub) {
      priceSub.textContent = `Cotización actual cada 100 VN: ${fmtMoney(sim.pricePer100, sim.quoteCcy)} • Cobro en ${sim.paymentCcy === 'USD' ? 'Dólares (USD)' : 'Pesos (ARS)'}`;
    }

    if (elInvertido) elInvertido.textContent = fmtMoney(sim.totalInvested, sim.quoteCcy);
    if (elInvertidoSub) {
      if (sim.quoteCcy === 'ARS' && sim.paymentCcy === 'USD' && sim.mepRate > 0) {
        elInvertidoSub.textContent = `≈ ${fmtMoney(sim.investedInPaymentCcy, 'USD')} a MEP $${formatValue(sim.mepRate)}`;
      } else {
        elInvertidoSub.textContent = sim.commissionPct > 0
          ? `Incluye ${sim.commissionPct.toFixed(2)}% de comisión`
          : 'Sin comisiones aplicadas';
      }
    }

    if (elNominales) elNominales.textContent = `${Math.round(sim.nominales).toLocaleString('es-AR')} VN`;
    if (elNominalesSub) {
      elNominalesSub.textContent = `Precio c/100 VN: ${fmtMoney(sim.pricePer100, sim.quoteCcy)}`;
    }

    // Renderizar línea de tiempo visual entre los KPIs y la nota
    this.renderSimTimeline(sim, fmtMoney);

    if (sim.rows.length > 0) {
      if (elTotal) elTotal.textContent = fmtMoney(sim.totalCobrar, sim.paymentCcy);
      if (elTotalSub) {
        const rangeSuffix = sim.hasDateFilter ? ' (en rango filtrado)' : '';
        if (sim.quoteCcy === 'ARS' && sim.paymentCcy === 'USD' && sim.mepRate > 0) {
          elTotalSub.textContent = `≈ ${fmtMoney(sim.totalCobrar * sim.mepRate, 'ARS')} en ${sim.rows.length} pagos${rangeSuffix}`;
        } else {
          elTotalSub.textContent = `Distribuido en ${sim.rows.length} ${sim.rows.length === 1 ? 'pago' : 'cobros'}${rangeSuffix}`;
        }
      }

      if (elGanancia) {
        if (sim.gainAmount !== null) {
          const sign = sim.gainAmount >= 0 ? '+' : '';
          elGanancia.textContent = `${sign}${fmtMoney(sim.gainAmount, sim.gainCcy)}`;
          elGanancia.className = `byma-sim-kpi-val ${sim.gainAmount >= 0 ? 'text-success' : 'text-danger'}`;
        } else {
          elGanancia.textContent = '-';
          elGanancia.className = 'byma-sim-kpi-val';
        }
      }
      if (elGananciaSub) {
        if (sim.gainPct !== null) {
          if (sim.hasDateFilter && sim.rows.length < sim.totalAvailableCount && sim.investedInPaymentCcy > 0) {
            const recov = (sim.totalCobrar / sim.investedInPaymentCcy) * 100;
            elGananciaSub.textContent = `Recupero acumulado: ${recov.toFixed(1)}% del capital (${sim.gainPct >= 0 ? '+' : ''}${sim.gainPct.toFixed(2)}% neto en el rango)`;
          } else {
            const baseTxt = `${sim.gainPct >= 0 ? '+' : ''}${sim.gainPct.toFixed(2)}% directo`;
            if (sim.lecapMetrics?.tna !== null && sim.lecapMetrics?.tna !== undefined) {
              elGananciaSub.textContent = `${baseTxt} • TNA ${sim.lecapMetrics.tna.toFixed(2)}% / TEA ${sim.lecapMetrics.tea.toFixed(2)}%`;
            } else {
              elGananciaSub.textContent = sim.quoteCcy === 'ARS' && sim.paymentCcy === 'USD'
                ? `${baseTxt} medido en USD (MEP)`
                : baseTxt;
            }
          }
        } else {
          elGananciaSub.textContent = '-';
        }
      }
    } else if (sim.totalAvailableCount > 0 && sim.hasDateFilter) {
      if (elTotal) elTotal.textContent = fmtMoney(0, sim.paymentCcy);
      if (elTotalSub) elTotalSub.textContent = '0 pagos en el rango de fechas elegido';
      if (elGanancia) {
        elGanancia.textContent = '-';
        elGanancia.className = 'byma-sim-kpi-val';
      }
      if (elGananciaSub) elGananciaSub.textContent = 'Ampliá el rango para ver cobros';
    } else {
      if (elTotal) elTotal.textContent = 'Sin flujo cargado';
      if (elTotalSub) elTotalSub.textContent = 'Consultá la ficha técnica';
      if (elGanancia) {
        elGanancia.textContent = '-';
        elGanancia.className = 'byma-sim-kpi-val';
      }
      if (elGananciaSub) elGananciaSub.textContent = '-';
    }

    if (elNota) {
      if (sim.isCerAdjusted) {
        elNota.textContent = 'Nota: Especie ajustada por CER. Los cobros estimados están expresados a moneda constante actual y se actualizarán adicionalmente por la inflación (CER) hasta cada fecha de pago.';
      } else if (sim.lecapMetrics?.maturityDate) {
        elNota.textContent = `Nota: Letra/Bono capitalizable en pesos con vencimiento el ${formatDate(sim.lecapMetrics.maturityDate)} (${sim.lecapMetrics.daysToMaturity > 0 ? `en ${sim.lecapMetrics.daysToMaturity} días` : 'vencida'}). Pago único al vencimiento de $${formatValue(sim.lecapMetrics.pagoFinal)} cada 100 VN.`;
      } else if (sim.quoteCcy === 'ARS' && sim.paymentCcy === 'USD') {
        elNota.textContent = 'Nota: Comprás en pesos (ARS), pero los cupones y amortizaciones de este bono soberano se cobran en dólares billete (USD) según capital residual.';
      } else {
        elNota.textContent = 'Nota: Simulación orientativa basada en la cotización actual cada 100 VN y el calendario oficial de pagos futuros.';
      }
    }

    tbody.innerHTML = '';
    if (tfoot) tfoot.innerHTML = '';

    if (sim.rows.length === 0) {
      const msg = sim.totalAvailableCount > 0 && sim.hasDateFilter
        ? 'No hay pagos proyectados en el rango de fechas seleccionado.'
        : 'Esta especie no tiene un calendario de cupones futuros estandarizado para simular cobros.';
      tbody.innerHTML = `<tr><td colspan="5" class="text-center text-muted py-3">${msg}</td></tr>`;
      return;
    }

    const fragment = document.createDocumentFragment();
    sim.rows.forEach((r) => {
      const tr = document.createElement('tr');
      const isAmort = /Amortizaci/i.test(r.concepto);
      tr.innerHTML = `
        <td class="font-medium">${escapeHtml(r.fecha)}</td>
        <td>${escapeHtml(r.concepto)}</td>
        <td class="text-right text-muted">${escapeHtml(fmtMoney(r.pagoPor100Vn, sim.paymentCcy))}</td>
        <td class="text-right font-bold ${isAmort ? 'byma-amort-cell' : 'text-success'}">${escapeHtml(fmtMoney(r.cobro, sim.paymentCcy))}</td>
        <td class="text-right font-semibold">${escapeHtml(fmtMoney(r.acumulado, sim.paymentCcy))}</td>
      `;
      fragment.appendChild(tr);
    });
    tbody.appendChild(fragment);

    if (tfoot) {
      const totalPor100 = sim.rows.reduce((acc, r) => acc + r.pagoPor100Vn, 0);
      tfoot.innerHTML = `
        <tr>
          <td colspan="2">Total Proyectado (${sim.rows.length} ${sim.rows.length === 1 ? 'pago' : 'pagos'}${sim.hasDateFilter ? ' en rango' : ''})</td>
          <td class="text-right">${escapeHtml(fmtMoney(totalPor100, sim.paymentCcy))}</td>
          <td class="text-right text-success">${escapeHtml(fmtMoney(sim.totalCobrar, sim.paymentCcy))}</td>
          <td class="text-right text-success">${escapeHtml(fmtMoney(sim.totalCobrar, sim.paymentCcy))}</td>
        </tr>
      `;
    }
  },

  async loadAndRenderRiesgoPaisChart({ forceRefresh = false } = {}) {
    const canvas = document.getElementById('bymaRiesgoPaisChart');
    const subEl = document.getElementById('bymaRiesgoHistSubtitle');
    if (!canvas || typeof Chart === 'undefined') return;

    const range = appState.byma.riesgoPaisRange || '1A';
    const isAll = range === 'Todo';
    const cacheKey = isAll ? 'byma_riesgo_pais_hist_all' : 'byma_riesgo_pais_hist_365';

    let rawSeries = null;
    if (!forceRefresh && !isAll && Array.isArray(appState.byma.riesgoPaisHistAll) && appState.byma.riesgoPaisHistAll.length > 0) {
      // Derivar 3M / 6M / 1A en memoria desde riesgoPaisHistAll sin nueva petición HTTP
      const fullSeries = appState.byma.riesgoPaisHistAll;
      const latestIsoAll = String(fullSeries[fullSeries.length - 1].fecha || getTodayIsoLocal()).slice(0, 10);
      const cutoff1y = shiftIsoDateDays(latestIsoAll, -365);
      const yearSlice = fullSeries.filter((p) => p.fecha >= cutoff1y);
      rawSeries = yearSlice.length > 1 ? yearSlice : fullSeries;
    } else {
      rawSeries = !forceRefresh ? clientCache.get(cacheKey) : null;
    }

    if (!Array.isArray(rawSeries) || rawSeries.length === 0) {
      try {
        const res = await fetchRiesgoPaisHistorico({ limit: isAll ? 'all' : 365, forceRefresh });
        rawSeries = Array.isArray(res?.results) ? res.results : [];
        if (rawSeries.length > 0) {
          clientCache.set(cacheKey, rawSeries, 30 * 60 * 1000);
        }
      } catch (err) {
        console.warn('[BYMA] Error cargando histórico de Riesgo País:', err.message);
        rawSeries = isAll ? (appState.byma.riesgoPaisHist || []) : [];
      }
    }

    if (isAll) {
      appState.byma.riesgoPaisHistAll = rawSeries;
    } else {
      appState.byma.riesgoPaisHist = rawSeries;
    }

    if (!Array.isArray(rawSeries) || rawSeries.length === 0) {
      if (subEl) subEl.textContent = 'Sin serie histórica de Riesgo País disponible en este momento.';
      return;
    }

    let sliced = rawSeries;
    if (!isAll && rawSeries.length > 0) {
      const daysMap = { '3M': 90, '6M': 180, '1A': 365 };
      const days = daysMap[range] || 365;
      if (days < 365) {
        const latestIso = String(rawSeries[rawSeries.length - 1].fecha || getTodayIsoLocal()).slice(0, 10);
        const cutoff = shiftIsoDateDays(latestIso, -days);
        const filtered = rawSeries.filter((p) => p.fecha >= cutoff);
        if (filtered.length > 1) sliced = filtered;
      }
    }

    // Submuestreo suave en series muy extensas ("Todo", ~7.700 puntos) preservando extremos exactos
    if (sliced.length > 900) {
      let minIdxFull = 0;
      let maxIdxFull = 0;
      for (let i = 1; i < sliced.length; i++) {
        if (sliced[i].valor < sliced[minIdxFull].valor) minIdxFull = i;
        if (sliced[i].valor > sliced[maxIdxFull].valor) maxIdxFull = i;
      }
      const keep = new Set([0, sliced.length - 1, minIdxFull, maxIdxFull]);
      const step = (sliced.length - 1) / 896;
      for (let i = 0; i < 897; i++) {
        keep.add(Math.min(sliced.length - 1, Math.round(i * step)));
      }
      sliced = [...keep].sort((a, b) => a - b).map((idx) => sliced[idx]);
    }

    if (subEl) {
      const firstDate = formatDate(sliced[0].fecha);
      const lastDate = formatDate(sliced[sliced.length - 1].fecha);
      subEl.textContent = `${sliced.length.toLocaleString('es-AR')} registros (${firstDate} – ${lastDate}) • JP Morgan / ArgentinaDatos`;
    }

    const labels = sliced.map((p) => formatDate(p.fecha));
    const values = sliced.map((p) => Number(p.valor));
    let maxIdx = -1;
    let minIdx = -1;
    let maxVal = -Infinity;
    let minVal = Infinity;
    for (let i = 0; i < values.length; i++) {
      const v = values[i];
      if (Number.isFinite(v)) {
        if (v > maxVal) { maxVal = v; maxIdx = i; }
        if (v < minVal) { minVal = v; minIdx = i; }
      }
    }

    const isDark = Boolean(document.body?.classList?.contains('dark-theme'));
    const textColor = isDark ? '#94a3b8' : '#64748b';
    const gridColor = isDark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(0, 0, 0, 0.06)';
    const lineColor = isDark ? '#ff453a' : '#dc2626';
    const ctx = canvas.getContext('2d');
    const gradient = ctx.createLinearGradient(0, 0, 0, 280);
    gradient.addColorStop(0, isDark ? 'rgba(255, 69, 58, 0.28)' : 'rgba(220, 38, 38, 0.22)');
    gradient.addColorStop(1, 'rgba(0, 0, 0, 0)');

    const isLarge = values.length > LARGE_DATASET_THRESHOLD;
    const defaultRadius = values.length > 80 ? 0 : 2.5;
    const pointRadii = values.map((_, i) => (i === maxIdx || i === minIdx ? 6 : defaultRadius));
    const pointBgColors = values.map((_, i) => (i === maxIdx || i === minIdx ? '#ffd60a' : lineColor));
    const formatRpLabel = (v) => `${Math.round(Number(v)).toLocaleString('es-AR')} pts`;

    if (appState.byma.riesgoPaisChart) {
      syncPendingChartTheme(appState.byma.riesgoPaisChart, { skipUpdate: true });
      appState.byma.riesgoPaisChart.data.labels = labels;
      const ds = appState.byma.riesgoPaisChart.data.datasets[0];
      ds.data = values;
      ds.borderColor = lineColor;
      ds.backgroundColor = gradient;
      ds.pointRadius = pointRadii;
      ds.pointBackgroundColor = pointBgColors;
      ds.maxIdx = maxIdx;
      ds.minIdx = minIdx;
      ds.formatLabel = formatRpLabel;
      appState.byma.riesgoPaisChart.options.animation = isLarge ? false : undefined;
      appState.byma.riesgoPaisChart.update('none');
      return;
    }

    appState.byma.riesgoPaisChart = new Chart(ctx, {
      type: 'line',
      plugins: [maxMinLabelPlugin],
      data: {
        labels,
        datasets: [{
          label: 'Riesgo País EMBI+ (pts)',
          data: values,
          borderColor: lineColor,
          backgroundColor: gradient,
          fill: true,
          tension: 0.2,
          borderWidth: 2,
          pointRadius: pointRadii,
          pointHoverRadius: 6,
          pointBackgroundColor: pointBgColors,
          maxIdx,
          minIdx,
          formatLabel: formatRpLabel
        }]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: isLarge ? false : undefined,
        interaction: { mode: 'index', intersect: false },
        plugins: {
          legend: { display: false },
          tooltip: {
            backgroundColor: isDark ? '#0f172a' : '#ffffff',
            titleColor: isDark ? '#f8fafc' : '#0f172a',
            bodyColor: isDark ? '#94a3b8' : '#64748b',
            borderColor: gridColor,
            borderWidth: 1,
            callbacks: {
              label: (item) => {
                const val = Number(item.raw);
                let txt = ` Riesgo País: ${Math.round(val).toLocaleString('es-AR')} pts`;
                const dsMax = item.dataset?.maxIdx;
                const dsMin = item.dataset?.minIdx;
                if (item.dataIndex === dsMax) txt += ' 📈 (MÁX)';
                if (item.dataIndex === dsMin) txt += ' 📉 (MÍN)';
                return txt;
              }
            }
          }
        },
        scales: {
          x: {
            grid: { display: false },
            ticks: { color: textColor, maxTicksLimit: typeof window !== 'undefined' && window.innerWidth < 600 ? 5 : 10, font: { size: 11 } }
          },
          y: {
            grid: { color: gridColor },
            ticks: {
              color: textColor,
              font: { size: 11 },
              callback: (v) => `${Math.round(Number(v)).toLocaleString('es-AR')} pts`
            }
          }
        }
      }
    });
    registerChart(appState.byma.riesgoPaisChart);
  },

  exportRiesgoPaisCsv() {
    const range = appState.byma.riesgoPaisRange || '1A';
    const rows = range === 'Todo'
      ? (appState.byma.riesgoPaisHistAll || appState.byma.riesgoPaisHist || [])
      : (appState.byma.riesgoPaisHist || []);
    if (!Array.isArray(rows) || rows.length === 0) {
      showToast('No hay datos históricos de Riesgo País para exportar.', 'warning');
      return;
    }
    const csv = [
      'Fecha;Riesgo Pais (pts)',
      ...rows.map((r) => `${r.fecha};${r.valor}`)
    ].join('\n');
    downloadBlob(csv, `riesgo_pais_${range}.csv`, 'text/csv;charset=utf-8;');
    showToast('CSV de Riesgo País descargado.', 'success');
  }
};
