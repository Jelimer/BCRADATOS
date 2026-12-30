/**
 * services/schemaValidator.js
 * Módulo de validación, sanitización y normalización de contratos de datos financieros.
 * Blindaje contra cambios imprevistos en respuestas upstream, valores nulos y formatos numéricos heterogéneos.
 */

/**
 * Diccionario de nombres normalizados de entidades bancarias argentinas.
 */
const NOMBRES_BANCOS = {
  bna: 'Banco Nación',
  galicia: 'Banco Galicia',
  bbva: 'Banco BBVA',
  santander: 'Banco Santander',
  macro: 'Banco Macro',
  ciudad: 'Banco Ciudad',
  bapro: 'Banco Provincia',
  icbc: 'Banco ICBC',
  comafi: 'Banco Comafi',
  supervielle: 'Banco Supervielle',
  brubank: 'Brubank',
  patagonia: 'Banco Patagonia',
  piano: 'Banco Piano',
  hipotecario: 'Banco Hipotecario',
  bind: 'Banco Industrial',
  itau: 'Banco Itaú',
  hsbc: 'Banco HSBC',
  reba: 'Reba',
  credicoop: 'Banco Credicoop',
  bancor: 'Banco de Córdoba',
  chaco: 'Nuevo Banco del Chaco',
  santafe: 'Banco de Santa Fe',
  san_juan: 'Banco de San Juan',
  entre_rios: 'Banco de Entre Ríos',
  santa_cruz: 'Banco de Santa Cruz'
};

/**
 * Diccionario de nombres amigables de billeteras virtuales y fintechs argentinas.
 */
const NOMBRES_FINTECH = {
  lemoncash: 'Lemon Cash',
  fiwind: 'Fiwind',
  letsbit: "Let'sBit",
  belo: 'Belo',
  mercadopago: 'Mercado Pago',
  personalpay: 'Personal Pay',
  naranjax: 'Naranja X',
  naranja: 'Naranja X',
  uala: 'Ualá',
  nexo: 'Nexo',
  ripio: 'Ripio',
  satoshitango: 'Satoshi Tango',
  buenbit: 'Buenbit',
  decrypto: 'Decrypto',
  prex: 'Prex',
  tiendacrypto: 'Tienda Crypto',
  cocos: 'Cocos Capital',
  clarin: 'Clave',
  astropay: 'AstroPay',
  lucamoney: 'Luca Money',
  vesseo: 'Vesseo',
  lunefi: 'Lunefi',
  berry: 'Berry',
  bna: 'Banco Nación',
  galicia: 'Banco Galicia',
  supervielle: 'Banco Supervielle',
  iol: 'IOL InvertirOnline'
};

// ==========================================
// 1. UTILIDADES PURAS DE SANITIZACIÓN
// ==========================================

/**
 * Convierte un valor arbitrario a número finito válido.
 * Maneja cadenas con comas o puntos decimales y protege contra NaN e Infinity.
 * 
 * @param {any} val - Valor de entrada
 * @param {number} [defaultVal=0] - Valor por defecto si no es convertible
 * @returns {number}
 */
function sanitizeNumber(val, defaultVal = 0) {
  if (val === null || val === undefined) return defaultVal;
  if (typeof val === 'number') {
    return Number.isFinite(val) ? val : defaultVal;
  }
  const cleanStr = String(val).trim().replace(',', '.');
  const num = Number(cleanStr);
  return Number.isFinite(num) ? num : defaultVal;
}

/**
 * Normaliza valores porcentuales asegurando escala de 0 a 100%.
 * Detecta si el valor viene expresado como fracción decimal (ej. 0.174 -> 17.4%).
 * 
 * @param {any} val - Valor porcentual
 * @param {number} [defaultVal=0] - Fallback numérico
 * @returns {number}
 */
function normalizePercentage(val, defaultVal = 0) {
  const num = sanitizeNumber(val, defaultVal);
  if (num === 0) return 0;
  // Si el valor absoluto está entre 0 y 1 (excluyentes), asumimos escala fraccionaria decimal
  const normalized = (Math.abs(num) > 0 && Math.abs(num) < 1) ? num * 100 : num;
  return Number(normalized.toFixed(2));
}

/**
 * Sanitiza y normaliza fechas a formato estándar ISO YYYY-MM-DD.
 * Soporta timestamps Unix en segundos o milisegundos y strings de fecha.
 * 
 * @param {any} val - Fecha o timestamp
 * @param {string|null} [fallbackDate=null] - Fecha por defecto
 * @returns {string} Fecha en formato YYYY-MM-DD
 */
function sanitizeDate(val, fallbackDate = null) {
  const now = new Date();
  const defaultIso = now.toISOString().split('T')[0];

  if (!val) {
    return fallbackDate || defaultIso;
  }

  // Si es timestamp numérico o string puramente numérico
  if (typeof val === 'number' || (typeof val === 'string' && /^\d+$/.test(val.trim()))) {
    const num = Number(val);
    if (!Number.isFinite(num) || num <= 0) {
      return fallbackDate || defaultIso;
    }
    // Si tiene menos de 10 u 11 dígitos, son segundos Unix; si no, milisegundos
    const ms = num < 10000000000 ? num * 1000 : num;
    const d = new Date(ms);
    if (!isNaN(d.getTime())) {
      return d.toISOString().split('T')[0];
    }
  }

  // Si es formato de fecha string
  const d = new Date(val);
  if (!isNaN(d.getTime())) {
    return d.toISOString().split('T')[0];
  }

  return fallbackDate || defaultIso;
}

/**
 * Garantiza que la salida sea un Array seguro.
 * 
 * @param {any} val 
 * @returns {Array}
 */
function safeArray(val) {
  return Array.isArray(val) ? val : [];
}

/**
 * Garantiza que la salida sea un Objeto plano seguro.
 * 
 * @param {any} val 
 * @returns {Object}
 */
function safeObject(val) {
  return (val && typeof val === 'object' && !Array.isArray(val)) ? val : {};
}

// ==========================================
// 2. NORMALIZADORES DE ESQUEMAS FINANCIEROS
// ==========================================

const MEP_CCL_NESTED_PATHS = [
  ['al30', '24hs'],
  ['al30', 'ci'],
  ['gd30', '24hs'],
  ['gd30', 'ci'],
  ['24hs'],
  ['ci']
];

const CRIPTO_DOLAR_NESTED_PATHS = [
  ['usdt'],
  ['usdc'],
  ['ccb']
];

function isPositiveDolarNode(node) {
  if (!node || typeof node !== 'object' || Array.isArray(node)) return false;
  return (
    sanitizeNumber(node.price, 0) > 0 ||
    sanitizeNumber(node.ask, 0) > 0 ||
    sanitizeNumber(node.bid, 0) > 0
  );
}

function getNestedDolarNode(root, pathSegments) {
  let curr = root;
  for (const key of pathSegments) {
    if (!curr || typeof curr !== 'object' || Array.isArray(curr)) return null;
    curr = curr[key];
  }
  return (curr && typeof curr === 'object' && !Array.isArray(curr)) ? curr : null;
}

function parseSingleDolarNode(rawNode) {
  const item = safeObject(rawNode);
  const precio = sanitizeNumber(item.price !== undefined ? item.price : (item.ask || item.bid || 0));
  const compra = sanitizeNumber(item.bid !== undefined ? item.bid : (item.price || item.ask || 0));
  const venta = sanitizeNumber(item.ask !== undefined ? item.ask : (item.price || item.bid || 0));
  const variacion = sanitizeNumber(item.variation, 0);
  const timestamp = sanitizeNumber(item.timestamp, 0);

  return {
    compra,
    venta,
    precio: precio || venta || compra,
    variacion,
    timestamp
  };
}

/**
 * Extrae y sanitiza un nodo individual de cotización de dólar,
 * soportando tanto objetos planos heredados como rutas anidadas por prioridad.
 * @private
 */
function extractDolarItem(rawItem, nestedPaths = []) {
  const item = safeObject(rawItem);

  // 1. Formato plano directo (legado o tipos directos como oficial/blue/tarjeta/mayorista)
  if (isPositiveDolarNode(item)) {
    return parseSingleDolarNode(item);
  }

  // 2. Recorrido prioritario de nodos anidados (mep/ccl/cripto en esquema actual CriptoYa)
  if (Array.isArray(nestedPaths) && nestedPaths.length > 0) {
    for (const pathSegments of nestedPaths) {
      const candidate = getNestedDolarNode(item, pathSegments);
      if (isPositiveDolarNode(candidate)) {
        return parseSingleDolarNode(candidate);
      }
    }
    return { compra: 0, venta: 0, precio: 0, variacion: 0, timestamp: 0 };
  }

  return parseSingleDolarNode(item);
}

