/**
 * tabByma.js
 * Controlador de la pestaña de Títulos y Bonos Soberanos (BYMA / Mercado Argentino):
 * Panel en tiempo real de títulos públicos y letras (LECAPs), buscador dinámico,
 * filtros por categoría (USD, CER, LECAP), gráfico interactivo de evolución de precios,
 * indicadores macroeconómicos (Riesgo País, MEP implícito, spread de arbitraje),
 * ficha técnica ISIN oficial y motor de proyección de flujo de fondos (Cash Flow).
 */

import { fetchBymaPanel, fetchBymaBondInfo, fetchBymaHistorical, fetchBymaIndicadores } from './api.js';
import { clientCache, appState } from './state.js';
import { formatValue, formatValueCompact, formatDate, debounce, escapeHtml, getTodayIsoLocal } from './utils.js';
import { showToast, updateFreshnessBadge } from './ui.js';
import { registerChart, unregisterChart, LARGE_DATASET_THRESHOLD } from './charts.js';

// Precomputar mapa de prioridad para búsquedas O(1) en ordenamiento de bonos
const PRIORITY_MAP = new Map([
  ['AL30', 0], ['AL30D', 1], ['GD30', 2], ['GD30D', 3],
  ['AE38', 4], ['AE38D', 5], ['AL35', 6], ['AL35D', 7],
  ['GD35', 8], ['GD35D', 9], ['AL29', 10], ['AL29D', 11],
  ['GD29', 12], ['GD29D', 13], ['TX28', 14], ['DICP', 15], ['PARP', 16]
]);

const BYMA_PAGE_SIZE = 50;

