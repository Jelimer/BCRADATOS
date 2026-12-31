/**
 * server.js
 * Servidor Proxy Financiero y Orquestador de APIs para bcra-monetarias
 */

const express = require('express');
const cors = require('cors');
const compression = require('compression');
const path = require('path');
const fs = require('fs');

const httpClient = require('./services/httpClient');
const { cacheService } = require('./services/cacheService');
const { cacheMiddleware, clearInFlight, isBypassRequested } = require('./middleware/cacheMiddleware');
const { errorHandler, formatUpstreamError } = require('./middleware/errorHandler');
const schemaValidator = require('./services/schemaValidator');
const bcraCatalogService = require('./services/bcraCatalogService');

const app = express();
const PORT = process.env.PORT || 3000;

app.disable('x-powered-by');
app.set('trust proxy', 1);

// Cabeceras de seguridad HTTP ligeras para producción
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  next();
});

// ==========================================
// MIDDLEWARES BASE
// ==========================================

// Compresión de respuestas HTTP (Gzip/Deflate)
app.use(compression({
  filter: (req, res) => {
    if (req.headers['x-no-compression']) {
      return false;
    }
    return compression.filter(req, res);
  },
  threshold: 1024 // Comprimir solo payloads mayores a 1KB
}));

// Habilitar CORS y JSON parser
app.use(cors());
app.use(express.json());

// Servir archivos estáticos del frontend con revalidación condicional (ETag/304)
app.use(express.static(path.join(__dirname, 'public'), {
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('.html') || filePath.endsWith('.js') || filePath.endsWith('.css')) {
      res.setHeader('Cache-Control', 'no-cache, must-revalidate');
    }
  }
}));

// Helpers de validación contra path traversal y abuso de subrutas en proxies
function hasDangerousPathTokens(rawStr = '') {
  return /(\.\.|%2e|%2f|%5c|%00|%0d|%0a|%09|\/\/|\\|@|[\x00-\x1f\x7f])/i.test(String(rawStr || ''));
}

function requireGetOrHead(req, res, next) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return res.status(405).json({
      error: true,
      status: 405,
      message: 'Método HTTP no permitido en proxy de lectura.',
      path: req.originalUrl
    });
  }
  next();
}

function validateProxySubpath(allowRegex, message = 'Ruta de proxy no permitida.') {
  return (req, res, next) => {
    const rawSubpath = (req.originalUrl || req.url || '').split('?')[0];
    if (hasDangerousPathTokens(rawSubpath) || hasDangerousPathTokens(req.path) || !allowRegex.test(req.path)) {
      return res.status(400).json({
        error: true,
        status: 400,
        message,
        path: req.originalUrl
      });
    }
    next();
  };
}

const ALLOWED_DATA912_TIPOS = new Set([
  'mep', 'ccl', 'arg_stocks', 'arg_cedears', 'arg_bonds',
  'arg_notes', 'arg_corp', 'arg_adrs', 'arg_options'
]);

const ALLOWED_CRIPTO_COINS = new Set([
  'usdt', 'usdc', 'dai', 'btc', 'eth', 'sol', 'bnb', 'ada', 'xrp', 'ltc', 'doge', 'matic'
]);

const ALLOWED_CRIPTO_FIATS = new Set([
  'ars', 'usd', 'brl', 'eur', 'clp', 'uyu'
]);

// Bases de APIs del BCRA e INDEC
const BCRA_MONETARIAS_BASE = 'https://api.bcra.gob.ar/estadisticas/v4.0';
const BCRA_CAMBIARIAS_BASE = 'https://api.bcra.gob.ar/estadisticascambiarias/v1.0';
const BCRA_TRANSPARENCIA_BASE = 'https://api.bcra.gob.ar/transparencia/v1.0';
const BCRA_DEUDORES_BASE = 'https://api.bcra.gob.ar/centraldedeudores/v1.0';
const BCRA_CHEQUES_BASE = 'https://api.bcra.gob.ar/cheques/v1.0';
const INDEC_SERIES_BASE = process.env.INDEC_SERIES_BASE || 'https://apis.datos.gob.ar/series/api/series/';
const INDEC_DIRECT_BASE = process.env.INDEC_DIRECT_BASE || process.env.INDEC_API_BASE || 'https://api.indec.gob.ar/v1';
const DATA912_BASE = 'https://data912.com/live';
const BYMA_BASE = 'https://open.bymadata.com.ar/vanoms-be-core/rest/api/bymadata/free';
const DOLARAPI_BASE = 'https://dolarapi.com/v1';
const ARGENTINADATOS_BASE = 'https://api.argentinadatos.com/v1';
const CRIPTOYA_BASE = 'https://criptoya.com/api';

// Claves para persistencia de fallback de paneles y contingencias fuera de horario
const BYMA_FALLBACK_CACHE_KEY = 'byma:last_valid_panel';
const BYMA_FALLBACK_RIESGO_PAIS_KEY = 'byma:last_valid_riesgo_pais';
const INDEC_FALLBACK_CACHE_KEY = 'indec:last_valid_series';
const CRIPTOYA_FALLBACK_DOLAR_KEY = 'criptoya:last_valid_dolar';
const CRIPTOYA_FALLBACK_BANCOS_KEY = 'criptoya:last_valid_bancos';
const CRIPTOYA_FALLBACK_INDICADORES_KEY = 'criptoya:last_valid_indicadores';
const FINANZAS_FALLBACK_RENDIMIENTOS_KEY = 'finanzas:last_valid_rendimientos';
const FINANZAS_FALLBACK_CAUCIONES_KEY = 'finanzas:last_valid_cauciones';
const FINANZAS_FALLBACK_RIESGO_HIST_KEY = 'finanzas:last_valid_riesgo_pais_hist';
const FINANZAS_RIESGO_HIST_FULL_KEY = 'finanzas:riesgo_pais_hist_full';
const TRANSPARENCIA_TARJETAS_FALLBACK_KEY = 'transparencia:last_valid_tarjetas';
const TRANSPARENCIA_PRENDARIOS_FALLBACK_KEY = 'transparencia:last_valid_prendarios';
const TRANSPARENCIA_CAJAS_FALLBACK_KEY = 'transparencia:last_valid_cajas_ahorro';

// Carga perezosa del snapshot persistente oficial de bonos de BYMA para contingencia 24/7
let persistentBondsSnapshot = null;
let bondsSnapshotLoaded = false;

function getPersistentBondsSnapshot() {
  if (bondsSnapshotLoaded) return persistentBondsSnapshot;
  bondsSnapshotLoaded = true;
  try {
    const snapshotFile = path.join(__dirname, 'data', 'byma_bonds_snapshot.json');
    if (fs.existsSync(snapshotFile)) {
      persistentBondsSnapshot = JSON.parse(fs.readFileSync(snapshotFile, 'utf-8'));
      if (process.env.NODE_ENV !== 'test') {
        console.log(`[BYMA] Snapshot persistente de bonos cargado (${persistentBondsSnapshot.data?.length || 0} especies).`);
      }
    }
  } catch (e) {
    console.warn('[BYMA] No se pudo cargar snapshot persistente de bonos:', e.message);
  }
  return persistentBondsSnapshot;
}

function getFallbackBondsPanel() {
  const cachedPanel = cacheService.get(BYMA_FALLBACK_CACHE_KEY);
  if (cachedPanel && Array.isArray(cachedPanel.data) && cachedPanel.data.length > 0) {
    return cachedPanel;
  }
  const diskSnapshot = getPersistentBondsSnapshot();
  if (diskSnapshot && Array.isArray(diskSnapshot.data) && diskSnapshot.data.length > 0) {
    return diskSnapshot;
  }
  return null;
}

const LECAP_BONCAP_META = {
  S29E7: { maturityDate: '2027-01-29', pagoFinal: 111.685, tipo: 'LECAP', description: 'Letra del Tesoro Nacional Capitalizable en Pesos (LECAP) Vto Ene-27' },
  S16F7: { maturityDate: '2027-02-16', pagoFinal: 105.668, tipo: 'LECAP', description: 'Letra del Tesoro Nacional Capitalizable en Pesos (LECAP) Vto Feb-27' },
  S26F7: { maturityDate: '2027-02-26', pagoFinal: 108.368, tipo: 'LECAP', description: 'Letra del Tesoro Nacional Capitalizable en Pesos (LECAP) Vto Feb-27' },
  S16A7: { maturityDate: '2027-04-16', pagoFinal: 109.865, tipo: 'LECAP', description: 'Letra del Tesoro Nacional Capitalizable en Pesos (LECAP) Vto Abr-27' },
  S16L7: { maturityDate: '2027-07-16', pagoFinal: 120.444, tipo: 'LECAP', description: 'Letra del Tesoro Nacional Capitalizable en Pesos (LECAP) Vto Jul-27' },
  S31G7: { maturityDate: '2027-08-31', pagoFinal: 124.487, tipo: 'LECAP', description: 'Letra del Tesoro Nacional Capitalizable en Pesos (LECAP) Vto Ago-27' },
  T15E7: { maturityDate: '2027-01-15', pagoFinal: 161.10, tipo: 'BONCAP', description: 'Bono del Tesoro Nacional Capitalizable en Pesos (BONCAP) Vto Ene-27' },
  T30A7: { maturityDate: '2027-04-30', pagoFinal: 157.34, tipo: 'BONCAP', description: 'Bono del Tesoro Nacional Capitalizable en Pesos (BONCAP) Vto Abr-27' },
  T31Y7: { maturityDate: '2027-05-31', pagoFinal: 151.56, tipo: 'BONCAP', description: 'Bono del Tesoro Nacional Capitalizable en Pesos (BONCAP) Vto May-27' },
  T30J7: { maturityDate: '2027-06-30', pagoFinal: 156.04, tipo: 'BONCAP', description: 'Bono del Tesoro Nacional Capitalizable en Pesos (BONCAP) Vto Jun-27' }
};

function computeLecapYields(price, pagoFinal, maturityDateIso, nowMs = Date.now()) {
  const px = Number(price);
  const vf = Number(pagoFinal);
  if (!Number.isFinite(px) || px <= 0 || !Number.isFinite(vf) || vf <= 0 || !maturityDateIso) {
    return null;
  }
  const matIso = String(maturityDateIso).slice(0, 10);
  const matMs = Date.parse(`${matIso}T00:00:00Z`);
  if (!Number.isFinite(matMs)) return null;
  const todayIso = new Date(nowMs).toISOString().slice(0, 10);
  const todayMs = Date.parse(`${todayIso}T00:00:00Z`);
  const daysToMaturity = Math.round((matMs - todayMs) / 86400000);
  if (daysToMaturity <= 0) {
    return { daysToMaturity, tna: null, tea: null, tem: null };
  }
  const ratio = vf / px;
  const tna = Number((((ratio - 1) * (365 / daysToMaturity)) * 100).toFixed(2));
  const tea = Number(((Math.pow(ratio, 365 / daysToMaturity) - 1) * 100).toFixed(2));
  const tem = Number(((Math.pow(ratio, 30 / daysToMaturity) - 1) * 100).toFixed(2));
  return { daysToMaturity, tna, tea, tem };
}

function enrichBymaBondItem(bond, nowMs = Date.now()) {
  if (!bond || typeof bond !== 'object') return bond;
  const sym = String(bond.symbol || '').toUpperCase().trim();
  const meta = LECAP_BONCAP_META[sym] || null;
  const isLecapSymbol = Boolean(meta) || /^S\d{2}[A-Z]\d$/i.test(sym) || /^T\d{2}[A-Z]\d$/i.test(sym);

  const trade = Number(bond.trade || 0);
  const prev = Number(bond.previousSettlementPrice || 0);
  let imbalance = Number(bond.imbalance || 0);
  if (imbalance === 0 && trade > 0 && prev > 0 && trade !== prev) {
    imbalance = (trade - prev) / prev;
  }

  const enriched = {
    ...bond,
    imbalance
  };

  if (isLecapSymbol) {
    enriched.category = 'lecap';
    if (meta) {
      if (!enriched.maturityDate) enriched.maturityDate = meta.maturityDate;
      if (!enriched.description) enriched.description = meta.description;
      enriched.pagoFinal = Number(bond.pagoFinal || meta.pagoFinal);
      enriched.instrumentType = meta.tipo;
    } else if (bond.pagoFinal) {
      enriched.pagoFinal = Number(bond.pagoFinal);
    }

    const refPrice = trade > 0 ? trade : prev;
    if (enriched.maturityDate && enriched.pagoFinal > 0 && refPrice > 0) {
      const yields = computeLecapYields(refPrice, enriched.pagoFinal, enriched.maturityDate, nowMs);
      if (yields) {
        enriched.daysToMaturity = yields.daysToMaturity;
        enriched.tna = yields.tna;
        enriched.tea = yields.tea;
        enriched.tem = yields.tem;
      }
    }
  }

  return enriched;
}

function mergeAndDedupeBymaPanel(bondsPanel, lebacsData = []) {
  const rawBonds = Array.isArray(bondsPanel?.data) ? bondsPanel.data : [];
  const rawLebacs = Array.isArray(lebacsData) ? lebacsData : [];

  // Filtrar letras capitalizables líquidas en ARS de /lebacs (LECAPs S* con precio o cierre previo)
  const activeLebacs = rawLebacs.filter((item) => {
    const sym = String(item?.symbol || '').toUpperCase().trim();
    const isArs = item?.denominationCcy === 'ARS';
    const hasPrice = Number(item?.trade || 0) > 0 || Number(item?.previousSettlementPrice || 0) > 0;
    const isLecapTicker = Boolean(LECAP_BONCAP_META[sym]) || /^S\d{2}[A-Z]\d$/i.test(sym);
    return isArs && hasPrice && isLecapTicker;
  });

  const combined = [...rawBonds, ...activeLebacs];
  const bySymbol = new Map();

  for (const row of combined) {
    if (!row || !row.symbol) continue;
    const sym = String(row.symbol).toUpperCase().trim();
    const existing = bySymbol.get(sym);
    if (!existing) {
      bySymbol.set(sym, row);
      continue;
    }
    // Priorizar liquidación 24hs ('2') con precio operado y mayor volumen
    const score = (r) => {
      let s = 0;
      if (String(r.settlementType) === '2') s += 1000;
      if (Number(r.trade || 0) > 0) s += 500;
      if (Number(r.volumeAmount || r.tradeVolume || 0) > 0) s += 100;
      return s;
    };
    const scNew = score(row);
    const scOld = score(existing);
    if (scNew > scOld || (scNew === scOld && Number(row.volumeAmount || 0) > Number(existing.volumeAmount || 0))) {
      bySymbol.set(sym, row);
    }
  }

  const nowMs = Date.now();
  const mergedList = Array.from(bySymbol.values()).map((b) => enrichBymaBondItem(b, nowMs));
  return {
    ...(bondsPanel && typeof bondsPanel === 'object' ? bondsPanel : {}),
    data: mergedList
  };
}

function projectSlimBondsPanel(panel) {
  if (!panel || !Array.isArray(panel.data)) return panel;
  const nowMs = Date.now();
  return {
    ...panel,
    data: panel.data.map((bond) => {
      if (!bond || typeof bond !== 'object') return bond;
      const { technicalSheet, historicalSeries, ...slimBond } = bond;
      return enrichBymaBondItem(slimBond, nowMs);
    })
  };
}

function normalizeBymaCandidateSymbols(symbols) {
  const ordered = [];
  const seen = new Set();
  const addCand = (s) => {
    const key = String(s || '').trim().toUpperCase();
    if (key && !seen.has(key)) {
      seen.add(key);
      ordered.push(key);
    }
  };
  for (const sym of symbols) {
    if (!sym) continue;
    addCand(sym);
    const noSettle = String(sym).trim().replace(/\s+(24HS|CI|48HS|72HS)$/i, '').trim();
    if (noSettle) addCand(noSettle);
  }
  return ordered;
}

function hasValidHistoricalSeries(bond) {
  return Boolean(
    bond &&
    bond.historicalSeries &&
    bond.historicalSeries.s === 'ok' &&
    Array.isArray(bond.historicalSeries.c) &&
    bond.historicalSeries.c.length > 0
  );
}

/**
 * Busca un bono en el panel de fallback y en el snapshot persistente de disco,
 * asegurando que el caché vivo del panel nunca oculte technicalSheet ni historicalSeries.
 * @param {...string} symbols Símbolos candidatos a buscar
 * @returns {object|null}
 */