/**
 * Calcula la brecha porcentual entre dos cotizaciones.
 * @private
 */
function calcBrecha(precio, precioBase) {
  if (!precioBase || precioBase <= 0) return 0;
  return Number((((precio - precioBase) / precioBase) * 100).toFixed(2));
}

/**
 * Normaliza las cotizaciones de dólares de CriptoYa y calcula brechas cambiarias relativas al oficial.
 * 
 * @param {Object} rawDolar - Payload bruto devuelto por CriptoYa
 * @returns {Object} Contrato normalizado de dólar con brechas
 */
function normalizeDolarData(rawDolar) {
  const data = safeObject(rawDolar);

  const oficial = extractDolarItem(data.oficial);
  const blue = extractDolarItem(data.blue);
  const mep = extractDolarItem(data.mep, MEP_CCL_NESTED_PATHS);
  const ccl = extractDolarItem(data.ccl, MEP_CCL_NESTED_PATHS);
  const cripto = extractDolarItem(data.cripto, CRIPTO_DOLAR_NESTED_PATHS);
  const tarjeta = extractDolarItem(data.tarjeta);
  const mayorista = extractDolarItem(data.mayorista);

  const oficialRef = oficial.precio || oficial.venta || 0;

  const brechas = {
    blueVsOficial: calcBrecha(blue.precio, oficialRef),
    mepVsOficial: calcBrecha(mep.precio, oficialRef),
    cclVsOficial: calcBrecha(ccl.precio, oficialRef),
    criptoVsOficial: calcBrecha(cripto.precio, oficialRef)
  };

  return {
    oficial,
    blue,
    mep,
    ccl,
    cripto,
    tarjeta,
    mayorista,
    brechas
  };
}

/**
 * Normaliza las cotizaciones cripto por exchange y detecta la mejor oportunidad de arbitraje.
 * 
 * @param {Object} rawExchanges - Diccionario de exchanges de CriptoYa
 * @param {string} [pair='USDT/ARS'] - Par analizado
 * @returns {Object} Objeto con pair, lista normalizada de results y métricas de arbitraje
 */
function normalizeCriptoData(rawExchanges, pair = 'USDT/ARS') {
  const exchangesObj = safeObject(rawExchanges);
  const results = [];

  let mejorCompra = null; // Menor compraTotal (dónde comprar más barato)
  let mejorVenta = null;  // Mayor ventaTotal (dónde vender más caro)

  for (const [exchangeKey, rawData] of Object.entries(exchangesObj)) {
    if (!rawData || typeof rawData !== 'object') continue;

    const compra = sanitizeNumber(rawData.ask);
    const compraTotal = sanitizeNumber(rawData.totalAsk !== undefined ? rawData.totalAsk : rawData.ask);
    const venta = sanitizeNumber(rawData.bid);
    const ventaTotal = sanitizeNumber(rawData.totalBid !== undefined ? rawData.totalBid : rawData.bid);
    const timestamp = sanitizeNumber(rawData.time);

    // Solo incluir exchanges con datos numéricos operativos mayores a 0
    if (compraTotal <= 0 && ventaTotal <= 0) continue;

    const exchangeResult = {
      exchange: exchangeKey,
      compra,
      compraTotal,
      venta,
      ventaTotal,
      timestamp
    };

    results.push(exchangeResult);

    // Evaluar mejor compra (mínimo totalAsk > 0)
    if (compraTotal > 0) {
      if (!mejorCompra || compraTotal < mejorCompra.precioTotal) {
        mejorCompra = {
          exchange: exchangeKey,
          precioTotal: compraTotal
        };
      }
    }

    // Evaluar mejor venta (máximo totalBid > 0)
    if (ventaTotal > 0) {
      if (!mejorVenta || ventaTotal > mejorVenta.precioTotal) {
        mejorVenta = {
          exchange: exchangeKey,
          precioTotal: ventaTotal
        };
      }
    }
  }

  // Ordenar resultados por compraTotal ascendente para visualización inmediata
  results.sort((a, b) => a.compraTotal - b.compraTotal);

  // Calcular métricas de arbitraje
  let spreadPorcentaje = 0;
  let oportunidad = false;

  if (mejorCompra && mejorVenta && mejorCompra.precioTotal > 0) {
    spreadPorcentaje = Number(
      (((mejorVenta.precioTotal - mejorCompra.precioTotal) / mejorCompra.precioTotal) * 100).toFixed(2)
    );
    oportunidad = spreadPorcentaje > 0 && mejorCompra.exchange !== mejorVenta.exchange;
  }

  return {
    pair: String(pair).toUpperCase(),
    results,
    arbitraje: {
      mejorCompra,
      mejorVenta,
      spreadPorcentaje,
      oportunidad
    }
  };
}

/**
 * Normaliza las cotizaciones de dólar minorista por banco y calcula promedios generales.
 * 
 * @param {Object} rawBancos - Diccionario de cotizaciones de bancos de CriptoYa
 * @returns {Object} Objeto con results y promedios generales de compra y venta
 */
function normalizeBancosData(rawBancos) {
  const bancosObj = safeObject(rawBancos);
  const results = [];

  let sumaCompra = 0;
  let conteoCompra = 0;
  let sumaVenta = 0;
  let conteoVenta = 0;

  for (const [codigoRaw, rawData] of Object.entries(bancosObj)) {
    if (!rawData || typeof rawData !== 'object') continue;

    const codigo = codigoRaw.toLowerCase();
    const compra = sanitizeNumber(rawData.bid !== undefined ? rawData.bid : rawData.totalBid);
    const venta = sanitizeNumber(rawData.ask !== undefined ? rawData.ask : rawData.totalAsk);
    const timestamp = sanitizeNumber(rawData.time);

    // Omitir si no tiene cotizaciones válidas
    if (compra <= 0 && venta <= 0) continue;

    const spread = Number(Math.max(0, venta - compra).toFixed(2));
    const nombre = NOMBRES_BANCOS[codigo] || (codigo.charAt(0).toUpperCase() + codigo.slice(1));

    results.push({
      codigo,
      nombre,
      compra,
      venta,
      spread,
      timestamp
    });

    if (compra > 0) {
      sumaCompra += compra;
      conteoCompra++;
    }
    if (venta > 0) {
      sumaVenta += venta;
      conteoVenta++;
    }
  }

  // Ordenar alfabéticamente por nombre de banco
  results.sort((a, b) => a.nombre.localeCompare(b.nombre, 'es'));

  const promedio = {
    compra: conteoCompra > 0 ? Number((sumaCompra / conteoCompra).toFixed(2)) : 0,
    venta: conteoVenta > 0 ? Number((sumaVenta / conteoVenta).toFixed(2)) : 0
  };

  return {
    results,
    promedio
  };
}

/**
 * Normaliza la lista de rendimientos y cuentas remuneradas de ArgentinaDatos.
 * Soporta tanto la estructura anidada actual ({ entidad, retiroUsdBancario, rendimientos: [...] })
 * como el formato plano heredado ({ entidad, moneda, apy, fecha }).
 *
 * @param {Array} rawRendimientos - Lista de rendimientos devuelta por ArgentinaDatos
 * @param {string|null} [filterMoneda=null] - Filtro opcional por moneda (ARS, USDT, USD, etc.)
 * @returns {Array} Lista de rendimientos normalizados y ordenados por APY descendente
 */
