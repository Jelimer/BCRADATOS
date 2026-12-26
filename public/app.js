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

// Importación de módulos y controladores
import { appState } from './js/modules/state.js';
import { initTheme, toggleTheme } from './js/modules/ui.js';
import { tabBcra } from './js/modules/tabBcra.js';
import { tabIndec } from './js/modules/tabIndec.js';
import { tabDolares } from './js/modules/tabDolares.js';
import { tabByma } from './js/modules/tabByma.js';
import { tabComparador } from './js/modules/tabComparador.js';
import { tabConsultas } from './js/modules/tabConsultas.js';

const VALID_TABS = new Set(['bcra', 'indec', 'dolares', 'byma', 'comparador', 'hipotecarios', 'consultas']);

/**
 * Enrutador SPA para alternar entre las 7 pestañas y vistas temáticas.
 * @param {string} tabId Identificador de tab ('bcra', 'indec', 'dolares', 'byma', 'comparador', 'hipotecarios', 'consultas')
 * @param {{ updateHash?: boolean }} [options]
 */
export function switchNavigationTab(tabId, { updateHash = true } = {}) {
  const safeTab = VALID_TABS.has(tabId) ? tabId : 'bcra';
  appState.activeTab = safeTab;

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
  if (safeTab !== 'dolares' && typeof tabDolares.stopAutoRefresh === 'function') {
    tabDolares.stopAutoRefresh();
  }
  if (safeTab !== 'byma' && typeof tabByma.stopAutoRefresh === 'function') {
    tabByma.stopAutoRefresh();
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
  } else if (safeTab === 'indec') {
    if (titleEl) titleEl.textContent = 'Inflación y Actividad Económica (INDEC)';
    tabIndec.init();
  } else if (safeTab === 'dolares') {
    if (titleEl) titleEl.textContent = 'Mercado Cambiario y Cotizaciones del Dólar';
    tabDolares.init();
  } else if (safeTab === 'byma') {
    if (titleEl) titleEl.textContent = 'Títulos y Bonos Soberanos (BYMA)';
    tabByma.init();
  } else if (safeTab === 'comparador') {
    if (titleEl) titleEl.textContent = 'Comparador de Productos Financieros (BCRA)';
    const targetSubTab = appState.comparador.activeTab === 'hipotecarios' ? 'plazosFijos' : null;
    tabComparador.init(targetSubTab);
  } else if (safeTab === 'hipotecarios') {
    if (titleEl) titleEl.textContent = 'Comparador y Simulador de Préstamos Hipotecarios UVA';
    tabComparador.init('hipotecarios');
  } else if (safeTab === 'consultas') {
    if (titleEl) titleEl.textContent = 'Consultas Financieras y Perfil de Deudores';
    tabConsultas.init();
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
      const resizeTimer = setTimeout(() => {
        try {
          window.dispatchEvent(new Event('resize'));
        } catch (_) {}
      }, 280);
      if (resizeTimer && typeof resizeTimer.unref === 'function') resizeTimer.unref();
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
          await tabDolares.refreshLiveQuotes({ forceRefresh: true, silent: false });
        } else if (active === 'byma') {
          await tabByma.refreshLive({ forceRefresh: true, silent: false });
        } else if (active === 'comparador' || active === 'hipotecarios') {
          if (typeof tabComparador.forceRefresh === 'function') {
            await tabComparador.forceRefresh();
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
          await tabIndec.fetchData?.();
        }
      } finally {
        btnRefreshActive.disabled = false;
        btnRefreshActive.classList.remove('is-refreshing');
      }
    });
  }

  // Reanudar y refrescar datos en vivo al volver a enfocar la pestaña del navegador
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      if (appState.activeTab === 'dolares' && tabDolares.initialized) {
        tabDolares.refreshLiveQuotes({ silent: true });
      } else if (appState.activeTab === 'byma' && tabByma.initialized) {
        tabByma.refreshLive({ silent: true });
      }
    }
  });

  // Navegación por pestañas principales (7 tabs)
  document.querySelectorAll('.nav-tab-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const tabId = btn.getAttribute('data-tab');
      if (tabId) {
        switchNavigationTab(tabId);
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
      switchNavigationTab(hashTab, { updateHash: false });
    }
  });
}

// Inicialización en DOMContentLoaded
document.addEventListener('DOMContentLoaded', () => {
  initTheme();
  setupGlobalEventListeners();
  const initialHash = window.location.hash ? window.location.hash.slice(1) : 'bcra';
  switchNavigationTab(VALID_TABS.has(initialHash) ? initialHash : 'bcra', { updateHash: false });
});
