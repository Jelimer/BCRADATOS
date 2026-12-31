/**
 * Portal Financiero Argentino - Orquestador Raíz ESM
 * 
 * Arquitectura modular desacoplada por dominio.
 * Administra el enrutamiento SPA, ciclo de vida de los controladores,
 * navegación adaptativa y sincronización de temas.
 */

// ============================================================================
// EXPORTACIONES MANDATORIAS PARA RETROCOMPATIBILIDAD CON LA SUITE DE PRUEBAS
// ============================================================================
export { clientCache } from './js/modules/state.js';
export { debounce } from './js/modules/utils.js';

// Importación de módulos críticos y controlador inicial (BCRA)
import { appState } from './js/modules/state.js';
import { initTheme, toggleTheme, showToast } from './js/modules/ui.js';
import { syncPendingChartTheme } from './js/modules/charts.js';
import { tabBcra } from './js/modules/tabBcra.js';

const VALID_TABS = new Set(['bcra', 'indec', 'dolares', 'byma', 'comparador', 'hipotecarios', 'consultas']);

// Registro de controladores cargados (code-splitting bajo demanda de pestañas secundarias)
const loadedControllers = {
  bcra: tabBcra
};
const controllerLoadPromises = new Map();
let navSeq = 0;

/**
 * Carga bajo demanda el controlador de una pestaña secundaria usando literales estáticos ESM.
 * @param {string} tabId
 * @returns {Promise<Object>}
 */
function loadTabController(tabId) {
  const controllerKey = tabId === 'hipotecarios' ? 'comparador' : tabId;
  if (loadedControllers[controllerKey]) {
    return Promise.resolve(loadedControllers[controllerKey]);
  }
  if (controllerLoadPromises.has(controllerKey)) {
    return controllerLoadPromises.get(controllerKey);
  }

  let importPromise;
  switch (controllerKey) {
    case 'indec':
      importPromise = import('./js/modules/tabIndec.js').then((m) => m.tabIndec);
      break;
    case 'dolares':
      importPromise = import('./js/modules/tabDolares.js').then((m) => m.tabDolares);
      break;
    case 'byma':
      importPromise = import('./js/modules/tabByma.js').then((m) => m.tabByma);
      break;
    case 'comparador':
      importPromise = import('./js/modules/tabComparador.js').then((m) => m.tabComparador);
      break;
    case 'consultas':
      importPromise = import('./js/modules/tabConsultas.js').then((m) => m.tabConsultas);
      break;
    default:
      return Promise.resolve(tabBcra);
  }

  const wrapped = importPromise
    .then((ctrl) => {
      loadedControllers[controllerKey] = ctrl;
      return ctrl;
    })
    .finally(() => {
      controllerLoadPromises.delete(controllerKey);
    });

  controllerLoadPromises.set(controllerKey, wrapped);
  return wrapped;
}

/**
 * Enrutador SPA para alternar entre las 7 pestañas y vistas temáticas.
 * @param {string} tabId Identificador de tab ('bcra', 'indec', 'dolares', 'byma', 'comparador', 'hipotecarios', 'consultas')
 * @param {{ updateHash?: boolean }} [options]
 */
