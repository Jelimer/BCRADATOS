/**
 * api.js
 * Servicios de consumo HTTP para todos los endpoints proxy del servidor.
 * Incorpora timeout configurable, abort controller y normalización de errores.
 */

const inFlightGetRequests = new Map();

/**
 * Realiza un fetch con límite de tiempo (timeout) por AbortController
 * y deduplicación single-flight para peticiones GET concurrentes sin signal externo.
 * @param {string} resource 
 * @param {RequestInit & { timeout?: number }} [options={}] 
 * @returns {Promise<Response>}
 */
export async function fetchWithTimeout(resource, options = {}) {
  const { timeout = 10000, signal: externalSignal, ...fetchOptions } = options;
  const method = String(fetchOptions.method || 'GET').toUpperCase();
  const key = typeof resource === 'string' ? resource : String(resource?.url || resource);
  const canDeduplicate = method === 'GET' && !externalSignal && !fetchOptions.body && !fetchOptions.headers;

  if (canDeduplicate && inFlightGetRequests.has(key)) {
    const sharedRes = await inFlightGetRequests.get(key);
    return typeof sharedRes?.clone === 'function' ? sharedRes.clone() : sharedRes;
  }

  const execute = async () => {
    const controller = new AbortController();
    const timerId = setTimeout(() => controller.abort(), timeout);

    let onExternalAbort = null;
    if (externalSignal) {
      if (externalSignal.aborted) {
        clearTimeout(timerId);
        controller.abort();
      } else {
        onExternalAbort = () => controller.abort();
        externalSignal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }

    try {
      const response = await fetch(resource, {
        ...fetchOptions,
        signal: controller.signal
      });
      clearTimeout(timerId);
      return response;
    } catch (error) {
      clearTimeout(timerId);
      throw error;
    } finally {
      if (externalSignal && onExternalAbort) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    }
  };

  if (!canDeduplicate) {
    return execute();
  }

  const sharedPromise = execute().finally(() => {
    if (inFlightGetRequests.get(key) === sharedPromise) {
      inFlightGetRequests.delete(key);
    }
  });
  inFlightGetRequests.set(key, sharedPromise);

  const res = await sharedPromise;
  return typeof res?.clone === 'function' ? res.clone() : res;
}

/**
 * Helper interno para parsear respuesta JSON o arrojar error descriptivo.
 * @private
 */
async function parseJsonResponse(res, errorMessage = 'Error en respuesta de API') {
  if (!res.ok) {
    let errorDetail = `${res.status} ${res.statusText}`;
    try {
      const errJson = await res.json();
      if (errJson && (errJson.message || errJson.details || errJson.error)) {
        errorDetail = errJson.message || errJson.details || errJson.error;
      }
    } catch (_) {}
    throw new Error(`${errorMessage}: ${errorDetail}`);
  }
  return await res.json();
}

/**
 * Anexa ?nocache=true (o &nocache=true) cuando se solicita refresco forzado.
 * @param {string} url
 * @param {boolean} [forceRefresh=false]
 * @returns {string}
 */
function withNoCache(url, forceRefresh = false) {
  if (!forceRefresh) return url;
  return url.includes('?') ? `${url}&nocache=true` : `${url}?nocache=true`;
}

// ==========================================
// 1. ENDPOINTS BCRA MONETARIAS Y METODOLOGÍA
// ==========================================

export async function fetchBcraCatalog() {
  const res = await fetchWithTimeout('/api/monetarias', { timeout: 25000 });
  const data = await parseJsonResponse(res, 'Error al obtener catálogo del BCRA');
  return Array.isArray(data) ? data : (data.results || data.data || []);
}

export async function fetchBcraResumen({ forceRefresh = false } = {}) {
  const res = await fetchWithTimeout(withNoCache('/api/monetarias/resumen', forceRefresh), { timeout: 25000 });
  const data = await parseJsonResponse(res, 'Error al obtener resumen monetario del BCRA');
  return Array.isArray(data?.results) ? data.results : [];
}

export async function fetchBcraMethodology() {
  const res = await fetchWithTimeout('/api/metodologia', { timeout: 22000 });
  const data = await parseJsonResponse(res, 'Error al obtener metodología técnica del BCRA');
  return Array.isArray(data) ? data : (data.results || data.data || []);
}

export async function fetchMethodologyById(idVariable, { signal } = {}) {
  const safeId = encodeURIComponent(String(idVariable || '').trim());
  const res = await fetchWithTimeout(`/api/metodologia/${safeId}`, { timeout: 15000, signal });
  if (res.status === 404) {
    return null;
  }
  const data = await parseJsonResponse(res, `Error al obtener metodología de variable ${idVariable}`);
  if (!data || data.found === false) return null;
  const list = Array.isArray(data) ? data : (data.results || data.data || []);
  return Array.isArray(list) ? (list[0] || null) : list;
}

export async function fetchBcraHistorical(idVariable, { signal } = {}) {
  const res = await fetchWithTimeout(`/api/monetarias/${idVariable}`, { timeout: 32000, signal });
  const result = await parseJsonResponse(res, 'Error al obtener datos históricos del BCRA');
  
  let rawData = [];
  if (Array.isArray(result?.results)) {
    rawData = result.results[0]?.detalle || result.results;
  } else {
    rawData = Array.isArray(result) ? result : (result?.data || []);
  }

  const parsed = [];
  for (let i = 0; i < rawData.length; i++) {
    const item = rawData[i];
    const val = typeof item.valor === 'number' ? item.valor : parseFloat(item.valor);
    if (item.fecha && !isNaN(val)) {
      parsed.push({ date: item.fecha, value: val });
    }
  }
  return parsed.sort((a, b) => (a.date < b.date ? -1 : (a.date > b.date ? 1 : 0)));
}

// ==========================================
// 2. ENDPOINTS INDEC
// ==========================================

export async function fetchIndecSeries(ids, limit = 1000) {
  const url = `/api/indec/series?ids=${encodeURIComponent(ids)}&limit=${limit}`;
  const res = await fetchWithTimeout(url, { timeout: 18000 });
  return await parseJsonResponse(res, 'Error al consultar series del INDEC');
}

// ==========================================
// 3. ENDPOINTS MERCADO CAMBIARIO Y COTIZACIONES
// ==========================================

export async function fetchCotizacionesLive({ forceRefresh = false } = {}) {
  const res = await fetchWithTimeout(withNoCache('/api/mercado/cotizaciones-live', forceRefresh), { timeout: 12000 });
  return await parseJsonResponse(res, 'Error al obtener cotizaciones consolidadas en vivo');
}

export async function fetchMercadoLive(tipo, { forceRefresh = false } = {}) {
  const res = await fetchWithTimeout(withNoCache(`/api/mercado/live/${tipo}`, forceRefresh), { timeout: 12000 });
  return await parseJsonResponse(res, `Error al obtener cotización en vivo de ${tipo}`);
}

export async function fetchDolarBlueLive({ forceRefresh = false } = {}) {
  const res = await fetchWithTimeout(withNoCache('/api/mercado-dolarapi/dolares/blue', forceRefresh), { timeout: 12000 });
  return await parseJsonResponse(res, 'Error al consultar cotización de Dólar Blue');
}

export async function fetchDivisasCambiarias({ forceRefresh = false } = {}) {
  const res = await fetchWithTimeout(withNoCache('/api/bcra-cambiarias/Cotizaciones', forceRefresh), { timeout: 15000 });
  return await parseJsonResponse(res, 'Error al consultar cotizaciones cambiarias del BCRA');
}

export async function fetchBcraDivisas({ forceRefresh = false } = {}) {
  const res = await fetchWithTimeout(withNoCache('/api/bcra-cambiarias/Maestros/Divisas', forceRefresh), { timeout: 15000 });
  const data = await parseJsonResponse(res, 'Error al consultar maestro de divisas del BCRA');
  return Array.isArray(data) ? data : (data.results || data.data || []);
}

export async function fetchBcraDivisaHistorico(codMoneda, limit = 30) {
  const safeMoneda = encodeURIComponent(String(codMoneda || '').trim().toUpperCase());
  const safeLimit = Math.max(10, Math.min(1000, Number(limit) || 30));
  const res = await fetchWithTimeout(`/api/bcra-cambiarias/Cotizaciones/${safeMoneda}?limit=${safeLimit}`, { timeout: 15000 });
  return await parseJsonResponse(res, `Error al consultar histórico cambiario de ${codMoneda}`);
}

export async function fetchDolarBlueHistorical() {
  const res = await fetchWithTimeout('/api/argentinadatos/cotizaciones/dolares/blue', { timeout: 18000 });
  return await parseJsonResponse(res, 'Error al consultar histórico de Dólar Blue');
}

export async function fetchDolarMepHistorical() {
  const res = await fetchWithTimeout('/api/argentinadatos/cotizaciones/dolares/bolsa', { timeout: 18000 });
  return await parseJsonResponse(res, 'Error al consultar histórico de Dólar MEP');
}

export async function fetchDolarOficialHistorical() {
  const res = await fetchWithTimeout('/api/argentinadatos/cotizaciones/dolares/oficial', { timeout: 18000 });
  return await parseJsonResponse(res, 'Error al consultar histórico de Dólar Oficial');
}

// ==========================================
// 4. ENDPOINTS BYMA
// ==========================================

export async function fetchBymaPanel({ forceRefresh = false } = {}) {
  const res = await fetchWithTimeout(withNoCache('/api/byma/panel/public-bonds', forceRefresh), { timeout: 13000 });
  return await parseJsonResponse(res, 'Error al consultar panel de bonos en BYMA');
}

export async function fetchBymaBondInfo(symbol, { signal } = {}) {
  const res = await fetchWithTimeout(`/api/byma/bond-info/${encodeURIComponent(symbol)}`, { timeout: 13000, signal });
  return await parseJsonResponse(res, `Error al consultar ficha del bono ${symbol}`);
}

export async function fetchBymaHistorical(symbol, from, to, { signal } = {}) {
  let url = `/api/byma/historico/${encodeURIComponent(symbol)}?resolution=D`;
  if (from) url += `&from=${from}`;
  if (to) url += `&to=${to}`;
  const res = await fetchWithTimeout(url, { timeout: 15000, signal });
  return await parseJsonResponse(res, `Error al consultar histórico de ${symbol}`);
}

export async function fetchBymaIndicadores({ forceRefresh = false } = {}) {
  const res = await fetchWithTimeout(withNoCache('/api/byma/indicadores', forceRefresh), { timeout: 12000 });
  return await parseJsonResponse(res, 'Error al consultar indicadores de bonos');
}

export async function fetchRiesgoPaisHistorico({ limit = 365, forceRefresh = false } = {}) {
  const safeLimit = limit === 'all' ? 'all' : Math.max(1, Math.min(10000, Number(limit) || 365));
  const url = withNoCache(`/api/finanzas/riesgo-pais/historico?limit=${encodeURIComponent(String(safeLimit))}`, forceRefresh);
  const res = await fetchWithTimeout(url, { timeout: 18000 });
  return await parseJsonResponse(res, 'Error al consultar histórico de Riesgo País');
}

// ==========================================
// 5. ENDPOINTS COMPARADOR (RÉGIMEN DE TRANSPARENCIA BCRA)
// ==========================================

export async function fetchPlazosFijos({ forceRefresh = false } = {}) {
  const res = await fetchWithTimeout(withNoCache('/api/bcra-transparencia/PlazosFijos', forceRefresh), { timeout: 22000 });
  return await parseJsonResponse(res, 'Error al consultar plazos fijos en BCRA');
}

export async function fetchPlazosFijosPanel({ forceRefresh = false } = {}) {
  const res = await fetchWithTimeout(withNoCache('/api/finanzas/plazos-fijos/panel', forceRefresh), { timeout: 15000 });
  return await parseJsonResponse(res, 'Error al consultar panel consolidado de plazos fijos');
}

export async function fetchPlazosFijosHistorico({ forceRefresh = false } = {}) {
  const res = await fetchWithTimeout(withNoCache('/api/finanzas/plazos-fijos/historico', forceRefresh), { timeout: 18000 });
  return await parseJsonResponse(res, 'Error al consultar histórico de tasas de plazos fijos');
}

export async function fetchComisiones({ forceRefresh = false } = {}) {
  const res = await fetchWithTimeout(withNoCache('/api/bcra-transparencia/PaquetesProductos', forceRefresh), { timeout: 22000 });
  return await parseJsonResponse(res, 'Error al consultar comisiones en BCRA');
}

export async function fetchPrestamos({ forceRefresh = false } = {}) {
  const res = await fetchWithTimeout(withNoCache('/api/bcra-transparencia/Prestamos/Personales', forceRefresh), { timeout: 22000 });
  return await parseJsonResponse(res, 'Error al consultar préstamos en BCRA');
}

export async function fetchHipotecarios({ forceRefresh = false } = {}) {
  const res = await fetchWithTimeout(withNoCache('/api/transparencia/hipotecarios', forceRefresh), { timeout: 13000 });
  return await parseJsonResponse(res, 'Error al consultar préstamos hipotecarios UVA');
}

export async function fetchTarjetasCredito({ forceRefresh = false } = {}) {
  const res = await fetchWithTimeout(withNoCache('/api/transparencia/tarjetas', forceRefresh), { timeout: 22000 });
  return await parseJsonResponse(res, 'Error al consultar tarjetas de crédito en BCRA');
}

export async function fetchPrestamosPrendarios({ forceRefresh = false } = {}) {
  const res = await fetchWithTimeout(withNoCache('/api/transparencia/prendarios', forceRefresh), { timeout: 22000 });
  return await parseJsonResponse(res, 'Error al consultar préstamos prendarios en BCRA');
}

export async function fetchCajasAhorro({ forceRefresh = false } = {}) {
  const res = await fetchWithTimeout(withNoCache('/api/transparencia/cajas-ahorro', forceRefresh), { timeout: 22000 });
  return await parseJsonResponse(res, 'Error al consultar cajas de ahorro en BCRA');
}

// ==========================================
// 6. ENDPOINTS CONSULTAS FINANCIERAS (DEUDORES / CHEQUES)
// ==========================================

export async function fetchDeudas(cuit) {
  const cleanCuit = String(cuit || '').replace(/\D/g, '');
  const res = await fetchWithTimeout(`/api/bcra-deudores/Deudas/${cleanCuit}`, { timeout: 25000 });
  return await parseJsonResponse(res, `Error al consultar central de deudores para CUIT ${cleanCuit}`);
}

export async function fetchDeudasHistoricas(cuit) {
  const cleanCuit = String(cuit || '').replace(/\D/g, '');
  const res = await fetchWithTimeout(`/api/bcra-deudores/Deudas/Historicas/${cleanCuit}`, { timeout: 25000 });
  return await parseJsonResponse(res, `Error al consultar historial crediticio de 24 meses para CUIT ${cleanCuit}`);
}

export async function fetchChequeDenunciado(banco, numero) {
  const res = await fetchWithTimeout(`/api/bcra-cheques/denunciados/${encodeURIComponent(banco)}/${encodeURIComponent(numero)}`, { timeout: 22000 });
  return await parseJsonResponse(res, `Error al consultar cheque ${numero}`);
}

// ==========================================
// 7. ENDPOINTS CRIPTOYA Y RENDIMIENTOS FINTECH
// ==========================================

export async function fetchCriptoYaDolar({ forceRefresh = false } = {}) {
  const res = await fetchWithTimeout(withNoCache('/api/criptoya/dolar', forceRefresh), { timeout: 12000 });
  return await parseJsonResponse(res, 'Error al obtener cotizaciones de dólar en CriptoYa');
}

export async function fetchUsdtArsFallback() {
  const res = await fetchWithTimeout('/api/criptoya/cripto/usdt/ars', { timeout: 12000 });
  return await parseJsonResponse(res, 'Error al obtener cotización de respaldo USDT/ARS');
}

export async function fetchFinanzasRendimientos(moneda = 'ARS', { forceRefresh = false } = {}) {
  const baseUrl = moneda ? `/api/finanzas/rendimientos?moneda=${encodeURIComponent(moneda)}` : '/api/finanzas/rendimientos';
  const res = await fetchWithTimeout(withNoCache(baseUrl, forceRefresh), { timeout: 15000 });
  return await parseJsonResponse(res, 'Error al obtener rendimientos fintech');
}

export async function fetchCauciones({ forceRefresh = false } = {}) {
  const res = await fetchWithTimeout(withNoCache('/api/finanzas/cauciones', forceRefresh), { timeout: 12000 });
  return await parseJsonResponse(res, 'Error al obtener curva de cauciones bursátiles');
}