function findFallbackBond(...symbols) {
  const candidates = normalizeBymaCandidateSymbols(symbols);
  if (candidates.length === 0) return null;

  const findInList = (list) => {
    if (!Array.isArray(list) || list.length === 0) return null;
    for (const cand of candidates) {
      const match = list.find((b) => b && b.symbol && String(b.symbol).trim().toUpperCase() === cand);
      if (match) return match;
    }
    return null;
  };

  const cachedPanel = cacheService.get(BYMA_FALLBACK_CACHE_KEY);
  const cachedMatch = findInList(cachedPanel?.data);
  const diskSnapshot = getPersistentBondsSnapshot();
  const snapshotMatch = findInList(diskSnapshot?.data);

  if (cachedMatch && snapshotMatch) {
    return {
      ...cachedMatch,
      technicalSheet: cachedMatch.technicalSheet || snapshotMatch.technicalSheet || null,
      historicalSeries: hasValidHistoricalSeries(cachedMatch)
        ? cachedMatch.historicalSeries
        : (snapshotMatch.historicalSeries || null)
    };
  }

  if (cachedMatch && (cachedMatch.technicalSheet || hasValidHistoricalSeries(cachedMatch))) {
    return cachedMatch;
  }

  return snapshotMatch || cachedMatch || null;
}

// Carga perezosa del snapshot persistente oficial de series de INDEC para contingencia
let persistentIndecSnapshot = null;
let indecSnapshotLoaded = false;

function getPersistentIndecSnapshot() {
  if (indecSnapshotLoaded) return persistentIndecSnapshot;
  indecSnapshotLoaded = true;
  try {
    const indecSnapshotFile = path.join(__dirname, 'data', 'indec_series_snapshot.json');
    if (fs.existsSync(indecSnapshotFile)) {
      persistentIndecSnapshot = JSON.parse(fs.readFileSync(indecSnapshotFile, 'utf-8'));
      if (process.env.NODE_ENV !== 'test') {
        console.log(`[INDEC] Snapshot persistente de series cargado (${Object.keys(persistentIndecSnapshot.series || {}).length} series).`);
      }
    }
  } catch (e) {
    console.warn('[INDEC] No se pudo cargar snapshot persistente de series:', e.message);
  }
  return persistentIndecSnapshot;
}

/**
 * Normaliza respuestas relacionales/PostgREST de api.indec.gob.ar al formato matricial estándar.
 * @param {Array<object>} records 
 * @param {object} query 
 * @returns {object}
 */
function normalizeIndecDirectResponse(records, query = {}) {
  const seriesIds = query.ids ? String(query.ids).split(',').map(s => s.trim()).filter(Boolean) : ['serie_indec'];
  const meta = [
    { field: { id: 'indice_tiempo', description: 'Índice de tiempo' } },
    ...seriesIds.map(id => ({ field: { id, description: id } }))
  ];

  const data = records.map(r => {
    const date = r.periodo || r.fecha || r.date || r.indice_tiempo;
    const val = r.valor !== undefined ? r.valor : (r.value !== undefined ? r.value : null);
    return [date, val];
  });

  return {
    data,
    meta,
    count: data.length,
    params: { ...query }
  };
}

/**
 * Hidrata series con valores faltantes o nulos (como RIPTE 158.1_REPTE_0_0_5)
 * a partir del snapshot persistente oficial de INDEC.
 * @param {object} responseData 
 * @returns {object}
 */
function hydrateIndecSeries(responseData) {
  if (!responseData || !Array.isArray(responseData.data) || !Array.isArray(responseData.meta)) {
    return responseData;
  }
  const snapshot = cacheService.get(INDEC_FALLBACK_CACHE_KEY) || getPersistentIndecSnapshot();
  if (!snapshot || !snapshot.dates || !snapshot.series) {
    return responseData;
  }

  const colMappings = [];
  responseData.meta.forEach((m, idx) => {
    const fid = m.field?.id;
    if (fid && snapshot.series[fid]) {
      const seriesObj = snapshot.series[fid];
      const valMap = new Map();
      snapshot.dates.forEach((d, dIdx) => {
        const v = seriesObj.values[dIdx];
        valMap.set(d, v);
        valMap.set(d.slice(0, 7), v);
      });
      colMappings.push({ colIdx: idx, valMap });
    }
  });

  if (colMappings.length === 0) return responseData;

  for (const row of responseData.data) {
    if (!Array.isArray(row)) continue;
    const dateKey = row[0];
    for (const { colIdx, valMap } of colMappings) {
      if (row[colIdx] === null || row[colIdx] === undefined || (typeof row[colIdx] === 'number' && isNaN(row[colIdx]))) {
        const fallbackVal = valMap.get(dateKey) ?? valMap.get(String(dateKey).slice(0, 7));
        if (fallbackVal !== undefined && fallbackVal !== null) {
          row[colIdx] = fallbackVal;
        } else {
          // Normalizar faltantes recientes sin fabricar ni arrastrar valores antiguos
          row[colIdx] = null;
        }
      }
    }
  }

  return responseData;
}

function getFallbackIndecData(query = {}) {
  const snapshot = cacheService.get(INDEC_FALLBACK_CACHE_KEY) || getPersistentIndecSnapshot();
  if (!snapshot || !snapshot.dates || !snapshot.series) {
    return {
      data: [],
      meta: [{ field: { id: 'indice_tiempo', description: 'Índice de tiempo' } }],
      count: 0,
      isFallback: true,
      cached: true
    };
  }

  const rawIds = query.ids ? String(query.ids).split(',').map(s => s.trim()).filter(Boolean) : [];
  const matchingSeries = [];
  for (const id of rawIds) {
    if (snapshot.series[id]) {
      matchingSeries.push(snapshot.series[id]);
    }
  }

  if (rawIds.length > 0 && matchingSeries.length === 0) {
    return {
      data: [],
      meta: [{ field: { id: 'indice_tiempo', description: 'Índice de tiempo' } }],
      count: 0,
      params: { ...query },
      isFallback: true,
      cached: true
    };
  }

  const selectedSeries = matchingSeries.length > 0 
    ? matchingSeries 
    : [snapshot.series['145.3_INGNACNAL_DICI_M_15']].filter(Boolean);

  const meta = [
    { field: { id: 'indice_tiempo', description: 'Índice de tiempo' } },
    ...selectedSeries.map(s => ({
      field: {
        id: s.id,
        description: s.description || s.id
      }
    }))
  ];

  let dates = snapshot.dates;
  let rows = dates.map((date, idx) => {
    const row = [date];
    for (const s of selectedSeries) {
      row.push(s.values[idx] !== undefined ? s.values[idx] : null);
    }
    return row;
  });

  if (query.start_date && typeof query.start_date === 'string' && !isNaN(Date.parse(query.start_date))) {
    rows = rows.filter(r => r[0] >= query.start_date);
  }
  if (query.end_date && typeof query.end_date === 'string' && !isNaN(Date.parse(query.end_date))) {
    rows = rows.filter(r => r[0] <= query.end_date);
  }

  const limit = parseInt(query.limit, 10);
  if (!isNaN(limit) && limit > 0) {
    rows = rows.slice(-limit);
  }

  return {
    data: rows,
    meta,
    count: rows.length,
    params: { ...query },
    isFallback: true,
    cached: true
  };
}

// ==========================================
// 1. ENDPOINTS PROXY - BCRA ESTADÍSTICAS MONETARIAS
// ==========================================

const BCRA_OVERVIEW_FALLBACK_KEY = 'bcra:overview_resumen_fallback';

const BCRA_OVERVIEW_SPECS = [
  { idVariable: 1, title: 'Reservas Internacionales', group: 'cambiario', unit: 'M USD', format: 'usd_m', icon: 'fa-vault', accent: 'emerald' },
  { idVariable: 4, title: 'Dólar Minorista (BNA)', group: 'cambiario', unit: 'ARS', format: 'ars', icon: 'fa-dollar-sign', accent: 'sky' },
  { idVariable: 5, title: 'Dólar Mayorista (A3500)', group: 'cambiario', unit: 'ARS', format: 'ars', icon: 'fa-building-columns', accent: 'blue' },
  { idVariable: 27, title: 'Inflación Mensual (IPC)', group: 'precios', unit: '%', format: 'pct', icon: 'fa-fire-flame-curved', accent: 'rose' },
  { idVariable: 28, title: 'Inflación Interanual', group: 'precios', unit: '%', format: 'pct', icon: 'fa-chart-line', accent: 'amber' },
  { idVariable: 29, title: 'Expectativa REM (12M)', group: 'precios', unit: '%', format: 'pct', icon: 'fa-bullseye', accent: 'violet' },
  { idVariable: 7, title: 'Tasa BADLAR Privados', group: 'tasas', unit: '% TNA', format: 'pct', icon: 'fa-percent', accent: 'indigo' },
  { idVariable: 44, title: 'Tasa TAMAR Privados', group: 'tasas', unit: '% TNA', format: 'pct', icon: 'fa-landmark', accent: 'cyan' },
  { idVariable: 12, title: 'Plazo Fijo 30 Días', group: 'tasas', unit: '% TNA', format: 'pct', icon: 'fa-piggy-bank', accent: 'teal' },
  { idVariable: 14, title: 'Préstamos Personales', group: 'tasas', unit: '% TNA', format: 'pct', icon: 'fa-hand-holding-dollar', accent: 'orange' },
  { idVariable: 31, title: 'Unidad UVA', group: 'precios', unit: 'ARS', format: 'ars', icon: 'fa-house-chimney', accent: 'emerald' },
  { idVariable: 30, title: 'Coeficiente CER', group: 'precios', unit: 'Índice', format: 'index', icon: 'fa-scale-balanced', accent: 'purple' },
  { idVariable: 40, title: 'Índice Alquileres (ICL)', group: 'precios', unit: 'Índice', format: 'index', icon: 'fa-key', accent: 'pink' },
  { idVariable: 15, title: 'Base Monetaria', group: 'monetarios', unit: 'M ARS', format: 'ars_m', icon: 'fa-coins', accent: 'amber' },
  { idVariable: 21, title: 'Depósitos Totales', group: 'monetarios', unit: 'M ARS', format: 'ars_m', icon: 'fa-money-bill-transfer', accent: 'sky' },
  { idVariable: 26, title: 'Préstamos Sector Privado', group: 'monetarios', unit: 'M ARS', format: 'ars_m', icon: 'fa-briefcase', accent: 'indigo' }
];

// Catálogo completo de todas las variables monetarias (TTL: 24h, SWR: 24h)
app.get('/api/monetarias', cacheMiddleware('CATALOG', { staleWhileRevalidate: true, staleTtlSeconds: 86400, swrTimeoutMs: 35000 }), async (req, res, next) => {
  try {
    const categoria = req.query.categoria ? String(req.query.categoria) : undefined;
    const slim = req.query.slim === 'true';
    const forceRefresh = isBypassRequested(req);
    const data = await bcraCatalogService.getFullMonetariasCatalog({ categoria, slim, forceRefresh });
    res.json(data);
  } catch (error) {
    console.error('[BCRA Monetarias] Error en catálogo:', error.message);
    const { status, body } = formatUpstreamError(error, 'Error al obtener catálogo de variables monetarias del BCRA');
    res.status(status).json(body);
  }
});

// Resumen consolidado de los 16 indicadores monetarios principales + series históricas para sparklines (TTL: 1h, SWR: 2h)
app.get('/api/monetarias/resumen', cacheMiddleware('HISTORICAL_SERIES', { staleWhileRevalidate: true, staleTtlSeconds: 7200 }), async (req, res) => {
  try {
    const forceRefresh = isBypassRequested(req);
    const catalogData = await bcraCatalogService.getFullMonetariasCatalog({ forceRefresh }).catch(() => ({ results: [] }));
    const catalogMap = new Map();
    const rawCatalog = Array.isArray(catalogData?.results) ? catalogData.results : [];
    for (let i = 0; i < rawCatalog.length; i++) {
      const item = rawCatalog[i];
      if (item && item.idVariable !== undefined) {
        catalogMap.set(Number(item.idVariable), item);
      }
    }

    const todayIso = new Date().toISOString().slice(0, 10);
    const cutoffDailyMs = Date.parse(`${todayIso}T00:00:00Z`) - (400 * 86400000);
    const cutoffDailyIso = new Date(cutoffDailyMs).toISOString().slice(0, 10);

    const fetchSeriesForSpec = async (spec) => {
      const catItem = catalogMap.get(spec.idVariable) || null;
      let series = [];
      try {
        let payloadData = null;
        if (!forceRefresh) {
          const cachedSeries =
            cacheService.get(`GET:/api/monetarias/${spec.idVariable}`) ||
            cacheService.get(`GET:/api/monetarias/${spec.idVariable}?limit=3000`);
          if (cachedSeries && Array.isArray(cachedSeries.results)) {
            payloadData = cachedSeries;
          }
        }

        if (!payloadData) {
          const resp = await httpClient.get(`${BCRA_MONETARIAS_BASE}/Monetarias/${spec.idVariable}`, {
            params: { limit: 1200 },
            timeout: 7500
          }, { retries: 0 });
          payloadData = resp.data;
        }

        const rawResults = Array.isArray(payloadData?.results) ? payloadData.results : [];
        const detalle = Array.isArray(rawResults[0]?.detalle) ? rawResults[0].detalle : rawResults;
        const pts = [];
        for (let i = 0; i < detalle.length; i++) {
          const row = detalle[i];
          const v = typeof row?.valor === 'number' ? row.valor : parseFloat(row?.valor);
          const f = row?.fecha ? String(row.fecha).slice(0, 10) : '';
          // Excluir fechas futuras pre-publicadas (ej. UVA/CER/ICL proyectados a +20 días)
          if (f && f <= todayIso && Number.isFinite(v)) {
            pts.push([f, v]);
          }
        }
        pts.sort((a, b) => (a[0] < b[0] ? -1 : (a[0] > b[0] ? 1 : 0)));

        // Conservar resolución diaria íntegra de los últimos 400 días y 1 punto por mes para historia más antigua
        if (pts.length > 420) {
          const compact = [];
          let lastMonthKey = '';
          for (let i = 0; i < pts.length; i++) {
            const p = pts[i];
            if (p[0] >= cutoffDailyIso || i === 0 || i === pts.length - 1) {
              compact.push(p);
            } else {
              const mk = p[0].slice(0, 7);
              if (mk !== lastMonthKey) {
                compact.push(p);
                lastMonthKey = mk;
              }
            }
          }
          series = compact;
        } else {
          series = pts;
        }
      } catch (_) {
        series = [];
      }

      const lastPt = series.length > 0 ? series[series.length - 1] : null;
      const ultValor = lastPt ? lastPt[1] : (catItem?.ultValorInformado ?? null);
      const ultFecha = lastPt ? lastPt[0] : (catItem?.ultFechaInformada ? String(catItem.ultFechaInformada).slice(0, 10) : null);

      return {
        idVariable: spec.idVariable,
        title: spec.title,
        descripcion: catItem?.descripcion || spec.title,
        categoria: catItem?.categoria || 'Principales Variables',
        group: spec.group,
        unit: spec.unit,
        format: spec.format,
        icon: spec.icon,
        accent: spec.accent,
        ultValor,
        ultFecha,
        series
      };
    };

    // Ejecutar en lotes paralelos de hasta 8 peticiones simultáneas para optimizar latencia en frío
    const results = [];
    const batchSize = 8;
    for (let i = 0; i < BCRA_OVERVIEW_SPECS.length; i += batchSize) {
      const batch = BCRA_OVERVIEW_SPECS.slice(i, i + batchSize);
      const settled = await Promise.all(batch.map(fetchSeriesForSpec));
      results.push(...settled);
    }

    const hasAnySeries = results.some((r) => r.series.length > 0);
    if (!hasAnySeries) {
      const fallback = cacheService.get(BCRA_OVERVIEW_FALLBACK_KEY);
      if (fallback && Array.isArray(fallback.results) && fallback.results.length > 0) {
        return res.json({ ...fallback, isFallback: true, cached: true });
      }
    }

    const payload = {
      status: 200,
      updatedAt: new Date().toISOString(),
      count: results.length,
      isFallback: false,
      results
    };
    if (hasAnySeries) {
      cacheService.set(BCRA_OVERVIEW_FALLBACK_KEY, payload, cacheService.TTL.FALLBACK_PERSISTENT);
    }
    res.json(payload);
  } catch (error) {
    console.warn('[BCRA Resumen] Error construyendo resumen monetario:', error.message);
    const fallback = cacheService.get(BCRA_OVERVIEW_FALLBACK_KEY);
    if (fallback) {
      return res.json({ ...fallback, isFallback: true, cached: true });
    }
    res.json({
      status: 200,
      updatedAt: new Date().toISOString(),
      count: 0,
      isFallback: true,
      results: []
    });
  }
});

