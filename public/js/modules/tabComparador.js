/**
 * tabComparador.js
 * Controlador de la pestaña de Comparador Bancario y Financiero:
 * Régimen de Transparencia del BCRA: Plazos fijos digitales a 30 días,
 * comisiones de mantenimiento de cajas de ahorro y tarjetas de crédito,
 * préstamos personales, Billeteras Virtuales & Cuentas Remuneradas Fintech,
 * y Préstamos Hipotecarios UVA (tasas clientes vs no clientes, requisitos, plazos y simulador).
 */

import {
  fetchPlazosFijos,
  fetchPlazosFijosPanel,
  fetchPlazosFijosHistorico,
  fetchComisiones,
  fetchPrestamos,
  fetchHipotecarios,
  fetchTarjetasCredito,
  fetchPrestamosPrendarios,
  fetchCajasAhorro,
  fetchCauciones,
  fetchMercadoLive,
  fetchCotizacionesLive
} from './api.js';
import { clientCache, appState } from './state.js';
import { formatValue, formatValueCompact, formatDate, debounce, downloadBlob, escapeHtml, sanitizeUrl, shiftIsoDateDays, getTodayIsoLocal } from './utils.js';
import { showToast, updateFreshnessBadge } from './ui.js';
import { maxMinLabelPlugin, registerChart, unregisterChart, syncPendingChartTheme, downloadChartPNG, LARGE_DATASET_THRESHOLD } from './charts.js';
import { tabCripto } from './tabCripto.js';

/**
 * Calcula la cuota mensual en UVAs bajo sistema francés, soportando tasa 0%.
 * @param {number} principalUvas
 * @param {number} tnaPct
 * @param {number} meses
 * @returns {number}
 */
export function calcCuotaUvas(principalUvas, tnaPct, meses) {
  if (!principalUvas || principalUvas <= 0 || !meses || meses <= 0) return 0;
  const rMensual = (Number(tnaPct || 0) / 100) / 12;
  if (rMensual <= 0) {
    return principalUvas / meses;
  }
  const factor = Math.pow(1 + rMensual, meses);
  return factor > 1 ? principalUvas * ((rMensual * factor) / (factor - 1)) : (principalUvas / meses);
}

const UVA_SOURCE_LABELS = {
  criptoya: 'CriptoYa (en vivo)',
  argentinadatos: 'ArgentinaDatos (en vivo)',
  cached: 'Caché reciente del servidor',
  default_fallback: 'Referencia de contingencia'
};

function computeHipoDigest(banks) {
  if (!Array.isArray(banks) || banks.length === 0) return '0';
  let sum = 0;
  for (let i = 0; i < banks.length; i++) {
    const b = banks[i];
    const tCli = Math.round((Number(b?.tnaClientes) || 0) * 100);
    const tNoCli = Math.round((Number(b?.tnaNoClientes) || 0) * 100);
    const cft = Math.round((Number(b?.cftMaximo) || 0) * 100);
    const plazo = Number(b?.plazoMaxAnos) || 0;
    const ltv = Number(b?.ltvMax) || 0;
    sum = (sum * 31 + tCli + tNoCli + cft + plazo + ltv) % 1000000007;
  }
  const first = banks[0];
  const last = banks[banks.length - 1];
  return `${banks.length}:${sum}:${first?.id || ''}:${first?.fechaInformacion || ''}:${last?.id || ''}:${last?.fechaInformacion || ''}`;
}