export const tabByma = {
  initialized: false,
  _initPromise: null,
  _listenersBound: false,
  _autoRefreshTimer: null,
  _bondBySymbol: new Map(),
  selectRequestSeq: 0,

  async init() {
    if (this.initialized) {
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

        this._listenersBound = true;
      }

      // Cargar panel e indicadores macroeconómicos concurrentemente
      await Promise.all([
        this.fetchPanel(),
        this.fetchIndicadores()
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
      this.fetchIndicadores({ forceRefresh })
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
        if (rpSub && data.riesgoPais?.fecha) {
          rpSub.textContent = `Al ${formatDate(data.riesgoPais.fecha)} • JP Morgan / ArgentinaDatos`;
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

  async fetchPanel({ forceRefresh = false, silent = false } = {}) {
    const cached = !forceRefresh ? clientCache.get('byma_panel_bonds') : null;
    if (cached) {
      appState.byma.bonds = cached.bonds;
      this._indexBonds(cached.bonds);
      appState.byma.marketOpen = cached.marketOpen;
      appState.byma.isFallback = cached.isFallback;
      this.updateMarketStatusUI();
      this.renderTable();
      this.autoSelectFirstBond();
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
      if (!appState.byma.selectedBond) {
        this.autoSelectFirstBond();
      }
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

    const filtered = appState.byma.bonds.filter(b => {
      // Filtrar por categoría
      if (category === 'soberano_usd') {
        const isUsd = b.category === 'soberano_usd' || /^(AL|GD|AE)[0-9]{2}D?$/i.test(b.symbol);
        if (!isUsd) return false;
      } else if (category === 'soberano_cer') {
        const isCer = b.category === 'soberano_cer' || /^(TX|DICP|PARP|TO|T2)[0-9]*/i.test(b.symbol);
        if (!isCer) return false;
      } else if (category === 'lecap') {
        const isLecap = b.category === 'lecap' || b.symbol.startsWith('S') || b.symbol.startsWith('B');
        if (!isLecap) return false;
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

    if (badge) {
      badge.textContent = `${filtered.length} especie${filtered.length === 1 ? '' : 's'} encontrada${filtered.length === 1 ? '' : 's'}`;
    }

    if (filtered.length === 0) {
      tbody.innerHTML = '<tr><td colspan="4" class="text-center py-4 text-muted">No se encontraron especies con los filtros aplicados.</td></tr>';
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
      const varPct = (b.imbalance || 0) * 100;
      const varClass = varPct > 0 ? 'text-success' : (varPct < 0 ? 'text-danger' : 'text-muted');
      const varText = varPct !== 0 ? `${varPct > 0 ? '+' : ''}${varPct.toFixed(2)}%` : '0.00%';

      const isUsd = b.denominationCcy === 'USD' || b.symbol.endsWith('D');
      const ccySymbol = isUsd ? 'US$' : '$';
      const formattedPrice = `${ccySymbol} ${formatValue(b.trade)}`;
      const safeSymbol = escapeHtml(b.symbol);

      tr.setAttribute('data-symbol', b.symbol);
      tr.className = selectedSymbol === b.symbol ? 'byma-row active' : 'byma-row';
      tr.innerHTML = `
        <td>
          <div class="byma-symbol-cell">
            <span class="font-bold byma-symbol-text">${safeSymbol}</span>
            <span class="byma-ccy-pill ${isUsd ? 'ccy-usd' : 'ccy-ars'}">${isUsd ? 'USD' : 'ARS'}</span>
          </div>
        </td>
        <td class="text-right font-medium cell-sm">${formattedPrice}</td>
        <td class="text-right font-semibold ${varClass}">${varText}</td>
        <td class="text-right text-muted cell-xs">${formatValueCompact(b.volumeAmount || b.tradeVolume)}</td>
      `;

      fragment.appendChild(tr);
    });
    tbody.appendChild(fragment);
  },

  autoSelectFirstBond() {
    if (appState.byma.bonds.length === 0) return;
    const defaultBond = appState.byma.bonds.find(b => b.symbol === 'AL30') || appState.byma.bonds[0];
    if (defaultBond) {
      const tr = document.querySelector(`#bymaTableBody tr[data-symbol="${defaultBond.symbol}"]`);
      this.handleSelectBond(defaultBond, tr);
    }
  },

  async handleSelectBond(bond, rowElement) {
    const seq = ++this.selectRequestSeq;
    appState.byma.selectedBond = bond;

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
      const varPct = (bond.imbalance || 0) * 100;
      varDisplayEl.className = varPct > 0 ? 'text-success font-semibold' : (varPct < 0 ? 'text-danger font-semibold' : 'text-muted font-semibold');
      varDisplayEl.textContent = varPct !== 0 ? `${varPct > 0 ? '+' : ''}${varPct.toFixed(2)}%` : '0.00%';
    }
    if (descEl) {
      descEl.textContent = bond.description || 'Título Público Soberano';
    }

    // Flujo de fondos inmediato (sincrónico)
    this.renderCashFlow(bond.symbol);

    // Ficha técnica y gráfico histórico en paralelo con guarda de secuencia
    await Promise.all([
      this.loadTechnicalSheet(bond, seq),
      this.loadAndRenderChart(bond, seq)
    ]);
  },

  async loadTechnicalSheet(bond, seq = this.selectRequestSeq) {
    const cleanSymbol = bond.symbol.toUpperCase().replace(/\s+(24HS|CI|48HS|72HS)$/i, '').replace(/[DCXYZ]$/i, '').trim();
    const cacheKey = `byma_bond_info_${cleanSymbol}`;
    let info = clientCache.get(cacheKey);

    if (!info && bond.technicalSheet && typeof bond.technicalSheet === 'object') {
      info = bond.technicalSheet;
      clientCache.set(cacheKey, info, 10 * 60 * 1000);
    }

    if (!info) {
      try {
        const result = await fetchBymaBondInfo(cleanSymbol);
        info = (result && result.data && result.data.length > 0) ? result.data[0] : (Array.isArray(result) ? result[0] : null);
        if (!info && bond.technicalSheet) {
          info = bond.technicalSheet;
        }
        if (info) {
          clientCache.set(cacheKey, info, 10 * 60 * 1000);
        }
      } catch (e) {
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

  async loadAndRenderChart(bond, seq = this.selectRequestSeq) {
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
        const res = await fetchBymaHistorical(bond.symbol, fromUnix, nowUnix);
        if (res && res.s === 'ok' && Array.isArray(res.c) && res.c.length > 0) {
          historyData = res;
          clientCache.set(cacheKey, historyData, 5 * 60 * 1000);
        } else if (bond.historicalSeries && bond.historicalSeries.c && bond.historicalSeries.c.length > 0) {
          historyData = bond.historicalSeries;
        }
      } catch (e) {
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

    // Actualización in-place si la instancia de Chart.js ya existe (cero parpadeo de canvas)
    if (appState.byma.chart) {
      appState.byma.chart.data.labels = labels;
      appState.byma.chart.data.datasets[0].data = cSlice;
      appState.byma.chart.data.datasets[0].label = `Precio Cierre (${isUsd ? 'USD' : 'ARS'})`;
      appState.byma.chart.data.datasets[0].borderColor = lineColor;
      appState.byma.chart.data.datasets[0].backgroundColor = gradient;
      appState.byma.chart.data.datasets[0].pointBackgroundColor = lineColor;
      appState.byma.chart.data.datasets[0].pointRadius = cSlice.length > 60 ? 0 : 2.5;
      appState.byma.chart.options.animation = isLarge ? false : undefined;
      if (appState.byma.chart.options?.scales?.y?.ticks) {
        appState.byma.chart.options.scales.y.ticks.callback = (v) => isUsd ? `US$ ${v}` : `$ ${formatValueCompact(v)}`;
      }
      if (appState.byma.chart.options?.plugins?.tooltip?.callbacks) {
        appState.byma.chart.options.plugins.tooltip.callbacks.label = (item) => {
          const val = item.raw;
          const formatted = isUsd ? `US$ ${val.toFixed(2)}` : `$ ${formatValue(val)}`;
          return ` Cotización: ${formatted}`;
        };
      }
      appState.byma.chart.update('active');
      return;
    }

    appState.byma.chart = new Chart(ctx, {
      type: 'line',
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
          pointRadius: cSlice.length > 60 ? 0 : 2.5,
          pointHoverRadius: 5,
          pointBackgroundColor: lineColor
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
                return ` Cotización: ${formatted}`;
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

    if (clean.startsWith('S') || clean.startsWith('B')) {
      const bondInfo = appState.byma.bonds.find(b => b.symbol === symbol);
      const maturity = bondInfo?.maturityDate ? String(bondInfo.maturityDate).split('T')[0] : '';
      if (maturity && maturity >= hoyIso) {
        flows.push({
          fecha: formatDate(maturity),
          concepto: 'Amortización + Rendimiento Capitalizable',
          monto: '100% (Liquidación al Vencimiento)'
        });
      }
    }

    return flows;
  }
};