function normalizeRendimientosData(rawRendimientos, filterMoneda = null) {
  const items = safeArray(rawRendimientos);
  const rawFilter = filterMoneda ? String(filterMoneda).trim().toUpperCase() : null;
  const filterUpper = (rawFilter && rawFilter !== 'TODAS') ? rawFilter : null;

  const results = [];

  for (const item of items) {
    if (!item || typeof item !== 'object') continue;

    const entidadKey = String(item.entidad || '').toLowerCase().trim();
    const nombre = NOMBRES_FINTECH[entidadKey] || NOMBRES_BANCOS[entidadKey] || (entidadKey ? entidadKey.toUpperCase() : 'Fintech');
    const hasRetiroUsd = typeof item.retiroUsdBancario === 'boolean';

    // 1. Estructura anidada actual: { entidad, retiroUsdBancario, rendimientos: [...] }
    if (Array.isArray(item.rendimientos)) {
      for (const sub of item.rendimientos) {
        if (!sub || typeof sub !== 'object') continue;

        const moneda = String(sub.moneda || item.moneda || 'ARS').trim().toUpperCase();
        if (filterUpper && moneda !== filterUpper) {
          continue;
        }

        const apy = Number(sanitizeNumber(sub.apy, 0).toFixed(2));
        const rendimientoMensual = Number((apy / 12).toFixed(2));
        const fecha = sanitizeDate(sub.fecha || item.fecha);

        const normItem = {
          entidad: entidadKey,
          nombre,
          moneda,
          apy,
          rendimientoMensual,
          topeBonificado: (sub.bonusThreshold !== undefined && sub.bonusThreshold !== null)
            ? sanitizeNumber(sub.bonusThreshold)
            : null,
          fecha
        };

        if (hasRetiroUsd) {
          normItem.retiroUsdBancario = item.retiroUsdBancario;
        }

        if (sub.bonusValue !== undefined && sub.bonusValue !== null) {
          normItem.bonoApy = Number(sanitizeNumber(sub.bonusValue, 0).toFixed(2));
        }

        results.push(normItem);
      }
      continue;
    }

    // 2. Estructura plana heredada: { entidad, moneda, apy, fecha }
    const moneda = String(item.moneda || 'ARS').trim().toUpperCase();
    if (filterUpper && moneda !== filterUpper) {
      continue;
    }

    const apy = normalizePercentage(item.apy);
    const rendimientoMensual = Number((apy / 12).toFixed(2));
    const fecha = sanitizeDate(item.fecha);

    const normItem = {
      entidad: entidadKey,
      nombre,
      moneda,
      apy,
      rendimientoMensual,
      topeBonificado: (item.bonusThreshold !== undefined && item.bonusThreshold !== null)
        ? sanitizeNumber(item.bonusThreshold)
        : null,
      fecha
    };

    if (hasRetiroUsd) {
      normItem.retiroUsdBancario = item.retiroUsdBancario;
    }

    if (item.bonusValue !== undefined && item.bonusValue !== null) {
      normItem.bonoApy = normalizePercentage(item.bonusValue);
    }

    results.push(normItem);
  }

  // Ordenar por APY descendente (mayor rendimiento primero)
  results.sort((a, b) => b.apy - a.apy);

  return results;
}

/**
 * Normaliza las cuentas remuneradas en USD de ArgentinaDatos (/finanzas/cuentas-remuneradas-usd).
 * @param {Array} rawList
 * @returns {Array}
 */
function normalizeCuentasRemuneradasUsd(rawList = []) {
  const rows = safeArray(rawList);
  const results = [];

  for (const item of rows) {
    if (!item || typeof item !== 'object') continue;
    const rawEntidad = String(item.entidad || '').trim();
    if (!rawEntidad) continue;

    const entidadKey = rawEntidad.toLowerCase();
    const nombre = NOMBRES_FINTECH[entidadKey] || NOMBRES_BANCOS[entidadKey] || formatTitleCaseEntity(rawEntidad);
    const rawRate = item.tasa !== undefined ? item.tasa : item.apy;
    const apy = normalizePercentage(rawRate, 0);
    const rendimientoMensual = Number((apy / 12).toFixed(2));
    const topeBonificado = (item.tope !== undefined && item.tope !== null)
      ? sanitizeNumber(item.tope)
      : null;

    results.push({
      entidad: entidadKey,
      nombre,
      moneda: 'USD',
      apy,
      tasa: apy,
      rendimientoMensual,
      topeBonificado,
      tope: topeBonificado,
      fecha: sanitizeDate(item.fecha),
      source: 'cuentas_remuneradas_usd'
    });
  }

  results.sort((a, b) => b.apy - a.apy);
  return results;
}

/**
 * Normaliza los plazos fijos en USD de ArgentinaDatos (/finanzas/tasas/plazoFijoUsd).
 * @param {Array} rawList
 * @returns {Array}
 */
function normalizePlazosFijosUsd(rawList = []) {
  const rows = safeArray(rawList);
  const results = [];

  for (const item of rows) {
    if (!item || typeof item !== 'object') continue;
    const rawTna = item.tna !== undefined ? item.tna : item.tasa;
    const tna = normalizePercentage(rawTna, 0);
    const tea = item.tea !== undefined
      ? normalizePercentage(item.tea, 0)
      : (tna > 0 ? Number(((Math.pow(1 + (tna / 100) / 12, 12) - 1) * 100).toFixed(2)) : 0);

    if (tna <= 0 && tea <= 0) continue;

    const entidad = item.nombreComercial
      ? String(item.nombreComercial).trim()
      : formatTitleCaseEntity(item.entidad || 'Entidad Financiera');

    const tasasPlazos = safeArray(item.tasas)
      .map((t) => ({
        plazoMinDias: sanitizeNumber(t?.plazoMinDias, 30),
        plazoMaxDias: sanitizeNumber(t?.plazoMaxDias, 30),
        montoMinimo: (t?.montoMinimo !== undefined && t?.montoMinimo !== null) ? sanitizeNumber(t.montoMinimo) : null,
        montoMaximo: (t?.montoMaximo !== undefined && t?.montoMaximo !== null) ? sanitizeNumber(t.montoMaximo) : null,
        tna: normalizePercentage(t?.tna),
        tea: normalizePercentage(t?.tea),
        etiqueta: t?.etiqueta ? String(t.etiqueta).trim() : null
      }))
      .filter((t) => t.tna > 0 || t.tea > 0);

    results.push({
      entidad,
      razonSocial: formatTitleCaseEntity(item.entidad || entidad),
      moneda: String(item.moneda || 'USD').trim().toUpperCase(),
      tna,
      tasa: tna,
      tea,
      tem: Number((tna / 12).toFixed(2)),
      plazoMinimo: sanitizeNumber(item.plazoMinimo ?? tasasPlazos[0]?.plazoMinDias, 30),
      canal: item.canal ? String(item.canal).trim() : 'Digital / App',
      enlace: typeof item.enlace === 'string' && /^https?:\/\//i.test(item.enlace) ? item.enlace : null,
      condiciones: item.condicionesCorto || item.condiciones || null,
      logo: typeof item.logo === 'string' && /^https?:\/\//i.test(item.logo) ? item.logo : null,
      tasasPlazos
    });
  }

  results.sort((a, b) => b.tna - a.tna);
  return results;
}

/**
 * Normaliza las curvas de cauciones bursátiles en ARS y USD de ArgentinaDatos.
 * @param {Array} rawArs
 * @param {Array} rawUsd
 * @returns {{ ars: Array, usd: Array, resumen: Object }}
 */
function normalizeCaucionesData(rawArs = [], rawUsd = []) {
  const normalizeList = (rawList) => {
    const byPlazo = new Map();
    for (const row of safeArray(rawList)) {
      if (!row || typeof row !== 'object') continue;
      const plazo = Math.round(sanitizeNumber(row.plazo, 0));
      const tasaActual = Number(sanitizeNumber(row.tasaActual, NaN).toFixed(2));
      if (plazo <= 0 || !Number.isFinite(tasaActual) || tasaActual <= 0) continue;

      const tasaMinDia = Number(sanitizeNumber(row.tasaMinDia, tasaActual).toFixed(2));
      const tasaMaxDia = Number(sanitizeNumber(row.tasaMaxDia, tasaActual).toFixed(2));
      const montoContado = Number(Math.max(0, sanitizeNumber(row.montoContado, 0)).toFixed(2));
      const fechaOperacion = (typeof row.fechaOperacion === 'string' && /^\d{4}-\d{2}-\d{2}/.test(row.fechaOperacion))
        ? row.fechaOperacion.slice(0, 10)
        : sanitizeDate(row.fechaActualizacion || row.fechaOperacion);
      const fechaVencimiento = (typeof row.fechaVencimiento === 'string' && /^\d{4}-\d{2}-\d{2}/.test(row.fechaVencimiento))
        ? row.fechaVencimiento.slice(0, 10)
        : null;

      const normalizedRow = {
        plazo,
        tasaActual,
        tasaMinDia,
        tasaMaxDia,
        montoContado,
        fechaOperacion,
        fechaVencimiento
      };

      const prev = byPlazo.get(plazo);
      if (!prev || normalizedRow.montoContado >= prev.montoContado) {
        byPlazo.set(plazo, normalizedRow);
      }
    }

    return Array.from(byPlazo.values()).sort((a, b) => a.plazo - b.plazo);
  };

  const ars = normalizeList(rawArs);
  const usd = normalizeList(rawUsd);

  const volumenTotalArs = Number(ars.reduce((acc, x) => acc + x.montoContado, 0).toFixed(2));
  const volumenTotalUsd = Number(usd.reduce((acc, x) => acc + x.montoContado, 0).toFixed(2));

  const resumen = {
    plazosArs: ars.length,
    plazosUsd: usd.length,
    tasaCortaArs: ars.length > 0 ? ars[0].tasaActual : 0,
    mejorTasaArs: ars.length > 0 ? Math.max(...ars.map((x) => x.tasaActual)) : 0,
    volumenTotalArs,
    tasaCortaUsd: usd.length > 0 ? usd[0].tasaActual : 0,
    mejorTasaUsd: usd.length > 0 ? Math.max(...usd.map((x) => x.tasaActual)) : 0,
    volumenTotalUsd,
    fechaOperacion: ars[0]?.fechaOperacion || usd[0]?.fechaOperacion || null
  };

  return { ars, usd, resumen };
}

