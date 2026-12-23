/**
 * services/cacheService.js
 * Gestor de caché en memoria con TTL granular, desalojo LRU y estadísticas.
 */

class CacheService {
  /**
   * @param {Object} options
   * @param {number} [options.defaultTTL=300] TTL por defecto en segundos (5 min)
   * @param {number} [options.maxEntries=2000] Capacidad máxima de entradas en memoria
   * @param {number} [options.cleanupIntervalMs=60000] Intervalo de purga automática de expirados
   */
  constructor(options = {}) {
    this.defaultTTL = options.defaultTTL || 300;
    this.maxEntries = options.maxEntries || 2000;
    this.cleanupIntervalMs = options.cleanupIntervalMs || 60000;

    /** @type {Map<string, { value: any, expiresAt: number, staleUntil: number, createdAt: number, hits: number, serialized: any }>} */
    this.store = new Map();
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
        this.store.delete(key);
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

    // Si ya existe la clave, eliminarla primero para actualizar posición LRU
    if (this.store.has(key)) {
      this.store.delete(key);
    } else if (this.store.size >= this.maxEntries) {
      // Desalojar la entrada más antigua (primer elemento del Map)
      const oldestKey = this.store.keys().next().value;
      if (oldestKey !== undefined) {
        this.store.delete(oldestKey);
        this.stats.evictions++;
      }
    }

    this.store.set(key, {
      value,
      expiresAt,
      staleUntil,
      createdAt: now,
      hits: 0,
      serialized: (options && options.serialized) ? options.serialized : null
    });

    this.stats.sets++;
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
        this.store.delete(key);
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
        this.store.delete(key);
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
      this.store.delete(key);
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
      this.store.delete(key);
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
        this.store.delete(key);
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