export async function switchNavigationTab(tabId, { updateHash = true } = {}) {
  const safeTab = VALID_TABS.has(tabId) ? tabId : 'bcra';
  appState.activeTab = safeTab;
  const reqSeq = ++navSeq;

  // Actualizar menú lateral
  document.querySelectorAll('.nav-tab-btn').forEach(btn => {
    const isActive = btn.getAttribute('data-tab') === safeTab;
    btn.classList.toggle('active', isActive);
    btn.setAttribute('aria-current', isActive ? 'page' : 'false');
  });

  // Mostrar / Ocultar subpanel del catálogo de variables en el sidebar
  const bcraSubpanel = document.getElementById('bcraSubpanel');
  if (bcraSubpanel) {
    bcraSubpanel.classList.toggle('hidden', safeTab !== 'bcra');
  }

  // Alternar paneles de vista (hipotecarios comparte #viewComparador)
  document.querySelectorAll('.view-panel').forEach(panel => {
    panel.classList.add('hidden');
    panel.classList.remove('active');
  });

  const viewId = safeTab === 'hipotecarios'
    ? 'viewComparador'
    : `view${safeTab.charAt(0).toUpperCase() + safeTab.slice(1)}`;
  const targetView = document.getElementById(viewId);
  if (targetView) {
    targetView.classList.remove('hidden');
    targetView.classList.add('active');
  }

  if (updateHash && typeof window !== 'undefined' && window.location && window.location.hash !== `#${safeTab}`) {
    try {
      window.history.replaceState(null, '', `#${safeTab}`);
    } catch (_) {
      window.location.hash = `#${safeTab}`;
    }
  }

  // Pausar auto-refrescos de pestañas en vivo inactivas para ahorrar red y CPU
  if (safeTab !== 'dolares' && typeof loadedControllers.dolares?.stopAutoRefresh === 'function') {
    loadedControllers.dolares.stopAutoRefresh();
  }
  if (safeTab !== 'byma' && typeof loadedControllers.byma?.stopAutoRefresh === 'function') {
    loadedControllers.byma.stopAutoRefresh();
  }

  // Actualizar título en Top-bar y activar controlador correspondiente
  const titleEl = document.getElementById('selectedVariableNameTitle');

  if (safeTab === 'bcra') {
    if (titleEl) {
      titleEl.textContent = appState.bcra.selectedVariable
        ? (appState.bcra.selectedVariable.descripcion || 'Estadísticas Monetarias')
        : 'Estadísticas Monetarias (BCRA)';
    }
    tabBcra.init();
    if (appState.bcra.chart && !document.getElementById('dashboardContent')?.classList?.contains('hidden')) {
      syncPendingChartTheme(appState.bcra.chart);
    }
    return;
  }

  const controllerKey = safeTab === 'hipotecarios' ? 'comparador' : safeTab;
  const preLoaderIdMap = {
    indec: 'loadingIndecOverlay',
    dolares: 'loadingDolaresOverlay',
    byma: 'loadingBymaOverlay',
    comparador: 'loadingComparadorOverlay'
  };
  const preLoaderEl = !loadedControllers[controllerKey] && preLoaderIdMap[controllerKey]
    ? document.getElementById(preLoaderIdMap[controllerKey])
    : null;
  if (preLoaderEl) {
    preLoaderEl.classList.remove('hidden');
  }

  const TITLE_MAP = {
    indec: 'Inflación y Actividad Económica (INDEC)',
    dolares: 'Mercado Cambiario y Cotizaciones del Dólar',
    byma: 'Títulos y Bonos Soberanos (BYMA)',
    comparador: 'Comparador de Productos Financieros (BCRA)',
    hipotecarios: 'Comparador y Simulador de Préstamos Hipotecarios UVA',
    consultas: 'Consultas Financieras y Perfil de Deudores'
  };

  try {
    const controller = await loadTabController(safeTab);
    if (appState.activeTab !== safeTab || reqSeq !== navSeq) {
      if (preLoaderEl) preLoaderEl.classList.add('hidden');
      return;
    }

    if (titleEl && TITLE_MAP[safeTab]) {
      titleEl.textContent = TITLE_MAP[safeTab];
    }

    const initArg = safeTab === 'comparador'
      ? (appState.comparador.activeTab === 'hipotecarios' ? 'plazosFijos' : null)
      : (safeTab === 'hipotecarios' ? 'hipotecarios' : undefined);

    const initResult = initArg !== undefined ? controller.init(initArg) : controller.init();
    await Promise.resolve(initResult);
  } catch (err) {
    if (preLoaderEl) preLoaderEl.classList.add('hidden');
    if (reqSeq === navSeq && appState.activeTab === safeTab) {
      console.error(`Error al cargar la sección "${safeTab}":`, err);
      showToast('No se pudo cargar la sección solicitada. Reintentá en unos segundos.', 'error');
    }
  }
}

