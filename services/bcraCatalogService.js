/**
 * services/bcraCatalogService.js
 * Servicio de catálogo completo y metodología de BCRA Estadísticas Monetarias v4.0.
 * Pagina de forma acotada (?limit=5000, máx. 10 páginas, guarda ante 429),
 * corrige mojibake/encoding en categorías y proyecta campos limpios retrocompatibles.
 */

const httpClient = require('./httpClient');
const { cacheService } = require('./cacheService');

const BCRA_MONETARIAS_BASE = 'https://api.bcra.gob.ar/estadisticas/v4.0';
const DEFAULT_PAGE_LIMIT = 5000;
const MAX_PAGES = 10;

// Registro single-flight para deduplicar descargas paginadas concurrentes de BCRA v4.0
const catalogInFlight = new Map();

cacheService.onClear(() => {
  catalogInFlight.clear();
});

function clearCatalogInFlight() {
  catalogInFlight.clear();
}

const MOJIBAKE_MAP = [
  ['Ã¡', 'á'], ['Ã©', 'é'], ['Ã­', 'í'], ['Ã³', 'ó'], ['Ãº', 'ú'],
  ['Ã', 'Á'], ['Ã‰', 'É'], ['Ã', 'Í'], ['Ã“', 'Ó'], ['Ãš', 'Ú'],
  ['Ã±', 'ñ'], ['Ã‘', 'Ñ'], ['Ã¼', 'ü'], ['Ãœ', 'Ü']
];

/**
 * Normaliza texto corrigiendo secuencias mojibake UTF-8/Latin-1 y reemplazos conocidos del BCRA.
 * @param {any} value
 * @returns {string}
 */
function fixMojibake(value) {
  if (value === null || value === undefined) return '';
  let str = String(value);
  if (!str) return '';

  if (/[ÃÂ]/.test(str)) {
    for (const [bad, good] of MOJIBAKE_MAP) {
      if (str.includes(bad)) {
        str = str.split(bad).join(good);
      }
    }
  }

  // Reparar categorías conocidas si llegaran con carácter de reemplazo U+FFFD
  if (str.includes('\uFFFD')) {
    str = str
      .replace(/Dep\uFFFDsitos/gi, 'Depósitos')
      .replace(/Pr\uFFFDstamos/gi, 'Préstamos')
      .replace(/inter\uFFFDs/gi, 'interés')
      .replace(/pr\uFFFDstamos/gi, 'préstamos');
  }

  return str.trim();
}

/**
 * Normaliza una cadena para comparación insensible a mayúsculas y tildes.
 * @param {any} str
 * @returns {string}
 */
function normalizeTextKey(str) {
  return fixMojibake(str)
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim();
}

/**
 * Proyecta una variable monetaria v4.0 manteniendo compatibilidad completa.
 * @param {Object} raw
 * @param {Object} [options]
 * @param {boolean} [options.slim=false]
 * @returns {Object}
 */
function projectVariable(raw, { slim = false } = {}) {
  const v = raw && typeof raw === 'object' ? raw : {};
  const ultFecha = v.ultFechaInformada || v.fecha || '';
  const rawUltValor = v.ultValorInformado !== undefined ? v.ultValorInformado : v.valor;
  const ultValorNum = typeof rawUltValor === 'number'
    ? rawUltValor
    : (rawUltValor !== null && rawUltValor !== undefined && rawUltValor !== '' && Number.isFinite(Number(rawUltValor))
        ? Number(rawUltValor)
        : 0);

  const categoria = fixMojibake(v.categoria || '');
  const descripcion = fixMojibake(v.descripcion || '');

  if (slim) {
    return {
      idVariable: v.idVariable ?? v.id,
      descripcion,
      categoria,
      unidadExpresion: v.unidadExpresion || '',
      moneda: v.moneda || '',
      fecha: v.fecha || ultFecha,
      valor: v.valor !== undefined ? v.valor : ultValorNum
    };
  }

  return {
    idVariable: v.idVariable ?? v.id,
    descripcion,
    categoria,
    tipoSerie: v.tipoSerie || '',
    periodicidad: v.periodicidad || '',
    unidadExpresion: v.unidadExpresion || '',
    moneda: v.moneda || '',
    primerFechaInformada: v.primerFechaInformada || '',
    ultFechaInformada: ultFecha,
    ultValorInformado: rawUltValor !== undefined ? rawUltValor : ultValorNum,
    fecha: v.fecha || ultFecha,
    valor: v.valor !== undefined ? v.valor : ultValorNum
  };
}

/**
 * Obtiene un recurso paginado del BCRA v4.0 (monetarias o Metodologia) con límite acotado,
 * caché compartido en cacheService, deduplicación single-flight y guarda ante 429.
 * @param {string} endpointPath '/monetarias' | '/Metodologia'
 * @param {Object} [options]
 * @param {string} [options.baseUrl]
 * @param {number} [options.pageLimit=5000]
 * @param {number} [options.maxPages=10]
 * @param {boolean} [options.forceRefresh=false]
 * @param {boolean} [options.bypassCache=false]
 * @returns {Promise<Object>}
 */
