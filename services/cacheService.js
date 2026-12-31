/**
 * services/cacheService.js
 * Gestor de caché en memoria con TTL granular, desalojo LRU y estadísticas.
 */

const DEFAULT_MAX_BYTES = 128 * 1024 * 1024; // 128 MB presupuesto blando por defecto

/**
 * Estima de forma acotada O(1) el tamaño en bytes de un valor crudo sin usar JSON.stringify.
 * @param {any} value
 * @param {number} [depth=0]
 * @returns {number}
 */
function estimateRawValueBytes(value, depth = 0) {
  if (value === null || value === undefined) return 8;
  const t = typeof value;
  if (t === 'boolean' || t === 'number') return 8;
  if (t === 'string') return Buffer.byteLength(value, 'utf8');
  if (Buffer.isBuffer(value)) return value.length;
  if (t !== 'object') return 16;

  if (depth >= 2) return 64;

  if (Array.isArray(value)) {
    const len = value.length;
    if (len === 0) return 32;
    const sampleCount = Math.min(len, 8);
    let sampleSum = 0;
    for (let i = 0; i < sampleCount; i++) {
      sampleSum += estimateRawValueBytes(value[i], depth + 1);
    }
    return 32 + Math.round((sampleSum / sampleCount) * len);
  }

  const keys = Object.keys(value);
  const keyCount = keys.length;
  if (keyCount === 0) return 48;
  const sampleCount = Math.min(keyCount, 12);
  let sampleSum = 0;
  for (let i = 0; i < sampleCount; i++) {
    const k = keys[i];
    sampleSum += Buffer.byteLength(k, 'utf8') + estimateRawValueBytes(value[k], depth + 1);
  }
  return 48 + Math.round((sampleSum / sampleCount) * keyCount);
}

/**
 * Calcula los bytes estimados de una entrada usando buffers pre-serializados si existen,
 * o estimación O(1) acotada para objetos crudos.
 * @param {any} value
 * @param {any} serialized
 * @returns {number}
 */
function estimateEntryBytes(value, serialized) {
  if (serialized && typeof serialized === 'object') {
    let bufBytes = 0;
    const seen = new Set();
    const candidates = [
      serialized.jsonBuffer,
      serialized.gzipBuffer,
      serialized.jsonWithCachedBuffer,
      serialized.gzipWithCachedBuffer
    ];
    for (let i = 0; i < candidates.length; i++) {
      const buf = candidates[i];
      if (buf && (Buffer.isBuffer(buf) || typeof buf === 'string') && !seen.has(buf)) {
        seen.add(buf);
        bufBytes += Buffer.byteLength(buf);
      }
    }
    if (bufBytes > 0) {
      return bufBytes;
    }
  }
  return estimateRawValueBytes(value);
}