/**
 * Normaliza la serie histórica de Riesgo País (EMBI+), deduplicando por fecha
 * y ordenando cronológicamente en sentido ascendente.
 * @param {Array} rawList
 * @returns {{ results: Array<{ fecha: string, valor: number }>, latest: { fecha: string, valor: number }|null }}
 */
function normalizeRiesgoPaisHistorico(rawList = []) {
  const byDate = new Map();
  for (const row of safeArray(rawList)) {
    if (!row || typeof row !== 'object') continue;
    const rawFecha = typeof row.fecha === 'string' ? row.fecha.trim() : '';
    if (!/^\d{4}-\d{2}-\d{2}/.test(rawFecha)) continue;
    const fecha = rawFecha.slice(0, 10);

    if (row.valor === null || row.valor === undefined || row.valor === '') continue;
    const valor = sanitizeNumber(row.valor, NaN);
    if (!Number.isFinite(valor) || valor < 0) continue;

    byDate.set(fecha, Number(valor.toFixed(2)));
  }

  const results = Array.from(byDate.entries())
    .sort((a, b) => (a[0] < b[0] ? -1 : (a[0] > b[0] ? 1 : 0)))
    .map(([fecha, valor]) => ({ fecha, valor }));

  return {
    results,
    latest: results.length > 0 ? results[results.length - 1] : null
  };
}

/**
 * Normaliza los indicadores diarios (UVA y CER) agrupándolos en un contrato único.
 * 
 * @param {Object} uvaRaw - Datos de UVA de CriptoYa
 * @param {Object} cerRaw - Datos de CER de CriptoYa
 * @returns {Object}
 */
function normalizeIndicadoresData(uvaRaw, cerRaw) {
  const uva = safeObject(uvaRaw);
  const cer = safeObject(cerRaw);

  const uvaValor = sanitizeNumber(uva.value);
  const uvaTimestamp = sanitizeNumber(uva.time);
  const uvaFecha = sanitizeDate(uvaTimestamp || uva.date);

  const cerValor = sanitizeNumber(cer.value);
  const cerTimestamp = sanitizeNumber(cer.time);
  const cerFecha = sanitizeDate(cerTimestamp || cer.date);

  return {
    uva: {
      valor: uvaValor,
      timestamp: uvaTimestamp,
      fecha: uvaFecha
    },
    cer: {
      valor: cerValor,
      timestamp: cerTimestamp,
      fecha: cerFecha
    }
  };
}

/**
 * Convierte una Tasa Efectiva Anual (TEA %) con capitalización mensual
 * a su Tasa Nominal Anual (TNA %) comercial equivalente.
 * @param {number|string} teaPct
 * @returns {number}
 */
function teaToTna(teaPct) {
  const tea = sanitizeNumber(teaPct, 0);
  if (tea <= 0) return 0;
  const tna = 12 * (Math.pow(1 + tea / 100, 1 / 12) - 1) * 100;
  return Number(tna.toFixed(2));
}

/**
 * Mapa de códigos oficiales de entidad BCRA a slugs amigables y estables.
 */
const BCRA_HIPO_BANK_SLUGS = {
  7: 'galicia',
  11: 'bna',
  15: 'icbc',
  17: 'bbva',
  20: 'bancor',
  27: 'supervielle',
  29: 'ciudad',
  34: 'patagonia',
  44: 'hipotecario',
  45: 'san_juan',
  65: 'municipal_rosario',
  72: 'santander',
  83: 'chubut',
  86: 'santa_cruz',
  94: 'corrientes',
  97: 'bpn',
  143: 'brubank',
  191: 'credicoop',
  268: 'tierra_del_fuego',
  285: 'macro',
  299: 'comafi',
  310: 'banco_del_sol',
  330: 'santa_fe',
  386: 'entre_rios',
  448: 'dino'
};

const BCRA_HIPO_BANK_URLS = {
  icbc: 'https://www.icbc.com.ar',
  supervielle: 'https://www.supervielle.com.ar',
  patagonia: 'https://www.bancopatagonia.com.ar',
  san_juan: 'https://www.bancosanjuan.com',
  municipal_rosario: 'https://www.bmros.com.ar',
  chubut: 'https://www.bancochubut.com.ar',
  santa_cruz: 'https://www.bancosantacruz.com',
  corrientes: 'https://www.bancodecorrientes.com.ar',
  bpn: 'https://www.bpn.com.ar',
  brubank: 'https://www.brubank.com',
  tierra_del_fuego: 'https://www.btf.com.ar',
  banco_del_sol: 'https://www.bancodelsol.com',
  santa_fe: 'https://www.bancosantafe.com.ar',
  entre_rios: 'https://www.bancoentrerios.com.ar',
  dino: 'https://www.bancodino.com'
};

function formatTitleCaseEntity(rawName = '') {
  const s = String(rawName || '').trim();
  if (!s) return 'Entidad Financiera';
  // Mantener siglas bancarias conocidas en mayúsculas
  const acronyms = new Set(['S.A.', 'S.A.U.', 'BNA', 'BBVA', 'ICBC', 'HSBC', 'BPN', 'CMF', 'BICE', 'VOII', 'UVA', 'CABA']);
  return s
    .toLowerCase()
    .split(/\s+/)
    .map((word) => {
      const upper = word.toUpperCase();
      if (acronyms.has(upper)) return upper;
      if (['de', 'del', 'la', 'las', 'los', 'y', 'en', 'e'].includes(word)) return word;
      return word.charAt(0).toUpperCase() + word.slice(1);
    })
    .join(' ')
    .replace(/^./, (c) => c.toUpperCase());
}

function classifyHipoDestino(rawDestino = '') {
  const d = String(rawDestino || '').toLowerCase();
  if (/propia|[uú]nica|permanente/.test(d)) return 'vivienda_unica';
  if (/adicional|2da|segunda|no permanente/.test(d)) return 'segunda_vivienda';
  if (/construcci/.test(d)) return 'construccion';
  if (/refacci|mejora|ampliaci|terminaci/.test(d)) return 'refaccion';
  return 'otros';
}

function formatMontoMaximoBcra(montoMax, fallbackTexto = 'Sin tope preestablecido') {
  const n = sanitizeNumber(montoMax, 0);
  if (n >= 999000000) return 'Sin tope preestablecido (DDJJ BCRA)';
  if (n >= 10000000) {
    return `Hasta $${Math.round(n).toLocaleString('es-AR')}`;
  }
  if (n >= 10000 && n < 10000000) {
    return `Hasta ${Math.round(n).toLocaleString('es-AR')} UVAs`;
  }
  return fallbackTexto || 'Sujeto a evaluación crediticia';
}

/**
 * Normaliza y agrupa por entidad bancaria las líneas hipotecarias UVA declaradas
 * en el Régimen de Transparencia del BCRA (/transparencia/v1.0/Prestamos/Hipotecarios),
 * fusionando metadatos de respaldo para los bancos insignia.
 *
 * @param {Array} rawResults
 * @param {Array} [curatedCatalog=[]]
 * @returns {{ banks: Array, resumenMercado: Object, totalLineasUva: number, fechaUltimaDDJJ: string|null }}
 */