// Detalle histórico de una variable específica en orden cronológico ascendente (TTL: 1h)
app.get('/api/monetarias/:id', (req, res, next) => {
  const rawSubpath = (req.originalUrl || req.url || '').split('?')[0];
  const rawId = String(req.params.id || '');
  if (hasDangerousPathTokens(rawSubpath) || hasDangerousPathTokens(rawId) || !/^\d{1,10}$/.test(rawId)) {
    return res.status(400).json({
      error: true,
      status: 400,
      message: 'Identificador de variable monetaria inválido.',
      path: req.originalUrl
    });
  }
  next();
}, cacheMiddleware('HISTORICAL_SERIES', { staleWhileRevalidate: true, staleTtlSeconds: 7200, swrTimeoutMs: 35000 }), async (req, res, next) => {
  const { id } = req.params;
  try {
    const upstreamParams = { ...req.query };
    if (upstreamParams.limit === undefined || upstreamParams.limit === '') {
      upstreamParams.limit = 3000;
    }

    const response = await httpClient.get(`${BCRA_MONETARIAS_BASE}/Monetarias/${id}`, {
      params: upstreamParams,
      timeout: httpClient.TIMEOUTS.HEAVY_SERIES
    });

    const data = response.data;
    if (data && Array.isArray(data.results)) {
      data.results.forEach(item => {
        if (Array.isArray(item.detalle)) {
          // Ordenar cronológicamente mediante comparación lexicográfica directa O(1)
          item.detalle.sort((a, b) => {
            const fA = a.fecha || '';
            const fB = b.fecha || '';
            return fA < fB ? -1 : (fA > fB ? 1 : 0);
          });
        }
      });
    }

    res.json(data);
  } catch (error) {
    console.error(`[BCRA Monetarias] Error en variable ${id}:`, error.message);
    const { status, body } = formatUpstreamError(error, `Error al obtener datos históricos de la variable ${id} del BCRA`);
    res.status(status).json(body);
  }
});

// Diccionario metodológico completo del BCRA (TTL: 24h, SWR: 24h)
app.get('/api/metodologia', cacheMiddleware('CATALOG', { staleWhileRevalidate: true, staleTtlSeconds: 86400, swrTimeoutMs: 35000 }), async (req, res, next) => {
  try {
    const forceRefresh = isBypassRequested(req);
    const data = await bcraCatalogService.getFullMetodologiaCatalog({ forceRefresh });
    res.json(data);
  } catch (error) {
    console.error('[BCRA Monetarias] Error en metodología:', error.message);
    const { status, body } = formatUpstreamError(error, 'Error al obtener la metodología del BCRA');
    res.status(status).json(body);
  }
});

// Nota metodológica individual bajo demanda (TTL: 24h, 404 normalizado a 200 found: false)
app.get('/api/metodologia/:id', (req, res, next) => {
  const rawSubpath = (req.originalUrl || req.url || '').split('?')[0];
  const rawId = String(req.params.id || '');
  if (hasDangerousPathTokens(rawSubpath) || hasDangerousPathTokens(rawId) || !/^\d{1,10}$/.test(rawId)) {
    return res.status(400).json({
      error: true,
      status: 400,
      message: 'Identificador de metodología inválido.',
      path: req.originalUrl
    });
  }
  next();
}, cacheMiddleware('CATALOG'), async (req, res) => {
  const { id } = req.params;
  try {
    const response = await httpClient.get(`${BCRA_MONETARIAS_BASE}/Metodologia/${id}`, {
      timeout: httpClient.TIMEOUTS.HEAVY_SERIES
    });
    const results = Array.isArray(response.data?.results) ? response.data.results : [];
    res.json({
      status: 200,
      results: results.map((item) => ({
        ...item,
        detalle: bcraCatalogService.fixMojibake(item?.detalle || item?.descripcion || '')
      })),
      found: results.length > 0
    });
  } catch (error) {
    const httpStatus = error.response?.status;
    const bodyStatus = error.response?.data?.status;
    const msgStr = JSON.stringify(error.response?.data || '');
    if (httpStatus === 404 || bodyStatus === 404 || (httpStatus === 400 && /no se encontr/i.test(msgStr))) {
      return res.status(200).json({
        status: 200,
        results: [],
        found: false
      });
    }
    console.error(`[BCRA Monetarias] Error en metodología ${id}:`, error.message);
    const { status, body } = formatUpstreamError(error, `Error al obtener la metodología de la variable ${id} del BCRA`);
    res.status(status).json(body);
  }
});

// ==========================================
// 2. ENDPOINT PROXY - INDEC (Series de Tiempo)
// ==========================================

// Series macroeconómicas de INDEC (TTL: 1h) con alta resiliencia y timeout optimizado
app.get('/api/indec/series', cacheMiddleware('HISTORICAL_SERIES'), async (req, res, next) => {
  const token = process.env.INDEC_API_TOKEN;

  // 1. Si se provee token oficial INDEC_API_TOKEN, intentar consulta a la API directa oficial
  if (token) {
    try {
      const directUrl = `${INDEC_DIRECT_BASE}/series`;
      const directResponse = await httpClient.get(directUrl, {
        params: req.query,
        headers: {
          Authorization: `Bearer ${token}`
        },
        timeout: 5000
      }, {
        retries: 0
      });

      if (directResponse.data) {
        let normalized = directResponse.data;
        if (Array.isArray(directResponse.data) && directResponse.data.length > 0 && typeof directResponse.data[0] === 'object' && !Array.isArray(directResponse.data[0])) {
          normalized = normalizeIndecDirectResponse(directResponse.data, req.query);
        }

        if (Array.isArray(normalized.data) && normalized.data.length > 0) {
          const hydrated = hydrateIndecSeries(normalized);
          return res.json(hydrated);
        }
      }
    } catch (directError) {
      console.warn('[INDEC] Fallo en API directa con INDEC_API_TOKEN, conmutando a API abierta:', directError.message);
    }
  }

  // 2. Fuente primaria/por defecto: API oficial de series de tiempo de la República Argentina
  try {
    const headers = token ? { Authorization: `Bearer ${token}` } : {};
    const response = await httpClient.get(INDEC_SERIES_BASE, {
      params: req.query,
      headers,
      timeout: 5000
    }, {
      retries: 0
    });

    if (req.query.format === 'csv' && typeof response.data === 'string') {
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      return res.send(response.data);
    }

    if (response.data && Array.isArray(response.data.data) && response.data.data.length > 0) {
      const hydrated = hydrateIndecSeries(response.data);
      return res.json(hydrated);
    }

    const fallback = getFallbackIndecData(req.query);
    res.json(fallback);
  } catch (error) {
    console.warn('[INDEC] Upstream no responde o timeout, entregando fallback resiliente:', error.message);
    const fallback = getFallbackIndecData(req.query);
    res.json(fallback);
  }
});

// ==========================================
// 3. ENDPOINTS PROXY - MERCADO LIVE (Data912)
// ==========================================

// Cotizaciones de mercado en tiempo real (TTL: 30s)
app.get('/api/mercado/live/:tipo', (req, res, next) => {
  const rawSubpath = (req.originalUrl || req.url || '').split('?')[0];
  const rawTipo = String(req.params.tipo || '');
  if (hasDangerousPathTokens(rawSubpath) || hasDangerousPathTokens(rawTipo) || /[\x00-\x1f\x7f]/.test(rawTipo)) {
    return res.status(400).json({
      error: true,
      status: 400,
      message: 'Tipo de mercado live no permitido.',
      path: req.originalUrl
    });
  }
  const cleanTipo = rawTipo.trim().toLowerCase();
  if (!ALLOWED_DATA912_TIPOS.has(cleanTipo)) {
    return res.status(400).json({
      error: true,
      status: 400,
      message: 'Tipo de mercado live no permitido.',
      path: req.originalUrl
    });
  }
  req.params.tipo = cleanTipo;
  next();
}, cacheMiddleware('LIVE_MARKET', { staleWhileRevalidate: true, staleTtlSeconds: 120 }), async (req, res, next) => {
  const { tipo } = req.params;
  try {
    const response = await httpClient.get(`${DATA912_BASE}/${tipo}`, {
      timeout: httpClient.TIMEOUTS.LIVE_MARKET
    });
    res.json(response.data);
  } catch (error) {
    console.error(`[Data912] Error en live (${tipo}):`, error.message);
    const { status, body } = formatUpstreamError(error, `Error al obtener cotizaciones en vivo para ${tipo}`);
    res.status(status).json(body);
  }
});

// ==========================================
// 4. ENDPOINTS PROXY - BYMA (Bolsas y Mercados Argentinos)
// ==========================================

const BYMA_CORE_BENCHMARKS = new Set([
  'AL30', 'GD30', 'AL30D', 'GD30D', 'AE38', 'AL35', 'GD35', 'AL29', 'GD29', 'TX26', 'TX28'
]);

function isHealthyBymaBondsPanel(bymaData) {
  if (!Array.isArray(bymaData?.data) || bymaData.data.length === 0) return false;
  // Un panel de rueda activo en BYMA contiene decenas de especies y bonos soberanos líquidos de referencia;
  // fuera de horario/mantenimiento nocturno BYMA a veces devuelve 4-6 especies residuales (ej. BAM*) sin soberanos.
  if (bymaData.data.length >= 15) return true;
  return bymaData.data.some((b) =>
    BYMA_CORE_BENCHMARKS.has(String(b?.symbol || '').toUpperCase().replace(/\s+.*$/, ''))
  );
}

// Panel de bonos públicos + letras (LECAPs) con fallback persistente fuera de horario bursátil (TTL: 60s, SWR: 300s)
app.get('/api/byma/panel/public-bonds', cacheMiddleware(60, { staleWhileRevalidate: true, staleTtlSeconds: 300 }), async (req, res, next) => {
  try {
    const bondsResponse = await httpClient.post(
      `${BYMA_BASE}/public-bonds`,
      { page_size: 5000 },
      {
        timeout: httpClient.TIMEOUTS.LIVE_MARKET,
        headers: { 'Content-Type': 'application/json' }
      },
      { retries: 0 }
    );

    const rawBymaData = bondsResponse?.data;
    const isHealthyLive = isHealthyBymaBondsPanel(rawBymaData);

    let rawLebacs = [];
    if (isHealthyLive) {
      try {
        const lebacsResponse = await httpClient.post(
          `${BYMA_BASE}/lebacs`,
          { page_size: 5000 },
          {
            timeout: httpClient.TIMEOUTS.LIVE_MARKET,
            headers: { 'Content-Type': 'application/json' }
          },
          { retries: 0 }
        );
        if (Array.isArray(lebacsResponse?.data?.data)) {
          rawLebacs = lebacsResponse.data.data;
        }
      } catch (_) {
        rawLebacs = [];
      }
    }

    const bymaData = isHealthyLive
      ? mergeAndDedupeBymaPanel(rawBymaData, rawLebacs)
      : rawBymaData;
    const hasActiveData = isHealthyBymaBondsPanel(bymaData);

    if (hasActiveData) {
      // Guardar el último panel completo válido en caché persistente para contingencia y fichas técnicas
      cacheService.set(BYMA_FALLBACK_CACHE_KEY, bymaData, cacheService.TTL.FALLBACK_PERSISTENT);
      return res.json({
        ...projectSlimBondsPanel(bymaData),
        marketOpen: true
      });
    }

    // Si BYMA retorna data vacía (fuera de horario de mercado), servir el panel de contingencia adelgazado
    const fallbackPanel = getFallbackBondsPanel();
    if (fallbackPanel && Array.isArray(fallbackPanel.data) && fallbackPanel.data.length > 0) {
      return res.json({
        ...projectSlimBondsPanel(fallbackPanel),
        marketOpen: false,
        isFallback: true,
        cached: true
      });
    }

    // Si no hay datos ni fallback previo, devolver la respuesta original de BYMA adelgazada
    res.json({
      ...projectSlimBondsPanel(bymaData),
      marketOpen: false,
      isFallback: false
    });
  } catch (error) {
    if (!error.isCircuitOpen) {
      console.warn('[BYMA] Error consultando panel de bonos en vivo:', error.message);
    }

    // Intentar entregar panel en caché o snapshot persistente ante error upstream
    const fallbackPanel = getFallbackBondsPanel();
    if (fallbackPanel && Array.isArray(fallbackPanel.data) && fallbackPanel.data.length > 0) {
      return res.json({
        ...projectSlimBondsPanel(fallbackPanel),
        marketOpen: false,
        isFallback: true,
        cached: true
      });
    }

    const { status, body } = formatUpstreamError(error, 'Error al obtener panel de bonos de BYMA');
    res.status(status).json(body);
  }
});

function validateBymaSymbol(req, res, next) {
  const rawSubpath = (req.originalUrl || req.url || '').split('?')[0];
  const rawSym = String(req.params.symbol || '');
  if (
    hasDangerousPathTokens(rawSubpath) ||
    hasDangerousPathTokens(rawSym) ||
    /[\x00-\x1f\x7f]/.test(rawSym)
  ) {
    return res.status(400).json({
      error: true,
      status: 400,
      message: 'Símbolo BYMA inválido.',
      path: req.originalUrl
    });
  }
  const sym = rawSym.trim();
  const baseSym = sym.replace(/ (24HS|CI|48HS|72HS)$/i, '');
  if (
    !/^[A-Za-z0-9_.-]{1,30}( (24HS|CI|48HS|72HS))?$/i.test(sym) ||
    !/[A-Za-z0-9]/.test(baseSym)
  ) {
    return res.status(400).json({
      error: true,
      status: 400,
      message: 'Símbolo BYMA inválido.',
      path: req.originalUrl
    });
  }
  req.params.symbol = sym;
  next();
}

// Ficha técnica de especie/bono (TTL: 60s)
app.get('/api/byma/bond-info/:symbol', validateBymaSymbol, cacheMiddleware(60), async (req, res, next) => {
  const { symbol } = req.params;
  const cleanSymbol = symbol ? symbol.replace(/\s+(24HS|CI|48HS|72HS)$/i, '').replace(/[DCXYZ]$/, '').trim() : '';

  try {
    const response = await httpClient.post(
      `${BYMA_BASE}/bnown/fichatecnica/especies/general`,
      { symbol: cleanSymbol },
      {
        timeout: httpClient.TIMEOUTS.LIVE_MARKET,
        headers: { 'Content-Type': 'application/json' }
      },
      { retries: 0 }
    );

    if (response.data && Array.isArray(response.data.data) && response.data.data.length > 0) {
      return res.json(response.data);
    }

    // Si responde vacío o sin datos, buscar en el snapshot persistente
    const bond = findFallbackBond(symbol, cleanSymbol);
    if (bond && bond.technicalSheet) {
      return res.json({
        content: { page_number: 1, page_count: 1, page_size: 50, total_elements_count: 1 },
        data: [bond.technicalSheet],
        empty: false,
        isFallback: true
      });
    }

    res.json(response.data);
  } catch (error) {
    if (!error.isCircuitOpen) {
      console.warn(`[BYMA] Error en ficha técnica ${symbol}:`, error.message);
    }

    // Entregar fallback del snapshot si existe
    const bond = findFallbackBond(symbol, cleanSymbol);
    if (bond && bond.technicalSheet) {
      return res.json({
        content: { page_number: 1, page_count: 1, page_size: 50, total_elements_count: 1 },
        data: [bond.technicalSheet],
        empty: false,
        isFallback: true
      });
    }

    const upstreamStatus = error.response?.status;
    const status = upstreamStatus === 400 ? 404 : (upstreamStatus || 502);
    res.status(status).json({
      error: true,
      status,
      message: `Error al obtener ficha técnica del bono ${symbol} de BYMA`,
      details: error.response?.data || error.message
    });
  }
});

