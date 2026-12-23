/**
 * utils.js
 * Utilidades puras de formateo, validación, debounce y descargas.
 */

const ES_AR_DECIMAL_FMT = new Intl.NumberFormat('es-AR', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2
});

const ES_AR_INT_FMT = new Intl.NumberFormat('es-AR', {
  maximumFractionDigits: 0,
  minimumFractionDigits: 0
});

const ES_AR_COMPACT_FMT = new Intl.NumberFormat('es-AR', {
  minimumFractionDigits: 1,
  maximumFractionDigits: 1
});

/**
 * Formatea un número como moneda argentina (es-AR) con dos decimales.
 * @param {number|null} value 
 * @returns {string}
 */
export function formatValue(value) {
  if (value === null || value === undefined || isNaN(value)) return '-';
  return ES_AR_DECIMAL_FMT.format(value);
}

/**
 * Formatea un valor en pesos separando miles con punto y sin decimales.
 * @param {number|null} value 
 * @returns {string}
 */
export function formatMilesSinDecimales(value) {
  if (value === null || value === undefined || isNaN(value)) return '$0';
  const rounded = Math.round(Number(value));
  return '$' + ES_AR_INT_FMT.format(rounded);
}

/**
 * Formatea un número de forma compacta (K, M, M.M., B).
 * @param {number|null} value 
 * @returns {string}
 */
export function formatValueCompact(value) {
  if (value === null || value === undefined || isNaN(value)) return '-';
  const abs = Math.abs(value);
  const formatCompactNum = (num) => ES_AR_COMPACT_FMT
    ? ES_AR_COMPACT_FMT.format(num)
    : num.toLocaleString('es-AR', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  if (abs >= 1.0e+12) return formatCompactNum(value / 1.0e+12) + ' B';
  if (abs >= 1.0e+9) return formatCompactNum(value / 1.0e+9) + ' M.M.';
  if (abs >= 1.0e+6) return formatCompactNum(value / 1.0e+6) + ' M';
  if (abs >= 1.0e+3) return formatCompactNum(value / 1.0e+3) + ' K';
  return formatValue(value);
}

/**
 * Convierte una fecha ISO (YYYY-MM-DD) a formato latinoamericano (DD/MM/YYYY).
 * @param {string|null} dateString 
 * @returns {string}
 */
export function formatDate(dateString) {
  if (!dateString) return '-';
  const parts = String(dateString).split('T')[0].split('-');
  if (parts.length !== 3) return String(dateString);
  return `${parts[2]}/${parts[1]}/${parts[0]}`;
}

/**
 * Helper de retardo para optimización de eventos de input en buscadores.
 * @param {Function} func 
 * @param {number} [wait=150] 
 * @returns {Function}
 */
export function debounce(func, wait = 150) {
  let timeout;
  return function executedFunction(...args) {
    const later = () => {
      clearTimeout(timeout);
      func(...args);
    };
    clearTimeout(timeout);
    timeout = setTimeout(later, wait);
  };
}

/**
 * Validador estricto de CUIT/CUIL mediante el algoritmo ponderador Módulo 11 de AFIP.
 * @param {string} cuit 
 * @returns {boolean}
 */
export function isValidCuit(cuit) {
  const cleanCuit = String(cuit || '').replace(/\D/g, '');
  if (cleanCuit.length !== 11) return false;

  const factors = [5, 4, 3, 2, 7, 6, 5, 4, 3, 2];
  let sum = 0;
  for (let i = 0; i < 10; i++) {
    sum += parseInt(cleanCuit[i], 10) * factors[i];
  }

  const checkDigit = parseInt(cleanCuit[10], 10);
  let calculatedDigit = 11 - (sum % 11);
  if (calculatedDigit === 11) calculatedDigit = 0;
  if (calculatedDigit === 10) calculatedDigit = 9;

  return checkDigit === calculatedDigit;
}

/**
 * Genera y descarga un archivo en el navegador mediante Blob URL,
 * liberando la memoria con URL.revokeObjectURL.
 * @param {string|Blob} content 
 * @param {string} filename 
 * @param {string} [mimeType='text/plain;charset=utf-8;'] 
 */
export function downloadBlob(content, filename, mimeType = 'text/plain;charset=utf-8;') {
  const blob = content instanceof Blob ? content : new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.setAttribute('href', url);
  link.setAttribute('download', filename);
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * Escapa caracteres HTML peligrosos para prevenir inyección XSS en templates.
 * @param {*} value
 * @returns {string}
 */
export function escapeHtml(value) {
  if (value === null || value === undefined) return '';
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Valida y sanitiza una URL externa permitiendo solo esquemas http/https.
 * @param {string} url
 * @returns {string}
 */
export function sanitizeUrl(url) {
  if (!url || typeof url !== 'string') return '#';
  const trimmed = url.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    return trimmed;
  }
  return '#';
}

/**
 * Desplaza una fecha ISO (YYYY-MM-DD) una cantidad de días en UTC sin corrimiento por zona horaria.
 * @param {string} isoDate
 * @param {number} deltaDays
 * @returns {string}
 */
export function shiftIsoDateDays(isoDate, deltaDays) {
  if (!isoDate || typeof isoDate !== 'string') return '';
  const clean = isoDate.split('T')[0];
  const parts = clean.split('-').map(Number);
  if (parts.length !== 3 || parts.some(isNaN)) return clean;
  const d = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2] + Number(deltaDays || 0)));
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/**
 * Retorna la fecha local actual en formato ISO YYYY-MM-DD.
 * @returns {string}
 */
export function getTodayIsoLocal() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}