function normalizeBcraHipotecarios(rawResults, curatedCatalog = []) {
  const rows = safeArray(rawResults);
  const curatedById = new Map();
  for (const item of safeArray(curatedCatalog)) {
    if (item && item.id) curatedById.set(item.id, item);
  }

  // Filtrar líneas hipotecarias ajustables por UVA con tasa y plazo válidos
  const uvaRows = rows.filter((r) => {
    if (!r || typeof r !== 'object') return false;
    const isUva = /uva/i.test(String(r.denominacion || '')) || /uva/i.test(String(r.nombreCompleto || ''));
    const tea = sanitizeNumber(r.tasaEfectivaAnualMaxima, 0);
    const plazo = sanitizeNumber(r.plazoMaximoOtorgable, 0);
    return isUva && tea > 0 && tea < 40 && plazo >= 60;
  });

  if (uvaRows.length === 0) {
    return { banks: [], resumenMercado: null, totalLineasUva: 0, fechaUltimaDDJJ: null };
  }

  const groups = new Map();
  for (const r of uvaRows) {
    const code = sanitizeNumber(r.codigoEntidad, 0);
    const slugFromCode = BCRA_HIPO_BANK_SLUGS[code];
    const fallbackSlug = String(r.descripcionEntidad || 'entidad')
      .toLowerCase()
      .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_|_$/g, '')
      .slice(0, 32);
    const id = slugFromCode || fallbackSlug || `entidad_${code}`;
    if (!groups.has(id)) {
      groups.set(id, { id, codigoEntidad: code, rawEntidad: r.descripcionEntidad || '', lines: [] });
    }
    groups.get(id).lines.push(r);
  }

  const banks = [];
  let fechaUltimaDDJJ = '';

  for (const group of groups.values()) {
    const curated = curatedById.get(group.id) || null;
    const allLines = group.lines;

    // Priorizar vivienda única permanente para las tasas principales de tabla
    const vivUnicaLines = allLines.filter((l) => classifyHipoDestino(l.destinoFondos) === 'vivienda_unica');
    const primaryLines = vivUnicaLines.length > 0 ? vivUnicaLines : allLines;

    const clientLines = primaryLines.filter((l) =>
      /sueldo|haberes|acredit|empleado.*p[uú]blico/i.test(String(l.beneficiario || ''))
    );
    const openLines = primaryLines.filter((l) =>
      /todos|abierto|no cliente|monotribut|responsable|relaci[oó]n de dependencia|cuenta en la entidad/i.test(String(l.beneficiario || ''))
    );

    const pickMinTea = (arr) => {
      const teas = arr.map((x) => sanitizeNumber(x.tasaEfectivaAnualMaxima, 0)).filter((v) => v > 0);
      return teas.length > 0 ? Math.min(...teas) : 0;
    };
    const pickMaxTea = (arr) => {
      const teas = arr.map((x) => sanitizeNumber(x.tasaEfectivaAnualMaxima, 0)).filter((v) => v > 0);
      return teas.length > 0 ? Math.max(...teas) : 0;
    };

    const teaCliRaw = pickMinTea(clientLines) || pickMinTea(primaryLines);
    const teaOpenCand = pickMinTea(openLines.filter((x) => sanitizeNumber(x.tasaEfectivaAnualMaxima, 0) >= teaCliRaw));
    const teaNoCliRaw = teaOpenCand || Math.max(teaCliRaw, pickMaxTea(primaryLines));

    const tnaClientes = teaToTna(teaCliRaw);
    const tnaNoClientes = Math.max(tnaClientes, teaToTna(teaNoCliRaw));

    const cftValues = primaryLines
      .map((x) => sanitizeNumber(x.costoFinancieroEfectivoTotalMaximo, 0))
      .filter((v) => v > 0);
    const cftMaximo = cftValues.length > 0 ? Number(Math.min(...cftValues).toFixed(2)) : Number(teaCliRaw.toFixed(2));
    const cftMaxGeneral = cftValues.length > 0 ? Number(Math.max(...cftValues).toFixed(2)) : cftMaximo;

    const plazoMaxMeses = Math.max(...allLines.map((x) => sanitizeNumber(x.plazoMaximoOtorgable, 0)).filter((v) => v > 0), 180);
    const plazoMaxAnos = Math.max(5, Math.round(plazoMaxMeses / 12));

    const ltvVals = allLines.map((x) => sanitizeNumber(x.relacionMontoTasacion, 0)).filter((v) => v > 0);
    const ltvMax = ltvVals.length > 0 ? Math.min(100, Math.round(Math.max(...ltvVals))) : (curated?.ltvMax || 75);

    const rciVals = primaryLines
      .map((x) => sanitizeNumber(x.relacionCuotaIngreso, 0))
      .filter((v) => v >= 15 && v <= 50);
    const relacionCuotaIngreso = rciVals.length > 0 ? Math.round(Math.min(...rciVals)) : (curated?.relacionCuotaIngreso || 25);

    const montoVals = primaryLines.map((x) => sanitizeNumber(x.montoMaximoOtorgable, 0)).filter((v) => v > 0);
    const maxMonto = montoVals.length > 0 ? Math.max(...montoVals) : 0;
    const montoMaximoTexto = formatMontoMaximoBcra(maxMonto, curated?.montoMaximoTexto);

    const ingVals = primaryLines.map((x) => sanitizeNumber(x.ingresoMinimoMensual, 0)).filter((v) => v > 0);
    const ingresoMinimoMensual = ingVals.length > 0 ? Math.round(Math.min(...ingVals)) : 0;

    const antigVals = allLines.map((x) => sanitizeNumber(x.antiguedadLaboralMinimaMeses, 0)).filter((v) => v > 0);
    const antiguedadLaboralMeses = antigVals.length > 0 ? Math.min(...antigVals) : 12;

    const edadVals = allLines.map((x) => sanitizeNumber(x.edadMaximaSolicitada, 0)).filter((v) => v >= 50 && v <= 95);
    const edadMaximaAnos = edadVals.length > 0 ? Math.max(...edadVals) : 75;

    const cancelVals = allLines.map((x) => sanitizeNumber(x.cargoMaximoCancelacionAnticipada, 0)).filter((v) => v >= 0);
    const cargoCancelacionAnticipada = cancelVals.length > 0 ? Number(Math.max(...cancelVals).toFixed(2)) : 0;

    const fechas = allLines.map((x) => String(x.fechaInformacion || '').trim()).filter((f) => /^\d{4}-\d{2}-\d{2}$/.test(f)).sort();
    const fechaInformacion = fechas.length > 0 ? fechas[fechas.length - 1] : null;
    if (fechaInformacion && fechaInformacion > fechaUltimaDDJJ) {
      fechaUltimaDDJJ = fechaInformacion;
    }

    const destinosKeysSet = new Set();
    const destinosTextosSet = new Set();
    for (const l of allLines) {
      destinosKeysSet.add(classifyHipoDestino(l.destinoFondos));
      if (l.destinoFondos) destinosTextosSet.add(String(l.destinoFondos).trim());
    }
    const destinosCategorias = Array.from(destinosKeysSet);
    const destinos = Array.from(destinosTextosSet).join(', ') || curated?.destinos || 'Adquisición de vivienda única y permanente';

    const masInfoObj = allLines.find((l) => l.masInformacion && String(l.masInformacion).trim().length > 10);
    const masInformacion = masInfoObj ? String(masInfoObj.masInformacion).trim() : '';

    // Deduplicar sub-líneas relevantes para el modal detallado
    const seenSub = new Set();
    const lineasDetalle = [];
    for (const l of allLines) {
      const lTea = Number(sanitizeNumber(l.tasaEfectivaAnualMaxima, 0).toFixed(2));
      const lTna = teaToTna(lTea);
      const lCft = Number(sanitizeNumber(l.costoFinancieroEfectivoTotalMaximo, 0).toFixed(2));
      const lPlazoAnos = Math.max(5, Math.round(sanitizeNumber(l.plazoMaximoOtorgable, 240) / 12));
      const lLtv = Math.min(100, Math.round(sanitizeNumber(l.relacionMontoTasacion, ltvMax)));
      const destTxt = String(l.destinoFondos || 'Vivienda').trim();
      const benTxt = String(l.beneficiario || 'General').trim();
      const sig = `${destTxt}|${benTxt}|${lTea}|${lPlazoAnos}|${lLtv}`;
      if (seenSub.has(sig)) continue;
      seenSub.add(sig);
      lineasDetalle.push({
        nombre: String(l.nombreCorto || l.nombreCompleto || 'Hipotecario UVA').trim(),
        destino: destTxt,
        destinoCategoria: classifyHipoDestino(destTxt),
        beneficiario: benTxt,
        tna: lTna,
        tea: lTea,
        cft: lCft || lTea,
        plazoAnos: lPlazoAnos,
        ltv: lLtv,
        relacionCuotaIngreso: Math.round(sanitizeNumber(l.relacionCuotaIngreso, relacionCuotaIngreso)),
        ingresoMinimo: Math.round(sanitizeNumber(l.ingresoMinimoMensual, 0)),
        montoMaximoTexto: formatMontoMaximoBcra(l.montoMaximoOtorgable)
      });
    }
    lineasDetalle.sort((a, b) => a.tna - b.tna);

    const nombreEntidad = curated?.entidad || formatTitleCaseEntity(group.rawEntidad);
    const lineaNombre = curated?.linea || String(primaryLines[0]?.nombreCorto || primaryLines[0]?.nombreCompleto || 'Préstamo Hipotecario UVA').trim();
    const tipoEntidad = curated?.tipo || (/provincia|naci[oó]n|ciudad|municipal|chubut|corrientes|neuqu|tierra del fuego/i.test(group.rawEntidad) ? 'Público' : 'Privado');
    const destacado = curated?.destacado
      ? `${curated.destacado} • DDJJ BCRA`
      : `CFT desde ${cftMaximo.toFixed(2)}% • Hasta ${plazoMaxAnos} años y ${ltvMax}% LTV`;

    banks.push({
      id: group.id,
      codigoEntidad: group.codigoEntidad,
      entidad: nombreEntidad,
      linea: lineaNombre,
      tipo: tipoEntidad,
      tnaClientes,
      teaClientes: Number(teaCliRaw.toFixed(2)),
      tnaClientesTexto: `UVA + ${tnaClientes.toFixed(2)}%`,
      tnaNoClientes,
      teaNoClientes: Number(teaNoCliRaw.toFixed(2)),
      tnaNoClientesTexto: `UVA + ${tnaNoClientes.toFixed(2)}%`,
      cftMaximo,
      cftMaxGeneral,
      plazoMaxAnos,
      plazoMaxMeses,
      ltvMax,
      montoMaximoPesos: maxMonto,
      montoMaximoTexto,
      relacionCuotaIngreso,
      ingresoMinimoMensual,
      antiguedadLaboralMeses,
      edadMaximaAnos,
      cargoCancelacionAnticipada,
      fechaInformacion,
      destacado,
      antiguedadDependencia: curated?.antiguedadDependencia || `${antiguedadLaboralMeses} meses de antigüedad laboral mínima (DDJJ BCRA)`,
      antiguedadIndependiente: curated?.antiguedadIndependiente || 'Según evaluación de ingresos formales (Monotributo / Responsable Inscripto)',
      codeudores: curated?.codeudores || 'Sujeto a política de suma de ingresos familiares de la entidad',
      edadLimite: `Hasta ${edadMaximaAnos} años (según declaración BCRA)`,
      destinos,
      destinosCategorias,
      segurosYGastos: curated?.segurosYGastos || `Cancelación anticipada máx.: ${cargoCancelacionAnticipada}% (exenta tras 25% del plazo o 180 días)`,
      masInformacion,
      sitioWeb: curated?.sitioWeb || BCRA_HIPO_BANK_URLS[group.id] || 'https://www.bcra.gob.ar/BCRAyVos/Comparacion_de_Comisiones.asp',
      cantidadLineas: lineasDetalle.length,
      lineasDetalle: lineasDetalle.slice(0, 12),
      source: 'bcra_transparencia_live'
    });
  }

  // Asegurar presencia de los bancos curados insignia si alguno faltara temporalmente en la DDJJ
  for (const curated of safeArray(curatedCatalog)) {
    if (curated && curated.id && !groups.has(curated.id)) {
      banks.push({
        ...curated,
        teaClientes: Number(((Math.pow(1 + (curated.tnaClientes / 100) / 12, 12) - 1) * 100).toFixed(2)),
        teaNoClientes: Number(((Math.pow(1 + (curated.tnaNoClientes / 100) / 12, 12) - 1) * 100).toFixed(2)),
        cftMaximo: Number((curated.tnaClientes + 1.2).toFixed(2)),
        destinosCategorias: ['vivienda_unica', 'segunda_vivienda'],
        cantidadLineas: 1,
        lineasDetalle: [],
        source: 'curated_fallback'
      });
    }
  }

  banks.sort((a, b) => a.tnaClientes - b.tnaClientes);

  const minBank = banks[0] || null;
  const plazoMaxSistema = banks.reduce((m, b) => Math.max(m, b.plazoMaxAnos || 0), 0);
  const bancosCon30Anos = banks.filter((b) => b.plazoMaxAnos >= 30).map((b) => b.entidad);
  const ltvBank = banks.reduce((best, b) => (!best || b.ltvMax > best.ltvMax ? b : best), null);
  const cuotaIngresoMax = banks.reduce((m, b) => Math.max(m, b.relacionCuotaIngreso || 0), 0);

  return {
    banks,
    totalLineasUva: uvaRows.length,
    fechaUltimaDDJJ: fechaUltimaDDJJ || null,
    resumenMercado: {
      tasaMinClientes: minBank ? minBank.tnaClientes : 0,
      teaMinClientes: minBank ? minBank.teaClientes : 0,
      bancoTasaMin: minBank ? minBank.entidad : '-',
      plazoMaxSistema,
      bancosCon30AnosCount: bancosCon30Anos.length,
      bancosCon30AnosPreview: bancosCon30Anos.slice(0, 4),
      ltvMaxSistema: ltvBank ? ltvBank.ltvMax : 0,
      bancoLtvMax: ltvBank ? ltvBank.entidad : '-',
      cuotaIngresoMax,
      totalEntidades: banks.length,
      totalLineasUva: uvaRows.length,
      fechaUltimaDDJJ: fechaUltimaDDJJ || null
    }
  };
}