// Histórico OHLCV de especie (TTL: 60s)
app.get('/api/byma/historico/:symbol', validateBymaSymbol, cacheMiddleware(60), async (req, res, next) => {
  const { symbol } = req.params;
  const nowUnix = Math.floor(Date.now() / 1000);
  const oneYearAgoUnix = nowUnix - (365 * 24 * 60 * 60);

  // Sanitizar símbolo: asegurar sufijo de liquidación bursátil requerido por el endpoint de BYMA si no está presente
  let bymaSymbol = symbol.trim();
  if (!/\s+(24HS|CI|48HS|72HS)$/i.test(bymaSymbol)) {
    bymaSymbol = `${bymaSymbol} 24HS`;
  }

  const params = {
    resolution: 'D',
    from: oneYearAgoUnix,
    to: nowUnix,
    ...req.query,
    symbol: bymaSymbol
  };

  try {
    const response = await httpClient.get(`${BYMA_BASE}/chart/historical-series/history`, {
      params,
      timeout: httpClient.TIMEOUTS.LIVE_MARKET
    }, { retries: 0 });

    if (response.data && response.data.s === 'ok' && Array.isArray(response.data.c) && response.data.c.length > 0) {
      return res.json(response.data);
    }

    // Si BYMA responde 'no_data', consultar serie histórica persistente en snapshot
    const cleanSym = symbol.replace(/\s+(24HS|CI|48HS|72HS)$/i, '').trim();
    const bond = findFallbackBond(cleanSym, symbol);
    if (bond && bond.historicalSeries && Array.isArray(bond.historicalSeries.c) && bond.historicalSeries.c.length > 0) {
      return res.json({
        ...bond.historicalSeries,
        isFallback: true
      });
    }

    res.json(response.data);
  } catch (error) {
    if (!error.isCircuitOpen) {
      console.warn(`[BYMA] Error en histórico ${symbol}:`, error.message);
    }

    // Entregar fallback del snapshot si existe
    const cleanSym = symbol.replace(/\s+(24HS|CI|48HS|72HS)$/i, '').trim();
    const bond = findFallbackBond(cleanSym, symbol);
    if (bond && bond.historicalSeries && Array.isArray(bond.historicalSeries.c) && bond.historicalSeries.c.length > 0) {
      return res.json({
        ...bond.historicalSeries,
        isFallback: true
      });
    }

    const upstreamStatus = error.response?.status;
    const status = upstreamStatus === 400 ? 404 : (upstreamStatus || 502);
    res.status(status).json({
      error: true,
      status,
      message: `Error al obtener datos históricos de BYMA para ${symbol}`,
      details: error.response?.data || error.message
    });
  }
});