class CacheService {
  /**
   * @param {Object} options
   * @param {number} [options.defaultTTL=300] TTL por defecto en segundos (5 min)
   * @param {number} [options.maxEntries=2000] Capacidad máxima de entradas en memoria
   * @param {number} [options.maxBytes=134217728] Presupuesto blando de memoria en bytes (128 MB)
   * @param {number} [options.cleanupIntervalMs=60000] Intervalo de purga automática de expirados
   */
  constructor(options = {}) {
    this.defaultTTL = options.defaultTTL || 300;
    this.maxEntries = options.maxEntries || 2000;
    this.maxBytes = (typeof options.maxBytes === 'number' && options.maxBytes > 0)
      ? options.maxBytes
      : DEFAULT_MAX_BYTES;
    this.cleanupIntervalMs = options.cleanupIntervalMs !== undefined ? options.cleanupIntervalMs : 60000;

    /** @type {Map<string, { value: any, expiresAt: number, staleUntil: number, createdAt: number, hits: number, serialized: any, persistent: boolean, estimatedBytes: number }>} */
    this.store = new Map();
    /** @type {number} */
    this.memoryBytes = 0;
    /** @type {Set<Function>} */
    this._clearListeners = new Set();
    /** @type {number} */
    this._epoch = 0;

    this.stats = {
      hits: 0,
      misses: 0,
      sets: 0,
      deletes: 0,
      evictions: 0,
      expirations: 0
    };

    // Preconfiguración estándar de TTLs en segundos
    this.TTL = {
      CATALOG: 86400,          // 24 horas (/api/monetarias, /api/metodologia)
      HISTORICAL_SERIES: 3600, // 1 hora (/api/monetarias/:id, /api/indec/series, /api/argentinadatos/...)
      TRANSPARENCY: 1800,      // 30 minutos (/api/bcra-transparencia/*)
      LIVE_MARKET: 30,         // 30 segundos (/api/mercado-dolarapi/*, /api/mercado/live/:tipo, /api/byma/*, /api/bcra-cambiarias/Cotizaciones)
      IDENTIFIER_QUERY: 300,   // 5 minutos (/api/bcra-deudores/*, /api/bcra-cheques/*)
      FALLBACK_PERSISTENT: 604800, // 7 días (para paneles de contingencia fuera de horario)
      BANCOS: 60,              // 60 segundos (/api/criptoya/bancos)
      INDICADORES: 3600,       // 1 hora (/api/criptoya/indicadores)
      FINANZAS: 1800           // 30 minutos (/api/finanzas/rendimientos)
    };

    // Iniciar timer de limpieza periódica de entradas expiradas
    if (this.cleanupIntervalMs > 0) {
      this.cleanupTimer = setInterval(() => {
        this.purgeExpired();
      }, this.cleanupIntervalMs);

      // Evitar que el timer bloquee la finalización del proceso de Node.js
      if (this.cleanupTimer.unref) {
        this.cleanupTimer.unref();
      }
    }
  }

  /**
   * Elimina una entrada interna actualizando memoryBytes.
   * @param {string} key
   * @param {Object} [entry]
   * @private
   */
  _removeEntry(key, entry) {
    const target = entry || this.store.get(key);
    if (!target) return false;
    this.store.delete(key);
    this.memoryBytes = Math.max(0, this.memoryBytes - (target.estimatedBytes || 0));
    return true;
  }

  /**
   * Selecciona la clave candidata a desalojo LRU, protegiendo entradas persistentes
   * salvo que solo queden entradas persistentes.
   * @param {string} [excludeKey]
   * @returns {string|undefined}
   * @private
   */
  _findEvictionCandidateKey(excludeKey) {
    let hasAnyNonPersistent = false;
    for (const [k, entry] of this.store.entries()) {
      if (!entry.persistent) {
        hasAnyNonPersistent = true;
        if (k !== excludeKey) {
          return k;
        }
      }
    }
    if (hasAnyNonPersistent) {
      return undefined;
    }
    for (const k of this.store.keys()) {
      if (k !== excludeKey) {
        return k;
      }
    }
    return undefined;
  }

  /**
   * Desaloja entradas LRU mientras se supere maxBytes (respetando presupuesto blando y persistencia).
   * @param {string} [excludeKey]
   * @private
   */
  _evictOverBudget(excludeKey) {
    while (this.memoryBytes > this.maxBytes && this.store.size > 1) {
      const candidateKey = this._findEvictionCandidateKey(excludeKey);
      if (candidateKey === undefined) break;
      this._removeEntry(candidateKey);
      this.stats.evictions++;
    }
  }

  /**
   * Obtiene un valor de la caché.
   * @param {string} key 
   * @returns {any|null}
   */
  get(key) {
    if (!this.store.has(key)) {
      this.stats.misses++;
      return null;
    }

    const entry = this.store.get(key);
    const now = Date.now();

    if (entry.expiresAt <= now) {
      const staleUntil = entry.staleUntil || entry.expiresAt;
      if (staleUntil <= now) {
        this._removeEntry(key, entry);
        this.stats.expirations++;
      }
      this.stats.misses++;
      return null;
    }

    entry.hits++;
    this.stats.hits++;

    // Mover al final del Map para comportamiento LRU (actualizar orden de uso)
    this.store.delete(key);
    this.store.set(key, entry);

    return entry.value;
  }