/**
 * Normaliza el panel actual de Plazos Fijos (ArgentinaDatos + fallback BCRA filtrado + UVA precancelable).
 * @param {Array} argDatosList
 * @param {Array} bcraRawList
 * @param {Array} precancelablesList
 * @returns {{ tradicionales: Array, precancelablesUva: Array, source: string }}
 */
function normalizePlazosFijosPanel(argDatosList = [], bcraRawList = [], precancelablesList = []) {
  const argRows = safeArray(argDatosList);
  const tradicionales = [];
  let source = 'argentinadatos';

  for (const item of argRows) {
    if (!item || typeof item !== 'object') continue;
    const tnaClientes = normalizePercentage(item.tnaClientes);
    const tnaNoClientes = normalizePercentage(item.tnaNoClientes);
    const tnaPrincipal = tnaClientes > 0 ? tnaClientes : tnaNoClientes;
    if (tnaPrincipal <= 0) continue;

    const tem = Number((tnaPrincipal / 12).toFixed(2));
    const tea = Number(((Math.pow(1 + (tnaPrincipal / 100) / 12, 12) - 1) * 100).toFixed(2));

    const tasasPlazos = safeArray(item.tasas)
      .map((t) => ({
        plazoMinDias: sanitizeNumber(t?.plazoMinDias, 30),
        plazoMaxDias: sanitizeNumber(t?.plazoMaxDias, 30),
        tna: normalizePercentage(t?.tna)
      }))
      .filter((t) => t.tna > 0);

    tradicionales.push({
      entidad: formatTitleCaseEntity(item.entidad || 'Entidad Financiera'),
      descripcionEntidad: formatTitleCaseEntity(item.entidad || 'Entidad Financiera'),
      tna: tnaPrincipal,
      tnaClientes,
      tnaNoClientes,
      tem,
      tea,
      canal: tnaNoClientes > 0 ? 'Online (Clientes y No Clientes)' : 'Home Banking / Clientes',
      enlace: typeof item.enlace === 'string' && /^https?:\/\//i.test(item.enlace) ? item.enlace : null,
      tasasPlazos
    });
  }

  // Fallback: filtrar BCRA Transparencia /PlazosFijos (Pesos 30d, excluyendo mutuales y convirtiendo TEA->TNA)
  if (tradicionales.length === 0 && safeArray(bcraRawList).length > 0) {
    source = 'bcra_transparencia_filtered';
    const byBank = new Map();
    for (const item of safeArray(bcraRawList)) {
      if (!item || typeof item !== 'object') continue;
      const denom = String(item.denominacion || '').toLowerCase();
      const nameRaw = String(item.descripcionEntidad || '');
      const plazoMin = sanitizeNumber(item.plazoMinimoInvertirDias, 30);
      const teaRaw = sanitizeNumber(item.tasaEfectivaAnualMinima, 0);
      if (denom && !/peso/.test(denom)) continue;
      if (/mutual|cooperativa de cr[eé]dito/i.test(nameRaw)) continue;
      if (plazoMin < 28 || plazoMin > 35) continue;
      if (teaRaw <= 0 || teaRaw > 250) continue;

      const tna = teaToTna(teaRaw);
      const key = String(item.codigoEntidad || nameRaw).toLowerCase();
      const existing = byBank.get(key);
      if (!existing || tna > existing.tna) {
        const cleanName = formatTitleCaseEntity(nameRaw);
        byBank.set(key, {
          entidad: cleanName,
          descripcionEntidad: cleanName,
          tna,
          tnaClientes: tna,
          tnaNoClientes: 0,
          tem: Number((tna / 12).toFixed(2)),
          tea: Number(teaRaw.toFixed(2)),
          canal: item.canalConstitucion || 'Digital / Home Banking',
          enlace: null,
          tasasPlazos: []
        });
      }
    }
    tradicionales.push(...byBank.values());
  }

  tradicionales.sort((a, b) => b.tna - a.tna);

  const precancelablesUva = safeArray(precancelablesList)
    .filter((x) => x && typeof x === 'object' && x.entidad)
    .map((x) => ({
      id: String(x.id || x.entidad).toLowerCase().replace(/[^a-z0-9]+/g, '_'),
      entidad: formatTitleCaseEntity(x.entidad),
      canal: x.canal || 'Home Banking / App',
      enlace: typeof x.enlace === 'string' && /^https?:\/\//i.test(x.enlace) ? x.enlace : null,
      plazoMinDias: sanitizeNumber(x.plazoMinDias, 180),
      plazoMaxDias: sanitizeNumber(x.plazoMaxDias, 370),
      plazoPrecancelacionDias: sanitizeNumber(x.plazoPrecancelacionDias, 30),
      montoMinimo: sanitizeNumber(x.montoMinimo, 0),
      montoMaximo: sanitizeNumber(x.montoMaximo, 0),
      tnaSobreUva: normalizePercentage(x.tna),
      tnaPrecancelacion: normalizePercentage(x.tnaPrecancelacion)
    }))
    .sort((a, b) => b.tnaSobreUva - a.tnaSobreUva);

  return {
    tradicionales,
    precancelablesUva,
    source
  };
}