// Indicadores macro y de mercado de bonos (Riesgo País, Dólar MEP implícito y spreads) (TTL: 60s, SWR: 300s)
app.get('/api/byma/indicadores', cacheMiddleware(60, { staleWhileRevalidate: true, staleTtlSeconds: 300 }), async (req, res, next) => {
  try {
    const cachedRiesgoPais = cacheService.get(BYMA_FALLBACK_RIESGO_PAIS_KEY);
    let riesgoPais = cachedRiesgoPais || { valor: 490, fecha: new Date().toISOString().split('T')[0], var: 0 };

    const isValidRiesgoPais = (data) => {
      const val = data?.valor;
      return val !== null && val !== undefined && val !== '' && Number.isFinite(Number(val)) && Number(val) > 0;
    };

    const [rpActualSettled, rpUltimoSettled] = await Promise.allSettled([
      httpClient.get(`${ARGENTINADATOS_BASE}/finanzas/indices/riesgo-pais/actual`, { timeout: 3500 }, { retries: 0 }),
      httpClient.get(`${ARGENTINADATOS_BASE}/finanzas/indices/riesgo-pais/ultimo`, { timeout: 3500 }, { retries: 0 })
    ]);

    if (rpActualSettled.status === 'fulfilled' && isValidRiesgoPais(rpActualSettled.value?.data)) {
      riesgoPais = rpActualSettled.value.data;
      cacheService.set(BYMA_FALLBACK_RIESGO_PAIS_KEY, riesgoPais, cacheService.TTL.FALLBACK_PERSISTENT);
    } else if (rpUltimoSettled.status === 'fulfilled' && isValidRiesgoPais(rpUltimoSettled.value?.data)) {
      riesgoPais = rpUltimoSettled.value.data;
      cacheService.set(BYMA_FALLBACK_RIESGO_PAIS_KEY, riesgoPais, cacheService.TTL.FALLBACK_PERSISTENT);
    } else {
      const actualReason = rpActualSettled.status === 'rejected' ? rpActualSettled.reason?.message : 'sin valor válido';
      const ultimoReason = rpUltimoSettled.status === 'rejected' ? rpUltimoSettled.reason?.message : 'sin valor válido';
      console.warn(`[Indicadores Bonos] Riesgo País no disponible (/actual: ${actualReason}, /ultimo: ${ultimoReason})`);
    }

    const panel = getFallbackBondsPanel();
    const bonds = panel?.data || [];
    const al30 = bonds.find(b => b.symbol === 'AL30') || findFallbackBond('AL30');
    const al30d = bonds.find(b => b.symbol === 'AL30D') || findFallbackBond('AL30D');
    const gd30 = bonds.find(b => b.symbol === 'GD30') || findFallbackBond('GD30');
    const gd30d = bonds.find(b => b.symbol === 'GD30D') || findFallbackBond('GD30D');

    const mepAl30 = (al30 && al30d && al30d.trade > 0) ? (al30.trade / al30d.trade) : 1525.39;
    const mepGd30 = (gd30 && gd30d && gd30d.trade > 0) ? (gd30.trade / gd30d.trade) : 1523.41;
    const spreadCanje = mepAl30 > 0 ? ((mepGd30 - mepAl30) / mepAl30 * 100) : 0;

    res.json({
      riesgoPais,
      mepAl30: Number(mepAl30.toFixed(2)),
      mepGd30: Number(mepGd30.toFixed(2)),
      spreadCanje: Number(spreadCanje.toFixed(2)),
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    console.warn('[Indicadores Bonos] Error general:', error.message);
    const cachedRiesgoPais = cacheService.get(BYMA_FALLBACK_RIESGO_PAIS_KEY);
    res.json({
      riesgoPais: cachedRiesgoPais || { valor: 490, fecha: new Date().toISOString().split('T')[0] },
      mepAl30: 1525.39,
      mepGd30: 1523.41,
      spreadCanje: 0.13,
      timestamp: new Date().toISOString()
    });
  }
});

// ==========================================
// 5. PROXIES ADICIONALES - BCRA & MERCADO
// ==========================================

// Proxy para Estadísticas Cambiarias (Cotizaciones oficiales y divisas) (TTL: 30-60s)
app.use(
  '/api/bcra-cambiarias',
  requireGetOrHead,
  validateProxySubpath(/^\/(Cotizaciones(\/[A-Za-z]{3})?|Maestros\/Divisas)$/, 'Subruta de BCRA Cambiarias no permitida.'),
  cacheMiddleware('LIVE_MARKET'),
  async (req, res, next) => {
  const targetUrl = `${BCRA_CAMBIARIAS_BASE}${req.path}`;
  try {
    const response = await httpClient.request({
      method: req.method,
      url: targetUrl,
      params: req.query,
      data: req.body,
      timeout: httpClient.TIMEOUTS.LIVE_MARKET
    });
    res.json(response.data);
  } catch (error) {
    console.warn(`[BCRA Cambiarias] Error en (${req.path}):`, error.message);
    const status = error.response?.status || 502;
    res.status(status).json({
      status,
      results: {
        fecha: new Date().toISOString().split('T')[0],
        detalle: []
      },
      error: true,
      message: 'No fue posible obtener las cotizaciones cambiarias del BCRA en este momento.'
    });
  }
});

// Proxy para Régimen de Transparencia (Plazos fijos, comisiones, préstamos) (TTL: 30m)
app.use(
  '/api/bcra-transparencia',
  requireGetOrHead,
  validateProxySubpath(
    /^\/(PlazosFijos|PaquetesProductos|Comisiones|CajasAhorros|TarjetasCredito|Prestamos(\/(Personales|Hipotecarios|Prendarios))?)$/,
    'Subruta de BCRA Transparencia no permitida.'
  ),
  cacheMiddleware('TRANSPARENCY', { staleWhileRevalidate: true, staleTtlSeconds: 3600 }),
  async (req, res, next) => {
  const targetUrl = `${BCRA_TRANSPARENCIA_BASE}${req.path}`;
  try {
    const response = await httpClient.request({
      method: req.method,
      url: targetUrl,
      params: req.query,
      data: req.body,
      timeout: httpClient.TIMEOUTS.HEAVY_SERIES
    });
    res.json(response.data);
  } catch (error) {
    console.warn(`[BCRA Transparencia] Error en (${req.path}):`, error.message);
    const status = error.response?.status || 502;
    res.status(status).json({
      status,
      results: [],
      error: true,
      message: 'No fue posible consultar el régimen de transparencia del BCRA.'
    });
  }
});

// ==========================================
// 4b. COMPARADOR DE PRÉSTAMOS HIPOTECARIOS UVA (BANCOS ARGENTINA)
// ==========================================

const HIPOTECARIOS_UVA_DATA = [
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
    codeudores: 'Permite sumar hasta 2 codeudores familiares directos (cónyuge, conviviente, padres, hijos, hermanos)',
    edadLimite: 'Hasta 80 años cumplidos al momento del vencimiento de la última cuota',
    destinos: 'Adquisición de vivienda única y familiar, cambio de vivienda, refacción o ampliación',
    segurosYGastos: 'Seguro de vida bonificado para menores de 65 años; seguro contra incendio 0.05% s/tasación',
    sitioWeb: 'https://www.bna.com.ar'
  },
  {
    id: 'hipotecario',
    entidad: 'Banco Hipotecario',
    linea: 'Crédito Hipotecario UVA Tradicional y Construcción',
    tipo: 'Privado / Mixto',
    tnaClientes: 4.25,
    tnaClientesTexto: 'UVA + 4.25% (1er año, luego 8.50%)',
    tnaNoClientes: 8.5,
    tnaNoClientesTexto: 'UVA + 8.50%',
    plazoMaxAnos: 30,
    plazoMaxMeses: 360,
    ltvMax: 80,
    montoMaximoTexto: 'Hasta USD 250.000 (equivalente en pesos al desembolso)',
    relacionCuotaIngreso: 25,
    destacado: 'Tasa 4.25% primer año y hasta 80% LTV',
    antiguedadDependencia: '1 año en empleo registrado (6 meses si acredita sueldo en Banco Hipotecario)',
    antiguedadIndependiente: '2 años de actividad formal comprobable',
    codeudores: 'Permite sumar ingresos con cónyuge, concubino acreditado o padres',
    edadLimite: 'Hasta 75 años al momento de cancelación final',
    destinos: 'Adquisición de primera y segunda vivienda, construcción, terminación o refacción',
    segurosYGastos: 'Seguro de incendio bonificado con paquete de cuentas',
    sitioWeb: 'https://www.hipotecario.com.ar'
  },
  {
    id: 'ciudad',
    entidad: 'Banco Ciudad',
    linea: 'Hipotecario UVA Casa Propia & Desarrollo Zona Sur',
    tipo: 'Público CABA',
    tnaClientes: 3.5,
    tnaClientesTexto: 'UVA + 3.50% (Zona Sur) / 5.50% (General)',
    tnaNoClientes: 7.5,
    tnaNoClientesTexto: 'UVA + 7.50%',
    plazoMaxAnos: 20,
    plazoMaxMeses: 240,
    ltvMax: 75,
    montoMaximoTexto: 'Hasta $250.000.000 (Aprox. USD 200.000)',
    relacionCuotaIngreso: 25,
    destacado: 'Tasa más baja del mercado: UVA + 3.50% (Zona Sur CABA)',
    antiguedadDependencia: '1 año en relación de dependencia continua',
    antiguedadIndependiente: '1 año profesionales independientes / 2 años comerciantes y oficios',
    codeudores: 'Permite sumar ingresos familiares directos para ampliar la capacidad de pago',
    edadLimite: 'Hasta 75 años a la finalización del crédito',
    destinos: 'Adquisición de vivienda única familiar en CABA y Gran Buenos Aires',
    segurosYGastos: 'Sin comisiones de otorgamiento para primera vivienda',
    sitioWeb: 'https://www.bancociudad.com.ar'
  },
  {
    id: 'santander',
    entidad: 'Banco Santander Argentina',
    linea: 'Super Préstamo Hipotecario UVA Santander',
    tipo: 'Privado',
    tnaClientes: 5.5,
    tnaClientesTexto: 'UVA + 5.50%',
    tnaNoClientes: 7.5,
    tnaNoClientesTexto: 'UVA + 7.50%',
    plazoMaxAnos: 30,
    plazoMaxMeses: 360,
    ltvMax: 75,
    montoMaximoTexto: 'Sin tope de monto máximo (sujeto a score crediticio)',
    relacionCuotaIngreso: 25,
    destacado: 'Sin tope de monto y hasta 30 años de plazo',
    antiguedadDependencia: '6 meses cobrando haberes en Santander o 1 año continuo general',
    antiguedadIndependiente: '2 años de antigüedad en AFIP (Monotributo / RI)',
    codeudores: 'Permite sumar hasta 4 ingresos familiares (titular, cónyuge/conviviente y padres)',
    edadLimite: 'Hasta 75 años cumplidos al vencimiento de la última cuota',
    destinos: 'Compra de vivienda permanente o segunda residencia, terminación y refacción',
    segurosYGastos: 'Seguro de vida e incendio incluídos en la cuota mensual',
    sitioWeb: 'https://www.santander.com.ar'
  },
  {
    id: 'galicia',
    entidad: 'Banco Galicia',
    linea: 'Préstamos Hipotecarios UVA Galicia Casa Propia',
    tipo: 'Privado',
    tnaClientes: 5.5,
    tnaClientesTexto: 'UVA + 5.50%',
    tnaNoClientes: 7.5,
    tnaNoClientesTexto: 'UVA + 7.50%',
    plazoMaxAnos: 30,
    plazoMaxMeses: 360,
    ltvMax: 80,
    montoMaximoTexto: 'Sin tope de monto (determinado por ingresos demostrables)',
    relacionCuotaIngreso: 25,
    destacado: 'Hasta 80% financiación y preaprobación 100% digital',
    antiguedadDependencia: '1 año de antigüedad laboral en relación de dependencia',
    antiguedadIndependiente: '2 años en régimen simplificado o general',
    codeudores: 'Posibilidad de sumar ingresos con hasta 4 familiares directos',
    edadLimite: 'Hasta 75 años al momento de liquidar la última obligación',
    destinos: 'Compra de vivienda permanente o no permanente en todo el país',
    segurosYGastos: 'Bonificación total de gastos de tasación para clientes Eminent',
    sitioWeb: 'https://www.galicia.ar'
  },
  {
    id: 'bbva',
    entidad: 'Banco BBVA Argentina',
    linea: 'Préstamo Hipotecario BBVA UVA Hogar',
    tipo: 'Privado',
    tnaClientes: 6.5,
    tnaClientesTexto: 'UVA + 6.50%',
    tnaNoClientes: 9.5,
    tnaNoClientesTexto: 'UVA + 9.50%',
    plazoMaxAnos: 20,
    plazoMaxMeses: 240,
    ltvMax: 80,
    montoMaximoTexto: 'Sin tope máximo preestablecido',
    relacionCuotaIngreso: 25,
    destacado: 'Financiación hasta el 80% de tasación',
    antiguedadDependencia: '1 año laboral registrado en la empresa actual',
    antiguedadIndependiente: '2 años como trabajador independiente o profesional',
    codeudores: 'Permite sumar ingresos entre cónyuges o convivientes registrados',
    edadLimite: 'Hasta 75 años al cancelar el préstamo',
    destinos: 'Adquisición de vivienda permanente y segunda vivienda',
    segurosYGastos: 'Seguro colectivo de saldos deudores sin recargo por edad hasta 65 años',
    sitioWeb: 'https://www.bbva.com.ar'
  },
  {
    id: 'macro',
    entidad: 'Banco Macro',
    linea: 'Tu Casa Macro - Hipotecario UVA',
    tipo: 'Privado',
    tnaClientes: 5.5,
    tnaClientesTexto: 'UVA + 5.50%',
    tnaNoClientes: 8.5,
    tnaNoClientesTexto: 'UVA + 8.50%',
    plazoMaxAnos: 20,
    plazoMaxMeses: 240,
    ltvMax: 75,
    montoMaximoTexto: 'Sin tope preestablecido',
    relacionCuotaIngreso: 25,
    destacado: 'Cuota/ingreso hasta 30% en segmento Selecta',
    antiguedadDependencia: '12 meses continuos de empleo en blanco',
    antiguedadIndependiente: '2 años de actividad económica ininterrumpida',
    codeudores: 'Permite sumar ingresos con cónyuge o concubino formalmente acreditado',
    edadLimite: 'Hasta 75 años al término del crédito',
    destinos: 'Adquisición de vivienda familiar, ampliación o refacción integral',
    segurosYGastos: 'Coberturas de seguro patrimonial a través de Macro Broker',
    sitioWeb: 'https://www.macro.com.ar'
  },
  {
    id: 'bancor',
    entidad: 'Banco de la Provincia de Córdoba (Bancor)',
    linea: 'Hipotecario Casa Bancor UVA 100%',
    tipo: 'Público Provincial',
    tnaClientes: 4.9,
    tnaClientesTexto: 'UVA + 4.90%',
    tnaNoClientes: 7.9,
    tnaNoClientesTexto: 'UVA + 7.90%',
    plazoMaxAnos: 20,
    plazoMaxMeses: 240,
    ltvMax: 100,
    montoMaximoTexto: 'Hasta $120.000.000 (Aprox. USD 100.000)',
    relacionCuotaIngreso: 25,
    destacado: 'Único banco con financiación hasta el 100% (con seguro de caución)',
    antiguedadDependencia: '1 año de antigüedad comprobada',
    antiguedadIndependiente: '1 año para profesionales, 2 años comerciantes',
    codeudores: 'Acepta suma de ingresos con grupo familiar conviviente',
    edadLimite: 'Hasta 75 años a la fecha de finalización',
    destinos: 'Adquisición, construcción o ampliación de vivienda en Córdoba',
    segurosYGastos: 'Convenio con seguros de caución para financiar el 20% no tradicional',
    sitioWeb: 'https://www.bancor.com.ar'
  },
  {
    id: 'credicoop',
    entidad: 'Banco Credicoop Cooperativo Limitado',
    linea: 'Hipotecario Cooperativo UVA Soluciones Habitacionales',
    tipo: 'Cooperativo',
    tnaClientes: 5.5,
    tnaClientesTexto: 'UVA + 5.50%',
    tnaNoClientes: 7.5,
    tnaNoClientesTexto: 'UVA + 7.50%',
    plazoMaxAnos: 20,
    plazoMaxMeses: 240,
    ltvMax: 70,
    montoMaximoTexto: 'Hasta $200.000.000',
    relacionCuotaIngreso: 30,
    destacado: 'Relación cuota/ingreso más flexible (30%)',
    antiguedadDependencia: '1 año de antigüedad registrada continua',
    antiguedadIndependiente: '2 años en el ejercicio de la profesión u oficio',
    codeudores: 'Permite co-titulares familiares (cónyuge, padres o hijos)',
    edadLimite: 'Hasta 75 años al finalizar el plazo convenido',
    destinos: 'Vivienda única, permanente y de ocupación propia',
    segurosYGastos: 'Tarifas cooperativas en comisiones de tasación y estudio de títulos',
    sitioWeb: 'https://www.bancocredicoop.coop'
  },
  {
    id: 'comafi',
    entidad: 'Banco Comafi',
    linea: 'Préstamos Hipotecarios UVA Comafi Mi Casa',
    tipo: 'Privado',
    tnaClientes: 6.0,
    tnaClientesTexto: 'UVA + 6.00%',
    tnaNoClientes: 9.0,
    tnaNoClientesTexto: 'UVA + 9.00%',
    plazoMaxAnos: 20,
    plazoMaxMeses: 240,
    ltvMax: 75,
    montoMaximoTexto: 'Sin tope de monto predeterminado',
    relacionCuotaIngreso: 25,
    destacado: 'Sin tope y aprobación ágil para clientes con sueldo',
    antiguedadDependencia: '1 año de antigüedad laboral en relación de dependencia',
    antiguedadIndependiente: '2 años para trabajadores independientes y profesionales',
    codeudores: 'Se pueden sumar ingresos con cónyuge o conviviente',
    edadLimite: 'Hasta 75 años al cancelar la deuda',
    destinos: 'Adquisición de vivienda permanente o segunda vivienda',
    segurosYGastos: 'Seguro sobre saldo deudor y seguro de incendio',
    sitioWeb: 'https://www.comafi.com.ar'
  }
];

const DEFAULT_UVA_REFERENCIA = 2196.12;
const HIPOTECARIOS_UVA_CACHE_KEY = 'hipotecarios:live_uva';
const HIPOTECARIOS_UVA_FALLBACK_KEY = 'hipotecarios:last_valid_uva';
const HIPOTECARIOS_LIVE_BANKS_KEY = 'hipotecarios:live_banks';
const HIPOTECARIOS_FALLBACK_BANKS_KEY = 'hipotecarios:last_valid_banks';
const PLAZOS_FIJOS_FALLBACK_PANEL_KEY = 'finanzas:last_valid_pf_panel';
const PLAZOS_FIJOS_FALLBACK_HIST_KEY = 'finanzas:last_valid_pf_hist';
const COTIZACIONES_LIVE_FALLBACK_KEY = 'mercado:last_valid_cotizaciones_live';

function buildCuratedHipotecariosSummary() {
  const enriched = HIPOTECARIOS_UVA_DATA.map((item) => ({
    ...item,
    teaClientes: Number(((Math.pow(1 + (item.tnaClientes / 100) / 12, 12) - 1) * 100).toFixed(2)),
    teaNoClientes: Number(((Math.pow(1 + (item.tnaNoClientes / 100) / 12, 12) - 1) * 100).toFixed(2)),
    cftMaximo: Number((item.tnaClientes + 1.2).toFixed(2)),
    destinosCategorias: ['vivienda_unica', 'segunda_vivienda', 'construccion', 'refaccion'],
    cantidadLineas: 1,
    lineasDetalle: [],
    source: 'curated_fallback'
  }));
  const sorted = [...enriched].sort((a, b) => a.tnaClientes - b.tnaClientes);
  const minBank = sorted[0];
  const plazoMaxSistema = sorted.reduce((m, b) => Math.max(m, b.plazoMaxAnos), 0);
  const bancos30 = sorted.filter((b) => b.plazoMaxAnos >= 30).map((b) => b.entidad);
  const ltvBank = sorted.reduce((best, b) => (!best || b.ltvMax > best.ltvMax ? b : best), null);
  return {
    banks: sorted,
    totalLineasUva: sorted.length,
    fechaUltimaDDJJ: null,
    dataSource: 'curated_fallback',
    resumenMercado: {
      tasaMinClientes: minBank?.tnaClientes || 0,
      teaMinClientes: minBank?.teaClientes || 0,
      bancoTasaMin: minBank?.entidad || '-',
      plazoMaxSistema,
      bancosCon30AnosCount: bancos30.length,
      bancosCon30AnosPreview: bancos30.slice(0, 4),
      ltvMaxSistema: ltvBank?.ltvMax || 0,
      bancoLtvMax: ltvBank?.entidad || '-',
      cuotaIngresoMax: sorted.reduce((m, b) => Math.max(m, b.relacionCuotaIngreso), 0),
      totalEntidades: sorted.length,
      totalLineasUva: sorted.length,
      fechaUltimaDDJJ: null
    }
  };
}

async function resolveLiveUva(bypassCache = false) {
  if (!bypassCache) {
    const cached = cacheService.get(HIPOTECARIOS_UVA_CACHE_KEY);
    if (cached && cached.valor > 100) {
      return cached;
    }
  }

  const indicadoresSnap = cacheService.get(CRIPTOYA_FALLBACK_INDICADORES_KEY);

  // 1. Primario: CriptoYa /uva (timeout 3s, retries: 0)
  try {
    const res = await httpClient.get(`${CRIPTOYA_BASE}/uva`, { timeout: 3000 }, { retries: 0 });
    const val = schemaValidator.sanitizeNumber(res.data?.value ?? res.data?.valor);
    if (val > 100) {
      const result = { valor: Number(val.toFixed(2)), source: 'criptoya' };
      cacheService.set(HIPOTECARIOS_UVA_CACHE_KEY, result, cacheService.TTL.INDICADORES);
      cacheService.set(HIPOTECARIOS_UVA_FALLBACK_KEY, result, cacheService.TTL.FALLBACK_PERSISTENT);
      return result;
    }
  } catch (err) {
    console.warn('[Hipotecarios UVA] Error consultando CriptoYa /uva:', err.message);
  }

  // 2. Secundario: ArgentinaDatos /finanzas/indices/uva (timeout 3s, retries: 0)
  try {
    const res = await httpClient.get(`${ARGENTINADATOS_BASE}/finanzas/indices/uva`, { timeout: 3000 }, { retries: 0 });
    const list = Array.isArray(res.data) ? res.data : [];
    for (let i = list.length - 1; i >= 0; i--) {
      const val = schemaValidator.sanitizeNumber(list[i]?.valor);
      if (val > 100) {
        const result = { valor: Number(val.toFixed(2)), source: 'argentinadatos' };
        cacheService.set(HIPOTECARIOS_UVA_CACHE_KEY, result, cacheService.TTL.INDICADORES);
        cacheService.set(HIPOTECARIOS_UVA_FALLBACK_KEY, result, cacheService.TTL.FALLBACK_PERSISTENT);
        return result;
      }
    }
  } catch (err) {
    console.warn('[Hipotecarios UVA] Error consultando ArgentinaDatos UVA:', err.message);
  }

  // 3. Cache fallback persistente
  const persistent = cacheService.get(HIPOTECARIOS_UVA_FALLBACK_KEY);
  if (persistent && persistent.valor > 100) {
    return { valor: persistent.valor, source: 'cache_fallback' };
  }
  if (indicadoresSnap?.uva?.valor > 100) {
    return { valor: indicadoresSnap.uva.valor, source: 'cache_fallback' };
  }

  // 4. Default seguro
  return { valor: DEFAULT_UVA_REFERENCIA, source: 'default_fallback' };
}

async function resolveLiveHipotecarios(bypassCache = false) {
  if (!bypassCache) {
    const cached = cacheService.get(HIPOTECARIOS_LIVE_BANKS_KEY);
    if (cached && Array.isArray(cached.banks) && cached.banks.length >= 10) {
      return cached;
    }
  }

  // 1. Fuente primaria oficial: Régimen de Transparencia del BCRA (/transparencia/v1.0/Prestamos/Hipotecarios)
  try {
    const res = await httpClient.get(`${BCRA_TRANSPARENCIA_BASE}/Prestamos/Hipotecarios`, { timeout: 6000 }, { retries: 0 });
    const rows = Array.isArray(res.data?.results) ? res.data.results : (Array.isArray(res.data) ? res.data : []);
    if (rows.length > 0) {
      const normalized = schemaValidator.normalizeBcraHipotecarios(rows, HIPOTECARIOS_UVA_DATA);
      if (normalized.banks && normalized.banks.length >= 10) {
        const result = {
          ...normalized,
          dataSource: 'bcra_transparencia_live'
        };
        cacheService.set(HIPOTECARIOS_LIVE_BANKS_KEY, result, cacheService.TTL.TRANSPARENCY);
        cacheService.set(HIPOTECARIOS_FALLBACK_BANKS_KEY, result, cacheService.TTL.FALLBACK_PERSISTENT);
        return result;
      }
    }
  } catch (err) {
    console.warn('[Hipotecarios BCRA] No se pudo consultar /Prestamos/Hipotecarios en vivo, usando respaldo:', err.message);
  }

  // 2. Snapshot persistente en memoria (7 días)
  const persistent = cacheService.get(HIPOTECARIOS_FALLBACK_BANKS_KEY);
  if (persistent && Array.isArray(persistent.banks) && persistent.banks.length >= 10) {
    return {
      ...persistent,
      dataSource: 'cache_fallback'
    };
  }

  // 3. Catálogo curado de contingencia
  return buildCuratedHipotecariosSummary();
}

app.get('/api/transparencia/hipotecarios', cacheMiddleware('TRANSPARENCY', { staleWhileRevalidate: true, staleTtlSeconds: 3600 }), async (req, res) => {
  const bypassCache = isBypassRequested(req);
  const [uva, hipo] = await Promise.all([
    resolveLiveUva(bypassCache),
    resolveLiveHipotecarios(bypassCache)
  ]);
  res.json({
    status: 200,
    timestamp: new Date().toISOString(),
    totalEntidades: hipo.banks.length,
    totalLineasUva: hipo.totalLineasUva,
    fechaUltimaDDJJ: hipo.fechaUltimaDDJJ,
    dataSource: hipo.dataSource,
    valorUvaReferencia: uva.valor,
    uvaSource: uva.source,
    resumenMercado: hipo.resumenMercado,
    banks: hipo.banks,
    results: hipo.banks
  });
});

// Tarjetas de Crédito normalizadas desde BCRA Transparencia v1.0 (TTL: 30m, SWR: 1h, fallback persistente 7d y HTTP 200 en frío)
app.get('/api/transparencia/tarjetas', cacheMiddleware('TRANSPARENCY', { staleWhileRevalidate: true, staleTtlSeconds: 3600 }), async (req, res) => {
  try {
    const response = await httpClient.get(`${BCRA_TRANSPARENCIA_BASE}/TarjetasCredito`, {
      timeout: httpClient.TIMEOUTS.HEAVY_SERIES
    }, { retries: 0 });
    const rows = Array.isArray(response.data?.results) ? response.data.results : (Array.isArray(response.data) ? response.data : []);
    if (rows.length > 0) {
      const normalized = schemaValidator.normalizeBcraTarjetas(rows);
      const payload = {
        status: 200,
        totalEntidades: normalized.totalEntidades,
        totalProductos: normalized.totalProductos,
        results: normalized.results,
        isFallback: false,
        timestamp: new Date().toISOString()
      };
      cacheService.set(TRANSPARENCIA_TARJETAS_FALLBACK_KEY, payload, cacheService.TTL.FALLBACK_PERSISTENT);
      return res.json(payload);
    }
  } catch (error) {
    console.warn('[Transparencia Tarjetas] Error consultando BCRA:', error.message);
  }

  const snap = cacheService.get(TRANSPARENCIA_TARJETAS_FALLBACK_KEY);
  if (snap) {
    return res.json({ ...snap, isFallback: true, cached: true, timestamp: new Date().toISOString() });
  }
  return res.json({
    status: 200,
    totalEntidades: 0,
    totalProductos: 0,
    results: [],
    isFallback: true,
    timestamp: new Date().toISOString()
  });
});

// Préstamos Prendarios normalizados desde BCRA Transparencia v1.0 (TTL: 30m, SWR: 1h, fallback persistente 7d y HTTP 200 en frío)
app.get('/api/transparencia/prendarios', cacheMiddleware('TRANSPARENCY', { staleWhileRevalidate: true, staleTtlSeconds: 3600 }), async (req, res) => {
  try {
    const response = await httpClient.get(`${BCRA_TRANSPARENCIA_BASE}/Prestamos/Prendarios`, {
      timeout: httpClient.TIMEOUTS.HEAVY_SERIES
    }, { retries: 0 });
    const rows = Array.isArray(response.data?.results) ? response.data.results : (Array.isArray(response.data) ? response.data : []);
    if (rows.length > 0) {
      const normalized = schemaValidator.normalizeBcraPrendarios(rows);
      const payload = {
        status: 200,
        totalEntidades: normalized.totalEntidades,
        totalLineas: normalized.totalLineas,
        results: normalized.results,
        isFallback: false,
        timestamp: new Date().toISOString()
      };
      cacheService.set(TRANSPARENCIA_PRENDARIOS_FALLBACK_KEY, payload, cacheService.TTL.FALLBACK_PERSISTENT);
      return res.json(payload);
    }
  } catch (error) {
    console.warn('[Transparencia Prendarios] Error consultando BCRA:', error.message);
  }

  const snap = cacheService.get(TRANSPARENCIA_PRENDARIOS_FALLBACK_KEY);
  if (snap) {
    return res.json({ ...snap, isFallback: true, cached: true, timestamp: new Date().toISOString() });
  }
  return res.json({
    status: 200,
    totalEntidades: 0,
    totalLineas: 0,
    results: [],
    isFallback: true,
    timestamp: new Date().toISOString()
  });
});

// Cajas de Ahorro normalizadas desde BCRA Transparencia v1.0 (TTL: 30m, SWR: 1h, fallback persistente 7d y HTTP 200 en frío)
app.get('/api/transparencia/cajas-ahorro', cacheMiddleware('TRANSPARENCY', { staleWhileRevalidate: true, staleTtlSeconds: 3600 }), async (req, res) => {
  try {
    const response = await httpClient.get(`${BCRA_TRANSPARENCIA_BASE}/CajasAhorros`, {
      timeout: httpClient.TIMEOUTS.HEAVY_SERIES
    }, { retries: 0 });
    const rows = Array.isArray(response.data?.results) ? response.data.results : (Array.isArray(response.data) ? response.data : []);
    if (rows.length > 0) {
      const normalized = schemaValidator.normalizeBcraCajasAhorro(rows);
      const payload = {
        status: 200,
        totalEntidades: normalized.totalEntidades,
        results: normalized.results,
        isFallback: false,
        timestamp: new Date().toISOString()
      };
      cacheService.set(TRANSPARENCIA_CAJAS_FALLBACK_KEY, payload, cacheService.TTL.FALLBACK_PERSISTENT);
      return res.json(payload);
    }
  } catch (error) {
    console.warn('[Transparencia Cajas de Ahorro] Error consultando BCRA:', error.message);
  }

  const snap = cacheService.get(TRANSPARENCIA_CAJAS_FALLBACK_KEY);
  if (snap) {
    return res.json({ ...snap, isFallback: true, cached: true, timestamp: new Date().toISOString() });
  }
  return res.json({
    status: 200,
    totalEntidades: 0,
    results: [],
    isFallback: true,
    timestamp: new Date().toISOString()
  });
});

function validateBcraDeudoresIdentifier(req, res, next) {
  const pathParts = req.path.split('/').filter(Boolean);
  const rawIdentifier = pathParts[pathParts.length - 1] || '';
  let rawDecoded = '';
  try {
    rawDecoded = decodeURIComponent(rawIdentifier);
  } catch {
    rawDecoded = rawIdentifier;
  }

  if (
    hasDangerousPathTokens(rawIdentifier) ||
    hasDangerousPathTokens(rawDecoded) ||
    /[\x00-\x1f\x7f]/.test(rawIdentifier) ||
    /[\x00-\x1f\x7f]/.test(rawDecoded)
  ) {
    return res.status(400).json({
      status: 400,
      results: {
        identificacion: rawDecoded.trim(),
        tieneDeuda: false,
        peorSituacion: 1,
        entidades: [],
        chequesRechazados: []
      },
      error: true,
      message: 'La identificación o CUIT ingresado contiene caracteres inválidos.'
    });
  }

  const decodedIdentifier = rawDecoded.trim();
  if (
    rawDecoded.length > 30 ||
    decodedIdentifier.length < 1 ||
    decodedIdentifier.length > 30 ||
    /[^0-9 -]/.test(decodedIdentifier) ||
    !/\d/.test(decodedIdentifier)
  ) {
    return res.status(400).json({
      status: 400,
      results: {
        identificacion: decodedIdentifier,
        tieneDeuda: false,
        peorSituacion: 1,
        entidades: [],
        chequesRechazados: []
      },
      error: true,
      message: 'La identificación o CUIT ingresado contiene caracteres inválidos.'
    });
  }

  res.locals.decodedIdentifier = decodedIdentifier;
  next();
}

// Proxy para Central de Deudores con normalización de HTTP 404 a situación limpia (TTL: 5m)
app.use(
  '/api/bcra-deudores',
  requireGetOrHead,
  validateProxySubpath(/^\/Deudas(\/(Historicas|ChequesRechazados))?\/[^/]+$/, 'Subruta de BCRA Deudores no permitida.'),
  validateBcraDeudoresIdentifier,
  cacheMiddleware('IDENTIFIER_QUERY'),
  async (req, res, next) => {
  const isChequesRechazados = req.path.includes('/ChequesRechazados');
  const decodedIdentifier = res.locals.decodedIdentifier || '';
  const cleanDigits = decodedIdentifier.replace(/\D/g, '');
  const isStandardCuit = cleanDigits.length === 11;
  const targetUrl = `${BCRA_DEUDORES_BASE}${req.path}`;

  try {
    const response = await httpClient.request({
      method: req.method,
      url: targetUrl,
      params: req.query,
      data: req.body,
      timeout: httpClient.TIMEOUTS.HEAVY_SERIES
    });
    res.json(response.data);
  } catch (error) {
    const upstreamStatus = error.response?.status;

    // Normalización de 404 del BCRA ("No se encontró datos" = situación impecable sin deuda / sin cheques)
    if (upstreamStatus === 404) {
      if (isChequesRechazados) {
        return res.json({
          status: 200,
          results: {
            identificacion: Number(cleanDigits) || decodedIdentifier,
            denominacion: "SIN CHEQUES RECHAZADOS",
            chequesRechazados: [],
            tieneChequesRechazados: false,
            mensaje: "No se registran cheques rechazados para la identificación ingresada."
          }
        });
      }

      // Consulta de Deudas regular o histórica (404 significa que no registra deudas en la base del BCRA)
      return res.json({
        status: 200,
        results: {
          identificacion: Number(cleanDigits) || decodedIdentifier,
          denominacion: "SIN DEUDAS REGISTRADAS (SITUACIÓN 1)",
          periodos: [],
          tieneDeuda: false,
          peorSituacion: 1,
          situacion: 1,
          totalDeuda: 0,
          entidades: [],
          chequesRechazados: [],
          mensaje: "No se registran deudas en el sistema financiero (Situación 1 Normal)."
        }
      });
    }

    console.warn(`[BCRA Deudores] Error en (${req.path}):`, error.message);
    const status = (!isStandardCuit && (upstreamStatus === 400 || upstreamStatus === 429 || upstreamStatus === 502 || !upstreamStatus)) ? 400 : (upstreamStatus || 502);
    res.status(status).json({
      status,
      results: {
        identificacion: Number(cleanDigits) || decodedIdentifier,
        tieneDeuda: false,
        peorSituacion: 1,
        entidades: [],
        chequesRechazados: []
      },
      error: true,
      message: error.response?.data?.errorMessages?.[0] || 'Error al consultar la Central de Deudores del BCRA.'
    });
  }
});

// Proxy para Cheques Denunciados con normalización de 404 (TTL: 5m)
app.use(
  '/api/bcra-cheques',
  requireGetOrHead,
  validateProxySubpath(/^\/denunciados\/\d{1,5}\/\d{1,12}$/, 'Subruta de BCRA Cheques no permitida.'),
  cacheMiddleware('IDENTIFIER_QUERY'),
  async (req, res, next) => {
  const targetUrl = `${BCRA_CHEQUES_BASE}${req.path}`;
  try {
    const response = await httpClient.request({
      method: req.method,
      url: targetUrl,
      params: req.query,
      data: req.body,
      timeout: httpClient.TIMEOUTS.HEAVY_SERIES
    });
    res.json(response.data);
  } catch (error) {
    const upstreamStatus = error.response?.status;
    const pathParts = req.path.split('/').filter(Boolean);
    const numeroCheque = pathParts[pathParts.length - 1] || '0';

    // Normalización de 404 del BCRA ("Sin denuncia de extravío o robo")
    if (upstreamStatus === 404) {
      return res.json({
        status: 200,
        results: {
          numeroCheque: Number(numeroCheque) || numeroCheque,
          denunciado: false,
          causal: null,
          mensaje: "El cheque no registra denuncia por extravío, robo o adulteración."
        }
      });
    }

    console.warn(`[BCRA Cheques] Error en (${req.path}):`, error.message);
    const status = upstreamStatus || 502;
    res.status(status).json({
      status,
      results: {
        numeroCheque: Number(numeroCheque) || numeroCheque,
        denunciado: false,
        causal: null
      },
      error: true,
      message: error.response?.data?.errorMessages?.[0] || 'Error al consultar cheques denunciados en el BCRA.'
    });
  }
});

// Proxy para DolarApi (Cotizaciones de dólares y divisas en vivo) (TTL: 30s)
app.use(
  '/api/mercado-dolarapi',
  requireGetOrHead,
  validateProxySubpath(
    /^\/(dolares(\/(oficial|blue|bolsa|contadoconliqui|tarjeta|mayorista|cripto))?|cotizaciones(\/(usd|eur|brl|clp|uyu))?)$/,
    'Subruta de DolarApi no permitida.'
  ),
  cacheMiddleware('LIVE_MARKET'),
  async (req, res, next) => {
  const targetUrl = `${DOLARAPI_BASE}${req.path}`;
  try {
    const response = await httpClient.request({
      method: req.method,
      url: targetUrl,
      params: req.query,
      data: req.body,
      timeout: httpClient.TIMEOUTS.LIVE_MARKET
    });
    res.json(response.data);
  } catch (error) {
    console.warn(`[DolarApi] Error en (${req.path}):`, error.message);
    const { status, body } = formatUpstreamError(error, 'Error al consultar cotizaciones de DolarApi');
    res.status(status).json(body);
  }
});

// Proxy para ArgentinaDatos (Series históricas de inflación, dólar, UVA, CER, tasas, cauciones) (TTL: 1h)
app.use(
  '/api/argentinadatos',
  requireGetOrHead,
  validateProxySubpath(
    /^\/(cotizaciones\/dolares(\/(oficial|blue|bolsa|contadoconliqui|tarjeta|mayorista|cripto))?|finanzas\/(indices\/(inflacion|inflacionInteranual|uva|cer|riesgo-pais(\/(ultimo|actual))?)|tasas\/(plazoFijo|plazoFijoUsd|depositos30Dias|plazoFijoPrecancelable|plazoFijoUvaPagoPeriodico)|cauciones\/(ars|usd)|cuentas-remuneradas-usd|rendimientos))$/,
    'Subruta de ArgentinaDatos no permitida.'
  ),
  cacheMiddleware('HISTORICAL_SERIES'),
  async (req, res, next) => {
  const targetUrl = `${ARGENTINADATOS_BASE}${req.path}`;
  try {
    const response = await httpClient.request({
      method: req.method,
      url: targetUrl,
      params: req.query,
      data: req.body,
      timeout: httpClient.TIMEOUTS.HEAVY_SERIES
    });
    res.json(response.data);
  } catch (error) {
    console.warn(`[ArgentinaDatos] Error en (${req.path}):`, error.message);
    const { status, body } = formatUpstreamError(error, 'Error al consultar series históricas de ArgentinaDatos');
    res.status(status).json(body);
  }
});

// ==========================================
// 5b. ENDPOINTS CONSOLIDADOS: COTIZACIONES LIVE & PLAZOS FIJOS 360°
// ==========================================

const SERVER_LIQUID_TICKERS = new Set(['AL30', 'GD30', 'GGAL', 'YPFD', 'PAMP', 'BMA', 'BBAR']);

function computeLiquidMedianFromData912(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return 0;
  const liquid = [];
  const all = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (!r || typeof r !== 'object') continue;
    const val = schemaValidator.sanitizeNumber(
      r.CCL_mark ?? r.CCL_close ?? r.MEP_mark ?? r.MEP_close ?? r.mark ?? r.close ?? r.price ?? r.valor,
      0
    );
    if (val > 0) {
      all.push(val);
      const ticker = String(r.ticker || r.symbol || r.ticker_ar || '').toUpperCase().replace(/\s+.*$/, '');
      if (SERVER_LIQUID_TICKERS.has(ticker)) liquid.push(val);
    }
  }
  const pool = liquid.length > 0 ? liquid : all;
  if (pool.length === 0) return 0;
  pool.sort((a, b) => a - b);
  const mid = Math.floor(pool.length / 2);
  const med = pool.length % 2 !== 0 ? pool[mid] : (pool[mid - 1] + pool[mid]) / 2;
  return Number(med.toFixed(2));
}

