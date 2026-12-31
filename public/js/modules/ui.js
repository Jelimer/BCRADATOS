/**
 * ui.js
 * Interfaz de usuario: sistema de notificaciones toast, spinners/loaders
 * y gestión del tema visual (oscuro / claro).
 */

import { updateChartThemeAll, setupChartGlobalDefaults } from './charts.js';

let toastFadeTimer = null;
let toastHideTimer = null;
let themeSwitchRaf1 = null;
let themeSwitchRaf2 = null;

/**
 * Muestra una notificación emergente tipo toast accesible.
 * @param {string} message 
 * @param {'success'|'warning'|'info'|'danger'} [type='success'] 
 */
export function showToast(message, type = 'success') {
  const toast = document.getElementById('toast');
  const toastMessage = document.getElementById('toastMessage');
  const toastIcon = document.getElementById('toastIcon');

  if (!toast || !toastMessage || !toastIcon) return;

  clearTimeout(toastFadeTimer);
  clearTimeout(toastHideTimer);

  toastMessage.textContent = message;
  toastIcon.className = 'fa-solid toast-icon';

  if (type === 'success') {
    toastIcon.classList.add('fa-circle-check');
    toast.style.borderLeftColor = 'var(--success)';
    toastIcon.style.color = 'var(--success)';
  } else if (type === 'warning') {
    toastIcon.classList.add('fa-triangle-exclamation');
    toast.style.borderLeftColor = 'var(--warning)';
    toastIcon.style.color = 'var(--warning)';
  } else if (type === 'info') {
    toastIcon.classList.add('fa-circle-info');
    toast.style.borderLeftColor = 'var(--theme-bcra)';
    toastIcon.style.color = 'var(--theme-bcra)';
  } else {
    toastIcon.classList.add('fa-circle-exclamation');
    toast.style.borderLeftColor = 'var(--danger)';
    toastIcon.style.color = 'var(--danger)';
  }

  toast.classList.remove('hidden');
  toast.style.opacity = '1';

  toastFadeTimer = setTimeout(() => {
    toast.style.opacity = '0';
    toastHideTimer = setTimeout(() => {
      toast.classList.add('hidden');
    }, 200);
  }, 4000);
}

/**
 * Actualiza el indicador global de frescura / origen de datos en la barra superior.
 * @param {string} text
 * @param {boolean} [isFallback=false]
 */
export function updateFreshnessBadge(text, isFallback = false) {
  const badge = document.getElementById('dataFreshnessBadge');
  const label = document.getElementById('dataFreshnessText');
  if (!badge || !label) return;
  label.textContent = text;
  badge.classList.toggle('fallback', Boolean(isFallback));
  badge.classList.remove('hidden');
}

/**
 * Sincroniza atributos de accesibilidad del botón de alternancia de tema.
 * @param {boolean} isDark
 */
function syncThemeButtonA11y(isDark) {
  const btn = document.getElementById('themeToggleBtn');
  if (btn) {
    btn.setAttribute('aria-pressed', String(Boolean(isDark)));
    btn.setAttribute('title', isDark ? 'Cambiar a tema claro' : 'Cambiar a tema oscuro');
  }
}

/**
 * Muestra u oculta la pantalla de carga (overlay) de la vista activa de datos.
 * @param {boolean} show 
 * @param {string} [text='Cargando datos...'] 
 */
export function showDataLoader(show, text = 'Cargando datos...') {
  const overlay = document.getElementById('loadingDataOverlay');
  const overlayText = document.getElementById('loadingDataText');

  if (overlay) {
    if (show) {
      if (overlayText) overlayText.textContent = text;
      overlay.classList.remove('hidden');
    } else {
      overlay.classList.add('hidden');
    }
  }
}

/**
 * Inicializa el tema visual a partir de la preferencia guardada en localStorage o sistema.
 */
export function initTheme() {
  let savedTheme = null;
  try {
    savedTheme = typeof localStorage !== 'undefined' ? localStorage.getItem('theme') : null;
  } catch (_) {}
  const isDark = savedTheme !== 'light';
  if (isDark) {
    document.body.classList.add('dark-theme');
  } else {
    document.body.classList.remove('dark-theme');
  }
  syncThemeButtonA11y(isDark);
  setupChartGlobalDefaults();
}

/**
 * Alterna entre tema oscuro y claro, actualizando localStorage y los gráficos activos.
 * @returns {boolean} true si el tema resultante es oscuro
 */
export function toggleTheme() {
  const body = document.body;
  if (body?.classList) {
    if (typeof cancelAnimationFrame === 'function') {
      if (themeSwitchRaf1 !== null) cancelAnimationFrame(themeSwitchRaf1);
      if (themeSwitchRaf2 !== null) cancelAnimationFrame(themeSwitchRaf2);
      themeSwitchRaf1 = null;
      themeSwitchRaf2 = null;
    }
    body.classList.add('theme-switching');
  }

  let isDark = false;
  try {
    isDark = Boolean(document.body?.classList?.toggle('dark-theme'));
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem('theme', isDark ? 'dark' : 'light');
      }
    } catch (_) {}
    syncThemeButtonA11y(isDark);
    setupChartGlobalDefaults();
    updateChartThemeAll(isDark);
  } finally {
    if (body?.classList) {
      const clearSwitching = () => body.classList.remove('theme-switching');
      if (typeof requestAnimationFrame === 'function') {
        themeSwitchRaf1 = requestAnimationFrame(() => {
          themeSwitchRaf1 = null;
          themeSwitchRaf2 = requestAnimationFrame(() => {
            themeSwitchRaf2 = null;
            clearSwitching();
          });
        });
      } else {
        clearSwitching();
      }
    }
  }
  return isDark;
}