  /**
   * Guarda un valor en la caché con un TTL específico en segundos.
   * @param {string} key 
   * @param {any} value 
   * @param {number} [ttlSeconds] 
   * @param {Object} [options]
   * @param {number} [options.staleTtlSeconds=0] Ventana adicional SWR en segundos
   * @param {Object|null} [options.serialized=null] Buffers pre-serializados/pre-comprimidos
   * @param {number} [options.createdAt] Timestamp de creación opcional
   * @param {boolean} [options.persistent=false] Proteger frente a desalojo LRU
   */
  set(key, value, ttlSeconds, options = {}) {
    const ttl = (typeof ttlSeconds === 'number' && ttlSeconds > 0)
      ? ttlSeconds
      : this.defaultTTL;

    const staleTtl = (options && typeof options.staleTtlSeconds === 'number' && options.staleTtlSeconds > 0)
      ? options.staleTtlSeconds
      : 0;

    const now = (options && typeof options.createdAt === 'number') ? options.createdAt : Date.now();
    const expiresAt = now + (ttl * 1000);
    const staleUntil = expiresAt + (staleTtl * 1000);
    const serialized = (options && options.serialized) ? options.serialized : null;
    const persistent = Boolean((options && options.persistent === true) || ttl >= this.TTL.FALLBACK_PERSISTENT);
    const estimatedBytes = estimateEntryBytes(value, serialized);

    // Si ya existe la clave, eliminarla primero para actualizar posición LRU y memoria
    if (this.store.has(key)) {
      this._removeEntry(key);
    } else if (this.store.size >= this.maxEntries) {
      const candidateKey = this._findEvictionCandidateKey(key);
      if (candidateKey !== undefined) {
        this._removeEntry(candidateKey);
        this.stats.evictions++;
      } else {
        const oldestKey = this.store.keys().next().value;
        if (oldestKey !== undefined) {
          this._removeEntry(oldestKey);
          this.stats.evictions++;
        }
      }
    }

    this.store.set(key, {
      value,
      expiresAt,
      staleUntil,
      createdAt: now,
      hits: 0,
      serialized,
      persistent,
      estimatedBytes
    });

    this.memoryBytes += estimatedBytes;
    this.stats.sets++;

    if (this.memoryBytes > this.maxBytes) {
      this._evictOverBudget(key);
    }
  }

  /**
   * Recalcula el tamaño estimado de una entrada tras adjuntar buffers serializados perezosamente.
   * @param {string} key
   * @returns {number}
   */
  updateEntryBytes(key) {
    const entry = this.store.get(key);
    if (!entry) return 0;
    const prevBytes = entry.estimatedBytes || 0;
    const nextBytes = estimateEntryBytes(entry.value, entry.serialized);
    entry.estimatedBytes = nextBytes;
    this.memoryBytes = Math.max(0, this.memoryBytes - prevBytes + nextBytes);
    if (this.memoryBytes > this.maxBytes) {
      this._evictOverBudget(key);
    }
    return nextBytes;
  }

  /**
   * Verifica si una clave existe y no ha expirado.
   * @param {string} key 
   * @returns {boolean}
   */
  has(key) {
    if (!this.store.has(key)) return false;
    const entry = this.store.get(key);
    const now = Date.now();
    if (entry.expiresAt <= now) {
      const staleUntil = entry.staleUntil || entry.expiresAt;
      if (staleUntil <= now) {
        this._removeEntry(key, entry);
        this.stats.expirations++;
      }
      return false;
    }
    return true;
  }

  /**
   * Obtiene información detallada de una entrada en caché (TTL restante, fecha creación).
   * Actualiza el orden de uso LRU e incrementa las métricas de aciertos/fallos.
   * @param {string} key 
   * @returns {{ value: any, ttlRemaining: number, createdAt: number, hits: number } | null}
   */
  getEntry(key) {
    if (!this.store.has(key)) {
      this.stats.misses++;
      return null;
    }

    const entry = this.store.get(key);
    const now = Date.now();

    if (entry.expiresAt <= now) {
      const staleUntil = entry.staleUntil || entry.expiresAt;
      if (staleUntil <= now) {
        this._removeEntry(key, entry);
        this.stats.expirations++;
      }
      this.stats.misses++;
      return null;
    }

    entry.hits++;
    this.stats.hits++;

    // Mover al final del Map para comportamiento LRU (actualizar orden de uso)
    this.store.delete(key);
    this.store.set(key, entry);

    return {
      value: entry.value,
      ttlRemaining: Math.max(0, Math.ceil((entry.expiresAt - now) / 1000)),
      createdAt: entry.createdAt,
      hits: entry.hits,
      serialized: entry.serialized || null,
      _entryRef: entry
    };
  }