function parseNullableNum(val) {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

export const tabComparador = {
  initialized: false,
  _initPromise: null,
  _listenersBound: false,
  _contingencyToastShown: false,
  _lastModalTrigger: null,
  _lastHipoRenderKey: null,
  _lastHipoKpisKey: null,
  _lastUvaLabelKey: null,
  _lastSimKey: null,
  _lastRenderedSubTabKeys: {},
  _dataVersion: 0,
  _tarjetasDisplayLimit: 100,
  _prendariosDisplayLimit: 100,
  activeTab: 'plazosFijos', // 'plazosFijos', 'comisiones', 'cajasAhorro', 'tarjetas', 'prestamos', 'prendarios', 'cuentasRemuneradas', 'hipotecarios', 'cauciones'
  hipoFilter: 'todos',

  _hasSubTabData(tab) {
    if (tab === 'plazosFijos') return Array.isArray(appState.comparador.plazosFijos) && appState.comparador.plazosFijos.length > 0;
    if (tab === 'comisiones') return Array.isArray(appState.comparador.comisiones) && appState.comparador.comisiones.length > 0;
    if (tab === 'prestamos') return Array.isArray(appState.comparador.prestamos) && appState.comparador.prestamos.length > 0;
    if (tab === 'hipotecarios') return Array.isArray(appState.comparador.hipotecarios) && appState.comparador.hipotecarios.length > 0;
    if (tab === 'cajasAhorro') return Array.isArray(appState.comparador.cajasAhorro) && appState.comparador.cajasAhorro.length > 0;
    if (tab === 'tarjetas') return Array.isArray(appState.comparador.tarjetas) && appState.comparador.tarjetas.length > 0;
    if (tab === 'prendarios') return Array.isArray(appState.comparador.prendarios) && appState.comparador.prendarios.length > 0;
    if (tab === 'cuentasRemuneradas') {
      const m = appState.comparador.cuentasRemuneradasMoneda || 'ARS';
      const byM = appState.comparador.cuentasRemuneradasByMoneda?.[m];
      return (Array.isArray(byM) && byM.length > 0) || (m === 'ARS' && Array.isArray(appState.comparador.cuentasRemuneradas) && appState.comparador.cuentasRemuneradas.length > 0);
    }
    if (tab === 'cauciones') {
      const c = appState.comparador.cauciones;
      return Boolean(c && ((Array.isArray(c.ars) && c.ars.length > 0) || (Array.isArray(c.usd) && c.usd.length > 0)));
    }
    return false;
  },

  async init(initialSubTab = null) {
    if (initialSubTab) {
      this.activeTab = initialSubTab;
      appState.comparador.activeTab = initialSubTab;
    }

    if (this.initialized) {
      this.applySubTabUI(this.activeTab);
      if (!this._hasSubTabData(this.activeTab)) {
        await this.ensureSubTabData(this.activeTab);
      } else if (this.activeTab === 'hipotecarios') {
        this.updateUvaLabel();
        this.updateHipotecariosKpis();
        this.recalculateSimulator({ skipTable: true });
        this.renderHipotecarios(document.getElementById('bankSearchInput')?.value.toLowerCase().trim() || '');
      } else {
        const currentFilter = document.getElementById('bankSearchInput')?.value.toLowerCase().trim() || '';
        if (!this._isSubTabRenderUpToDate(this.activeTab, currentFilter)) {
          this.render();
        }
        if (this.activeTab === 'plazosFijos') {
          if (!appState.comparador.plazosFijosHistorico?.diario?.length) {
            this.ensurePlazosFijosHistorico({ forceRefresh: false });
          }
          if (typeof requestAnimationFrame === 'function') {
            requestAnimationFrame(() => {
              if (appState.comparador.pfChart) appState.comparador.pfChart.resize();
            });
          }
        }
      }
      return;
    }
    if (this._initPromise) {
      this.applySubTabUI(this.activeTab);
      await this._initPromise;
      if (!this._hasSubTabData(this.activeTab)) {
        await this.ensureSubTabData(this.activeTab);
      }
      return;
    }

    this._initPromise = (async () => {
      if (!this._listenersBound) {
        const btnPf = document.getElementById('btnShowPlazosFijos');
        const btnCom = document.getElementById('btnShowComisiones');
        const btnPrest = document.getElementById('btnShowPrestamos');
        const btnRem = document.getElementById('btnShowCuentasRemuneradas');
        const btnHipo = document.getElementById('btnShowHipotecarios');
        const btnCajas = document.getElementById('btnShowCajasAhorro');
        const btnTarj = document.getElementById('btnShowTarjetas');
        const btnPrend = document.getElementById('btnShowPrendarios');
        const btnCauciones = document.getElementById('btnShowCauciones');

        if (btnPf) btnPf.addEventListener('click', () => this.switchSubTab('plazosFijos'));
        if (btnCom) btnCom.addEventListener('click', () => this.switchSubTab('comisiones'));
        if (btnPrest) btnPrest.addEventListener('click', () => this.switchSubTab('prestamos'));
        if (btnRem) btnRem.addEventListener('click', () => this.switchSubTab('cuentasRemuneradas'));
        if (btnHipo) btnHipo.addEventListener('click', () => this.switchSubTab('hipotecarios'));
        if (btnCajas) btnCajas.addEventListener('click', () => this.switchSubTab('cajasAhorro'));
        if (btnTarj) btnTarj.addEventListener('click', () => this.switchSubTab('tarjetas'));
        if (btnPrend) btnPrend.addEventListener('click', () => this.switchSubTab('prendarios'));
        if (btnCauciones) btnCauciones.addEventListener('click', () => this.switchSubTab('cauciones'));

        const searchInput = document.getElementById('bankSearchInput');
        const clearSearchBtn = document.getElementById('clearBankSearchBtn');
        const handleSearchChange = () => {
          const filterText = searchInput?.value.toLowerCase().trim() || '';
          this._tarjetasDisplayLimit = 100;
          this._prendariosDisplayLimit = 100;
          if (this.activeTab === 'plazosFijos') {
            this.renderPlazosFijosTableOnly(filterText);
          } else {
            this.render();
          }
        };
        if (searchInput) {
          searchInput.addEventListener('input', debounce(() => {
            if (clearSearchBtn) clearSearchBtn.classList.toggle('hidden', searchInput.value.length === 0);
            handleSearchChange();
          }, 150));
        }
        if (clearSearchBtn) {
          clearSearchBtn.addEventListener('click', () => {
            if (searchInput) {
              searchInput.value = '';
              searchInput.focus();
            }
            clearSearchBtn.classList.add('hidden');
            handleSearchChange();
          });
        }

        // Eventos del Simulador Hipotecario
        const hipoPropiedadInput = document.getElementById('hipoValorPropiedad');
        const hipoLtvSelect = document.getElementById('hipoLtvSelect');
        const hipoPlazoSelect = document.getElementById('hipoPlazoSelect');
        const hipoCondicionSelect = document.getElementById('hipoCondicionSelect');

        if (hipoPropiedadInput) hipoPropiedadInput.addEventListener('input', debounce(() => this.recalculateSimulator(), 100));
        if (hipoLtvSelect) hipoLtvSelect.addEventListener('change', () => this.recalculateSimulator());
        if (hipoPlazoSelect) hipoPlazoSelect.addEventListener('change', () => this.recalculateSimulator());
        if (hipoCondicionSelect) hipoCondicionSelect.addEventListener('change', () => this.recalculateSimulator());

        // Filtros rápidos y destino de la tabla hipotecaria
        const filterContainer = document.getElementById('hipoTableFilters');
        if (filterContainer) {
          filterContainer.addEventListener('click', (e) => {
            const btn = e.target.closest('.range-btn');
            if (!btn) return;
            filterContainer.querySelectorAll('.range-btn').forEach(b => b.classList.remove('active'));
            btn.classList.add('active');
            this.hipoFilter = btn.getAttribute('data-filter') || 'todos';
            this.renderHipotecarios(document.getElementById('bankSearchInput')?.value.toLowerCase().trim() || '');
          });
        }

        const hipoDestinoSelect = document.getElementById('hipoDestinoSelect');
        if (hipoDestinoSelect) {
          hipoDestinoSelect.addEventListener('change', () => {
            appState.comparador.hipoDestinoFilter = hipoDestinoSelect.value || 'todos';
            this.renderHipotecarios(document.getElementById('bankSearchInput')?.value.toLowerCase().trim() || '');
          });
        }

        // Controles de Plazos Fijos: histórico, rangos, modo y simulador
        const pfHistRanges = document.getElementById('pfHistRanges');
        if (pfHistRanges) {
          pfHistRanges.addEventListener('click', (e) => {
            const btn = e.target.closest('.range-btn');
            if (!btn) return;
            pfHistRanges.querySelectorAll('.range-btn').forEach(b => b.classList.remove('active'));
            btn.classList.add('active');
            const daysAttr = btn.getAttribute('data-days');
            appState.comparador.pfChartRange = daysAttr === 'all' ? 'all' : parseInt(daysAttr, 10);
            this.renderPlazosFijosHistoricoChart();
          });
        }

        const btnPfModeTasas = document.getElementById('btnPfModeTasas');
        const btnPfModeReal = document.getElementById('btnPfModeReal');
        if (btnPfModeTasas) btnPfModeTasas.addEventListener('click', () => this.switchPfChartMode('tasas'));
        if (btnPfModeReal) btnPfModeReal.addEventListener('click', () => this.switchPfChartMode('real'));

        ['chkPf30d', 'chkPfBadlar', 'chkPfTamar'].forEach((id) => {
          const el = document.getElementById(id);
          if (el) el.addEventListener('change', () => this.renderPlazosFijosHistoricoChart());
        });

        const exportPfCsvBtn = document.getElementById('exportPfHistCsvBtn');
        if (exportPfCsvBtn) exportPfCsvBtn.addEventListener('click', () => this.exportPlazosFijosHistCsv());

        const btnDownloadPf = document.getElementById('btnDownloadPfChart');
        if (btnDownloadPf) {
          btnDownloadPf.addEventListener('click', () => {
            downloadChartPNG(appState.comparador.pfChart, `plazos_fijos_${appState.comparador.pfChartMode}.png`);
          });
        }

        const pfSimCapital = document.getElementById('pfSimCapital');
        const pfSimPlazo = document.getElementById('pfSimPlazo');
        const pfSimPerfil = document.getElementById('pfSimPerfil');
        const reRenderPfTableOnly = () => this.renderPlazosFijosTableOnly(document.getElementById('bankSearchInput')?.value.toLowerCase().trim() || '');
        if (pfSimCapital) pfSimCapital.addEventListener('input', debounce(reRenderPfTableOnly, 100));
        if (pfSimPlazo) pfSimPlazo.addEventListener('change', reRenderPfTableOnly);
        if (pfSimPerfil) pfSimPerfil.addEventListener('change', reRenderPfTableOnly);

        const btnTarjetasMore = document.getElementById('btnTarjetasShowMore');
        if (btnTarjetasMore) {
          btnTarjetasMore.addEventListener('click', () => {
            this._tarjetasDisplayLimit += 100;
            this.renderTarjetas(document.getElementById('bankSearchInput')?.value.toLowerCase().trim() || '');
          });
        }

        const btnPrendariosMore = document.getElementById('btnPrendariosShowMore');
        if (btnPrendariosMore) {
          btnPrendariosMore.addEventListener('click', () => {
            this._prendariosDisplayLimit += 100;
            this.renderPrendarios(document.getElementById('bankSearchInput')?.value.toLowerCase().trim() || '');
          });
        }

        const btnPfTrad = document.getElementById('btnPfTablaTradicional');
        const btnPfUva = document.getElementById('btnPfTablaUva');
        if (btnPfTrad) btnPfTrad.addEventListener('click', () => this.switchPfTableMode('tradicional'));
        if (btnPfUva) btnPfUva.addEventListener('click', () => this.switchPfTableMode('uva'));

        // Billeteras & Cuentas Remuneradas: selector de moneda y descarga PNG
        const billeterasMonedaBtns = document.getElementById('billeterasMonedaBtns');
        if (billeterasMonedaBtns) {
          billeterasMonedaBtns.addEventListener('click', (e) => {
            const btn = e.target.closest('button[data-moneda]');
            if (!btn) return;
            const moneda = btn.getAttribute('data-moneda') || 'ARS';
            const filterText = document.getElementById('bankSearchInput')?.value.toLowerCase().trim() || '';
            tabCripto.loadRendimientos(filterText, moneda);
          });
        }
        const btnDownloadBilleteras = document.getElementById('btnDownloadBilleterasChart');
        if (btnDownloadBilleteras) {
          btnDownloadBilleteras.addEventListener('click', () => {
            downloadChartPNG(appState.comparador.billeterasChart, `billeteras_${appState.comparador.cuentasRemuneradasMoneda || 'ARS'}.png`);
          });
        }

        // Hipotecarios: descarga PNG del gráfico comparativo Top 12
        const btnDownloadHipo = document.getElementById('btnDownloadHipotecariosChart');
        if (btnDownloadHipo) {
          btnDownloadHipo.addEventListener('click', () => {
            downloadChartPNG(appState.comparador.hipotecariosChart, 'hipotecarios_uva_top12.png');
          });
        }

        // Cauciones: selector ARS/USD, CSV y descarga PNG
        const caucionesMonedaBtns = document.getElementById('caucionesMonedaBtns');
        if (caucionesMonedaBtns) {
          caucionesMonedaBtns.addEventListener('click', (e) => {
            const btn = e.target.closest('button[data-caucion-moneda]');
            if (!btn) return;
            appState.comparador.caucionesMoneda = btn.getAttribute('data-caucion-moneda') || 'ARS';
            caucionesMonedaBtns.querySelectorAll('button[data-caucion-moneda]').forEach((b) => {
              b.classList.toggle('active', b === btn);
            });
            this.renderCauciones(document.getElementById('bankSearchInput')?.value.toLowerCase().trim() || '');
          });
        }
        const btnDownloadCauciones = document.getElementById('btnDownloadCaucionesChart');
        if (btnDownloadCauciones) {
          btnDownloadCauciones.addEventListener('click', () => {
            downloadChartPNG(appState.comparador.caucionesChart, `cauciones_${appState.comparador.caucionesMoneda || 'ARS'}.png`);
          });
        }
        const btnExportCaucionesCsv = document.getElementById('exportCaucionesCsvBtn');
        if (btnExportCaucionesCsv) {
          btnExportCaucionesCsv.addEventListener('click', () => this.exportCaucionesCsv());
        }

        // Delegación única para botones "Requisitos" en tabla hipotecaria
        const hipoTbody = document.getElementById('hipotecariosTableBody');
        if (hipoTbody) {
          hipoTbody.addEventListener('click', (e) => {
            const btn = e.target.closest('.btn-ver-requisitos');
            if (!btn) return;
            this._lastModalTrigger = btn;
            const id = btn.getAttribute('data-id');
            this.showHipotecarioModal(id);
          });
        }

        // Delegación única de ordenamiento por columnas en todas las tablas del comparador
        const tableSortConfigs = [
          { tableId: 'plazosFijosTable', tabKey: 'plazosFijos', defaultKey: 'tna', defaultDir: 'desc' },
          { tableId: 'comisionesTable', tabKey: 'comisiones', defaultKey: 'mensual', defaultDir: 'asc' },
          { tableId: 'cajasAhorroTable', tabKey: 'cajasAhorro', defaultKey: 'entidad', defaultDir: 'asc' },
          { tableId: 'tarjetasTable', tabKey: 'tarjetas', defaultKey: 'comisionMantenimiento', defaultDir: 'asc' },
          { tableId: 'prestamosTable', tabKey: 'prestamos', defaultKey: 'tna', defaultDir: 'asc' },
          { tableId: 'prendariosTable', tabKey: 'prendarios', defaultKey: 'tna', defaultDir: 'asc' },
          { tableId: 'cuentasRemuneradasTable', tabKey: 'cuentasRemuneradas', defaultKey: 'apy', defaultDir: 'desc' },
          { tableId: 'hipotecariosTable', tabKey: 'hipotecarios', defaultKey: 'tnaClientes', defaultDir: 'asc' },
          { tableId: 'caucionesTable', tabKey: 'cauciones', defaultKey: 'plazo', defaultDir: 'asc' }
        ];

        tableSortConfigs.forEach(({ tableId, tabKey, defaultKey, defaultDir }) => {
          const table = document.getElementById(tableId);
          const thead = table?.querySelector('thead');
          if (!thead) return;
          thead.addEventListener('click', (e) => {
            const th = e.target.closest('th[data-sort-key]');
            if (!th) return;
            const key = th.getAttribute('data-sort-key');
            const prev = appState.comparador.sortState[tabKey] || { key: defaultKey, dir: defaultDir };
            const nextDir = (prev.key === key && prev.dir === 'desc') ? 'asc' : (prev.key === key && prev.dir === 'asc' ? 'desc' : (key === 'entidad' || key === 'nombre' || key === 'producto' || key === 'canal' || key === 'codigoEntidad' ? 'asc' : 'desc'));
            appState.comparador.sortState[tabKey] = { key, dir: nextDir };

            thead.querySelectorAll('th[data-sort-key]').forEach(col => {
              const colKey = col.getAttribute('data-sort-key');
              col.setAttribute('aria-sort', colKey === key ? (nextDir === 'asc' ? 'ascending' : 'descending') : 'none');
            });

            this.render();
          });
        });

        // Modal de requisitos + accesibilidad Escape / restauración de foco
        const btnCloseModal = document.getElementById('btnCloseHipoModal');
        const modal = document.getElementById('hipoRequisitosModal');
        if (btnCloseModal && modal) {
          btnCloseModal.addEventListener('click', () => this.closeHipotecarioModal());
          modal.addEventListener('click', (e) => {
            if (e.target === modal) this.closeHipotecarioModal();
          });
          document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && !modal.classList.contains('hidden')) {
              this.closeHipotecarioModal();
            }
          });
        }

        this._listenersBound = true;
      }

      this.applySubTabUI(this.activeTab);
      await this.fetchData();
      this.applySubTabUI(this.activeTab);
      this.recalculateSimulator({ skipTable: true });
      this.initialized = true;
    })().finally(() => {
      this._initPromise = null;
    });

    return this._initPromise;
  },

  async forceRefresh() {
    clientCache.delete('transparencia_comparador');
    clientCache.delete('transparencia_plazos_fijos');
    clientCache.delete('plazos_fijos_historico');
    clientCache.delete('transparencia_comisiones');
    clientCache.delete('transparencia_prestamos');
    clientCache.delete('transparencia_hipotecarios');
    clientCache.delete('transparencia_tarjetas');
    clientCache.delete('transparencia_prendarios');
    clientCache.delete('transparencia_cajas_ahorro');
    clientCache.delete('finanzas_cauciones');
    const activeMoneda = appState.comparador.cuentasRemuneradasMoneda || 'ARS';
    clientCache.delete(`finanzas_rendimientos_${activeMoneda}`);
    if (appState.comparador.cuentasRemuneradasByMoneda) {
      delete appState.comparador.cuentasRemuneradasByMoneda[activeMoneda];
    }
    this._lastHipoRenderKey = null;
    this._lastHipoKpisKey = null;
    this._lastSimKey = null;
    this._lastUvaLabelKey = null;
    this._lastRenderedSubTabKeys = {};
    await this.fetchData({ forceRefresh: true });
    this.recalculateSimulator({ skipTable: true });
    showToast('Datos del comparador y tasas actualizados.', 'success');
  },

  applySubTabUI(tab) {
    const tabs = ['plazosFijos', 'comisiones', 'cajasAhorro', 'tarjetas', 'prestamos', 'prendarios', 'cuentasRemuneradas', 'hipotecarios', 'cauciones'];
    const tabBtns = {
      plazosFijos: document.getElementById('btnShowPlazosFijos'),
      comisiones: document.getElementById('btnShowComisiones'),
      cajasAhorro: document.getElementById('btnShowCajasAhorro'),
      tarjetas: document.getElementById('btnShowTarjetas'),
      prestamos: document.getElementById('btnShowPrestamos'),
      prendarios: document.getElementById('btnShowPrendarios'),
      cuentasRemuneradas: document.getElementById('btnShowCuentasRemuneradas'),
      hipotecarios: document.getElementById('btnShowHipotecarios'),
      cauciones: document.getElementById('btnShowCauciones')
    };

    tabs.forEach(t => {
      const btn = tabBtns[t];
      const view = document.getElementById(`subview${t.charAt(0).toUpperCase() + t.slice(1)}`);
      if (t === tab) {
        if (btn) btn.classList.add('active');
        if (view) view.classList.remove('hidden');
      } else {
        if (btn) btn.classList.remove('active');
        if (view) view.classList.add('hidden');
      }
    });

    if (tab === 'plazosFijos' && appState.comparador.pfChart) {
      syncPendingChartTheme(appState.comparador.pfChart);
    } else if (tab === 'cuentasRemuneradas' && appState.comparador.billeterasChart) {
      syncPendingChartTheme(appState.comparador.billeterasChart);
    } else if (tab === 'hipotecarios' && appState.comparador.hipotecariosChart) {
      syncPendingChartTheme(appState.comparador.hipotecariosChart);
    } else if (tab === 'cauciones' && appState.comparador.caucionesChart) {
      syncPendingChartTheme(appState.comparador.caucionesChart);
    }
  },

  _getSubTabRenderKey(tab, filterText = '') {
    const sortCfg = appState.comparador.sortState?.[tab];
    const sortSig = sortCfg ? `${sortCfg.key}:${sortCfg.dir}` : '';
    const ver = this._dataVersion || 0;
    if (tab === 'plazosFijos') {
      const cap = document.getElementById('pfSimCapital')?.value || '';
      const plazo = document.getElementById('pfSimPlazo')?.value || '';
      const perfil = document.getElementById('pfSimPerfil')?.value || '';
      return `${ver}|${filterText}|${sortSig}|${appState.comparador.plazosFijosSubMode}|${appState.comparador.pfChartMode}|${appState.comparador.pfChartRange}|${cap}|${plazo}|${perfil}|${appState.comparador.plazosFijos?.length || 0}|${appState.comparador.plazosFijosPrecancelables?.length || 0}`;
    }
    if (tab === 'comisiones') return `${ver}|${filterText}|${sortSig}|${appState.comparador.comisiones?.length || 0}`;
    if (tab === 'cajasAhorro') return `${ver}|${filterText}|${sortSig}|${appState.comparador.cajasAhorro?.length || 0}`;
    if (tab === 'tarjetas') return `${ver}|${filterText}|${sortSig}|${this._tarjetasDisplayLimit}|${appState.comparador.tarjetas?.length || 0}`;
    if (tab === 'prestamos') return `${ver}|${filterText}|${sortSig}|${appState.comparador.prestamos?.length || 0}`;
    if (tab === 'prendarios') return `${ver}|${filterText}|${sortSig}|${this._prendariosDisplayLimit}|${appState.comparador.prendarios?.length || 0}`;
    if (tab === 'cauciones') return `${ver}|${filterText}|${sortSig}|${appState.comparador.caucionesMoneda}|${appState.comparador.cauciones?.ars?.length || 0}|${appState.comparador.cauciones?.usd?.length || 0}`;
    return '';
  },

  _isSubTabRenderUpToDate(tab, filterText = '') {
    const key = this._getSubTabRenderKey(tab, filterText);
    if (!key || this._lastRenderedSubTabKeys[tab] !== key) return false;
    const tbodyIdMap = {
      plazosFijos: appState.comparador.plazosFijosSubMode === 'uva' ? 'plazosFijosUvaTableBody' : 'plazosFijosTableBody',
      comisiones: 'comisionesTableBody',
      cajasAhorro: 'cajasAhorroTableBody',
      tarjetas: 'tarjetasTableBody',
      prestamos: 'prestamosTableBody',
      prendarios: 'prendariosTableBody',
      cauciones: 'caucionesTableBody'
    };
    const tbody = document.getElementById(tbodyIdMap[tab]);
    if (!tbody) return false;
    return (tbody.children && tbody.children.length > 0) || (typeof tbody.innerHTML === 'string' && tbody.innerHTML.trim() !== '');
  },

  switchSubTab(tab) {
    this.activeTab = tab;
    appState.comparador.activeTab = tab;
    this.applySubTabUI(tab);
    if (!this._hasSubTabData(tab) || tab === 'cuentasRemuneradas') {
      return this.ensureSubTabData(tab);
    }
    if (tab === 'plazosFijos' && !appState.comparador.plazosFijosHistorico?.diario?.length) {
      this.ensurePlazosFijosHistorico({ forceRefresh: false });
    }
    if (tab === 'hipotecarios') {
      this.updateUvaLabel();
      this.updateHipotecariosKpis();
      this.recalculateSimulator({ skipTable: true });
    }
    const currentFilter = document.getElementById('bankSearchInput')?.value.toLowerCase().trim() || '';
    if (!this._isSubTabRenderUpToDate(tab, currentFilter)) {
      this.render();
    }
    return Promise.resolve();
  },

  async ensureSubTabData(tab, { forceRefresh = false } = {}) {
    const filterText = document.getElementById('bankSearchInput')?.value.toLowerCase().trim() || '';

    if (tab === 'plazosFijos') {
      const cached = !forceRefresh ? clientCache.get('transparencia_plazos_fijos') : null;
      if (cached && Array.isArray(cached.plazosFijos) && cached.plazosFijos.length > 0) {
        appState.comparador.plazosFijos = cached.plazosFijos;
        appState.comparador.plazosFijosPrecancelables = cached.plazosFijosPrecancelables || [];
        appState.comparador.plazosFijosReferencias = cached.plazosFijosReferencias || null;
        appState.comparador.plazosFijosSource = cached.plazosFijosSource || 'argentinadatos';
      } else {
        let usedContingency = false;
        const [pfPanelRes] = await Promise.allSettled([
          fetchPlazosFijosPanel({ forceRefresh })
        ]);
        if (pfPanelRes.status === 'fulfilled' && Array.isArray(pfPanelRes.value?.tradicionales) && pfPanelRes.value.tradicionales.length > 0) {
          appState.comparador.plazosFijos = pfPanelRes.value.tradicionales;
          appState.comparador.plazosFijosPrecancelables = pfPanelRes.value.precancelablesUva || [];
          appState.comparador.plazosFijosReferencias = pfPanelRes.value.referencias || null;
          appState.comparador.plazosFijosSource = pfPanelRes.value.source || 'argentinadatos';
        } else {
          try {
            const legacyPf = await fetchPlazosFijos({ forceRefresh });
            const rawList = legacyPf?.results || legacyPf?.data || legacyPf;
            if (Array.isArray(rawList) && rawList.length > 0) {
              appState.comparador.plazosFijos = rawList;
              appState.comparador.plazosFijosSource = 'bcra_legacy';
            } else {
              usedContingency = true;
              appState.comparador.plazosFijos = this.getMockPlazosFijos();
            }
          } catch (err) {
            console.warn('Usando contingencia para plazos fijos del comparador:', err?.message);
            usedContingency = true;
            appState.comparador.plazosFijos = this.getMockPlazosFijos();
          }
        }
        clientCache.set('transparencia_plazos_fijos', {
          plazosFijos: appState.comparador.plazosFijos,
          plazosFijosPrecancelables: appState.comparador.plazosFijosPrecancelables,
          plazosFijosReferencias: appState.comparador.plazosFijosReferencias,
          plazosFijosSource: appState.comparador.plazosFijosSource
        }, 5 * 60 * 1000);
        if (usedContingency && !this._contingencyToastShown) {
          this._contingencyToastShown = true;
          showToast('Algunas tasas muestran valores de referencia por contingencia del BCRA.', 'warning');
        }
      }
      this._dataVersion++;
      await this.ensurePlazosFijosHistorico({ forceRefresh });
      if (this.activeTab === 'plazosFijos') this.renderPlazosFijos(filterText);
      return;
    }

    if (tab === 'comisiones') {
      const cached = !forceRefresh ? clientCache.get('transparencia_comisiones') : null;
      if (Array.isArray(cached) && cached.length > 0) {
        appState.comparador.comisiones = cached;
      } else {
        const tbody = document.getElementById('comisionesTableBody');
        if (tbody && appState.comparador.comisiones.length === 0) {
          tbody.innerHTML = '<tr><td colspan="4" class="text-center py-4 text-muted">Cargando comisiones del BCRA...</td></tr>';
        }
        try {
          const comRes = await fetchComisiones({ forceRefresh });
          const rawList = comRes?.results || comRes?.data || comRes;
          appState.comparador.comisiones = (Array.isArray(rawList) && rawList.length > 0)
            ? rawList
            : this.getMockComisiones();
        } catch (err) {
          console.warn('Usando contingencia para comisiones bancarias:', err?.message);
          appState.comparador.comisiones = this.getMockComisiones();
        }
        clientCache.set('transparencia_comisiones', appState.comparador.comisiones, 5 * 60 * 1000);
      }
      this._dataVersion++;
      if (this.activeTab === 'comisiones') this.renderComisiones(filterText);
      return;
    }

    if (tab === 'prestamos') {
      const cached = !forceRefresh ? clientCache.get('transparencia_prestamos') : null;
      if (Array.isArray(cached) && cached.length > 0) {
        appState.comparador.prestamos = cached;
      } else {
        const tbody = document.getElementById('prestamosTableBody');
        if (tbody && appState.comparador.prestamos.length === 0) {
          tbody.innerHTML = '<tr><td colspan="4" class="text-center py-4 text-muted">Cargando préstamos personales del BCRA...</td></tr>';
        }
        try {
          const prestRes = await fetchPrestamos({ forceRefresh });
          const rawList = prestRes?.results || prestRes?.data || prestRes;
          appState.comparador.prestamos = (Array.isArray(rawList) && rawList.length > 0)
            ? rawList
            : this.getMockPrestamos();
        } catch (err) {
          console.warn('Usando contingencia para préstamos personales:', err?.message);
          appState.comparador.prestamos = this.getMockPrestamos();
        }
        clientCache.set('transparencia_prestamos', appState.comparador.prestamos, 5 * 60 * 1000);
      }
      this._dataVersion++;
      if (this.activeTab === 'prestamos') this.renderPrestamos(filterText);
      return;
    }

    if (tab === 'hipotecarios') {
      const cached = !forceRefresh ? clientCache.get('transparencia_hipotecarios') : null;
      const needMep = !(appState.dolares?.live?.mep > 0) || forceRefresh;
      if (cached && Array.isArray(cached.hipotecarios) && cached.hipotecarios.length > 0) {
        appState.comparador.hipotecarios = cached.hipotecarios;
        appState.comparador.hipoResumen = cached.hipoResumen || null;
        appState.comparador.hipoDataSource = cached.hipoDataSource || 'default_fallback';
        appState.comparador.hipoFechaDDJJ = cached.hipoFechaDDJJ || null;
        appState.comparador.hipoTotalLineasUva = cached.hipoTotalLineasUva || 0;
        appState.comparador.valorUva = cached.valorUva || 2196.12;
        appState.comparador.uvaSource = cached.uvaSource || 'default_fallback';
      } else {
        const [hipoRes, mepRes] = await Promise.allSettled([
          fetchHipotecarios({ forceRefresh }),
          ...(needMep ? [fetchCotizacionesLive({ forceRefresh }).catch(() => fetchMercadoLive('mep', { forceRefresh }))] : [])
        ]);
        if (hipoRes.status === 'fulfilled') {
          const hipoData = hipoRes.value;
          const rawList = hipoData?.results || hipoData?.data || hipoData;
          if (Array.isArray(rawList) && rawList.length > 0) {
            appState.comparador.hipotecarios = rawList;
            if (hipoData?.valorUvaReferencia) {
              appState.comparador.valorUva = Number(hipoData.valorUvaReferencia) || 2196.12;
            }
            appState.comparador.uvaSource = hipoData?.uvaSource || 'default_fallback';
            appState.comparador.hipoResumen = hipoData?.resumenMercado || null;
            appState.comparador.hipoDataSource = hipoData?.dataSource || 'curated_fallback';
            appState.comparador.hipoFechaDDJJ = hipoData?.fechaUltimaDDJJ || null;
            appState.comparador.hipoTotalLineasUva = hipoData?.totalLineasUva || rawList.length;
          } else {
            appState.comparador.hipotecarios = this.getMockHipotecarios();
            appState.comparador.uvaSource = 'default_fallback';
            appState.comparador.hipoDataSource = 'curated_fallback';
          }
        } else {
          console.warn('Usando contingencia para préstamos hipotecarios UVA:', hipoRes.reason?.message);
          appState.comparador.hipotecarios = this.getMockHipotecarios();
          appState.comparador.uvaSource = 'default_fallback';
          appState.comparador.hipoDataSource = 'curated_fallback';
        }
        if (needMep && mepRes && mepRes.status === 'fulfilled') {
          const rawMep = mepRes.value;
          let parsedMep = 0;
          if (rawMep?.live?.mep > 0) {
            parsedMep = Number(rawMep.live.mep);
          } else if (Array.isArray(rawMep) && rawMep.length > 0) {
            const prices = rawMep
              .map(r => parseFloat(r?.MEP_mark || r?.MEP_close || r?.mark || r?.close || r?.price || r?.valor || 0))
              .filter(v => !isNaN(v) && v > 0)
              .sort((a, b) => a - b);
            if (prices.length > 0) parsedMep = prices[Math.floor(prices.length / 2)];
          } else if (rawMep && typeof rawMep === 'object') {
            parsedMep = parseFloat(rawMep.MEP_mark || rawMep.MEP_close || rawMep.price || rawMep.valor || rawMep.close || 0);
          }
          if (parsedMep > 0) appState.dolares.live.mep = parsedMep;
        }
        clientCache.set('transparencia_hipotecarios', {
          hipotecarios: appState.comparador.hipotecarios,
          hipoResumen: appState.comparador.hipoResumen,
          hipoDataSource: appState.comparador.hipoDataSource,
          hipoFechaDDJJ: appState.comparador.hipoFechaDDJJ,
          hipoTotalLineasUva: appState.comparador.hipoTotalLineasUva,
          valorUva: appState.comparador.valorUva,
          uvaSource: appState.comparador.uvaSource
        }, 5 * 60 * 1000);
      }
      this._dataVersion++;
      this.updateUvaLabel();
      this.updateHipotecariosKpis();
      this.recalculateSimulator({ skipTable: true });
      if (this.activeTab === 'hipotecarios') this.renderHipotecarios(filterText);
      return;
    }

    if (tab === 'cuentasRemuneradas') {
      await tabCripto.loadRendimientos(filterText, null, { forceRefresh });
      return;
    }

    if (tab === 'cauciones') {
      const cached = !forceRefresh ? clientCache.get('finanzas_cauciones') : null;
      if (cached && ((cached.ars?.length > 0) || (cached.usd?.length > 0))) {
        appState.comparador.cauciones = cached;
        if (this.activeTab === 'cauciones') this.renderCauciones(filterText);
        return;
      }
      const tbody = document.getElementById('caucionesTableBody');
      if (tbody && !(appState.comparador.cauciones?.ars?.length || appState.comparador.cauciones?.usd?.length)) {
        tbody.innerHTML = '<tr><td colspan="6" class="text-center py-4 text-muted">Cargando curva de cauciones bursátiles...</td></tr>';
      }
      try {
        const res = await fetchCauciones({ forceRefresh });
        const payload = {
          ars: Array.isArray(res?.ars) ? res.ars : [],
          usd: Array.isArray(res?.usd) ? res.usd : [],
          resumen: res?.resumen || null
        };
        appState.comparador.cauciones = payload;
        if (payload.ars.length > 0 || payload.usd.length > 0) {
          clientCache.set('finanzas_cauciones', payload, 60 * 1000);
        }
      } catch (err) {
        console.warn('[Comparador] Error cargando cauciones:', err.message);
        appState.comparador.cauciones = { ars: [], usd: [], resumen: null };
      }
      this._dataVersion++;
      if (this.activeTab === 'cauciones') this.renderCauciones(filterText);
      return;
    }

    if (tab === 'cajasAhorro') {
      const cached = !forceRefresh ? clientCache.get('transparencia_cajas_ahorro') : null;
      if (cached) {
        appState.comparador.cajasAhorro = cached;
        this.renderCajasAhorro(filterText);
        return;
      }
      const tbody = document.getElementById('cajasAhorroTableBody');
      if (tbody && appState.comparador.cajasAhorro.length === 0) {
        tbody.innerHTML = '<tr><td colspan="4" class="text-center py-4 text-muted">Cargando cajas de ahorro del BCRA...</td></tr>';
      }
      try {
        const res = await fetchCajasAhorro({ forceRefresh });
        const list = Array.isArray(res?.results) ? res.results : (Array.isArray(res) ? res : []);
        appState.comparador.cajasAhorro = list;
        clientCache.set('transparencia_cajas_ahorro', list, 5 * 60 * 1000);
      } catch (err) {
        console.warn('[Comparador] Error cargando cajas de ahorro:', err.message);
        appState.comparador.cajasAhorro = [];
      }
      this._dataVersion++;
      if (this.activeTab === 'cajasAhorro') this.renderCajasAhorro(filterText);
      return;
    }

    if (tab === 'tarjetas') {
      const cached = !forceRefresh ? clientCache.get('transparencia_tarjetas') : null;
      if (cached) {
        appState.comparador.tarjetas = cached;
        this.renderTarjetas(filterText);
        return;
      }
      const tbody = document.getElementById('tarjetasTableBody');
      if (tbody && appState.comparador.tarjetas.length === 0) {
        tbody.innerHTML = '<tr><td colspan="6" class="text-center py-4 text-muted">Cargando tarjetas de crédito del BCRA...</td></tr>';
      }
      try {
        const res = await fetchTarjetasCredito({ forceRefresh });
        const list = Array.isArray(res?.results) ? res.results : (Array.isArray(res) ? res : []);
        appState.comparador.tarjetas = list;
        clientCache.set('transparencia_tarjetas', list, 5 * 60 * 1000);
      } catch (err) {
        console.warn('[Comparador] Error cargando tarjetas de crédito:', err.message);
        appState.comparador.tarjetas = [];
      }
      this._dataVersion++;
      if (this.activeTab === 'tarjetas') this.renderTarjetas(filterText);
      return;
    }

    if (tab === 'prendarios') {
      const cached = !forceRefresh ? clientCache.get('transparencia_prendarios') : null;
      if (cached) {
        appState.comparador.prendarios = cached;
        this.renderPrendarios(filterText);
        return;
      }
      const tbody = document.getElementById('prendariosTableBody');
      if (tbody && appState.comparador.prendarios.length === 0) {
        tbody.innerHTML = '<tr><td colspan="7" class="text-center py-4 text-muted">Cargando préstamos prendarios del BCRA...</td></tr>';
      }
      try {
        const res = await fetchPrestamosPrendarios({ forceRefresh });
        const list = Array.isArray(res?.results) ? res.results : (Array.isArray(res) ? res : []);
        appState.comparador.prendarios = list;
        clientCache.set('transparencia_prendarios', list, 5 * 60 * 1000);
      } catch (err) {
        console.warn('[Comparador] Error cargando préstamos prendarios:', err.message);
        appState.comparador.prendarios = [];
      }
      this._dataVersion++;
      if (this.activeTab === 'prendarios') this.renderPrendarios(filterText);
    }
  },

  updateUvaLabel() {
    const labelEl = document.getElementById('hipoValorUvaLabel');
    if (!labelEl) return;
    const uva = Number(appState.comparador.valorUva) || 2196.12;
    const src = appState.comparador.uvaSource || 'default_fallback';
    const key = `${uva}|${src}`;
    if (this._lastUvaLabelKey === key && labelEl.textContent !== '-') return;
    this._lastUvaLabelKey = key;
    const srcText = UVA_SOURCE_LABELS[src] || src;
    labelEl.textContent = `$${formatValue(uva)}`;
    labelEl.title = `Fuente UVA: ${srcText}`;
  },

  closeHipotecarioModal() {
    const modal = document.getElementById('hipoRequisitosModal');
    if (modal) modal.classList.add('hidden');
    if (this._lastModalTrigger && typeof this._lastModalTrigger.focus === 'function') {
      this._lastModalTrigger.focus();
      this._lastModalTrigger = null;
    }
  },

  async fetchData({ forceRefresh = false } = {}) {
    this._lastHipoRenderKey = null;
    this._lastHipoKpisKey = null;
    this._lastSimKey = null;
    this._lastUvaLabelKey = null;
    this._lastRenderedSubTabKeys = {};
    const targetTab = this.activeTab || 'plazosFijos';

    const loader = document.getElementById('loadingComparadorOverlay');
    if (loader) loader.classList.remove('hidden');

    try {
      await this.ensureSubTabData(targetTab, { forceRefresh });
      this._dataVersion++;
      updateFreshnessBadge('Comparador • Transparencia BCRA en vivo', false);
    } finally {
      if (loader) loader.classList.add('hidden');
    }
  },

  async ensurePlazosFijosHistorico({ forceRefresh = false } = {}) {
    if (!forceRefresh && appState.comparador.plazosFijosHistorico?.diario?.length > 0) {
      this.renderPlazosFijosKpis();
      this.renderPlazosFijosHistoricoChart();
      return;
    }
    const cached = !forceRefresh ? clientCache.get('plazos_fijos_historico') : null;
    if (cached && cached.diario?.length > 0) {
      appState.comparador.plazosFijosHistorico = cached;
      this.renderPlazosFijosKpis();
      this.renderPlazosFijosHistoricoChart();
      return;
    }
    try {
      const res = await fetchPlazosFijosHistorico({ forceRefresh });
      if (res && Array.isArray(res.diario)) {
        appState.comparador.plazosFijosHistorico = {
          diario: res.diario,
          mensualVsInflacion: res.mensualVsInflacion || [],
          resumen: res.resumen || null
        };
        this._dataVersion++;
        clientCache.set('plazos_fijos_historico', appState.comparador.plazosFijosHistorico, 15 * 60 * 1000);
        this.renderPlazosFijosKpis();
        this.renderPlazosFijosHistoricoChart();
      }
    } catch (err) {
      console.warn('[Plazos Fijos Histórico] Error cargando serie histórica:', err.message);
    }
  },

  render() {
    const filterInput = document.getElementById('bankSearchInput');
    const filterText = filterInput ? filterInput.value.toLowerCase().trim() : '';

    if (this.activeTab === 'plazosFijos') {
      this.renderPlazosFijos(filterText);
    } else if (this.activeTab === 'comisiones') {
      this.renderComisiones(filterText);
    } else if (this.activeTab === 'cajasAhorro') {
      this.renderCajasAhorro(filterText);
    } else if (this.activeTab === 'tarjetas') {
      this.renderTarjetas(filterText);
    } else if (this.activeTab === 'prestamos') {
      this.renderPrestamos(filterText);
    } else if (this.activeTab === 'prendarios') {
      this.renderPrendarios(filterText);
    } else if (this.activeTab === 'cuentasRemuneradas') {
      tabCripto.loadRendimientos(filterText);
    } else if (this.activeTab === 'hipotecarios') {
      this.renderHipotecarios(filterText);
    } else if (this.activeTab === 'cauciones') {
      this.renderCauciones(filterText);
    }
  },

  switchPfChartMode(mode) {
    appState.comparador.pfChartMode = mode === 'real' ? 'real' : 'tasas';
    const btnTasas = document.getElementById('btnPfModeTasas');
    const btnReal = document.getElementById('btnPfModeReal');
    const seriesSel = document.getElementById('pfSeriesSelector');

    if (btnTasas) {
      btnTasas.classList.toggle('active', appState.comparador.pfChartMode === 'tasas');
      btnTasas.classList.toggle('btn-primary', appState.comparador.pfChartMode === 'tasas');
      btnTasas.classList.toggle('btn-secondary', appState.comparador.pfChartMode !== 'tasas');
    }
    if (btnReal) {
      btnReal.classList.toggle('active', appState.comparador.pfChartMode === 'real');
      btnReal.classList.toggle('btn-primary', appState.comparador.pfChartMode === 'real');
      btnReal.classList.toggle('btn-secondary', appState.comparador.pfChartMode !== 'real');
    }
    if (seriesSel) {
      seriesSel.classList.toggle('hidden', appState.comparador.pfChartMode !== 'tasas');
    }
    this.renderPlazosFijosHistoricoChart();
  },

  switchPfTableMode(mode) {
    appState.comparador.plazosFijosSubMode = mode === 'uva' ? 'uva' : 'tradicional';
    const btnTrad = document.getElementById('btnPfTablaTradicional');
    const btnUva = document.getElementById('btnPfTablaUva');
    const wrapTrad = document.getElementById('pfTradicionalTableWrapper');
    const wrapUva = document.getElementById('pfUvaTableWrapper');
    const isUva = appState.comparador.plazosFijosSubMode === 'uva';

    if (btnTrad) btnTrad.classList.toggle('active', !isUva);
    if (btnUva) btnUva.classList.toggle('active', isUva);
    if (wrapTrad) wrapTrad.classList.toggle('hidden', isUva);
    if (wrapUva) wrapUva.classList.toggle('hidden', !isUva);

    const filterText = document.getElementById('bankSearchInput')?.value.toLowerCase().trim() || '';
    this.renderPlazosFijosTableOnly(filterText);
  },

  renderPlazosFijosKpis() {
    const ref = appState.comparador.plazosFijosReferencias || {};
    const histRes = appState.comparador.plazosFijosHistorico?.resumen || {};
    const list = appState.comparador.plazosFijos || [];

    const pf30d = Number(histRes.ultimoPf30d || ref.depositos30d || 0);
    const fecha30d = histRes.fechaPf30d || ref.fechaDepositos30d || '';
    const tem30d = pf30d > 0 ? ((pf30d * 30) / 365).toFixed(2) : '0.00';

    const elProm = document.getElementById('pfKpiPromedio30d');
    const elPromSub = document.getElementById('pfKpiPromedio30dSub');
    if (elProm) elProm.textContent = pf30d > 0 ? `${pf30d.toFixed(2)}% TNA` : '-';
    if (elPromSub) elPromSub.textContent = fecha30d ? `TEM ${tem30d}% • BCRA al ${formatDate(fecha30d)}` : `TEM ${tem30d}% (30 días)`;

    const bestBank = list.reduce((best, b) => {
      const t = parseFloat(b.tna || b.tnaClientes || b.tasaEfectivaAnualMinima || 0);
      if (!best || t > best.tna) return { tna: t, entidad: b.entidad || b.descripcionEntidad || 'Entidad' };
      return best;
    }, null);

    const elBest = document.getElementById('pfKpiMejorBanco');
    const elBestSub = document.getElementById('pfKpiMejorBancoSub');
    if (elBest) elBest.textContent = bestBank && bestBank.tna > 0 ? `${bestBank.tna.toFixed(2)}% TNA` : '-';
    if (elBestSub) elBestSub.textContent = bestBank ? `${bestBank.entidad} (${list.length} entidades)` : 'Sin entidades';

    const badlar = Number(histRes.ultimoBadlar || ref.badlar || 0);
    const tamar = Number(histRes.ultimoTamar || ref.tamar || 0);
    const elBT = document.getElementById('pfKpiBadlarTamar');
    const elBTSub = document.getElementById('pfKpiBadlarTamarSub');
    if (elBT) elBT.textContent = badlar > 0 ? `${badlar.toFixed(2)}%` : '-';
    if (elBTSub) elBTSub.textContent = tamar > 0 ? `BADLAR • TAMAR: ${tamar.toFixed(2)}%` : 'Tasas mayoristas BCRA';

    const tasaReal = histRes.tasaRealMensual;
    const elReal = document.getElementById('pfKpiTasaReal');
    const elRealSub = document.getElementById('pfKpiTasaRealSub');
    if (elReal) {
      if (tasaReal !== null && tasaReal !== undefined) {
        const sign = tasaReal >= 0 ? '+' : '';
        elReal.textContent = `${sign}${Number(tasaReal).toFixed(2)}%`;
        elReal.classList.toggle('text-success', tasaReal >= 0);
        elReal.classList.toggle('text-danger', tasaReal < 0);
      } else {
        elReal.textContent = '-';
      }
    }
    if (elRealSub) {
      elRealSub.textContent = (histRes.ultimaInflacion !== null && histRes.ultimaInflacion !== undefined)
        ? `IPC ${histRes.periodoInflacion || ''}: ${Number(histRes.ultimaInflacion).toFixed(2)}% mensual`
        : 'TEM vs. inflación mensual';
    }
  },

  renderPlazosFijosHistoricoChart() {
    const canvas = document.getElementById('plazosFijosHistChart');
    if (!canvas || typeof Chart === 'undefined') return;

    const hist = appState.comparador.plazosFijosHistorico || { diario: [], mensualVsInflacion: [] };
    const mode = appState.comparador.pfChartMode || 'tasas';
    const range = appState.comparador.pfChartRange || 365;
    const isDark = Boolean(document.body?.classList?.contains('dark-theme'));
    const textColor = isDark ? '#94a3b8' : '#64748b';
    const gridColor = isDark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(0, 0, 0, 0.06)';

    let labels = [];
    let datasets = [];
    let chartType = 'line';

    if (mode === 'real') {
      chartType = 'bar';
      let rows = hist.mensualVsInflacion || [];
      if (typeof range === 'number') {
        const maxMonths = Math.max(3, Math.round(range / 30));
        rows = rows.slice(-maxMonths);
      }
      labels = rows.map(r => r.periodo);
      datasets = [
        {
          label: 'Plazo Fijo (TEM %)',
          data: rows.map(r => r.tem),
          backgroundColor: isDark ? 'rgba(48, 209, 88, 0.72)' : 'rgba(22, 163, 74, 0.72)',
          borderColor: isDark ? '#30d158' : '#16a34a',
          borderWidth: 1,
          borderRadius: 4,
          order: 2
        },
        {
          label: 'Inflación Mensual (IPC %)',
          data: rows.map(r => r.inflacionMensual),
          backgroundColor: isDark ? 'rgba(244, 63, 94, 0.68)' : 'rgba(225, 29, 72, 0.68)',
          borderColor: isDark ? '#f43f5e' : '#e11d48',
          borderWidth: 1,
          borderRadius: 4,
          order: 3
        },
        {
          label: 'Tasa Real Mensual (%)',
          data: rows.map(r => r.tasaRealMensual),
          type: 'line',
          borderColor: isDark ? '#ffd60a' : '#d97706',
          backgroundColor: 'transparent',
          borderWidth: 2.5,
          pointRadius: rows.length > 60 ? 0 : 3,
          tension: 0.25,
          order: 1
        }
      ];
    } else {
      let rows = hist.diario || [];
      if (typeof range === 'number' && rows.length > 0) {
        const latestDate = rows[rows.length - 1].fecha || getTodayIsoLocal();
        const cutoff = shiftIsoDateDays(latestDate, -range);
        rows = rows.filter(r => r.fecha >= cutoff);
      }
      // Submuestreo suave en series multi-año (>1200 días) para mantener render instantáneo
      if (rows.length > 1200) {
        const step = Math.ceil(rows.length / 900);
        const sampled = [];
        for (let i = 0; i < rows.length; i += step) sampled.push(rows[i]);
        if (sampled[sampled.length - 1] !== rows[rows.length - 1]) sampled.push(rows[rows.length - 1]);
        rows = sampled;
      }

      const showPf = document.getElementById('chkPf30d')?.checked !== false;
      const showBadlar = document.getElementById('chkPfBadlar')?.checked !== false;
      const showTamar = document.getElementById('chkPfTamar')?.checked !== false;
      const large = rows.length > LARGE_DATASET_THRESHOLD;

      labels = rows.map(r => formatDate(r.fecha));
      if (showPf) {
        datasets.push({
          label: 'Plazo Fijo 30 días (TNA %)',
          data: rows.map(r => r.pf30d),
          borderColor: isDark ? '#ffd60a' : '#d97706',
          backgroundColor: isDark ? 'rgba(255, 214, 10, 0.1)' : 'rgba(217, 119, 6, 0.1)',
          borderWidth: 2.5,
          pointRadius: large ? 0 : 1.5,
          fill: true,
          spanGaps: true,
          tension: 0.2
        });
      }
      if (showBadlar) {
        datasets.push({
          label: 'BADLAR Bancos Privados (%)',
          data: rows.map(r => r.badlar),
          borderColor: isDark ? '#00f0ff' : '#0284c7',
          backgroundColor: 'transparent',
          borderWidth: 2,
          pointRadius: 0,
          spanGaps: true,
          tension: 0.2
        });
      }
      if (showTamar) {
        datasets.push({
          label: 'TAMAR Bancos Privados (%)',
          data: rows.map(r => r.tamar),
          borderColor: isDark ? '#bf5af2' : '#9333ea',
          backgroundColor: 'transparent',
          borderWidth: 2,
          borderDash: [5, 3],
          pointRadius: 0,
          spanGaps: true,
          tension: 0.2
        });
      }
    }

    if (appState.comparador.pfChart && appState.comparador.pfChart.config.type !== chartType) {
      unregisterChart(appState.comparador.pfChart);
      appState.comparador.pfChart = null;
    }

    if (appState.comparador.pfChart) {
      appState.comparador.pfChart._pendingThemeDark = null;
      appState.comparador.pfChart.data.labels = labels;
      appState.comparador.pfChart.data.datasets = datasets;
      appState.comparador.pfChart.options.scales.x.ticks.color = textColor;
      appState.comparador.pfChart.options.scales.x.grid.color = gridColor;
      appState.comparador.pfChart.options.scales.y.ticks.color = textColor;
      appState.comparador.pfChart.options.scales.y.grid.color = gridColor;
      if (appState.comparador.pfChart.options?.plugins?.legend?.labels) {
        appState.comparador.pfChart.options.plugins.legend.labels.color = textColor;
      }
      appState.comparador.pfChart.update('none');
      return;
    }

    const ctx = canvas.getContext('2d');
    appState.comparador.pfChart = new Chart(ctx, {
      type: chartType,
      data: { labels, datasets },
      plugins: [maxMinLabelPlugin],
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: 'index', intersect: false },
        plugins: {
          legend: {
            display: true,
            labels: { color: textColor, usePointStyle: true, boxWidth: 8 }
          },
          tooltip: {
            callbacks: {
              label: (ctxItem) => {
                const v = ctxItem.parsed?.y;
                if (v === null || v === undefined || isNaN(v)) return null;
                return `${ctxItem.dataset.label}: ${Number(v).toFixed(2)}%`;
              }
            }
          }
        },
        scales: {
          x: {
            grid: { color: gridColor },
            ticks: { color: textColor, maxTicksLimit: 10, font: { size: 11 } }
          },
          y: {
            grid: { color: gridColor },
            ticks: {
              color: textColor,
              font: { size: 11 },
              callback: (val) => `${Number(val).toFixed(1)}%`
            }
          }
        }
      }
    });
    registerChart(appState.comparador.pfChart);
  },

  exportPlazosFijosHistCsv() {
    const hist = appState.comparador.plazosFijosHistorico || { diario: [], mensualVsInflacion: [] };
    const mode = appState.comparador.pfChartMode || 'tasas';
    if (mode === 'real') {
      const rows = hist.mensualVsInflacion || [];
      if (rows.length === 0) {
        showToast('No hay datos históricos mensuales para exportar.', 'warning');
        return;
      }
      const csv = [
        'Periodo,TNA Promedio %,TEM 30d %,Inflacion Mensual %,Tasa Real Mensual %',
        ...rows.map(r => `${r.periodo},${r.tnaPromedio},${r.tem},${r.inflacionMensual},${r.tasaRealMensual}`)
      ].join('\n');
      downloadBlob(csv, 'plazos_fijos_vs_inflacion.csv', 'text/csv;charset=utf-8;');
      showToast('CSV de Plazo Fijo vs. Inflación descargado.', 'success');
      return;
    }
    const rows = hist.diario || [];
    if (rows.length === 0) {
      showToast('No hay datos históricos diarios para exportar.', 'warning');
      return;
    }
    const csv = [
      'Fecha,Plazo Fijo 30d TNA %,BADLAR Privados %,TAMAR Privados %',
      ...rows.map(r => `${r.fecha},${r.pf30d ?? ''},${r.badlar ?? ''},${r.tamar ?? ''}`)
    ].join('\n');
    downloadBlob(csv, 'historico_tasas_plazos_fijos.csv', 'text/csv;charset=utf-8;');
    showToast('CSV histórico de tasas descargado.', 'success');
  },

  renderPlazosFijos(filterText) {
    this.renderPlazosFijosKpis();
    this.renderPlazosFijosHistoricoChart();
    this.renderPlazosFijosTableOnly(filterText);
  },

  renderPlazosFijosTableOnly(filterText = '') {
    if (appState.comparador.plazosFijosSubMode === 'uva') {
      this.renderPlazosFijosUva(filterText);
      return;
    }

    const tbody = document.getElementById('plazosFijosTableBody');
    if (!tbody) return;
    tbody.innerHTML = '';

    const capital = Math.max(0, parseFloat(document.getElementById('pfSimCapital')?.value) || 1000000);
    const plazoDias = Math.max(1, parseInt(document.getElementById('pfSimPlazo')?.value, 10) || 30);
    const perfil = document.getElementById('pfSimPerfil')?.value || 'cliente';

    const resolveEffectiveTna = (item) => {
      // Buscar si el banco publica tramo específico para el plazo elegido
      if (Array.isArray(item.tasasPlazos) && item.tasasPlazos.length > 0 && plazoDias > 30) {
        const match = item.tasasPlazos.find(t => plazoDias >= t.plazoMinDias && plazoDias <= t.plazoMaxDias);
        if (match && match.tna > 0) return match.tna;
      }
      if (perfil === 'no_cliente') {
        const nc = parseFloat(item.tnaNoClientes || 0);
        return nc > 0 ? nc : 0;
      }
      return parseFloat(item.tnaClientes || item.tna || item.tasaEfectivaAnualMinima || 0);
    };

    const list = appState.comparador.plazosFijos.filter(item => {
      const name = (item.descripcionEntidad || item.entidad || item.descripcion || '').toLowerCase();
      return name.includes(filterText);
    });

    const sortCfg = appState.comparador.sortState?.plazosFijos || { key: 'tna', dir: 'desc' };
    const dir = sortCfg.dir === 'asc' ? 1 : -1;
    list.sort((a, b) => {
      if (sortCfg.key === 'entidad') {
        return String(a.descripcionEntidad || a.entidad || '').localeCompare(String(b.descripcionEntidad || b.entidad || ''), 'es') * dir;
      }
      if (sortCfg.key === 'canal') {
        return String(a.canalConstitucion || a.canal || '').localeCompare(String(b.canalConstitucion || b.canal || ''), 'es') * dir;
      }
      if (sortCfg.key === 'tnaNoClientes') {
        return (parseFloat(a.tnaNoClientes || 0) - parseFloat(b.tnaNoClientes || 0)) * dir;
      }
      if (sortCfg.key === 'ganancia') {
        const gA = capital * (resolveEffectiveTna(a) / 100) * (plazoDias / 365);
        const gB = capital * (resolveEffectiveTna(b) / 100) * (plazoDias / 365);
        return (gA - gB) * dir;
      }
      const valA = parseFloat(a.tnaClientes || a.tna || a.tasaEfectivaAnualMinima || 0);
      const valB = parseFloat(b.tnaClientes || b.tna || b.tasaEfectivaAnualMinima || 0);
      return (valA - valB) * dir;
    });

    if (list.length === 0) {
      tbody.innerHTML = '<tr><td colspan="6" class="text-center py-4 text-muted">No se encontraron entidades registradas.</td></tr>';
      this._lastRenderedSubTabKeys.plazosFijos = this._getSubTabRenderKey('plazosFijos', filterText);
      return;
    }

    const rowsHtml = new Array(list.length);
    for (let i = 0; i < list.length; i++) {
      const item = list[i];
      const tnaCli = parseFloat(item.tnaClientes || item.tna || item.tasaEfectivaAnualMinima || 0);
      const tnaNoCli = parseFloat(item.tnaNoClientes || 0);
      const effTna = resolveEffectiveTna(item);
      const tem30 = (tnaCli * 30) / 365;
      const ganancia = effTna > 0 ? capital * (effTna / 100) * (plazoDias / 365) : 0;
      const safeHref = item.enlace ? sanitizeUrl(item.enlace) : null;
      const canalCell = safeHref && safeHref !== '#'
        ? `<a href="${escapeHtml(safeHref)}" target="_blank" rel="noopener noreferrer" class="pf-bank-link">${escapeHtml(item.canal || 'Constituir online')} <i class="fa-solid fa-arrow-up-right-from-square" aria-hidden="true"></i></a>`
        : escapeHtml(item.canalConstitucion || item.canal || 'Digital / Home Banking');

      rowsHtml[i] = `<tr>
        <td class="font-medium">${escapeHtml(item.descripcionEntidad || item.entidad || item.descripcion || 'Entidad no informada')}</td>
        <td class="text-right font-bold text-success cell-lg">${tnaCli > 0 ? tnaCli.toFixed(2) + '%' : '-'}</td>
        <td class="text-right font-medium">${tnaNoCli > 0 ? tnaNoCli.toFixed(2) + '%' : '<span class="text-muted">Solo clientes</span>'}</td>
        <td class="text-right">${tem30 > 0 ? tem30.toFixed(2) + '%' : '-'}</td>
        <td class="text-right font-bold hipo-cuota-sim">${ganancia > 0 ? '+$' + formatValue(Math.round(ganancia)) : '-'}</td>
        <td class="text-right text-muted">${canalCell}</td>
      </tr>`;
    }
    tbody.innerHTML = rowsHtml.join('');
    this._lastRenderedSubTabKeys.plazosFijos = this._getSubTabRenderKey('plazosFijos', filterText);
  },

  renderPlazosFijosUva(filterText = '') {
    const tbody = document.getElementById('plazosFijosUvaTableBody');
    if (!tbody) return;
    tbody.innerHTML = '';

    const list = (appState.comparador.plazosFijosPrecancelables || []).filter(item =>
      String(item.entidad || '').toLowerCase().includes(filterText)
    );

    if (list.length === 0) {
      tbody.innerHTML = '<tr><td colspan="6" class="text-center py-4 text-muted">No se encontraron líneas de Plazo Fijo UVA Precancelable disponibles.</td></tr>';
      this._lastRenderedSubTabKeys.plazosFijos = this._getSubTabRenderKey('plazosFijos', filterText);
      return;
    }

    const rowsHtml = new Array(list.length);
    for (let i = 0; i < list.length; i++) {
      const item = list[i];
      const safeHref = item.enlace ? sanitizeUrl(item.enlace) : null;
      const montoTxt = item.montoMaximo > 0
        ? `$${formatValue(item.montoMinimo)} – $${formatValue(item.montoMaximo)}`
        : `Desde $${formatValue(item.montoMinimo || 1000)}`;
      const canalCell = safeHref && safeHref !== '#'
        ? `<a href="${escapeHtml(safeHref)}" target="_blank" rel="noopener noreferrer" class="pf-bank-link">${escapeHtml(item.canal)} <i class="fa-solid fa-arrow-up-right-from-square" aria-hidden="true"></i></a>`
        : escapeHtml(item.canal || 'Home Banking');

      rowsHtml[i] = `<tr>
        <td class="font-medium">${escapeHtml(item.entidad)}</td>
        <td class="text-right font-bold text-success">UVA + ${Number(item.tnaSobreUva || 0).toFixed(2)}%</td>
        <td class="text-right font-medium text-warning">${Number(item.tnaPrecancelacion || 0).toFixed(2)}% TNA</td>
        <td class="text-right">${escapeHtml(item.plazoMinDias)}d (precanc. ${escapeHtml(item.plazoPrecancelacionDias)}d)</td>
        <td class="text-right text-muted">${escapeHtml(montoTxt)}</td>
        <td class="text-right">${canalCell}</td>
      </tr>`;
    }
    tbody.innerHTML = rowsHtml.join('');
    this._lastRenderedSubTabKeys.plazosFijos = this._getSubTabRenderKey('plazosFijos', filterText);
  },

  renderComisiones(filterText) {
    const tbody = document.getElementById('comisionesTableBody');
    if (!tbody) return;
    tbody.innerHTML = '';

    const list = appState.comparador.comisiones.filter(item => {
      const name = (item.descripcionEntidad || item.entidad || item.descripcion || '').toLowerCase();
      return name.includes(filterText);
    });

    const sortCfg = appState.comparador.sortState?.comisiones;
    if (sortCfg) {
      const dir = sortCfg.dir === 'asc' ? 1 : -1;
      list.sort((a, b) => {
        if (sortCfg.key === 'entidad') {
          return String(a.descripcionEntidad || a.entidad || '').localeCompare(String(b.descripcionEntidad || b.entidad || ''), 'es') * dir;
        }
        if (sortCfg.key === 'producto') {
          return String(a.nombreCompleto || a.nombreCorto || a.producto || '').localeCompare(String(b.nombreCompleto || b.nombreCorto || b.producto || ''), 'es') * dir;
        }
        if (sortCfg.key === 'anual') {
          return (parseFloat(a.anual || a.renovacion || 0) - parseFloat(b.anual || b.renovacion || 0)) * dir;
        }
        return (parseFloat(a.comisionMaximaMantenimiento || a.mensual || a.mantenimiento || 0) - parseFloat(b.comisionMaximaMantenimiento || b.mensual || b.mantenimiento || 0)) * dir;
      });
    }

    if (list.length === 0) {
      tbody.innerHTML = '<tr><td colspan="4" class="text-center py-4 text-muted">No se encontraron productos registrados.</td></tr>';
      this._lastRenderedSubTabKeys.comisiones = this._getSubTabRenderKey('comisiones', filterText);
      return;
    }

    const rowsHtml = new Array(list.length);
    for (let i = 0; i < list.length; i++) {
      const item = list[i];
      const mensual = parseFloat(item.comisionMaximaMantenimiento || item.mensual || item.mantenimiento || 0);
      const anual = parseFloat(item.anual || item.renovacion || 0);
      rowsHtml[i] = `<tr>
        <td class="font-medium">${escapeHtml(item.descripcionEntidad || item.entidad || 'Banco Comercial')}</td>
        <td>${escapeHtml(item.nombreCompleto || item.nombreCorto || item.producto || item.paquete || 'Servicio de Cuentas / Paquete')}</td>
        <td class="text-right font-medium">${mensual > 0 ? '$' + formatValue(mensual) : 'Bonificado / Gratis'}</td>
        <td class="text-right">${anual > 0 ? '$' + formatValue(anual) : 'Gratis / N/A'}</td>
      </tr>`;
    }
    tbody.innerHTML = rowsHtml.join('');
    this._lastRenderedSubTabKeys.comisiones = this._getSubTabRenderKey('comisiones', filterText);
  },

  renderPrestamos(filterText) {
    const tbody = document.getElementById('prestamosTableBody');
    if (!tbody) return;
    tbody.innerHTML = '';

    const list = appState.comparador.prestamos.filter(item => {
      const name = (item.descripcionEntidad || item.entidad || item.descripcion || '').toLowerCase();
      return name.includes(filterText);
    });

    const sortCfg = appState.comparador.sortState?.prestamos || { key: 'tna', dir: 'asc' };
    const dir = sortCfg.dir === 'asc' ? 1 : -1;
    list.sort((a, b) => {
      if (sortCfg.key === 'entidad') {
        return String(a.descripcionEntidad || a.entidad || '').localeCompare(String(b.descripcionEntidad || b.entidad || ''), 'es') * dir;
      }
      if (sortCfg.key === 'cft') {
        return (parseFloat(a.costoFinancieroEfectivoTotalMaximo || a.cft || a.cftMaximo || 0) - parseFloat(b.costoFinancieroEfectivoTotalMaximo || b.cft || b.cftMaximo || 0)) * dir;
      }
      if (sortCfg.key === 'plazo') {
        return (parseInt(a.plazoMaximoOtorgable || 60, 10) - parseInt(b.plazoMaximoOtorgable || 60, 10)) * dir;
      }
      const valA = parseFloat(a.tasaEfectivaAnualMaxima || a.tna || a.tnaPromedio || 0);
      const valB = parseFloat(b.tasaEfectivaAnualMaxima || b.tna || b.tnaPromedio || 0);
      return (valA - valB) * dir;
    });

    if (list.length === 0) {
      tbody.innerHTML = '<tr><td colspan="4" class="text-center py-4 text-muted">No se encontraron líneas de préstamos.</td></tr>';
      this._lastRenderedSubTabKeys.prestamos = this._getSubTabRenderKey('prestamos', filterText);
      return;
    }

    const rowsHtml = new Array(list.length);
    for (let i = 0; i < list.length; i++) {
      const item = list[i];
      const tna = parseFloat(item.tasaEfectivaAnualMaxima || item.tna || item.tnaPromedio || 0);
      const cft = parseFloat(item.costoFinancieroEfectivoTotalMaximo || item.cft || item.cftMaximo || 0);
      const plazoVal = item.plazoMaximoOtorgable ? `${item.plazoMaximoOtorgable} meses` : (item.plazo || 'Hasta 60 meses');
      rowsHtml[i] = `<tr>
        <td class="font-medium">${escapeHtml(item.descripcionEntidad || item.entidad || 'Entidad Financiera')}</td>
        <td class="text-right font-medium text-warning">${tna.toFixed(2)}%</td>
        <td class="text-right font-medium text-danger">${cft > 0 ? cft.toFixed(2) + '%' : '-'}</td>
        <td class="text-right text-muted">${escapeHtml(plazoVal)}</td>
      </tr>`;
    }
    tbody.innerHTML = rowsHtml.join('');
    this._lastRenderedSubTabKeys.prestamos = this._getSubTabRenderKey('prestamos', filterText);
  },

  getMockPlazosFijos() {
    return [
      { entidad: 'Banco de la Nación Argentina', tna: 37.0, canal: 'Home Banking / BIP' },
      { entidad: 'Banco de la Provincia de Buenos Aires', tna: 37.0, canal: 'BIP / App BIP' },
      { entidad: 'Banco de Galicia y Buenos Aires', tna: 36.0, canal: 'Home Banking Galicia' },
      { entidad: 'Banco Macro S.A.', tna: 36.5, canal: 'Banca Internet Macro' },
      { entidad: 'Banco Santander Argentina S.A.', tna: 35.5, canal: 'App Santander' },
      { entidad: 'BBVA Argentina', tna: 35.0, canal: 'Banca Net BBVA' },
      { entidad: 'Banco Credicoop Cooperativo Limitado', tna: 36.0, canal: 'Banca Internet Credicoop' },
      { entidad: 'Banco de la Ciudad de Buenos Aires', tna: 35.0, canal: 'Home Banking Ciudad' },
      { entidad: 'Banco Supervielle S.A.', tna: 36.25, canal: 'Supervielle Móvil' },
      { entidad: 'Banco Patagonia S.A.', tna: 35.5, canal: 'Patagonia e-Bank' },
      { entidad: 'HSBC Bank Argentina S.A.', tna: 34.5, canal: 'Online Banking HSBC' },
      { entidad: 'ICBC Argentina', tna: 34.0, canal: 'Access Banking ICBC' }
    ];
  },

  getMockComisiones() {
    return [
      { entidad: 'Banco de la Nación Argentina', producto: 'Caja de Ahorro Pesos Extra', mensual: 0, anual: 0 },
      { entidad: 'Banco de la Nación Argentina', producto: 'Paquete Nación Simple', mensual: 4500, anual: 0 },
      { entidad: 'Banco de Galicia y Buenos Aires', producto: 'Paquete Classic Galicia', mensual: 9800, anual: 45000 },
      { entidad: 'Banco Santander Argentina S.A.', producto: 'Paquete Supercuenta 3', mensual: 9500, anual: 42000 },
      { entidad: 'BBVA Argentina', producto: 'Paquete Classic BBVA', mensual: 9200, anual: 41000 },
      { entidad: 'Banco Macro S.A.', producto: 'Paquete Valora Inicial', mensual: 8900, anual: 38000 },
      { entidad: 'Banco de la Provincia de Buenos Aires', producto: 'Paquete Provincia Ahorro', mensual: 5200, anual: 15000 },
      { entidad: 'Banco Credicoop', producto: 'Paquete Credicoop Básico', mensual: 6200, anual: 22000 },
      { entidad: 'Banco Supervielle S.A.', producto: 'Paquete Familia Supervielle', mensual: 8500, anual: 35000 },
      { entidad: 'Banco Patagonia S.A.', producto: 'Paquete Patagonia Activa', mensual: 8800, anual: 36000 }
    ];
  },

  getMockPrestamos() {
    return [
      { entidad: 'Banco de la Nación Argentina', tnaPromedio: 55.0, cftMaximo: 72.5, plazo: 'Hasta 72 meses' },
      { entidad: 'Banco de la Provincia de Buenos Aires', tnaPromedio: 58.0, cftMaximo: 75.2, plazo: 'Hasta 60 meses' },
      { entidad: 'Banco Credicoop', tnaPromedio: 60.0, cftMaximo: 78.5, plazo: 'Hasta 60 meses' },
      { entidad: 'BBVA Argentina', tnaPromedio: 64.0, cftMaximo: 86.4, plazo: 'Hasta 60 meses' },
      { entidad: 'Banco de Galicia y Buenos Aires', tnaPromedio: 65.0, cftMaximo: 88.0, plazo: 'Hasta 60 meses' },
      { entidad: 'Banco Santander Argentina S.A.', tnaPromedio: 66.0, cftMaximo: 89.5, plazo: 'Hasta 72 meses' },
      { entidad: 'Banco Supervielle S.A.', tnaPromedio: 67.5, cftMaximo: 91.0, plazo: 'Hasta 48 meses' },
      { entidad: 'Banco Macro S.A.', tnaPromedio: 68.0, cftMaximo: 92.1, plazo: 'Hasta 60 meses' }
    ];
  },

  updateHipotecariosKpis() {
    const banks = appState.comparador.hipotecarios || [];
    const res = appState.comparador.hipoResumen || {};
    const kpiKey = `${banks.length}|${res.totalLineasUva || appState.comparador.hipoTotalLineasUva || 0}|${appState.comparador.hipoDataSource}|${res.fechaUltimaDDJJ || appState.comparador.hipoFechaDDJJ || ''}`;
    const elMin = document.getElementById('hipoKpiMinTasa');
    if (this._lastHipoKpisKey === kpiKey && elMin && elMin.textContent !== '-') return;
    this._lastHipoKpisKey = kpiKey;

    const minBank = banks.length > 0 ? banks.reduce((m, b) => (!m || b.tnaClientes < m.tnaClientes ? b : m), null) : null;
    const plazoMax = res.plazoMaxSistema || banks.reduce((m, b) => Math.max(m, b.plazoMaxAnos || 0), 30);
    const ltvMax = res.ltvMaxSistema || banks.reduce((m, b) => Math.max(m, b.ltvMax || 0), 100);
    const bancos30 = res.bancosCon30AnosPreview || banks.filter(b => b.plazoMaxAnos >= 30).slice(0, 3).map(b => b.entidad);
    const totalEntidades = res.totalEntidades || banks.length;
    const totalLineas = res.totalLineasUva || appState.comparador.hipoTotalLineasUva || banks.length;
    const fechaDdjj = res.fechaUltimaDDJJ || appState.comparador.hipoFechaDDJJ;

    const elMinSub = document.getElementById('hipoKpiMinTasaSub');
    if (elMin) elMin.textContent = minBank ? `UVA + ${Number(minBank.tnaClientes).toFixed(2)}%` : '-';
    if (elMinSub) elMinSub.textContent = minBank ? `${minBank.entidad} (TEA ${Number(minBank.teaClientes || minBank.tnaClientes).toFixed(2)}%)` : '-';

    const elPlazo = document.getElementById('hipoKpiPlazoMax');
    const elPlazoSub = document.getElementById('hipoKpiPlazoMaxSub');
    if (elPlazo) elPlazo.textContent = `Hasta ${plazoMax} Años`;
    if (elPlazoSub) elPlazoSub.textContent = bancos30.length > 0 ? bancos30.slice(0, 3).join(', ') : 'Plazo máximo vigente';

    const elLtv = document.getElementById('hipoKpiLtvMax');
    const elLtvSub = document.getElementById('hipoKpiLtvMaxSub');
    if (elLtv) elLtv.textContent = `Hasta ${ltvMax}%`;
    if (elLtvSub) elLtvSub.textContent = res.bancoLtvMax ? `Máximo en ${res.bancoLtvMax}` : 'Sobre valor de tasación';

    const elEnt = document.getElementById('hipoKpiEntidades');
    const elEntSub = document.getElementById('hipoKpiEntidadesSub');
    if (elEnt) elEnt.textContent = `${totalEntidades} bancos`;
    if (elEntSub) {
      elEntSub.textContent = appState.comparador.hipoDataSource === 'bcra_transparencia_live'
        ? `${totalLineas} líneas UVA • DDJJ BCRA${fechaDdjj ? ' al ' + formatDate(fechaDdjj) : ''}`
        : 'Valores de referencia (respaldo)';
    }

    const badge = document.getElementById('hipoSourceBadge');
    if (badge) {
      if (appState.comparador.hipoDataSource === 'bcra_transparencia_live') {
        badge.textContent = `${totalEntidades} bancos y ${totalLineas} líneas UVA oficiales • Régimen de Transparencia BCRA${fechaDdjj ? ' (DDJJ al ' + formatDate(fechaDdjj) + ')' : ''}`;
      } else {
        badge.textContent = `${totalEntidades} bancos con líneas UVA comparadas (referencia de respaldo)`;
      }
    }
  },

  recalculateSimulator({ skipTable = false } = {}) {
    const valorPropiedadUsd = parseFloat(document.getElementById('hipoValorPropiedad')?.value) || 80000;
    const ltv = parseFloat(document.getElementById('hipoLtvSelect')?.value) || 75;
    const plazoAnos = parseInt(document.getElementById('hipoPlazoSelect')?.value, 10) || 20;
    const condicion = document.getElementById('hipoCondicionSelect')?.value || 'cliente';

    const mepPrice = (appState.dolares && appState.dolares.live && appState.dolares.live.mep > 0) ? appState.dolares.live.mep : 1645;
    const valorUva = (appState.comparador && appState.comparador.valorUva) || 2196.12;
    const banks = appState.comparador.hipotecarios || [];
    const hipoDigest = computeHipoDigest(banks);
    const simKey = `${valorPropiedadUsd}|${ltv}|${plazoAnos}|${condicion}|${mepPrice}|${valorUva}|${hipoDigest}`;
    if (skipTable && this._lastSimKey === simKey) {
      const elMontoPrestamo = document.getElementById('simMontoPrestamo');
      if (elMontoPrestamo && elMontoPrestamo.textContent !== '-') return;
    }
    this._lastSimKey = simKey;

    const valorPropiedadPesos = valorPropiedadUsd * mepPrice;
    const montoPrestamoPesos = valorPropiedadPesos * (ltv / 100);
    const montoPrestamoUvas = montoPrestamoPesos / valorUva;

    const anticipoPesos = valorPropiedadPesos * (1 - (ltv / 100));
    const anticipoUsd = valorPropiedadUsd * (1 - (ltv / 100));

    // Tasa mediana real de mercado según los bancos vigentes
    const activeRates = banks
      .map(b => Number(condicion === 'cliente' ? b.tnaClientes : b.tnaNoClientes))
      .filter(v => v > 0 && v < 30)
      .sort((a, b) => a - b);
    const tnaBenchmark = activeRates.length > 0
      ? activeRates[Math.floor(activeRates.length / 2)]
      : (condicion === 'cliente' ? 7.5 : 9.5);
    const totalMeses = plazoAnos * 12;

    // Cuota en UVAs (Amortización Francesa)
    const cuotaUvas = calcCuotaUvas(montoPrestamoUvas, tnaBenchmark, totalMeses);
    const cuotaPesos = cuotaUvas * valorUva;
    const ingresoRequeridoPesos = cuotaPesos / 0.25;

    // Actualizar DOM
    const elSubtextPesos = document.getElementById('hipoValorPesosSubtext');
    if (elSubtextPesos) elSubtextPesos.textContent = `Aprox. $${formatValue(valorPropiedadPesos)} (Dólar MEP $${formatValue(mepPrice)})`;

    const elMontoPrestamo = document.getElementById('simMontoPrestamo');
    if (elMontoPrestamo) elMontoPrestamo.textContent = `$${formatValue(montoPrestamoPesos)}`;

    const elMontoUvas = document.getElementById('simMontoUvas');
    if (elMontoUvas) elMontoUvas.textContent = `~${formatValue(Math.round(montoPrestamoUvas))} UVAs (USD ${formatValue(valorPropiedadUsd * (ltv / 100))})`;

    const elAnticipo = document.getElementById('simAnticipo');
    if (elAnticipo) elAnticipo.textContent = `$${formatValue(anticipoPesos)}`;

    const elAnticipoUsd = document.getElementById('simAnticipoUsd');
    if (elAnticipoUsd) elAnticipoUsd.textContent = `USD ${formatValue(anticipoUsd)} (${100 - ltv}%)`;

    const elCuota = document.getElementById('simCuotaInicial');
    if (elCuota) elCuota.textContent = `$${formatValue(Math.round(cuotaPesos))} / mes`;

    const elCuotaUvas = document.getElementById('simCuotaUvas');
    if (elCuotaUvas) elCuotaUvas.textContent = `~${formatValue(Math.round(cuotaUvas))} UVAs (TNA mediana ${tnaBenchmark.toFixed(2)}%)`;

    const elIngreso = document.getElementById('simIngresoRequerido');
    if (elIngreso) elIngreso.textContent = `$${formatValue(Math.round(ingresoRequeridoPesos))} / mes`;

    // Re-renderizar tabla para actualizar la columna "Cuota Sim. ($)" por cada banco
    if (!skipTable && this.activeTab === 'hipotecarios') {
      const filterText = document.getElementById('bankSearchInput')?.value.toLowerCase().trim() || '';
      this.renderHipotecarios(filterText);
    }
  },

  renderHipotecarios(filterText = '') {
    const tbody = document.getElementById('hipotecariosTableBody');
    if (!tbody) return;

    const destinoFilter = appState.comparador.hipoDestinoFilter || 'todos';
    const valorPropiedadUsd = parseFloat(document.getElementById('hipoValorPropiedad')?.value) || 80000;
    const ltv = parseFloat(document.getElementById('hipoLtvSelect')?.value) || 75;
    const plazoAnos = parseInt(document.getElementById('hipoPlazoSelect')?.value, 10) || 20;
    const condicion = document.getElementById('hipoCondicionSelect')?.value || 'cliente';
    const mepPrice = (appState.dolares && appState.dolares.live && appState.dolares.live.mep > 0) ? appState.dolares.live.mep : 1645;
    const valorUva = (appState.comparador && appState.comparador.valorUva) || 2196.12;
    const sortCfg = appState.comparador.sortState?.hipotecarios || { key: 'tnaClientes', dir: 'asc' };
    const banksAll = appState.comparador.hipotecarios || [];
    const hipoDigest = computeHipoDigest(banksAll);

    const list = banksAll.filter(item => {
      const name = (item.entidad || item.linea || '').toLowerCase();
      const matchText = name.includes(filterText);
      if (!matchText) return false;

      if (this.hipoFilter === '30' && item.plazoMaxAnos < 30) return false;
      if (this.hipoFilter === '80' && item.ltvMax < 80) return false;
      if (this.hipoFilter === 'tasa8' && Number(item.tnaClientes || 99) > 8) return false;

      if (destinoFilter !== 'todos') {
        const cats = Array.isArray(item.destinosCategorias) ? item.destinosCategorias : [];
        if (cats.length > 0 && !cats.includes(destinoFilter)) return false;
      }

      return true;
    });

    const renderKey = `${filterText}|${this.hipoFilter}|${destinoFilter}|${sortCfg.key}:${sortCfg.dir}|${valorPropiedadUsd}|${ltv}|${plazoAnos}|${condicion}|${mepPrice}|${valorUva}|${hipoDigest}`;
    if (this._lastHipoRenderKey === renderKey && tbody.innerHTML.trim() !== '') {
      this.renderHipotecariosChart(list);
      return;
    }
    this._lastHipoRenderKey = renderKey;

    this.renderHipotecariosChart(list.length > 0 ? list : banksAll);

    const valorPropiedadPesos = valorPropiedadUsd * mepPrice;
    const montoPrestamoPesos = valorPropiedadPesos * (ltv / 100);
    const montoPrestamoUvas = montoPrestamoPesos / valorUva;

    const computeBankCuotaPesos = (item) => {
      const tnaBanco = condicion === 'cliente' ? item.tnaClientes : item.tnaNoClientes;
      const mesesEfectivos = Math.min(plazoAnos, item.plazoMaxAnos) * 12;
      return calcCuotaUvas(montoPrestamoUvas, tnaBanco, mesesEfectivos) * valorUva;
    };

    const dir = sortCfg.dir === 'asc' ? 1 : -1;
    list.sort((a, b) => {
      if (sortCfg.key === 'entidad') {
        return String(a.entidad || '').localeCompare(String(b.entidad || ''), 'es') * dir;
      }
      if (sortCfg.key === 'tnaNoClientes') {
        return (parseFloat(a.tnaNoClientes || 0) - parseFloat(b.tnaNoClientes || 0)) * dir;
      }
      if (sortCfg.key === 'cftMaximo') {
        return (parseFloat(a.cftMaximo || 0) - parseFloat(b.cftMaximo || 0)) * dir;
      }
      if (sortCfg.key === 'plazoMaxAnos') {
        return (parseInt(a.plazoMaxAnos || 0, 10) - parseInt(b.plazoMaxAnos || 0, 10)) * dir;
      }
      if (sortCfg.key === 'ltvMax') {
        return (parseFloat(a.ltvMax || 0) - parseFloat(b.ltvMax || 0)) * dir;
      }
      if (sortCfg.key === 'relacionCuotaIngreso') {
        return (parseFloat(a.relacionCuotaIngreso || 0) - parseFloat(b.relacionCuotaIngreso || 0)) * dir;
      }
      if (sortCfg.key === 'cuotaSim') {
        return (computeBankCuotaPesos(a) - computeBankCuotaPesos(b)) * dir;
      }
      if (sortCfg.key === 'montoMaximo') {
        return String(a.montoMaximoTexto || '').localeCompare(String(b.montoMaximoTexto || ''), 'es') * dir;
      }
      return (parseFloat(a.tnaClientes || 0) - parseFloat(b.tnaClientes || 0)) * dir;
    });

    if (list.length === 0) {
      tbody.innerHTML = '<tr><td colspan="10" class="text-center py-4 text-muted">No se encontraron líneas hipotecarias que coincidan con la búsqueda o filtro.</td></tr>';
      return;
    }

    const rowsHtml = new Array(list.length);
    for (let i = 0; i < list.length; i++) {
      const item = list[i];
      const cuotaPesosBanco = computeBankCuotaPesos(item);
      const tnaCliTxt = escapeHtml(item.tnaClientesTexto || 'UVA + ' + Number(item.tnaClientes || 0).toFixed(2) + '%');
      const tnaNoCliTxt = escapeHtml(item.tnaNoClientesTexto || 'UVA + ' + Number(item.tnaNoClientes || 0).toFixed(2) + '%');
      const teaCliSub = item.teaClientes ? `<span class="hipo-tea-sub">TEA ${Number(item.teaClientes).toFixed(2)}%</span>` : '';
      const cftTxt = item.cftMaximo > 0 ? `${Number(item.cftMaximo).toFixed(2)}%` : '-';
      const ddjjBadge = item.fechaInformacion ? `<span class="hipo-ddjj-pill" title="Declaración Jurada BCRA">${escapeHtml(formatDate(item.fechaInformacion))}</span>` : '';
      const bankIdSafe = escapeHtml(item.id);
      const entidadSafe = escapeHtml(item.entidad);

      rowsHtml[i] = `<tr>
        <td>
          <div class="hipo-bank-name">${entidadSafe}${ddjjBadge}</div>
          <div class="hipo-bank-tag">
            <i class="fa-solid fa-tag" aria-hidden="true"></i> ${escapeHtml(item.destacado || item.linea)}
          </div>
        </td>
        <td class="text-right font-medium hipo-tna-clientes">${tnaCliTxt}${teaCliSub}</td>
        <td class="text-right font-medium hipo-tna-noclients">${tnaNoCliTxt}</td>
        <td class="text-right hipo-cft-cell">${escapeHtml(cftTxt)}</td>
        <td class="text-right font-medium">${escapeHtml(item.plazoMaxAnos)} años</td>
        <td class="text-right font-medium">${escapeHtml(item.ltvMax)}%</td>
        <td class="text-right text-muted hipo-monto-max">${escapeHtml(item.montoMaximoTexto)}</td>
        <td class="text-right font-medium">${escapeHtml(item.relacionCuotaIngreso)}%</td>
        <td class="text-right hipo-cuota-sim">$${formatValue(Math.round(cuotaPesosBanco))}</td>
        <td class="text-center">
          <button type="button" class="btn btn-sm btn-secondary btn-ver-requisitos" data-id="${bankIdSafe}" aria-label="Ver requisitos de ${entidadSafe}">
            <i class="fa-solid fa-list-check" aria-hidden="true"></i> Requisitos
          </button>
        </td>
      </tr>`;
    }
    tbody.innerHTML = rowsHtml.join('');
  },

  renderCajasAhorro(filterText = '') {
    const tbody = document.getElementById('cajasAhorroTableBody');
    const badge = document.getElementById('cajasAhorroCountBadge');
    if (!tbody) return;

    const list = (appState.comparador.cajasAhorro || []).filter(item => {
      const name = String(item.entidad || item.descripcionEntidad || '').toLowerCase();
      const code = String(item.codigoEntidad || '').toLowerCase();
      return name.includes(filterText) || code.includes(filterText);
    });

    const sortCfg = appState.comparador.sortState?.cajasAhorro || { key: 'entidad', dir: 'asc' };
    const dir = sortCfg.dir === 'asc' ? 1 : -1;
    list.sort((a, b) => {
      if (sortCfg.key === 'codigoEntidad') {
        const nA = Number(a.codigoEntidad);
        const nB = Number(b.codigoEntidad);
        if (Number.isFinite(nA) && Number.isFinite(nB)) {
          return (nA - nB) * dir;
        }
        return String(a.codigoEntidad || '').localeCompare(String(b.codigoEntidad || ''), 'es') * dir;
      }
      if (sortCfg.key === 'procesoSimplificado') {
        return ((a.procesoSimplificado ? 1 : 0) - (b.procesoSimplificado ? 1 : 0)) * dir;
      }
      if (sortCfg.key === 'fechaInformacion') {
        return String(a.fechaInformacion || '').localeCompare(String(b.fechaInformacion || '')) * dir;
      }
      return String(a.entidad || a.descripcionEntidad || '').localeCompare(String(b.entidad || b.descripcionEntidad || ''), 'es') * dir;
    });

    if (badge) {
      badge.textContent = `${list.length} entidad${list.length === 1 ? '' : 'es'} encontrada${list.length === 1 ? '' : 's'}`;
    }

    if (list.length === 0) {
      tbody.innerHTML = '<tr><td colspan="4" class="text-center py-4 text-muted">No se encontraron cajas de ahorro con el filtro aplicado.</td></tr>';
      this._lastRenderedSubTabKeys.cajasAhorro = this._getSubTabRenderKey('cajasAhorro', filterText);
      return;
    }

    tbody.innerHTML = list.map(item => {
      const hasSimp = Boolean(item.procesoSimplificado || String(item.procesoSimplificadoDebidaDiligencia || '').toUpperCase() === 'S');
      const simpBadge = hasSimp
        ? '<span class="text-success font-semibold">Sí (Alta digital)</span>'
        : '<span class="text-muted">Estándar</span>';
      const fecha = item.fechaInformacion ? formatDate(item.fechaInformacion) : '-';
      return `<tr>
        <td class="text-muted">${escapeHtml(item.codigoEntidad || '-')}</td>
        <td class="font-medium">${escapeHtml(item.entidad || item.descripcionEntidad || 'Entidad Bancaria')}</td>
        <td class="text-center">${simpBadge}</td>
        <td class="text-right text-muted">${escapeHtml(fecha)}</td>
      </tr>`;
    }).join('');
    this._lastRenderedSubTabKeys.cajasAhorro = this._getSubTabRenderKey('cajasAhorro', filterText);
  },

  renderTarjetas(filterText = '') {
    const tbody = document.getElementById('tarjetasTableBody');
    const badge = document.getElementById('tarjetasCountBadge');
    const moreWrap = document.getElementById('tarjetasMoreWrap');
    if (!tbody) return;

    const list = (appState.comparador.tarjetas || []).filter(item => {
      const hay = `${item.entidad || item.descripcionEntidad || ''} ${item.nombre || item.nombreTarjeta || ''} ${item.segmento || ''} ${item.territorio || ''}`.toLowerCase();
      return hay.includes(filterText);
    });

    const sortCfg = appState.comparador.sortState?.tarjetas || { key: 'comisionMantenimiento', dir: 'asc' };
    const dir = sortCfg.dir === 'asc' ? 1 : -1;
    const resolveTarjetasSortVal = (item, key) => {
      let raw = item?.[key];
      if (raw === undefined && key === 'comisionMantenimiento') raw = item?.comisionMaximaMantenimiento;
      if (raw === undefined && key === 'comisionRenovacion') raw = item?.comisionMaximaRenovacion;
      if (raw === undefined && key === 'teaFinanciacion') raw = item?.tasaEfectivaAnualFinanciacion;
      if (raw === undefined && key === 'ingresoMinimo') raw = item?.ingresoMinimoMensual;
      const num = parseNullableNum(raw);
      if (num === null || ((key === 'teaFinanciacion' || key === 'ingresoMinimo') && num <= 0)) {
        return dir === 1 ? Number.MAX_SAFE_INTEGER : -Number.MAX_SAFE_INTEGER;
      }
      return num;
    };
    list.sort((a, b) => {
      if (sortCfg.key === 'entidad') {
        return String(a.entidad || a.descripcionEntidad || '').localeCompare(String(b.entidad || b.descripcionEntidad || ''), 'es') * dir;
      }
      if (sortCfg.key === 'nombre') {
        return String(a.nombre || a.nombreTarjeta || '').localeCompare(String(b.nombre || b.nombreTarjeta || ''), 'es') * dir;
      }
      const numA = resolveTarjetasSortVal(a, sortCfg.key);
      const numB = resolveTarjetasSortVal(b, sortCfg.key);
      return (numA - numB) * dir;
    });

    const limit = Math.max(100, this._tarjetasDisplayLimit || 100);
    const visible = list.slice(0, limit);

    if (badge) {
      badge.textContent = `Mostrando ${visible.length} de ${list.length} tarjetas`;
    }
    if (moreWrap) {
      moreWrap.classList.toggle('hidden', list.length <= visible.length);
    }

    if (visible.length === 0) {
      tbody.innerHTML = '<tr><td colspan="6" class="text-center py-4 text-muted">No se encontraron tarjetas de crédito con el filtro aplicado.</td></tr>';
      this._lastRenderedSubTabKeys.tarjetas = this._getSubTabRenderKey('tarjetas', filterText);
      return;
    }

    tbody.innerHTML = visible.map(item => {
      const mant = parseNullableNum(item.comisionMantenimiento ?? item.comisionMaximaMantenimiento);
      const renov = parseNullableNum(item.comisionRenovacion ?? item.comisionMaximaRenovacion);
      const tea = parseNullableNum(item.teaFinanciacion ?? item.tasaEfectivaAnualFinanciacion);
      const ing = parseNullableNum(item.ingresoMinimo ?? item.ingresoMinimoMensual);
      const seg = item.segmento || item.territorio || '';
      const mantHtml = mant === null
        ? '<span class="text-muted">-</span>'
        : (mant > 0 ? '$' + formatValue(mant) : '<span class="text-success">Bonificado</span>');
      const renovHtml = renov === null
        ? '<span class="text-muted">-</span>'
        : (renov > 0 ? '$' + formatValue(renov) : 'Gratis / N/A');
      return `<tr>
        <td class="font-medium">${escapeHtml(item.entidad || item.descripcionEntidad || 'Entidad')}</td>
        <td>
          <div>${escapeHtml(item.nombre || item.nombreTarjeta || 'Tarjeta de Crédito')}</div>
          ${seg ? `<span class="text-muted cell-xs">${escapeHtml(seg)}</span>` : ''}
        </td>
        <td class="text-right font-medium">${mantHtml}</td>
        <td class="text-right">${renovHtml}</td>
        <td class="text-right text-warning font-medium">${tea !== null && tea > 0 ? tea.toFixed(2) + '%' : '-'}</td>
        <td class="text-right text-muted">${ing !== null && ing > 0 ? '$' + formatValue(ing) : 'A evaluar'}</td>
      </tr>`;
    }).join('');
    this._lastRenderedSubTabKeys.tarjetas = this._getSubTabRenderKey('tarjetas', filterText);
  },

  renderPrendarios(filterText = '') {
    const tbody = document.getElementById('prendariosTableBody');
    const badge = document.getElementById('prendariosCountBadge');
    const moreWrap = document.getElementById('prendariosMoreWrap');
    if (!tbody) return;

    const list = (appState.comparador.prendarios || []).filter(item => {
      const hay = `${item.entidad || item.descripcionEntidad || ''} ${item.nombre || item.nombreLinea || ''} ${item.destino || ''}`.toLowerCase();
      return hay.includes(filterText);
    });

    const sortCfg = appState.comparador.sortState?.prendarios || { key: 'tna', dir: 'asc' };
    const dir = sortCfg.dir === 'asc' ? 1 : -1;
    const resolvePrendariosSortVal = (item, key) => {
      const num = parseNullableNum(item?.[key]);
      if (num === null || num <= 0) {
        return dir === 1 ? Number.MAX_SAFE_INTEGER : -Number.MAX_SAFE_INTEGER;
      }
      return num;
    };
    list.sort((a, b) => {
      if (sortCfg.key === 'entidad') {
        return String(a.entidad || a.descripcionEntidad || '').localeCompare(String(b.entidad || b.descripcionEntidad || ''), 'es') * dir;
      }
      if (sortCfg.key === 'nombre') {
        return String(a.nombre || a.nombreLinea || '').localeCompare(String(b.nombre || b.nombreLinea || ''), 'es') * dir;
      }
      const numA = resolvePrendariosSortVal(a, sortCfg.key);
      const numB = resolvePrendariosSortVal(b, sortCfg.key);
      return (numA - numB) * dir;
    });

    const limit = Math.max(100, this._prendariosDisplayLimit || 100);
    const visible = list.slice(0, limit);

    if (badge) {
      badge.textContent = `Mostrando ${visible.length} de ${list.length} líneas prendarias`;
    }
    if (moreWrap) {
      moreWrap.classList.toggle('hidden', list.length <= visible.length);
    }

    if (visible.length === 0) {
      tbody.innerHTML = '<tr><td colspan="7" class="text-center py-4 text-muted">No se encontraron préstamos prendarios con el filtro aplicado.</td></tr>';
      this._lastRenderedSubTabKeys.prendarios = this._getSubTabRenderKey('prendarios', filterText);
      return;
    }

    tbody.innerHTML = visible.map(item => {
      const tna = Number(item.tna ?? 0);
      const cft = Number(item.cftMaximo ?? 0);
      const ltv = Number(item.ltvMax ?? 0);
      const plazo = Number(item.plazoMaxMeses ?? 0);
      const monto = Number(item.montoMax ?? 0);
      return `<tr>
        <td class="font-medium">${escapeHtml(item.entidad || item.descripcionEntidad || 'Entidad')}</td>
        <td>
          <div>${escapeHtml(item.nombre || item.nombreLinea || 'Préstamo Prendario')}</div>
          ${item.destino ? `<span class="text-muted cell-xs">${escapeHtml(item.destino)}${item.moneda ? ' • ' + escapeHtml(item.moneda) : ''}</span>` : ''}
        </td>
        <td class="text-right font-semibold text-warning">${tna > 0 ? tna.toFixed(2) + '%' : '-'}</td>
        <td class="text-right text-danger font-medium">${cft > 0 ? cft.toFixed(2) + '%' : '-'}</td>
        <td class="text-right">${ltv > 0 ? ltv + '%' : '-'}</td>
        <td class="text-right">${plazo > 0 ? plazo + ' meses' : '-'}</td>
        <td class="text-right text-muted">${monto > 0 ? '$' + formatValue(monto) : 'Según eval.'}</td>
      </tr>`;
    }).join('');
    this._lastRenderedSubTabKeys.prendarios = this._getSubTabRenderKey('prendarios', filterText);
  },

  showHipotecarioModal(bankId) {
    const bank = (appState.comparador.hipotecarios || []).find(b => b.id === bankId);
    if (!bank) return;

    const modal = document.getElementById('hipoRequisitosModal');
    const titleEl = document.getElementById('modalHipoBancoNombre');
    const lineEl = document.getElementById('modalHipoLineaNombre');
    const contentEl = document.getElementById('modalHipoDetallesContent');
    const closeBtn = document.getElementById('btnCloseHipoModal');

    if (!modal || !contentEl) return;

    if (titleEl) titleEl.textContent = bank.entidad;
    if (lineEl) {
      const ddjjTxt = bank.fechaInformacion ? ` • DDJJ BCRA al ${formatDate(bank.fechaInformacion)}` : '';
      lineEl.textContent = `${bank.linea} (${bank.tipo})${ddjjTxt}`;
    }

    const safeHref = sanitizeUrl(bank.sitioWeb);
    const ingresoMinTxt = bank.ingresoMinimoMensual > 0
      ? `$${formatValue(bank.ingresoMinimoMensual)} / mes`
      : 'Según evaluación de cuota/ingreso';
    const cancelTxt = bank.cargoCancelacionAnticipada !== undefined
      ? `${Number(bank.cargoCancelacionAnticipada).toFixed(2)}% máx. (exenta tras 25% del plazo o 180 días)`
      : 'Según normativa BCRA';

    let sublinesHtml = '';
    if (Array.isArray(bank.lineasDetalle) && bank.lineasDetalle.length > 0) {
      const rowsHtml = bank.lineasDetalle.map(l => `
        <tr>
          <td>${escapeHtml(l.destino)}</td>
          <td>${escapeHtml(l.beneficiario)}</td>
          <td class="text-right font-medium">${Number(l.tna).toFixed(2)}%</td>
          <td class="text-right">${Number(l.cft).toFixed(2)}%</td>
          <td class="text-right">${escapeHtml(l.plazoAnos)}a / ${escapeHtml(l.ltv)}%</td>
        </tr>
      `).join('');
      sublinesHtml = `
        <div class="hipo-modal-section">
          <div class="hipo-modal-section-blue"><i class="fa-solid fa-layer-group" aria-hidden="true"></i> Líneas UVA declaradas al BCRA (${bank.lineasDetalle.length})</div>
          <div style="overflow-x: auto;">
            <table class="hipo-sublines-table">
              <thead>
                <tr>
                  <th>Destino</th>
                  <th>Beneficiario</th>
                  <th class="text-right">TNA</th>
                  <th class="text-right">CFT</th>
                  <th class="text-right">Plazo / LTV</th>
                </tr>
              </thead>
              <tbody>${rowsHtml}</tbody>
            </table>
          </div>
        </div>
      `;
    }

    const masInfoHtml = bank.masInformacion
      ? `<div class="hipo-modal-section">
          <div class="hipo-modal-section-purple"><i class="fa-solid fa-circle-info" aria-hidden="true"></i> Aclaración Oficial (DDJJ BCRA)</div>
          <div style="font-size: 12px; line-height: 1.5;">${escapeHtml(bank.masInformacion)}</div>
        </div>`
      : '';

    contentEl.innerHTML = `
      <div class="hipo-modal-section">
        <div class="hipo-modal-section-gold"><i class="fa-solid fa-percent" aria-hidden="true"></i> Tasas y Condiciones Financieras</div>
        <div><strong>Clientes (Haberes):</strong> ${escapeHtml(bank.tnaClientesTexto || 'UVA + ' + Number(bank.tnaClientes || 0).toFixed(2) + '%')}${bank.teaClientes ? ` (TEA ${Number(bank.teaClientes).toFixed(2)}%)` : ''}</div>
        <div><strong>Mercado Abierto (No Clientes):</strong> ${escapeHtml(bank.tnaNoClientesTexto || 'UVA + ' + Number(bank.tnaNoClientes || 0).toFixed(2) + '%')}${bank.teaNoClientes ? ` (TEA ${Number(bank.teaNoClientes).toFixed(2)}%)` : ''}</div>
        <div><strong>Costo Financiero Total (CFT Máx.):</strong> ${bank.cftMaximo > 0 ? Number(bank.cftMaximo).toFixed(2) + '%' : 'Según evaluación'}</div>
        <div><strong>Plazo Máximo:</strong> Hasta ${escapeHtml(bank.plazoMaxAnos)} años (${escapeHtml(bank.plazoMaxMeses)} cuotas mensuales)</div>
        <div><strong>Financiación Máxima:</strong> Hasta el ${escapeHtml(bank.ltvMax)}% de tasación</div>
        <div><strong>Relación Cuota / Ingreso Neto:</strong> Máximo ${escapeHtml(bank.relacionCuotaIngreso)}%</div>
        <div><strong>Tope de Monto:</strong> ${escapeHtml(bank.montoMaximoTexto)}</div>
        <div><strong>Ingreso Mínimo Declarado:</strong> ${escapeHtml(ingresoMinTxt)}</div>
      </div>

      <div class="hipo-modal-section">
        <div class="hipo-modal-section-green"><i class="fa-solid fa-briefcase" aria-hidden="true"></i> Requisitos de Antigüedad Laboral</div>
        <div><strong>Relación de Dependencia:</strong> ${escapeHtml(bank.antiguedadDependencia)}</div>
        <div><strong>Independientes / Monotributo:</strong> ${escapeHtml(bank.antiguedadIndependiente)}</div>
      </div>

      <div class="hipo-modal-section">
        <div class="hipo-modal-section-blue"><i class="fa-solid fa-users" aria-hidden="true"></i> Codeudores y Límites de Edad</div>
        <div><strong>Suma de Ingresos:</strong> ${escapeHtml(bank.codeudores)}</div>
        <div><strong>Edad Límite:</strong> ${escapeHtml(bank.edadLimite)}</div>
      </div>

      <div class="hipo-modal-section">
        <div class="hipo-modal-section-purple"><i class="fa-solid fa-house" aria-hidden="true"></i> Destinos, Cancelación y Gastos</div>
        <div><strong>Destinos Permitidos:</strong> ${escapeHtml(bank.destinos)}</div>
        <div><strong>Cancelación Anticipada:</strong> ${escapeHtml(cancelTxt)}</div>
        <div><strong>Seguros y Gastos:</strong> ${escapeHtml(bank.segurosYGastos)}</div>
      </div>

      ${sublinesHtml}
      ${masInfoHtml}

      <div class="hipo-modal-actions">
        <a href="${escapeHtml(safeHref)}" target="_blank" rel="noopener noreferrer" class="btn btn-primary hipo-modal-link">
          <i class="fa-solid fa-arrow-up-right-from-square" aria-hidden="true"></i> Visitar Sitio Oficial del Banco
        </a>
      </div>
    `;

    modal.classList.remove('hidden');
    if (closeBtn && typeof closeBtn.focus === 'function') {
      closeBtn.focus();
    }
  },

  getMockHipotecarios() {
    return [
      {
        id: 'bna',
        entidad: 'Banco de la Nación Argentina (BNA)',
        linea: '+Hogares con BNA',
        tipo: 'Público Nacional',
        tnaClientes: 4.5,
        tnaClientesTexto: 'UVA + 4.50%',
        tnaNoClientes: 8.0,
        tnaNoClientesTexto: 'UVA + 8.00%',
        plazoMaxAnos: 30,
        plazoMaxMeses: 360,
        ltvMax: 75,
        montoMaximoTexto: 'Sin tope preestablecido (Aprox. hasta USD 250.000)',
        relacionCuotaIngreso: 25,
        destacado: 'Opción tope CVS (+1.5%) y hasta 30 años',
        antiguedadDependencia: '1 año de antigüedad continua (o 6 meses cobrando haberes en el BNA)',
        antiguedadIndependiente: '2 años en la misma actividad (Monotributo / Responsable Inscripto)',
        codeudores: 'Permite sumar hasta 2 codeudores familiares directos',
        edadLimite: 'Hasta 80 años al vencimiento de la última cuota',
        destinos: 'Vivienda única y familiar, cambio, refacción o ampliación',
        segurosYGastos: 'Seguro de vida bonificado para menores de 65 años',
        sitioWeb: 'https://www.bna.com.ar'
      },
      {
        id: 'hipotecario',
        entidad: 'Banco Hipotecario',
        linea: 'Crédito Hipotecario UVA Tradicional',
        tipo: 'Privado / Mixto',
        tnaClientes: 4.25,
        tnaClientesTexto: 'UVA + 4.25% (1er año, luego 8.50%)',
        tnaNoClientes: 8.5,
        tnaNoClientesTexto: 'UVA + 8.50%',
        plazoMaxAnos: 30,
        plazoMaxMeses: 360,
        ltvMax: 80,
        montoMaximoTexto: 'Hasta USD 250.000',
        relacionCuotaIngreso: 25,
        destacado: 'Tasa 4.25% primer año y hasta 80% LTV',
        antiguedadDependencia: '1 año en empleo registrado (6 meses con haberes)',
        antiguedadIndependiente: '2 años de actividad formal comprobable',
        codeudores: 'Permite sumar ingresos con cónyuge o padres',
        edadLimite: 'Hasta 75 años al momento de cancelación final',
        destinos: 'Primera y segunda vivienda, construcción o refacción',
        segurosYGastos: 'Seguro de incendio bonificado con paquete',
        sitioWeb: 'https://www.hipotecario.com.ar'
      },
      {
        id: 'ciudad',
        entidad: 'Banco Ciudad',
        linea: 'Hipotecario UVA Casa Propia',
        tipo: 'Público CABA',
        tnaClientes: 3.5,
        tnaClientesTexto: 'UVA + 3.50% (Zona Sur) / 5.50% (General)',
        tnaNoClientes: 7.5,
        tnaNoClientesTexto: 'UVA + 7.50%',
        plazoMaxAnos: 20,
        plazoMaxMeses: 240,
        ltvMax: 75,
        montoMaximoTexto: 'Hasta $250.000.000',
        relacionCuotaIngreso: 25,
        destacado: 'Tasa más baja del mercado: UVA + 3.50% (Zona Sur)',
        antiguedadDependencia: '1 año en relación de dependencia continua',
        antiguedadIndependiente: '1 a 2 años según categoría fiscal (sujeto a puntaje crediticio)',
        codeudores: 'Permite sumar ingresos familiares directos',
        edadLimite: 'Hasta 75 años a la finalización del crédito',
        destinos: 'Vivienda única familiar en CABA y GBA',
        segurosYGastos: 'Sin comisiones de otorgamiento para primera vivienda',
        sitioWeb: 'https://www.bancociudad.com.ar'
      }
    ];
  },

  renderHipotecariosChart(banks = []) {
    const canvas = document.getElementById('hipotecariosChart');
    const card = document.getElementById('hipotecariosChartCard');
    if (!canvas || typeof Chart === 'undefined') return;

    const top12 = [...(banks || [])]
      .filter((b) => Number(b?.tnaClientes) > 0)
      .sort((a, b) => Number(a.tnaClientes || 0) - Number(b.tnaClientes || 0))
      .slice(0, 12);

    if (top12.length === 0) {
      if (card) card.classList.add('hidden');
      if (appState.comparador.hipotecariosChart) {
        unregisterChart(appState.comparador.hipotecariosChart);
        appState.comparador.hipotecariosChart = null;
      }
      return;
    }

    if (card) card.classList.remove('hidden');
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const isDark = Boolean(document.body?.classList?.contains('dark-theme'));
    const textColor = isDark ? '#94a3b8' : '#64748b';
    const gridColor = isDark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(0, 0, 0, 0.06)';

    const shortenBank = (name) => {
      const s = String(name || 'Banco')
        .replace(/Banco de la Nación Argentina/i, 'BNA')
        .replace(/Banco de la Provincia de Buenos Aires/i, 'Provincia')
        .replace(/Banco de la Provincia de Córdoba/i, 'Bancor')
        .replace(/Banco de Galicia y Buenos Aires/i, 'Galicia')
        .replace(/Banco Santander Argentina/i, 'Santander')
        .replace(/Banco Credicoop Cooperativo Limitado/i, 'Credicoop')
        .replace(/\s+S\.A\.$/i, '')
        .replace(/^Banco\s+/i, '');
      return s.length > 18 ? `${s.slice(0, 16)}…` : s;
    };

    const labels = top12.map((b) => shortenBank(b.entidad));
    const fullNames = top12.map((b) => b.entidad);
    const tnaCli = top12.map((b) => Number(Number(b.tnaClientes || 0).toFixed(2)));
    const tnaNoCli = top12.map((b) => Number(Number(b.tnaNoClientes || 0).toFixed(2)));
    const cftMax = top12.map((b) => Number(Number(b.cftMaximo || 0).toFixed(2)));

    const datasets = [
      {
        label: 'TNA Clientes (%)',
        data: tnaCli,
        backgroundColor: isDark ? 'rgba(48, 209, 88, 0.75)' : 'rgba(22, 163, 74, 0.78)',
        borderColor: isDark ? '#30d158' : '#16a34a',
        borderWidth: 1,
        borderRadius: 4
      },
      {
        label: 'TNA No Clientes (%)',
        data: tnaNoCli,
        backgroundColor: isDark ? 'rgba(255, 159, 10, 0.72)' : 'rgba(217, 119, 6, 0.72)',
        borderColor: isDark ? '#ff9f0a' : '#d97706',
        borderWidth: 1,
        borderRadius: 4
      },
      {
        label: 'CFT Máx (%)',
        data: cftMax,
        backgroundColor: isDark ? 'rgba(10, 132, 255, 0.7)' : 'rgba(2, 132, 199, 0.72)',
        borderColor: isDark ? '#0a84ff' : '#0284c7',
        borderWidth: 1,
        borderRadius: 4
      }
    ];

    if (appState.comparador.hipotecariosChart) {
      appState.comparador.hipotecariosChart._pendingThemeDark = null;
      appState.comparador.hipotecariosChart.data.labels = labels;
      appState.comparador.hipotecariosChart.data.datasets = datasets;
      appState.comparador.hipotecariosChart._fullBankNames = fullNames;
      appState.comparador.hipotecariosChart.options.scales.x.ticks.color = textColor;
      appState.comparador.hipotecariosChart.options.scales.y.ticks.color = textColor;
      appState.comparador.hipotecariosChart.options.scales.y.grid.color = gridColor;
      if (appState.comparador.hipotecariosChart.options?.plugins?.legend?.labels) {
        appState.comparador.hipotecariosChart.options.plugins.legend.labels.color = textColor;
      }
      if (appState.comparador.hipotecariosChart.options?.plugins?.tooltip) {
        appState.comparador.hipotecariosChart.options.plugins.tooltip.backgroundColor = isDark ? '#0f172a' : '#ffffff';
        appState.comparador.hipotecariosChart.options.plugins.tooltip.titleColor = isDark ? '#f8fafc' : '#0f172a';
        appState.comparador.hipotecariosChart.options.plugins.tooltip.bodyColor = isDark ? '#94a3b8' : '#64748b';
        appState.comparador.hipotecariosChart.options.plugins.tooltip.borderColor = gridColor;
      }
      appState.comparador.hipotecariosChart.update('none');
      return;
    }

    const chart = new Chart(ctx, {
      type: 'bar',
      data: { labels, datasets },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: 'index', intersect: false },
        plugins: {
          legend: { display: true, labels: { color: textColor, font: { family: 'Inter', size: 11 } } },
          tooltip: {
            backgroundColor: isDark ? '#0f172a' : '#ffffff',
            titleColor: isDark ? '#f8fafc' : '#0f172a',
            bodyColor: isDark ? '#94a3b8' : '#64748b',
            borderColor: gridColor,
            borderWidth: 1,
            callbacks: {
              title: (items) => {
                const idx = items?.[0]?.dataIndex;
                return chart._fullBankNames?.[idx] || items?.[0]?.label || '';
              },
              label: (item) => ` ${item.dataset.label}: ${Number(item.raw).toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}%`
            }
          }
        },
        scales: {
          x: {
            grid: { display: false },
            ticks: { color: textColor, font: { size: 10.5 } }
          },
          y: {
            grid: { color: gridColor },
            ticks: {
              color: textColor,
              font: { size: 11 },
              callback: (v) => `${Number(v).toLocaleString('es-AR', { maximumFractionDigits: 1 })}%`
            }
          }
        }
      }
    });
    chart._fullBankNames = fullNames;
    appState.comparador.hipotecariosChart = chart;
    registerChart(chart);
  },

  renderCauciones(filterText = '') {
    const data = appState.comparador.cauciones || { ars: [], usd: [], resumen: null };
    const resumen = data.resumen || {};
    const moneda = appState.comparador.caucionesMoneda === 'USD' ? 'USD' : 'ARS';

    const elCortaArs = document.getElementById('caucionKpiTasaCortaArs');
    const elCortaArsSub = document.getElementById('caucionKpiTasaCortaArsSub');
    const elMejorArs = document.getElementById('caucionKpiMejorArs');
    const elMejorArsSub = document.getElementById('caucionKpiMejorArsSub');
    const elVolArs = document.getElementById('caucionKpiVolumenArs');
    const elVolArsSub = document.getElementById('caucionKpiVolumenArsSub');
    const elUsd = document.getElementById('caucionKpiTasaUsd');
    const elUsdSub = document.getElementById('caucionKpiTasaUsdSub');

    if (elCortaArs) {
      elCortaArs.textContent = Number(resumen.tasaCortaArs) > 0
        ? `${Number(resumen.tasaCortaArs).toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}% TNA`
        : '-';
    }
    if (elCortaArsSub) {
      elCortaArsSub.textContent = resumen.fechaOperacion
        ? `${resumen.plazosArs || 0} plazos • Op. ${formatDate(resumen.fechaOperacion)}`
        : 'Plazo más corto en pesos';
    }
    if (elMejorArs) {
      elMejorArs.textContent = Number(resumen.mejorTasaArs) > 0
        ? `${Number(resumen.mejorTasaArs).toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}% TNA`
        : '-';
    }
    if (elMejorArsSub) {
      elMejorArsSub.textContent = `Curva de ${resumen.plazosArs || (data.ars?.length || 0)} plazos ARS`;
    }
    if (elVolArs) {
      elVolArs.textContent = Number(resumen.volumenTotalArs) > 0
        ? `$ ${formatValueCompact(resumen.volumenTotalArs)}`
        : '-';
    }
    if (elVolArsSub) {
      elVolArsSub.textContent = 'Monto contado operado ARS';
    }
    if (elUsd) {
      const cortaU = Number(resumen.tasaCortaUsd || 0);
      const mejorU = Number(resumen.mejorTasaUsd || 0);
      elUsd.textContent = mejorU > 0
        ? `${cortaU.toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}% / ${mejorU.toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}%`
        : '-';
    }
    if (elUsdSub) {
      const volU = Number(resumen.volumenTotalUsd || 0);
      elUsdSub.textContent = volU > 0
        ? `${resumen.plazosUsd || 0} plazos • Vol. US$ ${formatValueCompact(volU)}`
        : 'Mercado en dólares';
    }

    const rawRows = moneda === 'USD' ? (data.usd || []) : (data.ars || []);
    const filtered = rawRows.filter((r) => {
      if (!filterText) return true;
      return `${r.plazo} días ${r.fechaVencimiento || ''}`.toLowerCase().includes(filterText);
    });

    // Gráfico siempre muestra la curva ordenada por plazo ascendente
    const curveRows = [...filtered].sort((a, b) => Number(a.plazo || 0) - Number(b.plazo || 0));
    this.renderCaucionesChart(curveRows, moneda);

    const tbody = document.getElementById('caucionesTableBody');
    const badge = document.getElementById('caucionesCountBadge');
    if (!tbody) return;

    const sortCfg = appState.comparador.sortState?.cauciones || { key: 'plazo', dir: 'asc' };
    const dir = sortCfg.dir === 'asc' ? 1 : -1;
    const sorted = [...filtered].sort((a, b) => {
      if (sortCfg.key === 'fechaVencimiento') {
        return String(a.fechaVencimiento || '').localeCompare(String(b.fechaVencimiento || '')) * dir;
      }
      return (Number(a[sortCfg.key] || 0) - Number(b[sortCfg.key] || 0)) * dir;
    });

    if (badge) {
      badge.textContent = `${sorted.length} plazo${sorted.length === 1 ? '' : 's'} en ${moneda}`;
    }

    if (sorted.length === 0) {
      tbody.innerHTML = `<tr><td colspan="6" class="text-center py-4 text-muted">No hay plazos de caución disponibles en ${escapeHtml(moneda)} en este momento.</td></tr>`;
      this._lastRenderedSubTabKeys.cauciones = this._getSubTabRenderKey('cauciones', filterText);
      return;
    }

    const ccyPrefix = moneda === 'USD' ? 'US$ ' : '$ ';
    tbody.innerHTML = sorted.map((r) => {
      const tasaAct = Number(r.tasaActual || 0);
      const tasaMin = Number(r.tasaMinDia || 0);
      const tasaMax = Number(r.tasaMaxDia || 0);
      const monto = Number(r.montoContado || 0);
      const vto = r.fechaVencimiento ? formatDate(r.fechaVencimiento) : '-';
      return `<tr>
        <td class="font-bold">${escapeHtml(r.plazo)} ${Number(r.plazo) === 1 ? 'día' : 'días'}</td>
        <td class="text-right font-bold text-success">${tasaAct.toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}%</td>
        <td class="text-right text-muted">${tasaMin > 0 ? tasaMin.toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + '%' : '-'}</td>
        <td class="text-right text-warning">${tasaMax > 0 ? tasaMax.toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + '%' : '-'}</td>
        <td class="text-right font-medium">${monto > 0 ? escapeHtml(ccyPrefix + formatValueCompact(monto)) : '-'}</td>
        <td class="text-right text-muted">${escapeHtml(vto)}</td>
      </tr>`;
    }).join('');
    this._lastRenderedSubTabKeys.cauciones = this._getSubTabRenderKey('cauciones', filterText);
  },

  renderCaucionesChart(rows = [], moneda = 'ARS') {
    const canvas = document.getElementById('caucionesChart');
    const card = document.getElementById('caucionesChartCard');
    if (!canvas || typeof Chart === 'undefined') return;

    if (!Array.isArray(rows) || rows.length === 0) {
      if (card) card.classList.add('hidden');
      if (appState.comparador.caucionesChart) {
        unregisterChart(appState.comparador.caucionesChart);
        appState.comparador.caucionesChart = null;
      }
      return;
    }

    if (card) card.classList.remove('hidden');
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const isDark = Boolean(document.body?.classList?.contains('dark-theme'));
    const textColor = isDark ? '#94a3b8' : '#64748b';
    const gridColor = isDark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(0, 0, 0, 0.06)';
    const mainColor = moneda === 'USD' ? (isDark ? '#00f0ff' : '#0284c7') : (isDark ? '#ffd60a' : '#d97706');

    const labels = rows.map((r) => `${r.plazo}d`);
    const actualVals = rows.map((r) => Number(r.tasaActual || 0));
    const minVals = rows.map((r) => Number(r.tasaMinDia || 0));
    const maxVals = rows.map((r) => Number(r.tasaMaxDia || 0));

    const datasets = [
      {
        label: `Tasa Actual ${moneda} (%)`,
        data: actualVals,
        borderColor: mainColor,
        backgroundColor: moneda === 'USD'
          ? (isDark ? 'rgba(0, 240, 255, 0.14)' : 'rgba(2, 132, 199, 0.14)')
          : (isDark ? 'rgba(255, 214, 10, 0.14)' : 'rgba(217, 119, 6, 0.14)'),
        fill: true,
        tension: 0.25,
        borderWidth: 2.5,
        pointRadius: rows.length > 40 ? 2 : 4,
        pointHoverRadius: 6
      },
      {
        label: 'Máx. Día (%)',
        data: maxVals,
        borderColor: isDark ? '#30d158' : '#16a34a',
        backgroundColor: 'transparent',
        borderDash: [4, 4],
        borderWidth: 1.5,
        pointRadius: 0,
        tension: 0.25
      },
      {
        label: 'Mín. Día (%)',
        data: minVals,
        borderColor: isDark ? '#f43f5e' : '#dc2626',
        backgroundColor: 'transparent',
        borderDash: [4, 4],
        borderWidth: 1.5,
        pointRadius: 0,
        tension: 0.25
      }
    ];

    if (appState.comparador.caucionesChart) {
      appState.comparador.caucionesChart._pendingThemeDark = null;
      appState.comparador.caucionesChart.data.labels = labels;
      appState.comparador.caucionesChart.data.datasets = datasets;
      appState.comparador.caucionesChart._rawRows = rows;
      appState.comparador.caucionesChart._moneda = moneda;
      appState.comparador.caucionesChart.options.scales.x.ticks.color = textColor;
      appState.comparador.caucionesChart.options.scales.y.ticks.color = textColor;
      appState.comparador.caucionesChart.options.scales.y.grid.color = gridColor;
      if (appState.comparador.caucionesChart.options?.plugins?.legend?.labels) {
        appState.comparador.caucionesChart.options.plugins.legend.labels.color = textColor;
      }
      if (appState.comparador.caucionesChart.options?.plugins?.tooltip) {
        appState.comparador.caucionesChart.options.plugins.tooltip.backgroundColor = isDark ? '#0f172a' : '#ffffff';
        appState.comparador.caucionesChart.options.plugins.tooltip.titleColor = isDark ? '#f8fafc' : '#0f172a';
        appState.comparador.caucionesChart.options.plugins.tooltip.bodyColor = isDark ? '#94a3b8' : '#64748b';
        appState.comparador.caucionesChart.options.plugins.tooltip.borderColor = gridColor;
      }
      appState.comparador.caucionesChart.update('none');
      return;
    }

    const chart = new Chart(ctx, {
      type: 'line',
      data: { labels, datasets },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: 'index', intersect: false },
        plugins: {
          legend: { display: true, labels: { color: textColor, font: { family: 'Inter', size: 11 } } },
          tooltip: {
            backgroundColor: isDark ? '#0f172a' : '#ffffff',
            titleColor: isDark ? '#f8fafc' : '#0f172a',
            bodyColor: isDark ? '#94a3b8' : '#64748b',
            borderColor: gridColor,
            borderWidth: 1,
            callbacks: {
              title: (items) => {
                const idx = items?.[0]?.dataIndex;
                const r = chart._rawRows?.[idx];
                if (!r) return items?.[0]?.label || '';
                const vtoTxt = r.fechaVencimiento ? ` • Vto. ${formatDate(r.fechaVencimiento)}` : '';
                return `Plazo ${r.plazo} ${Number(r.plazo) === 1 ? 'día' : 'días'}${vtoTxt}`;
              },
              label: (item) => ` ${item.dataset.label}: ${Number(item.raw).toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}%`,
              afterBody: (items) => {
                const idx = items?.[0]?.dataIndex;
                const r = chart._rawRows?.[idx];
                if (!r || !(Number(r.montoContado) > 0)) return '';
                const pref = chart._moneda === 'USD' ? 'US$ ' : '$ ';
                return `Volumen operado: ${pref}${formatValueCompact(r.montoContado)}`;
              }
            }
          }
        },
        scales: {
          x: {
            grid: { display: false },
            ticks: { color: textColor, font: { size: 11 } }
          },
          y: {
            grid: { color: gridColor },
            ticks: {
              color: textColor,
              font: { size: 11 },
              callback: (v) => `${Number(v).toLocaleString('es-AR', { minimumFractionDigits: 1, maximumFractionDigits: 2 })}%`
            }
          }
        }
      }
    });
    chart._rawRows = rows;
    chart._moneda = moneda;
    appState.comparador.caucionesChart = chart;
    registerChart(chart);
  },

  exportCaucionesCsv() {
    const moneda = appState.comparador.caucionesMoneda === 'USD' ? 'USD' : 'ARS';
    const data = appState.comparador.cauciones || { ars: [], usd: [] };
    const rows = moneda === 'USD' ? (data.usd || []) : (data.ars || []);
    if (!rows.length) {
      showToast(`No hay datos de cauciones en ${moneda} para exportar.`, 'warning');
      return;
    }
    const csv = [
      'Moneda;Plazo Dias;Tasa Actual %;Minimo Dia %;Maximo Dia %;Volumen Contado;Fecha Operacion;Fecha Vencimiento',
      ...rows.map((r) => `${moneda};${r.plazo};${r.tasaActual};${r.tasaMinDia};${r.tasaMaxDia};${r.montoContado};${r.fechaOperacion || ''};${r.fechaVencimiento || ''}`)
    ].join('\n');
    downloadBlob(csv, `cauciones_${moneda}.csv`, 'text/csv;charset=utf-8;');
    showToast(`CSV de cauciones (${moneda}) descargado.`, 'success');
  }
};