async function fetchPaginatedBcraV4(endpointPath, options = {}) {
  const baseUrl = options.baseUrl || BCRA_MONETARIAS_BASE;
  const pageLimit = options.pageLimit || DEFAULT_PAGE_LIMIT;
  const maxPages = options.maxPages || MAX_PAGES;
  const bypass = Boolean(options.forceRefresh || options.bypassCache);
  const cacheKey = `bcra:v4:raw:${endpointPath}:${baseUrl}:${pageLimit}:${maxPages}`;

  if (!bypass) {
    const cached = cacheService.get(cacheKey);
    if (cached) {
      return cached;
    }
    if (catalogInFlight.has(cacheKey)) {
      return catalogInFlight.get(cacheKey);
    }
  }

  const capturedEpoch = cacheService.getEpoch();

  const flightPromise = (async () => {
    const allResults = [];
    let lastMetadata = null;
    let lastStatus = 200;
    let totalCount = null;

    let offset = 0;
    for (let page = 0; page < maxPages; page++) {
      const params = offset > 0 ? { limit: pageLimit, offset } : { limit: pageLimit };

      try {
        const response = await httpClient.get(`${baseUrl}${endpointPath}`, {
          params,
          timeout: httpClient.TIMEOUTS.HEAVY_SERIES
        });

        const payload = response?.data || {};
        lastStatus = payload.status || response?.status || 200;
        if (payload.metadata) {
          lastMetadata = payload.metadata;
        }

        const pageResults = Array.isArray(payload.results)
          ? payload.results
          : (Array.isArray(payload) ? payload : []);

        allResults.push(...pageResults);
        offset += pageResults.length;

        const reportedCount = payload.metadata?.resultset?.count;
        if (typeof reportedCount === 'number' && Number.isFinite(reportedCount)) {
          totalCount = reportedCount;
        }

        if (pageResults.length === 0) break;
        if (totalCount === null || allResults.length >= totalCount) break;

        // Pausa breve entre páginas para evitar disparar rate limiting (429) del BCRA
        await new Promise((r) => setTimeout(r, 120));
      } catch (error) {
        // Si ya obtuvimos la primera página y una página siguiente falla por 429, devolver lo acumulado de forma segura
        if (page > 0 && error?.response?.status === 429 && allResults.length > 0) {
          console.warn(`[BCRA Catalog] Rate limit 429 en página ${page + 1} de ${endpointPath}; retornando ${allResults.length} registros acumulados.`);
          break;
        }
        throw error;
      }
    }

    const result = {
      status: lastStatus,
      metadata: {
        ...(lastMetadata || {}),
        resultset: {
          count: totalCount !== null ? Math.max(totalCount, allResults.length) : allResults.length,
          offset: 0,
          limit: allResults.length
        }
      },
      results: allResults
    };

    if (capturedEpoch === cacheService.getEpoch()) {
      cacheService.set(cacheKey, result, cacheService.TTL.CATALOG);
    }

    return result;
  })();

  if (!bypass) {
    catalogInFlight.set(cacheKey, flightPromise);
  }

  try {
    return await flightPromise;
  } finally {
    if (!bypass && catalogInFlight.get(cacheKey) === flightPromise) {
      catalogInFlight.delete(cacheKey);
    }
  }
}

/**
 * Obtiene el catálogo completo de variables monetarias del BCRA v4.0 (4.037+ variables),
 * aplica proyección limpia y filtro opcional por categoría.
 * @param {Object} [options]
 * @param {string} [options.categoria]
 * @param {boolean} [options.slim=false]
 * @param {string} [options.baseUrl]
 * @returns {Promise<Object>}
 */
async function getFullMonetariasCatalog(options = {}) {
  const rawPayload = await fetchPaginatedBcraV4('/monetarias', options);
  const slim = Boolean(options.slim);
  let results = rawPayload.results.map((v) => projectVariable(v, { slim }));

  if (options.categoria) {
    const target = normalizeTextKey(options.categoria);
    if (target) {
      results = results.filter((v) => normalizeTextKey(v.categoria) === target);
    }
  }

  const categoriasSet = new Set();
  for (const v of results) {
    if (v.categoria) categoriasSet.add(v.categoria);
  }

  return {
    status: rawPayload.status || 200,
    metadata: {
      ...(rawPayload.metadata || {}),
      resultset: {
        ...(rawPayload.metadata?.resultset || {}),
        count: results.length,
        offset: 0,
        limit: results.length
      }
    },
    categorias: Array.from(categoriasSet),
    results
  };
}

/**
 * Obtiene el diccionario metodológico completo del BCRA v4.0 (?limit=5000 paginado).
 * @param {Object} [options]
 * @returns {Promise<Object>}
 */
async function getFullMetodologiaCatalog(options = {}) {
  const rawPayload = await fetchPaginatedBcraV4('/Metodologia', options);
  const results = rawPayload.results.map((item) => {
    if (!item || typeof item !== 'object') return item;
    return {
      ...item,
      detalle: fixMojibake(item.detalle || item.descripcion || '')
    };
  });

  return {
    status: rawPayload.status || 200,
    metadata: rawPayload.metadata,
    results
  };
}

module.exports = {
  BCRA_MONETARIAS_BASE,
  DEFAULT_PAGE_LIMIT,
  MAX_PAGES,
  fixMojibake,
  normalizeTextKey,
  projectVariable,
  fetchPaginatedBcraV4,
  getFullMonetariasCatalog,
  getFullMetodologiaCatalog,
  clearCatalogInFlight
};