// Snapshot consolidado de cotizaciones en tiempo real (TTL: 15s, SWR: 120s, bypass con ?nocache=true)
app.get('/api/mercado/cotizaciones-live', cacheMiddleware(15, { staleWhileRevalidate: true, staleTtlSeconds: 120 }), async (req, res) => {
  try {
    const [
      dolarApiDolaresRes,
      dolarApiCotizRes,
      criptoYaRes,
      data912MepRes,
      data912CclRes,
      bcraCambRes
    ] = await Promise.allSettled([
      httpClient.get(`${DOLARAPI_BASE}/dolares`, { timeout: 4500 }, { retries: 0 }),
      httpClient.get(`${DOLARAPI_BASE}/cotizaciones`, { timeout: 4500 }, { retries: 0 }),
      httpClient.get(`${CRIPTOYA_BASE}/dolar`, { timeout: 4500 }, { retries: 0 }),
      httpClient.get(`${DATA912_BASE}/mep`, { timeout: 4500 }, { retries: 0 }),
      httpClient.get(`${DATA912_BASE}/ccl`, { timeout: 4500 }, { retries: 0 }),
      httpClient.get(`${BCRA_CAMBIARIAS_BASE}/Cotizaciones`, { timeout: 4500 }, { retries: 0 })
    ]);

    const dolarList = dolarApiDolaresRes.status === 'fulfilled' && Array.isArray(dolarApiDolaresRes.value.data)
      ? dolarApiDolaresRes.value.data
      : [];
    const cotizList = dolarApiCotizRes.status === 'fulfilled' && Array.isArray(dolarApiCotizRes.value.data)
      ? dolarApiCotizRes.value.data
      : [];
    const criptoNorm = criptoYaRes.status === 'fulfilled'
      ? schemaValidator.normalizeDolarData(criptoYaRes.value.data)
      : null;
    const mep912 = data912MepRes.status === 'fulfilled'
      ? computeLiquidMedianFromData912(data912MepRes.value.data)
      : 0;
    const ccl912 = data912CclRes.status === 'fulfilled'
      ? computeLiquidMedianFromData912(data912CclRes.value.data)
      : 0;
    const bcraDet = bcraCambRes.status === 'fulfilled'
      ? (Array.isArray(bcraCambRes.value.data?.results?.detalle)
          ? bcraCambRes.value.data.results.detalle
          : (Array.isArray(bcraCambRes.value.data?.results) ? bcraCambRes.value.data.results : []))
      : [];

    const byCasa = new Map(dolarList.map((d) => [String(d?.casa || '').toLowerCase(), d]));
    const byMoneda = new Map(cotizList.map((c) => [String(c?.moneda || '').toUpperCase(), c]));
    const findBcraCurr = (code) => bcraDet.find((d) => String(d?.codigoMoneda || '').toUpperCase() === code);

    const pickVal = (...vals) => {
      for (const v of vals) {
        const n = schemaValidator.sanitizeNumber(v, 0);
        if (n > 0) return Number(n.toFixed(2));
      }
      return 0;
    };

    const dOficial = byCasa.get('oficial');
    const dBlue = byCasa.get('blue');
    const dBolsa = byCasa.get('bolsa');
    const dCcl = byCasa.get('contadoconliqui');
    const dMayorista = byCasa.get('mayorista');
    const dTarjeta = byCasa.get('tarjeta');
    const dCripto = byCasa.get('cripto');
    const cEur = byMoneda.get('EUR');
    const cBrl = byMoneda.get('BRL');
    const bUsd = findBcraCurr('USD');
    const bEur = findBcraCurr('EUR');
    const bBrl = findBcraCurr('BRL');

    const oficial = pickVal(dOficial?.venta, criptoNorm?.oficial?.venta, criptoNorm?.oficial?.precio);
    const blueCompra = pickVal(dBlue?.compra, criptoNorm?.blue?.compra);
    const blueVenta = pickVal(dBlue?.venta, criptoNorm?.blue?.venta, criptoNorm?.blue?.precio);
    const mep = pickVal(mep912, dBolsa?.venta, criptoNorm?.mep?.venta, criptoNorm?.mep?.precio);
    const ccl = pickVal(ccl912, dCcl?.venta, criptoNorm?.ccl?.venta, criptoNorm?.ccl?.precio);
    const mayorista = pickVal(dMayorista?.venta, bUsd?.tipoCotizacion, bUsd?.tipoCambioVendedor, criptoNorm?.mayorista?.precio);
    const tarjeta = pickVal(dTarjeta?.venta, criptoNorm?.tarjeta?.precio);
    const cripto = pickVal(dCripto?.venta, criptoNorm?.cripto?.venta, criptoNorm?.cripto?.precio);
    const euro = pickVal(cEur?.venta, bEur?.tipoCotizacion, bEur?.tipoCambioVendedor);
    const real = pickVal(cBrl?.venta, bBrl?.tipoCotizacion, bBrl?.tipoCambioVendedor);

    const hasAnyLive = oficial > 0 || mep > 0 || blueVenta > 0 || ccl > 0;
    if (!hasAnyLive) {
      const snap = cacheService.get(COTIZACIONES_LIVE_FALLBACK_KEY);
      if (snap) {
        return res.json({
          ...snap,
          isFallback: true,
          cached: true,
          fetchedAt: new Date().toISOString()
        });
      }
    }

    const calcBrechaPct = (val, base) => (val > 0 && base > 0 ? Number((((val - base) / base) * 100).toFixed(2)) : 0);

    const payload = {
      status: 200,
      live: {
        oficial,
        oficialCompra: pickVal(dOficial?.compra, criptoNorm?.oficial?.compra),
        blue: blueVenta,
        blueCompra,
        blueVenta,
        mep,
        ccl,
        mayorista,
        tarjeta,
        cripto,
        euro,
        real
      },
      brechas: {
        mepVsOficial: calcBrechaPct(mep, oficial),
        cclVsOficial: calcBrechaPct(ccl, oficial),
        blueVsOficial: calcBrechaPct(blueVenta, oficial),
        criptoVsOficial: calcBrechaPct(cripto, oficial)
      },
      sources: {
        oficial: dOficial?.venta > 0 ? 'DolarApi' : (criptoNorm?.oficial?.venta > 0 ? 'CriptoYa' : 'N/A'),
        blue: dBlue?.venta > 0 ? 'DolarApi' : (criptoNorm?.blue?.venta > 0 ? 'CriptoYa' : 'N/A'),
        mep: mep912 > 0 ? 'Data912' : (dBolsa?.venta > 0 ? 'DolarApi' : (criptoNorm?.mep?.venta > 0 ? 'CriptoYa' : 'N/A')),
        ccl: ccl912 > 0 ? 'Data912' : (dCcl?.venta > 0 ? 'DolarApi' : (criptoNorm?.ccl?.venta > 0 ? 'CriptoYa' : 'N/A')),
        mayorista: dMayorista?.venta > 0 ? 'DolarApi' : (bUsd ? 'BCRA' : 'CriptoYa'),
        cripto: dCripto?.venta > 0 ? 'DolarApi' : (criptoNorm?.cripto?.venta > 0 ? 'CriptoYa' : 'N/A'),
        divisas: (cEur || cBrl) ? 'DolarApi' : ((bEur || bBrl) ? 'BCRA' : 'N/A')
      },
      updatedAt: dBlue?.fechaActualizacion || dBolsa?.fechaActualizacion || dOficial?.fechaActualizacion || new Date().toISOString(),
      fetchedAt: new Date().toISOString(),
      isFallback: false
    };

    if (hasAnyLive) {
      cacheService.set(COTIZACIONES_LIVE_FALLBACK_KEY, payload, cacheService.TTL.FALLBACK_PERSISTENT);
    }

    res.json(payload);
  } catch (error) {
    console.warn('[Cotizaciones Live] Error consolidando cotizaciones:', error.message);
    const snap = cacheService.get(COTIZACIONES_LIVE_FALLBACK_KEY);
    if (snap) {
      return res.json({
        ...snap,
        isFallback: true,
        cached: true,
        fetchedAt: new Date().toISOString()
      });
    }
    const { status, body } = formatUpstreamError(error, 'Error al consolidar cotizaciones en vivo');
    res.status(status).json(body);
  }
});