/**
 * Consolida el histórico diario de tasas de Plazo Fijo (Depósitos 30d, BADLAR, TAMAR)
 * y el cruce mensual TEM vs. Inflación (Tasa Real Mensual).
 * @param {Object} params
 * @returns {{ diario: Array, mensualVsInflacion: Array, resumen: Object }}
 */
function normalizePlazosFijosHistorico({
  depositos30d = [],
  bcraVar12 = [],
  badlar = [],
  tamar = [],
  inflacion = []
} = {}) {
  const dailyMap = new Map();
  const ensureDay = (fecha) => {
    if (!dailyMap.has(fecha)) {
      dailyMap.set(fecha, { fecha, pf30d: null, badlar: null, tamar: null });
    }
    return dailyMap.get(fecha);
  };

  // ArgentinaDatos depositos30Dias viene en fracción decimal (ej. 0.2167 = 21.67%, 1.3042 = 130.42%)
  for (const row of safeArray(depositos30d)) {
    const fecha = typeof row?.fecha === 'string' ? row.fecha.slice(0, 10) : '';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha)) continue;
    const raw = sanitizeNumber(row.valor, NaN);
    if (!Number.isFinite(raw) || raw < 0) continue;
    const pct = raw <= 5 ? Number((raw * 100).toFixed(2)) : Number(raw.toFixed(2));
    ensureDay(fecha).pf30d = pct;
  }

  // BCRA v4 /12 viene ya en porcentaje (ej. 21.67) y refresca la punta más reciente
  for (const row of safeArray(bcraVar12)) {
    const fecha = typeof row?.fecha === 'string' ? row.fecha.slice(0, 10) : '';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha)) continue;
    const val = sanitizeNumber(row.valor, NaN);
    if (!Number.isFinite(val) || val < 0) continue;
    ensureDay(fecha).pf30d = Number(val.toFixed(2));
  }

  // BCRA v4 /7 BADLAR bancos privados
  for (const row of safeArray(badlar)) {
    const fecha = typeof row?.fecha === 'string' ? row.fecha.slice(0, 10) : '';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha)) continue;
    const val = sanitizeNumber(row.valor, NaN);
    if (!Number.isFinite(val) || val < 0) continue;
    ensureDay(fecha).badlar = Number(val.toFixed(2));
  }

  // BCRA v4 /44 TAMAR bancos privados
  for (const row of safeArray(tamar)) {
    const fecha = typeof row?.fecha === 'string' ? row.fecha.slice(0, 10) : '';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha)) continue;
    const val = sanitizeNumber(row.valor, NaN);
    if (!Number.isFinite(val) || val < 0) continue;
    ensureDay(fecha).tamar = Number(val.toFixed(2));
  }

  const diario = Array.from(dailyMap.values()).sort((a, b) => (a.fecha < b.fecha ? -1 : (a.fecha > b.fecha ? 1 : 0)));

  // Agrupar promedio mensual de TNA 30d para cruzar con Inflación Mensual (IPC)
  const monthlyRateAcc = new Map();
  for (const d of diario) {
    if (d.pf30d === null) continue;
    const ym = d.fecha.slice(0, 7);
    if (!monthlyRateAcc.has(ym)) {
      monthlyRateAcc.set(ym, { sum: 0, count: 0 });
    }
    const acc = monthlyRateAcc.get(ym);
    acc.sum += d.pf30d;
    acc.count++;
  }

  const inflacionMap = new Map();
  for (const row of safeArray(inflacion)) {
    const fecha = typeof row?.fecha === 'string' ? row.fecha.slice(0, 10) : '';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha)) continue;
    const val = sanitizeNumber(row.valor, NaN);
    if (!Number.isFinite(val)) continue;
    inflacionMap.set(fecha.slice(0, 7), Number(val.toFixed(2)));
  }

  const mensualVsInflacion = [];
  const sortedMonths = Array.from(monthlyRateAcc.keys()).sort();
  for (const ym of sortedMonths) {
    if (!inflacionMap.has(ym)) continue;
    const acc = monthlyRateAcc.get(ym);
    const tnaPromedio = Number((acc.sum / acc.count).toFixed(2));
    // Rendimiento efectivo mensual aproximado a 30 días (TNA * 30 / 365)
    const tem = Number(((tnaPromedio * 30) / 365).toFixed(2));
    const inflacionMensual = inflacionMap.get(ym);
    const tasaRealMensual = Number(((((1 + tem / 100) / (1 + inflacionMensual / 100)) - 1) * 100).toFixed(2));
    mensualVsInflacion.push({
      periodo: ym,
      tnaPromedio,
      tem,
      inflacionMensual,
      tasaRealMensual
    });
  }

  const findLatest = (field) => {
    for (let i = diario.length - 1; i >= 0; i--) {
      if (diario[i][field] !== null && diario[i][field] !== undefined) {
        return { valor: diario[i][field], fecha: diario[i].fecha };
      }
    }
    return { valor: 0, fecha: null };
  };

  const ultimoPf30d = findLatest('pf30d');
  const ultimoBadlar = findLatest('badlar');
  const ultimoTamar = findLatest('tamar');
  const ultimoCruce = mensualVsInflacion.length > 0 ? mensualVsInflacion[mensualVsInflacion.length - 1] : null;

  return {
    diario,
    mensualVsInflacion,
    resumen: {
      ultimoPf30d: ultimoPf30d.valor,
      fechaPf30d: ultimoPf30d.fecha,
      temActual: Number(((ultimoPf30d.valor * 30) / 365).toFixed(2)),
      ultimoBadlar: ultimoBadlar.valor,
      fechaBadlar: ultimoBadlar.fecha,
      ultimoTamar: ultimoTamar.valor,
      fechaTamar: ultimoTamar.fecha,
      ultimaInflacion: ultimoCruce ? ultimoCruce.inflacionMensual : null,
      periodoInflacion: ultimoCruce ? ultimoCruce.periodo : null,
      tasaRealMensual: ultimoCruce ? ultimoCruce.tasaRealMensual : null
    }
  };
}

/**
 * Sanitiza valores centinela típicos del Régimen de Transparencia BCRA (ej. 999999, 99999999).
 * @param {any} val
 * @param {Object} [opts]
 * @param {boolean} [opts.allowZero=true]
 * @param {number} [opts.maxValid=100000000]
 * @returns {number|null}
 */
function sanitizeBcraSentinel(val, { allowZero = true, maxValid = 100000000 } = {}) {
  if (val === null || val === undefined || val === '') return null;
  const num = sanitizeNumber(val, NaN);
  if (!Number.isFinite(num) || num < 0) return null;
  if (!allowZero && num === 0) return null;
  const roundedStr = String(Math.round(num));
  const floorStr = String(Math.floor(num));
  if (/^9{6,}$/.test(roundedStr) || /^9{6,}$/.test(floorStr) || num >= maxValid) {
    return null;
  }
  return Number(num.toFixed(2));
}

function makeBcraEntityId(codigoEntidad, rawEntidad, suffix = '') {
  const code = sanitizeNumber(codigoEntidad, 0);
  const slug = BCRA_HIPO_BANK_SLUGS[code] || String(rawEntidad || 'entidad')
    .toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_|_$/g, '')
    .slice(0, 24);
  return suffix ? `${slug || `entidad_${code}`}_${suffix}` : (slug || `entidad_${code}`);
}