/**
 * Configura los event listeners globales de navegación, sidebar y tema.
 */
function setupGlobalEventListeners() {
  const sidebar = document.getElementById('sidebar');
  const toggleSidebarBtn = document.getElementById('toggleSidebarBtn');
  const closeSidebarBtn = document.getElementById('closeSidebarBtn');
  const collapseSidebarBtn = document.getElementById('collapseSidebarBtn');
  const themeToggleBtn = document.getElementById('themeToggleBtn');
  let sidebarResizeTimer = null;

  const applyDesktopSidebarState = (collapsed, { persist = true } = {}) => {
    if (!sidebar) return;
    sidebar.classList.toggle('collapsed', collapsed);
    if (collapseSidebarBtn) {
      collapseSidebarBtn.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
      const label = collapsed ? 'Expandir menú lateral' : 'Contraer menú lateral';
      collapseSidebarBtn.setAttribute('aria-label', label);
      collapseSidebarBtn.setAttribute('title', label);
    }
    if (persist && typeof localStorage !== 'undefined') {
      try {
        localStorage.setItem('sidebar_collapsed', collapsed ? 'true' : 'false');
      } catch (_) {}
    }
    if (typeof window !== 'undefined' && typeof setTimeout === 'function') {
      if (sidebarResizeTimer) {
        clearTimeout(sidebarResizeTimer);
        sidebarResizeTimer = null;
      }
      sidebarResizeTimer = setTimeout(() => {
        sidebarResizeTimer = null;
        try {
          window.dispatchEvent(new Event('resize'));
        } catch (_) {}
      }, 280);
      if (sidebarResizeTimer && typeof sidebarResizeTimer.unref === 'function') sidebarResizeTimer.unref();
    }
  };

  if (sidebar && collapseSidebarBtn) {
    let savedCollapsed = false;
    try {
      savedCollapsed = typeof localStorage !== 'undefined' && localStorage.getItem('sidebar_collapsed') === 'true';
    } catch (_) {}
    if (savedCollapsed) {
      applyDesktopSidebarState(true, { persist: false });
    }
    collapseSidebarBtn.addEventListener('click', () => {
      const nextCollapsed = !sidebar.classList.contains('collapsed');
      applyDesktopSidebarState(nextCollapsed, { persist: true });
    });
  }

  const closeMobileSidebar = (restoreFocus = false) => {
    if (!sidebar) return;
    sidebar.classList.remove('active');
    if (toggleSidebarBtn) {
      toggleSidebarBtn.setAttribute('aria-expanded', 'false');
      if (restoreFocus) toggleSidebarBtn.focus();
    }
  };

  // Sidebar Móvil
  if (toggleSidebarBtn && sidebar) {
    toggleSidebarBtn.addEventListener('click', () => {
      sidebar.classList.add('active');
      toggleSidebarBtn.setAttribute('aria-expanded', 'true');
    });
  }

  if (closeSidebarBtn && sidebar && toggleSidebarBtn) {
    closeSidebarBtn.addEventListener('click', () => closeMobileSidebar(true));
  }

  // Cerrar sidebar móvil con Escape
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && sidebar && sidebar.classList.contains('active') && window.innerWidth <= 992) {
      closeMobileSidebar(true);
    }
  });

  // Alternancia de Tema (Oscuro / Claro)
  if (themeToggleBtn) {
    themeToggleBtn.addEventListener('click', toggleTheme);
  }

  // Botón global de refresco forzado (?nocache=true) de la vista activa
  const btnRefreshActive = document.getElementById('btnRefreshActiveView');
  if (btnRefreshActive) {
    btnRefreshActive.addEventListener('click', async () => {
      if (btnRefreshActive.disabled) return;
      btnRefreshActive.disabled = true;
      btnRefreshActive.classList.add('is-refreshing');
      try {
        const active = appState.activeTab;
        if (active === 'dolares') {
          const ctrl = await loadTabController('dolares');
          await ctrl.refreshLiveQuotes({ forceRefresh: true, silent: false });
        } else if (active === 'byma') {
          const ctrl = await loadTabController('byma');
          await ctrl.refreshLive({ forceRefresh: true, silent: false });
        } else if (active === 'comparador' || active === 'hipotecarios') {
          const ctrl = await loadTabController('comparador');
          if (typeof ctrl.forceRefresh === 'function') {
            await ctrl.forceRefresh();
          }
        } else if (active === 'bcra') {
          if (appState.bcra.selectedVariable) {
            await tabBcra.handleVariableSelect(appState.bcra.selectedVariable);
          } else {
            await Promise.all([
              tabBcra.fetchCatalog(),
              tabBcra.fetchOverview?.({ forceRefresh: true })
            ]);
          }
        } else if (active === 'indec') {
          const ctrl = await loadTabController('indec');
          await ctrl.fetchData?.();
        }
      } catch (err) {
        console.error('Error al actualizar la vista activa:', err);
        showToast('No se pudieron actualizar los datos. Reintentá en unos segundos.', 'error');
      } finally {
        btnRefreshActive.disabled = false;
        btnRefreshActive.classList.remove('is-refreshing');
      }
    });
  }

  // Reanudar y refrescar datos en vivo al volver a enfocar la pestaña del navegador
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      if (appState.activeTab === 'dolares' && loadedControllers.dolares?.initialized) {
        loadedControllers.dolares.refreshLiveQuotes({ silent: true });
      } else if (appState.activeTab === 'byma' && loadedControllers.byma?.initialized) {
        loadedControllers.byma.refreshLive({ silent: true });
      }
    }
  });

  // Limpiar temporizadores al abandonar o congelar la página
  window.addEventListener('pagehide', () => {
    if (sidebarResizeTimer) {
      clearTimeout(sidebarResizeTimer);
      sidebarResizeTimer = null;
    }
    if (typeof loadedControllers.dolares?.stopAutoRefresh === 'function') {
      loadedControllers.dolares.stopAutoRefresh();
    }
    if (typeof loadedControllers.byma?.stopAutoRefresh === 'function') {
      loadedControllers.byma.stopAutoRefresh();
    }
  });

  // Navegación por pestañas principales (7 tabs)
  document.querySelectorAll('.nav-tab-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const tabId = btn.getAttribute('data-tab');
      if (tabId) {
        switchNavigationTab(tabId).catch((err) => {
          console.error('Error en navegación de pestaña:', err);
        });
        if (window.innerWidth <= 992) {
          closeMobileSidebar(false);
        }
      }
    });
  });

  // Sincronizar cambios en el hash de la URL (navegación atrás/adelante)
  window.addEventListener('hashchange', () => {
    const hashTab = window.location.hash ? window.location.hash.slice(1) : 'bcra';
    if (VALID_TABS.has(hashTab) && hashTab !== appState.activeTab) {
      switchNavigationTab(hashTab, { updateHash: false }).catch((err) => {
        console.error('Error al sincronizar navegación por hash:', err);
      });
    }
  });
}

// Inicialización en DOMContentLoaded
document.addEventListener('DOMContentLoaded', () => {
  initTheme();
  setupGlobalEventListeners();
  const initialHash = window.location.hash ? window.location.hash.slice(1) : 'bcra';
  switchNavigationTab(VALID_TABS.has(initialHash) ? initialHash : 'bcra', { updateHash: false }).catch((err) => {
    console.error('Error en inicialización de pestaña:', err);
  });
});