// Panel consolidado de Plazos Fijos actuales (bancos TNA Clientes/No Clientes + UVA Precancelable + USD + Referencias BCRA)
app.get('/api/finanzas/plazos-fijos/panel', cacheMiddleware('TRANSPARENCY', { staleWhileRevalidate: true, staleTtlSeconds: 1800 }), async (req, res) => {
  try {
    const [argPfRes, argPrecRes, bcra12Res, bcra7Res, bcra44Res, argPfUsdRes, argCuentasUsdRes] = await Promise.allSettled([
      httpClient.get(`${ARGENTINADATOS_BASE}/finanzas/tasas/plazoFijo`, { timeout: 6000 }, { retries: 0 }),
      httpClient.get(`${ARGENTINADATOS_BASE}/finanzas/tasas/plazoFijoPrecancelable`, { timeout: 6000 }, { retries: 0 }),
      httpClient.get(`${BCRA_MONETARIAS_BASE}/Monetarias/12`, { params: { limit: 1 }, timeout: 5000 }, { retries: 0 }),
      httpClient.get(`${BCRA_MONETARIAS_BASE}/Monetarias/7`, { params: { limit: 1 }, timeout: 5000 }, { retries: 0 }),
      httpClient.get(`${BCRA_MONETARIAS_BASE}/Monetarias/44`, { params: { limit: 1 }, timeout: 5000 }, { retries: 0 }),
      httpClient.get(`${ARGENTINADATOS_BASE}/finanzas/tasas/plazoFijoUsd`, { timeout: 6000 }, { retries: 0 }),
      httpClient.get(`${ARGENTINADATOS_BASE}/finanzas/cuentas-remuneradas-usd`, { timeout: 6000 }, { retries: 0 })
    ]);

    const argPfList = argPfRes.status === 'fulfilled' && Array.isArray(argPfRes.value.data) ? argPfRes.value.data : [];
    const argPrecList = argPrecRes.status === 'fulfilled' && Array.isArray(argPrecRes.value.data) ? argPrecRes.value.data : [];
    const argPfUsdList = argPfUsdRes.status === 'fulfilled' && Array.isArray(argPfUsdRes.value.data) ? argPfUsdRes.value.data : [];
    const argCuentasUsdList = argCuentasUsdRes.status === 'fulfilled' && Array.isArray(argCuentasUsdRes.value.data) ? argCuentasUsdRes.value.data : [];

    let bcraFallbackList = [];
    if (argPfList.length === 0) {
      try {
        const bcraPf = await httpClient.get(`${BCRA_TRANSPARENCIA_BASE}/PlazosFijos`, { timeout: 8000 }, { retries: 0 });
        bcraFallbackList = Array.isArray(bcraPf.data?.results) ? bcraPf.data.results : [];
      } catch (e) {
        console.warn('[Plazos Fijos Panel] Fallback BCRA también falló:', e.message);
      }
    }

    const panel = schemaValidator.normalizePlazosFijosPanel(argPfList, bcraFallbackList, argPrecList);
    const plazosFijosUsd = schemaValidator.normalizePlazosFijosUsd(argPfUsdList);
    const cuentasRemuneradasUsd = schemaValidator.normalizeCuentasRemuneradasUsd(argCuentasUsdList);

    const pickLatestBcra = (settled) => {
      if (settled.status !== 'fulfilled') return { valor: 0, fecha: null };
      const det = settled.value.data?.results?.[0]?.detalle;
      const item = Array.isArray(det) && det.length > 0 ? det[0] : null;
      return {
        valor: schemaValidator.sanitizeNumber(item?.valor, 0),
        fecha: item?.fecha || null
      };
    };

    const ref30d = pickLatestBcra(bcra12Res);
    const refBadlar = pickLatestBcra(bcra7Res);
    const refTamar = pickLatestBcra(bcra44Res);

    if (panel.tradicionales.length === 0) {
      const snap = cacheService.get(PLAZOS_FIJOS_FALLBACK_PANEL_KEY);
      if (snap) {
        return res.json({
          ...snap,
          plazosFijosUsd: plazosFijosUsd.length > 0 ? plazosFijosUsd : (snap.plazosFijosUsd || []),
          cuentasRemuneradasUsd: cuentasRemuneradasUsd.length > 0 ? cuentasRemuneradasUsd : (snap.cuentasRemuneradasUsd || []),
          isFallback: true,
          cached: true,
          timestamp: new Date().toISOString()
        });
      }
    }

    const responsePayload = {
      status: 200,
      source: panel.source,
      totalEntidades: panel.tradicionales.length,
      tradicionales: panel.tradicionales,
      results: panel.tradicionales,
      precancelablesUva: panel.precancelablesUva,
      plazosFijosUsd,
      cuentasRemuneradasUsd,
      referencias: {
        depositos30d: ref30d.valor,
        fechaDepositos30d: ref30d.fecha,
        badlar: refBadlar.valor,
        fechaBadlar: refBadlar.fecha,
        tamar: refTamar.valor,
        fechaTamar: refTamar.fecha
      },
      timestamp: new Date().toISOString(),
      isFallback: false
    };

    if (panel.tradicionales.length > 0) {
      cacheService.set(PLAZOS_FIJOS_FALLBACK_PANEL_KEY, responsePayload, cacheService.TTL.FALLBACK_PERSISTENT);
    }

    res.json(responsePayload);
  } catch (error) {
    console.warn('[Plazos Fijos Panel] Error general:', error.message);
    const snap = cacheService.get(PLAZOS_FIJOS_FALLBACK_PANEL_KEY);
    if (snap) {
      return res.json({ ...snap, isFallback: true, cached: true, timestamp: new Date().toISOString() });
    }
    const { status, body } = formatUpstreamError(error, 'Error al obtener panel consolidado de plazos fijos');
    res.status(status).json(body);
  }
});

// Histórico consolidado de tasas de Plazo Fijo 30d, BADLAR, TAMAR y cruce mensual vs. Inflación (TTL: 1h, SWR: 2h)
app.get('/api/finanzas/plazos-fijos/historico', cacheMiddleware('HISTORICAL_SERIES', { staleWhileRevalidate: true, staleTtlSeconds: 7200 }), async (req, res) => {
  try {
    const [dep30Res, bcra12Res, bcra7Res, bcra44Res, infRes] = await Promise.allSettled([
      httpClient.get(`${ARGENTINADATOS_BASE}/finanzas/tasas/depositos30Dias`, { timeout: 8000 }, { retries: 0 }),
      httpClient.get(`${BCRA_MONETARIAS_BASE}/Monetarias/12`, { params: { limit: 90 }, timeout: 6000 }, { retries: 0 }),
      httpClient.get(`${BCRA_MONETARIAS_BASE}/Monetarias/7`, { params: { limit: 1500 }, timeout: 8000 }, { retries: 0 }),
      httpClient.get(`${BCRA_MONETARIAS_BASE}/Monetarias/44`, { params: { limit: 1500 }, timeout: 8000 }, { retries: 0 }),
      httpClient.get(`${ARGENTINADATOS_BASE}/finanzas/indices/inflacion`, { timeout: 8000 }, { retries: 0 })
    ]);

    const extractDetalle = (settled) => {
      if (settled.status !== 'fulfilled') return [];
      const d = settled.value.data;
      if (Array.isArray(d?.results?.[0]?.detalle)) return d.results[0].detalle;
      return Array.isArray(d) ? d : [];
    };

    const normalized = schemaValidator.normalizePlazosFijosHistorico({
      depositos30d: dep30Res.status === 'fulfilled' && Array.isArray(dep30Res.value.data) ? dep30Res.value.data : [],
      bcraVar12: extractDetalle(bcra12Res),
      badlar: extractDetalle(bcra7Res),
      tamar: extractDetalle(bcra44Res),
      inflacion: infRes.status === 'fulfilled' && Array.isArray(infRes.value.data) ? infRes.value.data : []
    });

    if (normalized.diario.length === 0) {
      const snap = cacheService.get(PLAZOS_FIJOS_FALLBACK_HIST_KEY);
      if (snap) {
        return res.json({ ...snap, isFallback: true, cached: true, timestamp: new Date().toISOString() });
      }
    }

    const payload = {
      status: 200,
      count: normalized.diario.length,
      diario: normalized.diario,
      mensualVsInflacion: normalized.mensualVsInflacion,
      resumen: normalized.resumen,
      timestamp: new Date().toISOString(),
      isFallback: false
    };

    if (normalized.diario.length > 0) {
      cacheService.set(PLAZOS_FIJOS_FALLBACK_HIST_KEY, payload, cacheService.TTL.FALLBACK_PERSISTENT);
    }

    res.json(payload);
  } catch (error) {
    console.warn('[Plazos Fijos Histórico] Error consolidando histórico:', error.message);
    const snap = cacheService.get(PLAZOS_FIJOS_FALLBACK_HIST_KEY);
    if (snap) {
      return res.json({ ...snap, isFallback: true, cached: true, timestamp: new Date().toISOString() });
    }
    const { status, body } = formatUpstreamError(error, 'Error al obtener histórico de tasas de plazos fijos');
    res.status(status).json(body);
  }
});

// Curva de Cauciones Bursátiles ARS/USD (TTL: 60s, SWR: 300s, fallback persistente 7d y HTTP 200 en frío)
app.get('/api/finanzas/cauciones', cacheMiddleware(60, { staleWhileRevalidate: true, staleTtlSeconds: 300 }), async (req, res) => {
  const emptyResumen = {
    plazosArs: 0,
    plazosUsd: 0,
    tasaCortaArs: 0,
    mejorTasaArs: 0,
    volumenTotalArs: 0,
    tasaCortaUsd: 0,
    mejorTasaUsd: 0,
    volumenTotalUsd: 0,
    fechaOperacion: null
  };

  try {
    const [arsRes, usdRes] = await Promise.allSettled([
      httpClient.get(`${ARGENTINADATOS_BASE}/finanzas/cauciones/ars`, { timeout: httpClient.TIMEOUTS.LIVE_MARKET }, { retries: 0 }),
      httpClient.get(`${ARGENTINADATOS_BASE}/finanzas/cauciones/usd`, { timeout: httpClient.TIMEOUTS.LIVE_MARKET }, { retries: 0 })
    ]);

    const rawArs = arsRes.status === 'fulfilled' && Array.isArray(arsRes.value.data) ? arsRes.value.data : [];
    const rawUsd = usdRes.status === 'fulfilled' && Array.isArray(usdRes.value.data) ? usdRes.value.data : [];

    const normalized = schemaValidator.normalizeCaucionesData(rawArs, rawUsd);

    if (normalized.ars.length === 0 && normalized.usd.length === 0) {
      const snap = cacheService.get(FINANZAS_FALLBACK_CAUCIONES_KEY);
      if (snap) {
        return res.json({ ...snap, isFallback: true, cached: true, timestamp: new Date().toISOString() });
      }
      return res.json({
        status: 200,
        ars: [],
        usd: [],
        resumen: emptyResumen,
        isFallback: true,
        timestamp: new Date().toISOString()
      });
    }

    const payload = {
      status: 200,
      ars: normalized.ars,
      usd: normalized.usd,
      resumen: normalized.resumen,
      isFallback: false,
      timestamp: new Date().toISOString()
    };

    cacheService.set(FINANZAS_FALLBACK_CAUCIONES_KEY, payload, cacheService.TTL.FALLBACK_PERSISTENT);
    return res.json(payload);
  } catch (error) {
    console.warn('[Finanzas Cauciones] Error consultando cauciones:', error.message);
    const snap = cacheService.get(FINANZAS_FALLBACK_CAUCIONES_KEY);
    if (snap) {
      return res.json({ ...snap, isFallback: true, cached: true, timestamp: new Date().toISOString() });
    }
    return res.json({
      status: 200,
      ars: [],
      usd: [],
      resumen: emptyResumen,
      isFallback: true,
      timestamp: new Date().toISOString()
    });
  }
});

// Serie histórica de Riesgo País (EMBI+) ordenada cronológicamente y deduplicada (TTL: 1h, SWR: 2h)
app.get('/api/finanzas/riesgo-pais/historico', (req, res, next) => {
  const rawLimit = req.query.limit;
  if (rawLimit === undefined || rawLimit === '') {
    res.locals.rpLimit = 365;
    return next();
  }
  const cleanLimit = String(rawLimit).trim();
  if (cleanLimit.toLowerCase() === 'all') {
    res.locals.rpLimit = null;
    return next();
  }
  if (/^-?\d+$/.test(cleanLimit)) {
    const parsed = parseInt(cleanLimit, 10);
    if (parsed <= 0 || parsed > 10000) {
      res.locals.rpLimit = 365;
    } else {
      res.locals.rpLimit = parsed;
    }
    return next();
  }
  return res.status(400).json({
    error: true,
    status: 400,
    message: 'Parámetro limit inválido. Use un entero positivo (1-10000) o "all".',
    path: req.originalUrl
  });
}, cacheMiddleware('HISTORICAL_SERIES', { staleWhileRevalidate: true, staleTtlSeconds: 7200 }), async (req, res) => {
  const limit = res.locals.rpLimit;
  const forceRefresh = isBypassRequested(req);

  const respondWithSeries = (fullResults, latest, isFallback, isCached = false) => {
    const sliced = limit ? fullResults.slice(-limit) : fullResults;
    const payload = {
      status: 200,
      count: sliced.length,
      results: sliced,
      latest,
      isFallback,
      timestamp: new Date().toISOString()
    };
    if (isCached) payload.cached = true;
    return res.json(payload);
  };

  if (!forceRefresh) {
    const cachedFull = cacheService.get(FINANZAS_RIESGO_HIST_FULL_KEY);
    if (cachedFull && Array.isArray(cachedFull.results) && cachedFull.results.length > 0) {
      return respondWithSeries(cachedFull.results, cachedFull.latest, false);
    }
  }

  try {
    const response = await httpClient.get(`${ARGENTINADATOS_BASE}/finanzas/indices/riesgo-pais`, {
      timeout: httpClient.TIMEOUTS.HEAVY_SERIES
    }, { retries: 0 });

    const normalized = schemaValidator.normalizeRiesgoPaisHistorico(response.data);
    if (normalized.results.length > 0) {
      const fullPayload = { results: normalized.results, latest: normalized.latest };
      cacheService.set(FINANZAS_RIESGO_HIST_FULL_KEY, fullPayload, cacheService.TTL.HISTORICAL_SERIES);
      cacheService.set(
        FINANZAS_FALLBACK_RIESGO_HIST_KEY,
        fullPayload,
        cacheService.TTL.FALLBACK_PERSISTENT
      );
      return respondWithSeries(normalized.results, normalized.latest, false);
    }
  } catch (error) {
    console.warn('[Riesgo País Histórico] Error consultando serie histórica:', error.message);
  }

  const snap = cacheService.get(FINANZAS_FALLBACK_RIESGO_HIST_KEY);
  if (snap && Array.isArray(snap.results) && snap.results.length > 0) {
    return respondWithSeries(snap.results, snap.latest || snap.results[snap.results.length - 1], true, true);
  }

  return res.json({
    status: 200,
    count: 0,
    results: [],
    latest: null,
    isFallback: true,
    timestamp: new Date().toISOString()
  });
});