/**
 * Normaliza las líneas de Tarjetas de Crédito del Régimen de Transparencia BCRA (/transparencia/v1.0/TarjetasCredito).
 * @param {Array} rawResults
 * @returns {{ totalEntidades: number, totalProductos: number, results: Array }}
 */
function normalizeBcraTarjetas(rawResults = []) {
  const rows = safeArray(rawResults);
  const entidadesSet = new Set();
  const results = [];

  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (!r || typeof r !== 'object') continue;

    const codigoEntidad = sanitizeNumber(r.codigoEntidad, 0);
    const entidad = formatTitleCaseEntity(r.descripcionEntidad || 'Entidad Financiera');
    entidadesSet.add(codigoEntidad || entidad);

    const nombre = String(r.nombreCompleto || r.nombreCorto || 'Tarjeta de Crédito').trim();
    const segmento = String(r.segmento || 'Clásica / Nacional').trim();
    const comisionMantenimiento = sanitizeBcraSentinel(r.comisionMaximaAdministracionMantenimiento, { allowZero: true, maxValid: 5000000 });
    const comisionRenovacion = sanitizeBcraSentinel(r.comisionMaximaRenovacion, { allowZero: true, maxValid: 10000000 });
    const teaFinanciacion = sanitizeBcraSentinel(r.tasaEfectivaAnualMaximaFinanciacion, { allowZero: true, maxValid: 5000 }) ?? 0;
    const teaAdelanto = sanitizeBcraSentinel(r.tasaEfectivaAnualMaximaAdelantoEfectivo, { allowZero: true, maxValid: 5000 }) ?? 0;
    const ingresoMinimo = sanitizeBcraSentinel(r.ingresoMinimoMensual, { allowZero: false, maxValid: 50000000 });
    const territorio = String(r.territorioValidez || 'Nacional').trim();
    const fechaInformacion = typeof r.fechaInformacion === 'string' && /^\d{4}-\d{2}-\d{2}/.test(r.fechaInformacion)
      ? r.fechaInformacion.slice(0, 10)
      : null;

    results.push({
      id: makeBcraEntityId(codigoEntidad, r.descripcionEntidad, String(i + 1)),
      entidad,
      nombre,
      segmento,
      comisionMantenimiento,
      comisionRenovacion,
      teaFinanciacion,
      teaAdelanto,
      ingresoMinimo,
      territorio,
      fechaInformacion
    });
  }

  results.sort((a, b) => {
    const ca = a.comisionMantenimiento !== null ? a.comisionMantenimiento : Number.MAX_SAFE_INTEGER;
    const cb = b.comisionMantenimiento !== null ? b.comisionMantenimiento : Number.MAX_SAFE_INTEGER;
    if (ca !== cb) return ca - cb;
    return a.entidad.localeCompare(b.entidad, 'es');
  });

  return {
    totalEntidades: entidadesSet.size,
    totalProductos: results.length,
    results
  };
}

/**
 * Normaliza las líneas de Préstamos Prendarios del Régimen de Transparencia BCRA (/transparencia/v1.0/Prestamos/Prendarios).
 * @param {Array} rawResults
 * @returns {{ totalEntidades: number, totalLineas: number, results: Array }}
 */
function normalizeBcraPrendarios(rawResults = []) {
  const rows = safeArray(rawResults);
  const entidadesSet = new Set();
  const results = [];

  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (!r || typeof r !== 'object') continue;

    const codigoEntidad = sanitizeNumber(r.codigoEntidad, 0);
    const entidad = formatTitleCaseEntity(r.descripcionEntidad || 'Entidad Financiera');
    entidadesSet.add(codigoEntidad || entidad);

    const teaRaw = sanitizeBcraSentinel(r.tasaEfectivaAnualMaxima, { allowZero: false, maxValid: 2000 });
    const tea = teaRaw !== null ? teaRaw : 0;
    const tna = teaToTna(tea);
    const cftRaw = sanitizeBcraSentinel(r.costoFinancieroEfectivoTotalMaximo, { allowZero: true, maxValid: 5000 });
    const cftMaximo = cftRaw !== null ? cftRaw : tea;
    const ltvClean = sanitizeBcraSentinel(r.relacionMontoTasacion, { allowZero: true, maxValid: 1000 });
    const ltvMax = ltvClean !== null ? Math.min(100, Math.max(0, Math.round(ltvClean))) : null;
    const plazoClean = sanitizeBcraSentinel(r.plazoMaximoOtorgable, { allowZero: false, maxValid: 600 });
    const plazoMaxMeses = plazoClean !== null ? Math.round(plazoClean) : null;
    const montoMax = sanitizeBcraSentinel(r.montoMaximoOtorgable, { allowZero: false, maxValid: 100000000000 });
    const cuotaInicial = sanitizeBcraSentinel(r.cuotaInicial, { allowZero: false, maxValid: 500000000 });

    const fechaInformacion = typeof r.fechaInformacion === 'string' && /^\d{4}-\d{2}-\d{2}/.test(r.fechaInformacion)
      ? r.fechaInformacion.slice(0, 10)
      : null;

    results.push({
      id: makeBcraEntityId(codigoEntidad, r.descripcionEntidad, String(i + 1)),
      entidad,
      nombre: String(r.nombreCompleto || r.nombreCorto || 'Préstamo Prendario').trim(),
      destino: String(r.destinoFondos || 'Adquisición de automotores').trim(),
      moneda: String(r.denominacion || 'Pesos').trim(),
      tna,
      tea,
      cftMaximo,
      ltvMax,
      plazoMaxMeses,
      montoMax,
      cuotaInicial,
      beneficiario: String(r.beneficiario || 'General').trim(),
      tipoTasa: String(r.tipoTasa || 'Fija').trim(),
      fechaInformacion
    });
  }

  results.sort((a, b) => {
    const ta = a.tna > 0 ? a.tna : Number.MAX_SAFE_INTEGER;
    const tb = b.tna > 0 ? b.tna : Number.MAX_SAFE_INTEGER;
    if (ta !== tb) return ta - tb;
    return a.entidad.localeCompare(b.entidad, 'es');
  });

  return {
    totalEntidades: entidadesSet.size,
    totalLineas: results.length,
    results
  };
}

/**
 * Normaliza las Cajas de Ahorro del Régimen de Transparencia BCRA (/transparencia/v1.0/CajasAhorros).
 * @param {Array} rawResults
 * @returns {{ totalEntidades: number, results: Array }}
 */
function normalizeBcraCajasAhorro(rawResults = []) {
  const rows = safeArray(rawResults);
  const byEntity = new Map();

  for (const r of rows) {
    if (!r || typeof r !== 'object') continue;
    const codigoEntidad = sanitizeNumber(r.codigoEntidad, 0);
    const entidad = formatTitleCaseEntity(r.descripcionEntidad || 'Entidad Financiera');
    const rawProc = String(r.procesoSimplificadoDebidaDiligencia || '').trim().toUpperCase();
    const procesoSimplificado = rawProc === 'SI' || rawProc === 'SÍ' || rawProc === 'TRUE' || r.procesoSimplificadoDebidaDiligencia === true;
    const fechaInformacion = typeof r.fechaInformacion === 'string' && /^\d{4}-\d{2}-\d{2}/.test(r.fechaInformacion)
      ? r.fechaInformacion.slice(0, 10)
      : null;

    const key = codigoEntidad || entidad;
    if (!byEntity.has(key)) {
      byEntity.set(key, {
        codigoEntidad,
        entidad,
        procesoSimplificado,
        fechaInformacion
      });
    }
  }

  const results = Array.from(byEntity.values()).sort((a, b) => a.entidad.localeCompare(b.entidad, 'es'));

  return {
    totalEntidades: results.length,
    results
  };
}

module.exports = {
  sanitizeNumber,
  normalizePercentage,
  sanitizeDate,
  safeArray,
  safeObject,
  teaToTna,
  normalizeDolarData,
  normalizeCriptoData,
  normalizeBancosData,
  normalizeRendimientosData,
  normalizeCuentasRemuneradasUsd,
  normalizePlazosFijosUsd,
  normalizeCaucionesData,
  normalizeRiesgoPaisHistorico,
  normalizeIndicadoresData,
  normalizeBcraHipotecarios,
  normalizePlazosFijosPanel,
  normalizePlazosFijosHistorico,
  normalizeBcraTarjetas,
  normalizeBcraPrendarios,
  normalizeBcraCajasAhorro
};