  /**
   * Obtiene una entrada expirada dentro de la ventana stale-while-revalidate sin alterar getStats().
   * @param {string} key
   * @param {number} [staleTtlSeconds=0]
   * @returns {{ data: any, createdAt: number, expiresAt: number, ageMs: number, serialized?: any } | null}
   */
  getStaleEntry(key, staleTtlSeconds = 0) {
    if (!this.store.has(key)) return null;
    const entry = this.store.get(key);
    const now = Date.now();
    const effectiveWindowMs = (typeof staleTtlSeconds === 'number' && staleTtlSeconds > 0)
      ? staleTtlSeconds * 1000
      : Math.max(0, (entry.staleUntil || entry.expiresAt) - entry.expiresAt);
    const staleDeadline = entry.expiresAt + effectiveWindowMs;

    if (now > staleDeadline) {
      this._removeEntry(key, entry);
      this.stats.expirations++;
      return null;
    }

    const result = {
      data: entry.value,
      createdAt: entry.createdAt,
      expiresAt: entry.expiresAt,
      ageMs: Math.max(0, now - entry.createdAt)
    };
    if (entry.serialized) {
      result.serialized = entry.serialized;
    }
    return result;
  }

  /**
   * Retorna la época actual de la caché (se incrementa en cada clear()).
   * @returns {number}
   */
  getEpoch() {
    return this._epoch;
  }

  /**
   * Elimina una clave de la caché.
   * @param {string} key 
   * @returns {boolean}
   */
  delete(key) {
    if (this.store.has(key)) {
      this._removeEntry(key);
      this.stats.deletes++;
      return true;
    }
    return false;
  }

  /**
   * Registra un listener a invocar cuando se ejecuta clear().
   * @param {Function} listener
   * @returns {Function} Función para desuscribir el listener
   */
  onClear(listener) {
    if (typeof listener === 'function') {
      this._clearListeners.add(listener);
    }
    return () => this._clearListeners.delete(listener);
  }

  /**
   * Limpia toda la caché y resetea las entradas.
   */
  clear() {
    this._epoch++;
    this.store.clear();
    this.memoryBytes = 0;
    for (const listener of this._clearListeners) {
      try {
        listener();
      } catch (_) {}
    }
  }

  /**
   * Purga todas las entradas que hayan expirado (respetando ventana SWR si aplica).
   * @returns {number} Cantidad de entradas eliminadas
   */
  purgeExpired() {
    const now = Date.now();
    let purged = 0;
    for (const [key, entry] of this.store.entries()) {
      const deadline = entry.staleUntil || entry.expiresAt;
      if (deadline <= now) {
        this._removeEntry(key, entry);
        this.stats.expirations++;
        purged++;
      }
    }
    return purged;
  }

  /**
   * Retorna métricas de rendimiento y estado de la caché.
   * @param {Object} [options]
   * @param {boolean} [options.includeKeys=true] Incluir el listado completo de claves
   * @returns {Object}
   */
  getStats({ includeKeys = true } = {}) {
    const totalRequests = this.stats.hits + this.stats.misses;
    const hitRate = totalRequests > 0
      ? Number(((this.stats.hits / totalRequests) * 100).toFixed(2))
      : 0;

    const result = {
      ...this.stats,
      size: this.store.size,
      maxEntries: this.maxEntries,
      memoryBytes: this.memoryBytes,
      maxBytes: this.maxBytes,
      hitRate: `${hitRate}%`
    };

    if (includeKeys) {
      result.keys = Array.from(this.store.keys());
    }

    return result;
  }

  /**
   * Cierra el servicio y detiene el timer de limpieza.
   */
  destroy() {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
    }
    this.clear();
  }
}

// Instancia singleton por defecto
const defaultCacheService = new CacheService();

module.exports = {
  CacheService,
  cacheService: defaultCacheService
};