// ==========================================
// 6. ENDPOINTS PROXY - CRIPTOYA Y RENDIMIENTOS FINTECH
// ==========================================

// Cotizaciones de tipos de dólar (oficial, blue, mep, ccl, cripto, tarjeta, mayorista) y brechas (TTL: 30s)
app.get('/api/criptoya/dolar', cacheMiddleware('LIVE_MARKET'), async (req, res) => {
  try {
    const response = await httpClient.get(`${CRIPTOYA_BASE}/dolar`, {
      timeout: httpClient.TIMEOUTS.LIVE_MARKET
    });

    const normalized = schemaValidator.normalizeDolarData(response.data);

    // Almacenar snapshot válido para contingencias
    cacheService.set(CRIPTOYA_FALLBACK_DOLAR_KEY, normalized, cacheService.TTL.FALLBACK_PERSISTENT);

    res.json({
      status: 200,
      results: normalized,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    console.warn('[CriptoYa Dólar] Error al consultar cotizaciones:', error.message);
    const snapshot = cacheService.get(CRIPTOYA_FALLBACK_DOLAR_KEY);

    if (snapshot) {
      return res.json({
        status: 200,
        results: snapshot,
        isFallback: true,
        cached: true,
        message: 'Cotizaciones servidas desde snapshot de contingencia por indisponibilidad de CriptoYa.',
        timestamp: new Date().toISOString()
      });
    }

    const fallbackData = schemaValidator.normalizeDolarData({});
    res.status(502).json({
      status: 502,
      error: true,
      isFallback: true,
      results: fallbackData,
      message: 'No fue posible obtener cotizaciones de dólar de CriptoYa y no hay snapshot previo disponible.',
      timestamp: new Date().toISOString()
    });
  }
});

// Cotizaciones de criptomonedas por exchange y detección de mejor arbitraje (TTL: 30s)
app.get('/api/criptoya/cripto/:coin?/:fiat?', (req, res, next) => {
  const rawSubpath = (req.originalUrl || req.url || '').split('?')[0];
  const rawCoin = req.params.coin !== undefined ? String(req.params.coin) : 'usdt';
  const rawFiat = req.params.fiat !== undefined ? String(req.params.fiat) : 'ars';
  if (
    hasDangerousPathTokens(rawSubpath) ||
    hasDangerousPathTokens(rawCoin) ||
    hasDangerousPathTokens(rawFiat) ||
    /[\x00-\x1f\x7f]/.test(rawCoin) ||
    /[\x00-\x1f\x7f]/.test(rawFiat)
  ) {
    return res.status(400).json({
      error: true,
      status: 400,
      message: 'Par cripto/fiat inválido o no soportado.',
      path: req.originalUrl
    });
  }
  const coin = rawCoin.trim().toLowerCase();
  const fiat = rawFiat.trim().toLowerCase();
  if (!ALLOWED_CRIPTO_COINS.has(coin) || !ALLOWED_CRIPTO_FIATS.has(fiat)) {
    return res.status(400).json({
      error: true,
      status: 400,
      message: 'Par cripto/fiat inválido o no soportado.',
      path: req.originalUrl
    });
  }
  req.params.coin = coin;
  req.params.fiat = fiat;
  next();
}, cacheMiddleware('LIVE_MARKET'), async (req, res) => {
  const coin = (req.params.coin || 'usdt').toLowerCase();
  const fiat = (req.params.fiat || 'ars').toLowerCase();
  const pair = `${coin}/${fiat}`.toUpperCase();
  const fallbackKey = `criptoya:last_valid_cripto:${coin}:${fiat}`;

  try {
    const response = await httpClient.get(`${CRIPTOYA_BASE}/${coin}/${fiat}`, {
      timeout: httpClient.TIMEOUTS.LIVE_MARKET
    });

    const normalized = schemaValidator.normalizeCriptoData(response.data, pair);

    // Almacenar snapshot de contingencia
    cacheService.set(fallbackKey, normalized, cacheService.TTL.FALLBACK_PERSISTENT);

    res.json({
      status: 200,
      pair: normalized.pair,
      results: normalized.results,
      arbitraje: normalized.arbitraje,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    console.warn(`[CriptoYa Cripto] Error al consultar par (${pair}):`, error.message);
    const snapshot = cacheService.get(fallbackKey);

    if (snapshot) {
      return res.json({
        status: 200,
        pair: snapshot.pair || pair,
        results: snapshot.results || [],
        arbitraje: snapshot.arbitraje || { mejorCompra: null, mejorVenta: null, spreadPorcentaje: 0, oportunidad: false },
        isFallback: true,
        cached: true,
        message: `Cotizaciones de ${pair} servidas desde snapshot de contingencia.`,
        timestamp: new Date().toISOString()
      });
    }

    const fallbackData = schemaValidator.normalizeCriptoData({}, pair);
    res.status(502).json({
      status: 502,
      error: true,
      isFallback: true,
      pair,
      results: fallbackData.results,
      arbitraje: fallbackData.arbitraje,
      message: `No fue posible obtener cotizaciones de ${pair} de CriptoYa.`,
      timestamp: new Date().toISOString()
    });
  }
});

// Cotizaciones de dólar minorista por banco y promedios generales (TTL: 60s)
app.get('/api/criptoya/bancos', cacheMiddleware(cacheService.TTL.BANCOS), async (req, res) => {
  try {
    const response = await httpClient.get(`${CRIPTOYA_BASE}/bancostodos`, {
      timeout: httpClient.TIMEOUTS.LIVE_MARKET
    });

    const normalized = schemaValidator.normalizeBancosData(response.data);

    // Almacenar snapshot de contingencia
    cacheService.set(CRIPTOYA_FALLBACK_BANCOS_KEY, normalized, cacheService.TTL.FALLBACK_PERSISTENT);

    res.json({
      status: 200,
      results: normalized.results,
      promedio: normalized.promedio,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    console.warn('[CriptoYa Bancos] Error al consultar cotizaciones bancarias:', error.message);
    const snapshot = cacheService.get(CRIPTOYA_FALLBACK_BANCOS_KEY);

    if (snapshot) {
      return res.json({
        status: 200,
        results: snapshot.results || [],
        promedio: snapshot.promedio || { compra: 0, venta: 0 },
        isFallback: true,
        cached: true,
        message: 'Cotizaciones bancarias servidas desde snapshot de contingencia.',
        timestamp: new Date().toISOString()
      });
    }

    const fallbackData = schemaValidator.normalizeBancosData({});
    res.status(502).json({
      status: 502,
      error: true,
      isFallback: true,
      results: fallbackData.results,
      promedio: fallbackData.promedio,
      message: 'No fue posible obtener cotizaciones bancarias de CriptoYa.',
      timestamp: new Date().toISOString()
    });
  }
});

// Rendimientos APY y mensuales de cuentas remuneradas fintech, stablecoins y cuentas USD (TTL: 30m / 1800s)
app.get('/api/finanzas/rendimientos', cacheMiddleware('TRANSPARENCY'), async (req, res) => {
  const rawMoneda = req.query.moneda ? String(req.query.moneda).trim().toUpperCase() : null;
  const monedaFilter = (rawMoneda && rawMoneda !== 'TODAS') ? rawMoneda : null;
  const includeUsdCuentas = !monedaFilter || monedaFilter === 'USD';
  const fallbackKey = monedaFilter
    ? `${FINANZAS_FALLBACK_RENDIMIENTOS_KEY}:${monedaFilter}`
    : FINANZAS_FALLBACK_RENDIMIENTOS_KEY;

  try {
    const requests = [
      httpClient.get(`${ARGENTINADATOS_BASE}/finanzas/rendimientos`, {
        timeout: httpClient.TIMEOUTS.STANDARD
      })
    ];
    if (includeUsdCuentas) {
      requests.push(
        httpClient.get(`${ARGENTINADATOS_BASE}/finanzas/cuentas-remuneradas-usd`, {
          timeout: httpClient.TIMEOUTS.STANDARD
        }, { retries: 0 })
      );
    }

    const settled = await Promise.allSettled(requests);
    const rendSettled = settled[0];
    const cuentasUsdSettled = includeUsdCuentas ? settled[1] : null;

    if (rendSettled.status !== 'fulfilled' && (!cuentasUsdSettled || cuentasUsdSettled.status !== 'fulfilled')) {
      throw rendSettled.reason || new Error('Falló la consulta a rendimientos de ArgentinaDatos');
    }

    const rawRendimientos = rendSettled.status === 'fulfilled' ? rendSettled.value.data : [];
    const normalized = schemaValidator.normalizeRendimientosData(rawRendimientos, monedaFilter);

    if (includeUsdCuentas && cuentasUsdSettled && cuentasUsdSettled.status === 'fulfilled') {
      const cuentasUsd = schemaValidator.normalizeCuentasRemuneradasUsd(cuentasUsdSettled.value.data);
      const seenKeys = new Set(normalized.map((item) => `${item.entidad}|${item.moneda}`));
      for (const c of cuentasUsd) {
        const key = `${c.entidad}|USD`;
        if (!seenKeys.has(key)) {
          seenKeys.add(key);
          normalized.push(c);
        }
      }
      normalized.sort((a, b) => b.apy - a.apy);
    }

    // Guardar snapshot de contingencia
    cacheService.set(fallbackKey, normalized, cacheService.TTL.FALLBACK_PERSISTENT);

    res.json({
      status: 200,
      moneda: monedaFilter || 'TODAS',
      results: normalized,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    console.warn('[Finanzas Rendimientos] Error al consultar rendimientos:', error.message);
    const snapshot = cacheService.get(fallbackKey);

    if (snapshot) {
      return res.json({
        status: 200,
        moneda: monedaFilter || 'TODAS',
        results: snapshot,
        isFallback: true,
        cached: true,
        message: 'Rendimientos servidos desde snapshot de contingencia por indisponibilidad de ArgentinaDatos.',
        timestamp: new Date().toISOString()
      });
    }

    res.status(502).json({
      status: 502,
      error: true,
      isFallback: true,
      moneda: monedaFilter || 'TODAS',
      results: [],
      message: 'No fue posible obtener rendimientos de billeteras fintech de ArgentinaDatos.',
      timestamp: new Date().toISOString()
    });
  }
});

// Indicadores diarios UVA y CER consolidados concurrentemente (TTL: 1h / 3600s)
app.get('/api/criptoya/indicadores', cacheMiddleware(cacheService.TTL.INDICADORES), async (req, res) => {
  try {
    const [uvaSettled, cerSettled] = await Promise.allSettled([
      httpClient.get(`${CRIPTOYA_BASE}/uva`, { timeout: httpClient.TIMEOUTS.LIVE_MARKET }),
      httpClient.get(`${CRIPTOYA_BASE}/cer`, { timeout: httpClient.TIMEOUTS.LIVE_MARKET })
    ]);

    const snapshot = cacheService.get(CRIPTOYA_FALLBACK_INDICADORES_KEY) || {};

    let uvaRaw = uvaSettled.status === 'fulfilled' ? uvaSettled.value.data : null;
    let cerRaw = cerSettled.status === 'fulfilled' ? cerSettled.value.data : null;

    // Si falló alguno, intentar rescatar del snapshot previo
    if (!uvaRaw && snapshot.uva && snapshot.uva.valor > 0) {
      uvaRaw = { value: snapshot.uva.valor, time: snapshot.uva.timestamp };
    }
    if (!cerRaw && snapshot.cer && snapshot.cer.valor > 0) {
      cerRaw = { value: snapshot.cer.valor, time: snapshot.cer.timestamp };
    }

    // Si ambos fallaron y no hay snapshot
    if (!uvaRaw && !cerRaw) {
      throw new Error('Fallaron las consultas a UVA y CER en CriptoYa');
    }

    const normalized = schemaValidator.normalizeIndicadoresData(uvaRaw, cerRaw);

    // Guardar snapshot de contingencia
    cacheService.set(CRIPTOYA_FALLBACK_INDICADORES_KEY, normalized, cacheService.TTL.FALLBACK_PERSISTENT);

    res.json({
      status: 200,
      results: normalized,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    console.warn('[CriptoYa Indicadores] Error al consultar UVA/CER:', error.message);
    const snapshot = cacheService.get(CRIPTOYA_FALLBACK_INDICADORES_KEY);

    if (snapshot) {
      return res.json({
        status: 200,
        results: snapshot,
        isFallback: true,
        cached: true,
        message: 'Indicadores servidos desde snapshot de contingencia por indisponibilidad de CriptoYa.',
        timestamp: new Date().toISOString()
      });
    }

    const fallbackData = schemaValidator.normalizeIndicadoresData({}, {});
    res.status(502).json({
      status: 502,
      error: true,
      isFallback: true,
      results: fallbackData,
      message: 'No fue posible obtener indicadores UVA/CER de CriptoYa.',
      timestamp: new Date().toISOString()
    });
  }
});

// ==========================================
// 7. ENDPOINTS DE ESTADO Y MÉTRICAS
// ==========================================

// Healthcheck general
app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    uptimeSeconds: process.uptime(),
    timestamp: new Date().toISOString(),
    cacheStats: cacheService.getStats({ includeKeys: false })
  });
});

// Métricas de la caché
app.get('/api/cache/stats', (req, res) => {
  res.json(cacheService.getStats());
});

// ==========================================
// 8. MANEJO DE ERRORES Y SPA FALLBACK
// ==========================================

// Rechazar rutas /api/* no definidas con 404 JSON en vez de caer al fallback HTML de la SPA
app.use('/api', (req, res) => {
  res.status(404).json({
    error: true,
    status: 404,
    message: 'Endpoint de API no encontrado.',
    path: req.originalUrl,
    timestamp: new Date().toISOString()
  });
});

// Redirigir cualquier otra ruta web no encontrada a la SPA
app.get('*', (req, res) => {
  res.setHeader('Cache-Control', 'no-cache, must-revalidate');
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Middleware de error global
app.use(errorHandler);

// Iniciar el servidor local si se ejecuta directamente
if (require.main === module) {
  const server = app.listen(PORT, () => {
    console.log(`==================================================`);
    console.log(` Servidor Proxy Financiero Optimizado en puerto: ${PORT}`);
    console.log(` URL Local: http://localhost:${PORT}`);
    console.log(` Caché en memoria: ACTIVA con TTL granular`);
    console.log(` Compresión Gzip/Deflate: ACTIVA`);
    console.log(`==================================================`);
  });

  let shuttingDown = false;
  const gracefulShutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[Server] Señal ${signal} recibida. Iniciando cierre ordenado...`);

    const forceTimer = setTimeout(() => {
      console.warn('[Server] Timeout de cierre ordenado agotado (5s), forzando salida.');
      process.exit(1);
    }, 5000);
    if (typeof forceTimer.unref === 'function') {
      forceTimer.unref();
    }

    if (typeof server.closeIdleConnections === 'function') {
      server.closeIdleConnections();
    }

    server.close(() => {
      clearTimeout(forceTimer);
      try { cacheService.destroy(); } catch (_) {}
      try { clearInFlight(); } catch (_) {}
      try { httpClient.destroyAgents(); } catch (_) {}
      process.exit(0);
    });
  };

  process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
  process.on('SIGINT', () => gracefulShutdown('SIGINT'));
}

module.exports = app;
