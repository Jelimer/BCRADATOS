# Project: bcra-monetarias — Portal Financiero y Macroeconómico Argentino

## Architecture

El proyecto es una plataforma web integral full-stack de alto rendimiento compuesta por:

1. **Backend (Node.js / Express):**
   - Servidor proxy y orquestador de APIs externas para sortear restricciones de CORS, aplicar políticas de resiliencia, control de timeouts, reintentos con backoff exponencial con jitter y normalización de contratos JSON.
   - Integración de fuentes oficiales y de mercado: BCRA (Monetarias v4.0, Cambiarias v1.0, Régimen de Transparencia, Central de Deudores v1.0, Cheques Denunciados v1.0), INDEC Series de Tiempo, BYMA Open API (Bonos y Fichas Técnicas), DolarApi v1, ArgentinaDatos y CriptoYa.
   - Módulo de validación y sanitización estricta de contratos en `services/schemaValidator.js` (`sanitizeNumber`, `normalizePercentage`, `sanitizeDate`, `safeArray`, `safeObject`, `normalizeDolarData`, `normalizeCriptoData`, `normalizeBancosData`, `normalizeRendimientosData`, `normalizeIndicadoresData`), blindando la plataforma contra cambios de esquema upstream, nulos y tipos heterogéneos.
   - Endpoints proxy financieros avanzados incorporados:
     - `GET /api/criptoya/dolar`: cotizaciones unificadas (oficial, blue, mep, ccl, cripto, tarjeta, mayorista) con cálculo automático de brechas cambiarias relativas al oficial.
     - `GET /api/criptoya/cripto/:coin?/:fiat?`: cotizaciones por exchange y motor de cálculo de mejor arbitraje (compra más barata vs venta más cara y spread porcentual).
     - `GET /api/criptoya/bancos`: cotizaciones minoristas de compra/venta por entidad bancaria en tiempo real y promedios generales del sistema.
     - `GET /api/finanzas/rendimientos`: tasas APY, rendimientos mensuales estimados y topes bonificados de billeteras virtuales y stablecoins (ArgentinaDatos).
     - `GET /api/criptoya/indicadores`: consolidación concurrente resiliente de coeficientes UVA y CER.
   - Capa de caché LRU en memoria en backend (`services/cacheService.js`, `middleware/cacheMiddleware.js` y `services/bcraCatalogService.js`) con capacidad para 2.000 entradas, desalojo estricto $O(1)$, purga periódica cada 60s, control de época (`getEpoch()`), buffers pre-serializados y pre-comprimidos (`gzip` cuando $\ge 1.024$ B), modo **Stale-While-Revalidate (SWR)** seguro mediante respuesta sintética aislada (`fakeRes` + deduplicación `inFlight`), y políticas de expiración (TTL) diferenciadas por volatilidad del dato:
     - `LIVE_MARKET` (30s): cotizaciones vivas de dólar y cripto (SWR habilitado en rutas live).
     - `BANCOS` (60s): cotizaciones bancarias minoristas y BYMA (SWR habilitado en `/api/byma/panel/public-bonds` e `/api/byma/indicadores`).
     - `IDENTIFIER_QUERY` (300s / 5m): consultas por CUIT de deudores y cheques.
     - `TRANSPARENCY` / `FINANZAS` (1.800s / 30m): plazos fijos (SWR habilitado en `/api/finanzas/plazos-fijos/panel`), comisiones, tarjetas de crédito, préstamos personales/hipotecarios/prendarios, cajas de ahorro y rendimientos fintech.
     - `HISTORICAL_SERIES` / `INDICADORES` (3.600s / 1h): series históricas de BCRA (`limit=3000` por defecto), INDEC y coeficientes UVA/CER.
     - `CATALOG` (86.400s / 24h): catálogo completo paginado de variables (4.037 vars en 12 categorías con `?categoria=`) y metodologías (`/api/metodologia` y `/api/metodologia/:id`) del BCRA.
     - `FALLBACK_PERSISTENT` (604.800s / 7 días): snapshots en memoria para continuidad operativa ante caídas o fuera de horario (BYMA bonos y Riesgo País, CriptoYa, Hipotecarios, Tarjetas, Prendarios, Cajas de Ahorro).
   - Nuevos endpoints oficiales integrados (v3.1.0-PROD):
     - `GET /api/metodologia/:id`: nota metodológica individual bajo demanda con normalización de 404 del BCRA a `HTTP 200 { status: 200, results: [], found: false }`.
     - `GET /api/transparencia/tarjetas`: 523 productos de tarjetas de crédito (136 entidades) normalizados desde `BCRA Transparencia /v1.0/TarjetasCredito` con sanitización de sentinelas (`999999`) y fallback seguro HTTP 200.
     - `GET /api/transparencia/prendarios`: 525 líneas de préstamos prendarios (51 entidades) desde `BCRA Transparencia /v1.0/Prestamos/Prendarios` con conversión `teaToTna`.
     - `GET /api/transparencia/cajas-ahorro`: 61 entidades desde `BCRA Transparencia /v1.0/CajasAhorros`.
   - Inyección de cabeceras de trazabilidad: `X-Cache: HIT/MISS/STALE/COALESCED/BYPASS`, `X-Cache-TTL` y `X-Cache-Key`.
   - Manejo robusto de contingencias y códigos HTTP upstream (normalización de HTTP 404 del BCRA tratado como situación limpia "Sin Deuda" / "Sin cheques rechazados", y desacoplo de `findFallbackBond` para que el panel vivo de BYMA nunca oculte fichas técnicas ni series históricas del snapshot en disco).
   - Compresión HTTP **Gzip/Deflate** (`compression` v1.7.4 + buffers `gzip` pre-comprimidos en caché, respetando `x-no-compression: true`), rate limiting y aislamiento estricto de agente HTTPS inseguro exclusivamente para el dominio de BYMA (`open.bymadata.com.ar`).

2. **Frontend (SPA ESM Modular Nativo / Chart.js / CSS Tokens):**
   - Single Page Application desacoplada en 12 módulos ESM modernos e independientes bajo `public/js/modules/`:
     - `api.js`: Cliente de servicios HTTP, llamadas a endpoints proxy, timeouts y manejo centralizado de errores.
     - `state.js`: Estado reactivo global (`appState`) y almacén de caché en memoria del cliente (`clientCache`).
     - `utils.js`: Formateadores de moneda y fechas con singletons `Intl.NumberFormat('es-AR')` cacheados, formato compacto, `debounce` (150ms), validador CUIT por módulo 11, descarga y revocación de Blob URLs.
     - `charts.js`: Fábrica y gestión del ciclo de vida reactivo de Chart.js (`chart.update()`), plugins visuales personalizados (`maxMinLabelPlugin`, `lineShadowPlugin`) y soporte de temas claro/oscuro.
     - `ui.js`: Notificaciones toast, spinners/loaders y selector dinámico de tema.
     - `tabBcra.js`: Controlador de estadísticas monetarias del BCRA (catálogo completo de 4.037 variables en 12 categorías con filtro `#bcraCategoryFilter`, índice $O(1)$, renderizado DOM acotado `<= 150` ítems, metodología lazy bajo demanda con guarda `_methodologyReqSeq`, series cronológicas de hasta 3.000 puntos, KPIs y gráficos interactivos).
     - `tabIndec.js`: Controlador macroeconómico del INDEC (IPC Nacional, IPC Núcleo, EMAE, RIPTE, Salario vs Inflación base 100, y carga bajo demanda de Comercio Exterior y SMVM / Haber Mínimo / Canastas Básicas).
     - `tabDolares.js`: Controlador del mercado cambiario (Dólar Oficial, Blue, MEP, CCL, Cripto, Mayorista, Tarjeta, tabla de bancos, cálculo de brechas y selector histórico lazy de divisas BCRA Cambiarias v1.0).
     - `tabByma.js`: Controlador de títulos y bonos soberanos BYMA (cotizaciones en vivo paginadas a `<= 50` filas iniciales con búsqueda sobre el universo completo, fichas técnicas, flujos de fondos y fallback fuera de horario bursátil).
     - `tabComparador.js`: Comparador de productos financieros (tasas de plazo fijo del BCRA con renderizado desacoplado de tabla vs gráfico, comisiones, préstamos personales, hipotecarios UVA optimizados, tarjetas de crédito, préstamos prendarios, cajas de ahorro y rendimientos APY fintech de ArgentinaDatos).
     - `tabConsultas.js`: Consultas crediticias (Central de Deudores del BCRA con semáforo de riesgo 1 a 6 y validador de cheques denunciados).
     - `tabCripto.js`: Submódulo de integración de CriptoYa (dólar cripto en pestaña Dólares, arbitraje de exchanges y billeteras remuneradas en Comparador).
   - Orquestador raíz en `public/app.js` exportando explícitamente `clientCache` y `debounce` para retrocompatibilidad total con la suite de pruebas automatizadas.
   - Rendimiento cliente optimizado: caché `clientCache` (`Map` con TTL), ciclo de vida reactivo in-place en Chart.js (cero destrucción de canvas, cero flickering), delegación de eventos, debounce en inputs de búsqueda y algoritmos de tabla $O(1)$.
   - Prevención de fugas de memoria con liberación inmediata de Blob URLs (`URL.revokeObjectURL`).
   - 100% de la interfaz de usuario, leyendas, tooltips, tablas, botones y reportes en idioma ESPAÑOL.

3. **Suite de Pruebas Automatizadas (`npm test`):**
   - Ejecución nativa con el motor `node:test` y `node:assert/strict` de Node.js v22 (sin dependencias frágiles externas).
   - Cobertura ampliada a **466 tests en 176 suites de pruebas** (`npm test`, incluyendo las nuevas suites `api-audit-and-new-endpoints`, `frontend-visual-and-perf` y la regresión móvil Gate 2) más **95 casos E2E en navegador real Chrome Headless vía CDP** (`node scripts/e2e_verify.mjs --tier=all`, 95/95 aprobados), **6/6 arneses standalone adversariales** (100% PASS) y suite reproducible de benchmarks (`scripts/benchmark.js`, con Fase F para catálogo 4.037, SWR, pre-compresión gzip y formateo `Intl`).
   - Abarca verificación de salud y rutas base, políticas de caché LRU O(1), contratos del BCRA, proxies externos (INDEC, BYMA, DolarApi, ArgentinaDatos), nuevos endpoints CriptoYa y Finanzas, esquemas en `schemaValidator.js`, contingencia y fallbacks ante caídas, snapshots persistentes 24/7, suite dedicada oficial de INDEC (`tests/indec-official-api.test.js`), análisis estático ESM sin navegador, detección de ciclos circulares DFS en módulos frontend, pruebas de compresión HTTP (gzip, deflate, bypass), pruebas unitarias puras de `CacheService`, combinaciones cross-feature, normalización de CSS tokens WCAG AA, plugins visuales de Chart.js (`verticalCrosshairPlugin`, `maxMinLabelPlugin`, `lineShadowPlugin`), tolerancia a entornos headless DOM, optimización algorítmica de ordenamiento cronológico ISO $O(1)$, paginación en memoria $O(1)$ con `DocumentFragment`, búsqueda hash $O(1)$ en bonos BYMA (`PRIORITY_MAP`), y 4 suites de verificación y estrés adversarial (100% aprobado, 0 mutantes sobrevivientes).

---

## Feature Inventory

| # | Feature | Description | Milestone | Status |
|---|---------|-------------|-----------|--------|
| 1 | BCRA Monetarias: Catálogo de Variables | Consulta y renderizado de ~1000 variables con filtrado, favoritos y KPIs | M1, M2 | **DONE** |
| 2 | BCRA Monetarias: Series Históricas | Descarga cronológica de datos con paginación, gráficos interactivos y cálculo de rendimientos | M1, M2 | **DONE** |
| 3 | BCRA Monetarias: Metodologías | Notas técnicas y explicaciones conceptuales de cálculo de variables | M1, M2 | **DONE** |
| 4 | BCRA Cambiarias: Cotizaciones Oficiales | Cotizaciones diarias oficiales de divisas internacionales (EUR, USD, BRL) corrigiendo esquema de objeto `{ fecha, detalle: [] }` | M1, M2 | **DONE** |
| 5 | BCRA Transparencia: Plazos Fijos | Comparativa de tasas TNA y rendimiento mensual online por banco | M1, M2 | **DONE** |
| 6 | BCRA Transparencia: Comisiones y Paquetes | Cuadro comparativo de costos de mantenimiento de cuentas y tarjetas | M1, M2 | **DONE** |
| 7 | BCRA Transparencia: Préstamos Personales | Comparador de tasas TNA, TEA y CFT máximo por entidad bancaria | M1, M2 | **DONE** |
| 8 | BCRA Deudores: Consulta Crediticia | Consulta por CUIT con validación módulo 11, semáforo 1-6 y normalización de HTTP 404 ("Sin deuda") | M1, M2 | **DONE** |
| 9 | BCRA Cheques: Validador Denuncias | Verificación de cheques denunciados por robo/extravío/adulteración con normalización de HTTP 404 | M1, M2 | **DONE** |
| 10 | INDEC Series: IPC, Núcleo, EMAE, RIPTE | Extracción y visualización de series macroeconómicas y base 100 Salario vs Inflación | M1, M2 | **DONE** |
| 11 | BYMA Bonos: Panel en Tiempo Real | Cotizaciones de bonos soberanos y letras con soporte fuera de horario bursátil y fallback persistente (7 días) | M1, M2 | **DONE** |
| 12 | BYMA Ficha Técnica & Cash Flow | Ficha de emisión (ley, ISIN, amortización) y proyección de flujo de fondos con sanitización de tickers | M1, M2 | **DONE** |
| 13 | DolarApi & Dólares en Vivo | Cotizaciones en vivo de Dólar Oficial, Blue (compra/venta), MEP, CCL, Mayorista y Tarjeta | M1, M2 | **DONE** |
| 14 | ArgentinaDatos: Series Históricas | Series históricas de dólar, inflación mensual/interanual, UVA y depósitos 30 días | M1, M2 | **DONE** |
| 15 | Backend: Caché en Memoria con TTL | Caché LRU con TTL granular (catálogos 24h, series 1h, transparencia 30m, deudores 5m, mercado 30s) | M1, M1_BACKEND | **DONE** |
| 16 | Backend: Resiliencia, Timeouts y Reintentos | Timeouts uniformes (5s - 15s), reintentos exponenciales con jitter y manejo homogéneo de errores | M1, M1_BACKEND | **DONE** |
| 17 | Backend: Seguridad y Optimización | Aislamiento SSL para BYMA, compresión Gzip/Deflate (más buffers gzip pre-comprimidos), rate limiting y sanitización | M1, M1_BACKEND | **DONE** |
| 18 | Frontend: Caché en Cliente (`Map`) | Caché en memoria en el cliente para navegación instantánea (0 ms) entre vistas visitadas | M2, M2_FRONTEND | **DONE** |
| 19 | Frontend: Ciclo de Vida Chart.js | Actualización reactiva in-place `chart.update()` sin destrucción innecesaria de canvas | M2, M2_FRONTEND | **DONE** |
| 20 | Frontend: Delegación de Eventos & Debounce | Event delegation en listas, debounce de 150ms en inputs y optimización $O(1)$ en tablas históricas | M2, M2_FRONTEND | **DONE** |
| 21 | Frontend: Memory Leak Prevention | Revocación inmediata de Blob URLs tras descargas de CSV y PNG | M2, M2_FRONTEND | **DONE** |
| 22 | Testing: Suite Automatizada Base | Suite inicial de 110 pruebas automatizadas en `tests/` ejecutable vía `npm test` | E2E_TRACK, M3 | **DONE** |
| 23 | Reporte de Auditoría Técnica Inicial | Documentación exhaustiva del estado previo, optimizaciones aplicadas y métricas iniciales | M4 | **DONE** |
| 24 | Backend: Endpoints Proxy CriptoYa | Integración de `/api/criptoya/dolar`, `/api/criptoya/cripto/:coin?/:fiat?`, `/api/criptoya/bancos` e `/api/criptoya/indicadores` con caché LRU y fallbacks persistentes (7 días) | M1_BACKEND | **DONE** |
| 25 | Backend: Rendimientos Fintech & Tasas | Integración de `/api/finanzas/rendimientos` para cuentas remuneradas y billeteras (Mercado Pago, Belo, Lemon, etc.) | M1_BACKEND | **DONE** |
| 26 | Backend: Validación y Sanitización de Contratos | Módulo `services/schemaValidator.js` para números finitos, porcentajes, fechas ISO y contención de nulos | M1_BACKEND | **DONE** |
| 27 | Frontend: Arquitectura Modular ESM | Desacople de `public/app.js` en 12 módulos ESM bajo `public/js/modules/` con carga por `<script type="module">` | M2_FRONTEND | **DONE** |
| 28 | Frontend: Integración Visual CriptoYa | Tarjetas de Dólar Cripto en Mercado Cambiario, tabla de Billeteras Remuneradas en Comparador y cotizaciones bancarias 100% en español | M2_FRONTEND | **DONE** |
| 29 | Testing: Suites Ampliadas y Verificación E2E | Implementación de `tests/criptoya.test.js`, `tests/frontend-esm.test.js`, `tests/criptoya-resilience.test.js` y tests empíricos alcanzando 184 tests exitosos (Exit Code 0) | M3_TESTS | **DONE** |
| 30 | Documentación: Actualización Técnica Integral | Actualización exhaustiva de `PROJECT.md` y `AUDIT_REPORT.md` reflejando las nuevas fuentes, arquitectura ESM y compuertas aprobadas | M4_DOCS | **DONE** |
| 31 | Backend: Desactivación de proxy para loopback local | Detección determinística de loopback (`127.0.0.1`, `localhost`, `::1`) en `httpClient.js` con `{ proxy: false }` para evitar errores 400 por `HTTP_PROXY` | M1_BACKEND_RESILIENCE | **DONE** |
| 32 | Backend: Snapshot de contingencia y timeout INDEC | Resiliencia 24/7 con `data/indec_series_snapshot.json` (39 períodos, 10 series) y timeout preventivo de 5s en `server.js` | M1_BACKEND_RESILIENCE | **DONE** |
| 33 | Backend: Tolerancia ante HTTP 502 del BCRA en Deudores | Normalización controlada a HTTP 200 limpio sin deuda o propagación estructurada ante fallas 502/429 upstream | M1_BACKEND_RESILIENCE | **DONE** |
| 34 | Frontend: Idempotencia en tabBcra.js | Cláusula de guarda `if (this.initialized) return;` en `tabBcra.init()` evitando duplicación de event listeners | M2_FRONTEND_PERF | **DONE** |
| 35 | Frontend: Ciclo de vida in-place y temas en tabByma.js | Actualización in-place con `chart.update('active')`, registro en `activeCharts` y soporte reactivo de temas claro/oscuro | M2_FRONTEND_PERF | **DONE** |
| 36 | Frontend: Poda preventiva y límite LRU en clientCache | Límite de 200 entradas (`maxEntries`), reordenamiento LRU en `.get()` y poda preventiva en `state.js` | M2_FRONTEND_PERF | **DONE** |
| 37 | Backend: Sincronización LRU y métricas en cacheService | `getEntry()` incrementa hits/misses y reposiciona claves en el Map para desalojo estricto LRU $O(1)$ | M3_CACHE_COMPRESSION | **DONE** |
| 38 | Backend: Presets TTL en cacheService | Incorporación de presets oficiales `BANCOS: 60`, `INDICADORES: 3600`, `FINANZAS: 1800` en `this.TTL` | M3_CACHE_COMPRESSION | **DONE** |
| 39 | Testing: Suites de compresión HTTP y unitarios de caché | `tests/compression.test.js` (gzip >1KB, sin compresión <1KB, bypass `x-no-compression`, deflate) y `tests/cacheService.unit.test.js` (LRU 2.000, purga, hitRate) | M3_CACHE_COMPRESSION | **DONE** |
| 40 | Verificación E2E y Certificación Final v2.6.0-PROD | Certificación de 222 tests en 76 suites (Exit Code 0), actualización de AUDIT_REPORT.md y PROJECT.md | M4_E2E_VERIFICATION_REPORT | **DONE** |
| 41 | CSS Tokens Normalization & WCAG Contrast | Definición de alias `--text-main` y `--bg-card`, corrección de `rgba(hex)` inválidos en `.loading-overlay` y hovers, diferenciación de contrastes WCAG AA en modo claro | M1_VISUAL_CHARTS | **DONE** |
| 42 | Layout Grid & Responsiveness Polish | Media queries para `.cheques-inputs-grid` en móviles, unificación de altura mínima en `.kpi-card`, contención de `.chart-wrapper` y `white-space: nowrap` en tablas | M1_VISUAL_CHARTS | **DONE** |
| 43 | Chart.js Visual & Interactive Enhancements | Centralización de `Chart.defaults`, tooltips con formato argentino `es-AR`, sincronización de temas (Dólar Oficial visible en modo claro), corrección de `maxMinLabelPlugin` en barras y multi-series, plugin de línea guía `crosshair` y callbacks de ejes | M1_VISUAL_CHARTS | **DONE** |
| 44 | Frontend Cache & Memory Bug Fix | Corrección del bug en `clientCache.has` para valores `null` en `state.js`, poda de gráficos destruidos en `activeCharts` y prevención de zombis | M2_PERF_CODE | **DONE** |
| 45 | High-Performance Sorting & Paginación O(1) | Sustitución de `localeCompare` por comparación lexicográfica directa en `server.js` y `api.js`, paginación $O(1)$ sin clonado/reversión en `tabBcra.js` y `tabDolares.js`, renderizado con `DocumentFragment` y `Set` de favoritos | M2_PERF_CODE | **DONE** |
| 46 | Backend Route Cleanups & Presets | Consolidación de fallback de bonos en `findFallbackBond` en `server.js`, corrección de regex `/[DCXYZ]$/` y uso de presets TTL formales `BANCOS` e `INDICADORES` | M2_PERF_CODE | **DONE** |
| 47 | E2E Regression Verification & Final Repository Audit | Certificación del 100% de la suite de pruebas `npm test` (303 tests, 102 suites), 4 arneses empíricos adversariales y auditoría forense de integridad | M3_E2E_AUDIT | **DONE** |
| 48 | INDEC Official APIs Integration | Conexión a la API oficial de series de tiempo (`https://apis.datos.gob.ar/series/api/series/`) con barra final para evitar redirecciones 301, soporte de parámetros de consulta (`ids`, `limit`, `start_date`, `end_date`, `format`) y token opcional `INDEC_API_TOKEN` para `api.indec.gob.ar` | M_INDEC_OFFICIAL | **DONE** |
| 49 | INDEC JSON Contract Retrocompatibility | Preservación del esquema matricial `{ data: [[fecha, ...]], meta, count, params, isFallback, cached }` para consumo transparente por `tabIndec.js` sin alterar el frontend | M_INDEC_OFFICIAL | **DONE** |
| 50 | Cascading Fallback & RIPTE Hydration | Fallback automático y resiliente a `data/indec_series_snapshot.json` ante caídas o demoras (>5s) del upstream e hidratación de RIPTE (`158.1_REPTE_0_0_5`) cuando la API retorne null | M_INDEC_OFFICIAL | **DONE** |
| 51 | INDEC Automated Test Suite | Implementación de `tests/indec-official-api.test.js` cubriendo contratos, invariantes, resiliencia y caché, manteniendo el 100% de la suite `npm test` aprobada (326 tests en 112 suites) | M_INDEC_OFFICIAL | **DONE** |
| 52 | Backend Hardening & Request Coalescing | Single-flight deduplicación de ráfagas concurrentes (`-90%` llamadas upstream), circuit breaker por proveedor, ETag/304 en estáticos (`-73,8%` bytes en recarga), validación estricta de proxies y protección contra paneles parciales nocturnos de BYMA | M1_V3_HARDENING | **DONE** |
| 53 | Motor de Cotizaciones en Vivo (`cotizaciones-live`) | Endpoint consolidado `GET /api/mercado/cotizaciones-live` (TTL 15s + `?nocache=true`) cruzando DolarApi `/dolares` y `/cotizaciones`, CriptoYa, Data912 y BCRA Cambiarias; auto-refresh inteligente de 30s en cliente (pausa en segundo plano), botón manual "Actualizar ahora" y animación flash por cambio | M2_V3_LIVE_APIS | **DONE** |
| 54 | Plazos Fijos 360° e Histórico de Tasas vs. Inflación | Endpoints `GET /api/finanzas/plazos-fijos/panel` (33 bancos + 7 líneas UVA Precancelable + referencias BCRA Depósitos 30d / BADLAR / TAMAR) y `GET /api/finanzas/plazos-fijos/historico` (6.593 días + 322 meses TEM vs. IPC); gráfico interactivo de tasas y tasa real, simulador de capital/plazo y exportación CSV/PNG | M2_V3_LIVE_APIS | **DONE** |
| 55 | Créditos Hipotecarios UVA Oficiales BCRA en Vivo | Migración de catálogo estático a datos vivos oficiales de `BCRA Transparencia /v1.0/Prestamos/Hipotecarios` (26 entidades, 199 líneas UVA) con conversión exacta TEA→TNA, columna `CFT Máx (%)`, KPIs dinámicos, filtro por destino y sub-líneas en modal | M2_V3_LIVE_APIS | **DONE** |
| 56 | Suite E2E Chrome Headless CDP y Benchmarks Reproducibles | Runner real-browser `scripts/e2e_verify.mjs` (95 casos en Tiers 1–4), suite de micro/macro-benchmarks `scripts/benchmark.js` y nuevas suites unitarias (`m1-backend-hardening`, `m2-frontend-fixes`, `live-rates-pf-hipo`) alcanzando 400 tests + 95 E2E | M3_V3_VERIFICATION | **DONE** |
| 57 | Caché Pre-comprimido Gzip y SWR Seguro (`fakeRes` + `_epoch`) | Pre-serialización/pre-compresión gzip para payloads `>= 1024 B` (-92% p95 en `Prestamos/Personales`) y modo SWR seguro en endpoints live sin `ERR_HTTP_HEADERS_SENT` | M1_BACKEND_PERF_APIS | **DONE** |
| 58 | BYMA Fallback 24/7 sin Shadowing y Snapshot Vigente | Desacoplo de `findFallbackBond()` respecto de `BYMA_FALLBACK_CACHE_KEY`, renovación de `data/byma_bonds_snapshot.json` (26 bonos vigentes) y paginación UI `<= 50` filas | M1_BACKEND_PERF_APIS, M2_FRONTEND_PERF_UI | **DONE** |
| 59 | BCRA Catálogo 4.037 Variables, `limit=3000` y `/api/metodologia/:id` | Paginación completa de BCRA Monetarias v4.0 (`services/bcraCatalogService.js`), filtro `?categoria=`, metodología lazy (404→200 `found: false`) y DOM `<= 150` ítems | M1_BACKEND_PERF_APIS, M2_FRONTEND_PERF_UI | **DONE** |
| 60 | Nuevas APIs Oficiales BCRA Transparencia, Cambiarias e INDEC | Endpoints `/api/transparencia/tarjetas`, `/prendarios` y `/cajas-ahorro` con subvistas UI, selector histórico lazy de divisas BCRA y 7 series extra INDEC (`data/indec_series_snapshot.json` con 17 series) | M1_BACKEND_PERF_APIS, M2_FRONTEND_PERF_UI, M3_BENCHMARKS_TESTS_DOCS | **DONE** |
| 61 | Auditoría de APIs y Reparación de Esquemas en Producción (`R1`) | Registro verificable en `docs/API_AUDIT.md`, aplanado de `ArgentinaDatos /finanzas/rendimientos`, recorrido prioritario en `CriptoYa /api/dolar`, consulta intradiaria `/riesgo-pais/actual` y descarte de BCRA v3.0 (`410 Gone`) | M1_V32_APIS | **DONE** |
| 62 | Nuevos Endpoints Cauciones, Riesgo País Histórico y Tasas USD (`R1`) | `GET /api/finanzas/cauciones` (ARS/USD + volumen real), `GET /api/finanzas/riesgo-pais/historico`, tasas USD aditivas en `/api/finanzas/plazos-fijos/panel` y fusión USD en `/api/finanzas/rendimientos?moneda=USD` | M1_V32_APIS | **DONE** |
| 63 | Mejoras Visuales, Responsividad Móvil y Gráficos Chart.js (`R2`) | Corrección de overflows móviles (`390×844` / `375×812`), tooltips/ejes `es-AR` en `indecChart` y `dolaresChart`, `maxMinLabelPlugin` + PNG en `bymaBonoChart`, gráfico histórico de Riesgo País, gráfico de Billeteras en `tabCripto`, comparativo Hipotecarios UVA y subvista/curva Cauciones | M2_V32_VISUAL_PERF | **DONE** |
| 64 | Optimización ETag/304, SWR y Carga Diferida Comparador (`R3`) | Revalidación condicional `ETag`/`If-None-Match` (`304`) desacoplada de gzip `<1KB`, SWR con `swrTimeoutMs: 35000`, `batchSize=8` en `/resumen`, hojas de estilo no bloqueantes, deduplicación GET y lazy-loading en Comparador (`-93.3%` en `#hipotecarios`, `-68.9%` en `#comparador`) | M1_V32_APIS, M2_V32_VISUAL_PERF, M3_V32_BENCHMARKS_DOCS | **DONE** |

---

## Milestones

| # | Name | Scope | Dependencies | Status |
|---|------|-------|-------------|--------|
| **E2E_TRACK** | E2E Testing Suite Track | Creación de infraestructura de pruebas y casos Tiers 1-4 en `tests/` con runner nativo `node:test` | none | **DONE** |
| **M1** | Backend Refactor & Resiliency | Caché en memoria con TTL, timeouts/retries, corrección de esquemas y códigos de error (404), compresión, seguridad SSL BYMA | none | **DONE** |
| **M2** | Frontend Performance & Schema Sync | Caché de cliente en Map, optimización Chart.js, delegación de eventos, debounce, corrección esquema cambiarias y deudores, 100% español | M1 | **DONE** |
| **M3** | Final Verification & Adversarial Hardening | Pase del 100% de la suite de tests E2E y hardening adversarial con Challenger (110 tests aprobados) | E2E_TRACK, M1, M2 | **DONE** |
| **M1_BACKEND** | Backend APIs & Schema Validation | Implementar `services/schemaValidator.js`, endpoints proxy CriptoYa/Finanzas en `server.js`, caché LRU y contingencias | none | **DONE** |
| **M2_FRONTEND** | Frontend ESM Modularization & UI | Desacoplar `public/app.js` en 12 módulos ESM en `public/js/modules/`, cargar `<script type="module">`, integrar vistas de cripto/rendimientos | M1_BACKEND | **DONE** |
| **M3_TESTS** | Test Suite Expansion & E2E Verification | Implementar suites de pruebas de CriptoYa, resiliencia y análisis estático ESM, validando 184 tests en `npm test` con Exit Code 0 | M1_BACKEND, M2_FRONTEND | **DONE** |
| **M4_DOCS** | Technical Audit Report & Release Integration | Actualización integral de `AUDIT_REPORT.md` y `PROJECT.md`, certificación de contratos y reporte final | M3_TESTS | **DONE** |
| **M1_BACKEND_RESILIENCE** | Backend Resilience & APIs (v2.6) | httpClient loopback proxy fix, INDEC timeout 5s con snapshot persistente, tolerancia 502 del BCRA | none | **DONE** |
| **M2_FRONTEND_PERF** | Frontend Performance & Lifecycle (v2.6) | Idempotencia en tabBcra, ciclo in-place en Chart.js de BYMA con sincronización de temas, poda LRU en clientCache (200) | none | **DONE** |
| **M3_CACHE_COMPRESSION** | Cache LRU & HTTP Compression (v2.6) | Sincronización de hits/misses y LRU en cacheService.getEntry, TTLs BANCOS/INDICADORES/FINANZAS, suites de compresión y caché unitaria | M1_BACKEND_RESILIENCE | **DONE** |
| **M4_E2E_VERIFICATION_REPORT** | E2E Verification & Audit Release (v2.6.0-PROD) | Certificación de 222 tests en 76 suites (100% pass, Exit Code 0), actualización exhaustiva de AUDIT_REPORT.md y PROJECT.md | M1_BACKEND_RESILIENCE, M2_FRONTEND_PERF, M3_CACHE_COMPRESSION | **DONE** |
| **M1_VISUAL_CHARTS** | Visual, Layout & Chart.js Polish | CSS tokens, WCAG contraste, responsividad de maquetación, gráficos Chart.js, tooltips y formato español | none | **DONE** |
| **M2_PERF_CODE** | Performance & Code Optimizations | Bug fix `clientCache.has`, ordenamiento ISO $O(1)$, paginación en memoria $O(1)$, DocumentFragment en catálogo BCRA, limpieza server.js | M1_VISUAL_CHARTS | **DONE** |
| **M3_E2E_AUDIT** | E2E Verification & Forensic Audit | Verificación completa de `npm test` (303 tests en 102 suites), 4 suites adversariales y auditoría forense de integridad | M1_VISUAL_CHARTS, M2_PERF_CODE | **DONE** |
| **M_INDEC_OFFICIAL** | INDEC Official API Integration, Resiliency & Tests | Integrar API oficial de series de tiempo del INDEC con trailing slash en server.js, soporte de token opcional, hidratación de RIPTE, fallback en cascada, suite de pruebas tests/indec-official-api.test.js y actualización de PROJECT.md | none | **DONE** |
| **M1_V3_HARDENING** | Backend Hardening, Coalescing & BYMA 24/7 (v3.0) | Single-flight request coalescing, circuit breaker, adelgazamiento de payload BYMA (-92% gzip), guarda contra paneles nocturnos parciales BYMA, ETag/304 en activos estáticos y validación de rutas proxy | none | **DONE** |
| **M2_V3_LIVE_APIS** | Live Quotes Engine, Plazos Fijos 360° & BCRA Hipotecarios Live (v3.0) | Motor `/api/mercado/cotizaciones-live` con auto-refresh 30s y bypass manual, panel e histórico de Plazos Fijos + UVA Precancelable + TEM vs IPC, y líneas Hipotecarias UVA oficiales del BCRA (26 bancos / 199 líneas) | M1_V3_HARDENING | **DONE** |
| **M3_V3_VERIFICATION** | Full Test Suite (400), Chrome CDP E2E (95) & Benchmarks (v3.0) | Certificación de 400 tests `node:test`, 95 casos E2E en navegador real Chrome Headless, benchmarks comparativos reproducibles y actualización de documentación | M1_V3_HARDENING, M2_V3_LIVE_APIS | **DONE** |
| **M1_BACKEND_PERF_APIS** | Backend Performance, SWR & New Official APIs (v3.1) | Pre-serialización/pre-compresión gzip, SWR seguro con `fakeRes` + `_epoch`, fix BYMA fallback shadowing, snapshot 26 bonos vigentes, BCRA 4.037 vars + `limit=3000` + `/api/metodologia/:id`, nuevos endpoints Transparencia v1.0 y snapshot INDEC 17 series | none | **DONE** |
| **M2_FRONTEND_PERF_UI** | Frontend UI Optimization & New Official Views (v3.1) | Singletons `Intl.NumberFormat`, paginación BYMA `<= 50`, DOM BCRA `<= 150` + filtro categoría + metodología lazy, optimización `hipotecarios` (`27,9 ms`) y vistas para Tarjetas, Prendarios, Cajas de Ahorro, Divisas Cambiarias e INDEC ampliado | M1_BACKEND_PERF_APIS | **DONE** |
| **M3_BENCHMARKS_TESTS_DOCS** | Benchmarks, E2E 95/95 & Final Documentation (v3.1) | Nuevas suites (`bcra-full-catalog-swr`, `official-transparencia-new`, `frontend-new-apis`, `challenger_gate2_comparador_regression`), Fase F de `benchmark.js`, 95/95 E2E Chrome CDP, 425/425 `npm test` y actualización integral de `AUDIT_REPORT.md` y `PROJECT.md` | M1_BACKEND_PERF_APIS, M2_FRONTEND_PERF_UI | **DONE** |
| **M1_V32_APIS** | Auditoría APIs, Corrección Esquemas & ETag/304 (v3.2) | Auditoría en `docs/API_AUDIT.md`, fix `rendimientos` y `criptoya/dolar`, `/riesgo-pais/actual`, nuevos `/api/finanzas/cauciones` y `/riesgo-pais/historico`, tasas USD, SWR y `ETag`/`304` en `cacheMiddleware.js` | none | **DONE** |
| **M2_V32_VISUAL_PERF** | Mejoras Visuales, Gráficos Chart.js & Lazy Loading (v3.2) | Corrección responsiva móvil `390×844`/`375×812`, mejoras Chart.js (`indecChart`, `dolaresChart`, `bymaBonoChart`), gráficos de Riesgo País, Billeteras, Hipotecarios UVA y Cauciones, carga diferida en `tabComparador.js` y deduplicación en `api.js` | M1_V32_APIS | **DONE** |
| **M3_V32_BENCHMARKS_DOCS** | Benchmarks Comparativos, E2E & Documentación (v3.2) | Captura comparativa `baseline_r3_metrics.json` vs `post_r3_metrics.json`, certificación `464/464` en `npm test` (`175` suites) y actualización integral de `PROJECT.md` y `AUDIT_REPORT.md` | M1_V32_APIS, M2_V32_VISUAL_PERF | **DONE** |

---

## Code Layout

```
bcra-monetarias/
├── server.js                      # Servidor Express, proxies (BCRA, INDEC, BYMA, DolarApi, CriptoYa, Finanzas)
├── package.json                   # Dependencias y script "test": "node --test tests/**/*.test.js"
├── data/
│   ├── byma_bonds_snapshot.json   # Snapshot de contingencia 24/7 para 26 especies líquidas vigentes de BYMA fuera de horario
│   └── indec_series_snapshot.json # Snapshot persistente de 39 períodos cronológicos para 17 series oficiales INDEC
├── services/
│   ├── bcraCatalogService.js      # Catálogo paginado completo BCRA v4.0 (4.037 vars), metodología y saneamiento mojibake
│   ├── cacheService.js            # Gestor de caché LRU en memoria con TTL granular, época (_epoch), SWR y snapshots
│   ├── httpClient.js              # Cliente HTTP con timeouts, reintentos con backoff, bypass proxy loopback y agente SSL
│   └── schemaValidator.js         # Validación, sanitización y normalización de contratos financieros (incl. Transparencia v1.0)
├── middleware/
│   ├── cacheMiddleware.js         # Middleware de caché Express transparente con cabeceras X-Cache
│   └── errorHandler.js            # Manejo centralizado de contingencias y respuestas no bloqueantes
├── public/
│   ├── index.html                 # SPA 100% en español con <script type="module" src="app.js"></script>
│   ├── style.css                  # Variables de tema oscuro/claro, layout responsivo y componentes CriptoYa
│   ├── app.js                     # Orquestador raíz ESM con exportación retrocompatible de clientCache y debounce
│   └── js/
│       └── modules/
│           ├── api.js             # Servicios de llamada HTTP a endpoints proxy con control de timeouts
│           ├── state.js           # Almacén de estado reactivo global (appState) y clientCache Map con poda LRU (200)
│           ├── charts.js          # Fábrica Chart.js, actualización reactiva in-place, activeCharts y plugins de diseño
│           ├── utils.js           # Formateadores, debounce (150ms), validador CUIT módulo 11, Blob downloader
│           ├── ui.js              # Notificaciones toast, spinners de carga y alternancia de tema claro/oscuro
│           ├── tabBcra.js         # Controlador de Tab BCRA (guarda de inicialización idempotente, catálogo, KPIs)
│           ├── tabIndec.js        # Controlador de Tab INDEC (inflación, actividad, base 100)
│           ├── tabDolares.js      # Controlador de Tab Dólares y Mercado Cambiario (oficial, blue, mep, ccl, bancos)
│           ├── tabByma.js         # Controlador de Tab BYMA (actualización in-place de canvas, temas, flujos y fallback)
│           ├── tabComparador.js   # Controlador de Tab Comparador (plazos fijos BCRA y rendimientos fintech)
│           ├── tabConsultas.js    # Controlador de Tab Consultas (Central de Deudores resiliente 502 y validador de Cheques)
│           └── tabCripto.js       # Submódulo para componentes CriptoYa, arbitraje y billeteras remuneradas
├── docs/
│   └── API_AUDIT.md               # Registro verificable de auditoría de APIs externas (HTTP, latencia, esquema y decisiones)
├── tests/
│   ├── helpers/                   # Setup de servidor efímero y fixtures de prueba
│   ├── health.test.js             # Verificación de servidor, rutas base y middlewares
│   ├── cache.test.js              # Validación de TTL, hits/misses y respuesta ultrarrápida en memoria
│   ├── bcra.test.js               # Tests de endpoints BCRA (Monetarias, Cambiarias, Transparencia, Deudores, Cheques)
│   ├── proxies.test.js            # Tests de INDEC, BYMA, DolarApi, ArgentinaDatos y contingencias
│   ├── cross_feature.test.js      # Combinaciones cross-feature (tasas, brechas, bonos)
│   ├── scenarios.test.js          # Escenarios de usuario completos y navegación multitab
│   ├── adversarial-empirical.test.js # Pruebas empíricas adversariales de 404, BYMA y reintentos
│   ├── tier5-e2e-adversarial.test.js # Pruebas adversariales Tier 5 completas
│   ├── bcra-normalization.test.js # Validación matemática de CUITs y normalización 404
│   ├── server.test.js             # Rutas de salud, estadísticas de caché y cabeceras
│   ├── httpClient.test.js         # Timeouts, backoff exponencial, bypass proxy local y aislamiento SSL
│   ├── resilience.test.js         # Resiliencia general ante caídas de proveedores upstream
│   ├── criptoya.test.js           # Tests de contratos, esquemas, bancos y arbitraje CriptoYa
│   ├── criptoya-resilience.test.js # Tests de contingencia, fallbacks por snapshot y timeout en CriptoYa
│   ├── frontend-esm.test.js       # Verificación estática de sintaxis ESM, detección de ciclos DFS, idempotencia y poda
│   ├── challenger_empirical.test.js # Batería de validación empírica y stress testing
│   ├── challenger_m1_adversarial.test.js # Validación adversarial de contingencias BCRA
│   ├── challenger_m2_1_adversarial.test.js # Validación adversarial de plugins y estado
│   ├── challenger_m2_1_cache.test.js # Verificación de límites y poda preventiva de caché
│   ├── challenger_opt_1_1_stress.test.js # Estrés de renderizado y temas de gráficos
│   ├── challenger_opt_1_2_css_dom.test.js # Verificación de tokens CSS, contraste WCAG y DOM
│   ├── challenger_opt_2_2_sorting_stress.test.js # Estrés de ordenamiento lexicográfico O(1)
│   ├── challenger_remed_2_concurrency.test.js # Concurrencia de registros y desregistros de Chart.js
│   ├── compression.test.js        # Validación de compresión HTTP Gzip, Deflate y bypass x-no-compression
│   ├── cacheService.unit.test.js  # Pruebas unitarias puras de CacheService (LRU O(1), TTL, purga, hitRate)
│   ├── indec-official-api.test.js # Suite oficial INDEC: contratos de 5 series, invariantes, resiliencia y caché
│   ├── bcra-full-catalog-swr.test.js # Catálogo BCRA 4.037, ?categoria, limit=3000, metodología/:id, SWR, gzip y BYMA 24/7
│   ├── official-transparencia-new.test.js # Nuevos endpoints BCRA Transparencia (Tarjetas, Prendarios, Cajas), Cambiarias e INDEC
│   ├── frontend-new-apis.test.js  # Integridad DOM/ESM, límites <=150 BCRA y <=50 BYMA, singletons Intl y vistas nuevas
│   ├── api-audit-and-new-endpoints.test.js # Validación M1: esquemas rendimientos/dolar, cauciones, riesgo país histórico, USD y ETag/304
│   ├── frontend-visual-and-perf.test.js    # Validación M2: mejoras visuales, nuevos gráficos Chart.js y carga diferida Comparador
│   ├── adversarial-challenger-m2-2.js # Arnés adversarial de frontend state, cache edge-cases y fuzzing
│   ├── adversarial-mutation-harness.js # Arnés de análisis de mutación y sensibilidad de esquemas
│   ├── adversarial-challenger-charts-stress.js # Arnés de estrés extremo en Chart.js y temas
│   └── adversarial-challenger-m1-2.js # Arnés de estrés backend, CUITs malformados y 502/429
├── AUDIT_REPORT.md                # Reporte técnico integral de auditoría, optimización y certificación v3.2.0-PROD
└── PROJECT.md                     # Documento maestro de arquitectura y especificación
```

---

## Interface Contracts

### 1. Backend ↔ Frontend Contract: Series Temporales (BCRA)
```json
{
  "status": 200,
  "results": [
    {
      "idVariable": 1,
      "descripcion": "Reservas Internacionales del BCRA",
      "detalle": [
        { "fecha": "2026-08-24", "valor": 50776.0 }
      ]
    }
  ],
  "cached": true,
  "timestamp": "2026-08-27T12:00:00.000Z"
}
```

### 2. Backend ↔ Frontend Contract: Central de Deudores (Normalización 404 / 200)
- Si el CUIT no tiene deuda registrada en el BCRA (upstream responde HTTP 404):
```json
{
  "status": 200,
  "results": {
    "identificacion": 20300000001,
    "denominacion": "CONTRIBUYENTE CONSULTADO",
    "periodos": [],
    "tieneDeuda": false,
    "peorSituacion": 1,
    "situacion": 1,
    "totalDeuda": 0,
    "entidades": [],
    "chequesRechazados": [],
    "mensaje": "No se registran deudas en el sistema financiero (Situación 1 Normal)."
  }
}
```

### 3. Backend ↔ Frontend Contract: Cotizaciones Cambiarias Oficiales (BCRA)
```json
{
  "status": 200,
  "results": {
    "fecha": "2026-08-27",
    "detalle": [
      { "codigoMoneda": "USD", "descripcion": "Dólar Estadounidense", "tipoPase": 1, "tipoCotizacion": 1350.50 }
    ]
  }
}
```

### 4. Backend ↔ Frontend Contract: CriptoYa Dólar Unificado y Brechas (`/api/criptoya/dolar`)
```json
{
  "status": 200,
  "results": {
    "oficial": { "compra": 1330.00, "venta": 1370.00, "precio": 1370.00, "variacion": 0.15, "timestamp": 1725410000 },
    "blue": { "compra": 1420.00, "venta": 1440.00, "precio": 1440.00, "variacion": -0.35, "timestamp": 1725410000 },
    "mep": { "compra": 1395.20, "venta": 1398.50, "precio": 1398.50, "variacion": 0.40, "timestamp": 1725410000 },
    "ccl": { "compra": 1405.10, "venta": 1409.80, "precio": 1409.80, "variacion": 0.22, "timestamp": 1725410000 },
    "cripto": { "compra": 1430.00, "venta": 1445.00, "precio": 1445.00, "variacion": 0.10, "timestamp": 1725410000 },
    "tarjeta": { "compra": 1330.00, "venta": 1781.00, "precio": 1781.00, "variacion": 0.15, "timestamp": 1725410000 },
    "mayorista": { "compra": 1345.00, "venta": 1348.00, "precio": 1348.00, "variacion": 0.05, "timestamp": 1725410000 },
    "brechas": {
      "blueVsOficial": 5.11,
      "mepVsOficial": 2.08,
      "cclVsOficial": 2.91,
      "criptoVsOficial": 5.47
    }
  },
  "cached": true,
  "timestamp": "2026-09-04T04:00:00.000Z"
}
```

### 5. Backend ↔ Frontend Contract: CriptoYa Arbitraje Cripto (`/api/criptoya/cripto/:coin?/:fiat?`)
```json
{
  "status": 200,
  "results": {
    "pair": "USDT/ARS",
    "results": [
      { "exchange": "fiwind", "compra": 1425.10, "compraTotal": 1425.10, "venta": 1410.00, "ventaTotal": 1410.00, "timestamp": 1725410000 },
      { "exchange": "lemoncash", "compra": 1432.50, "compraTotal": 1432.50, "venta": 1428.00, "ventaTotal": 1428.00, "timestamp": 1725410000 },
      { "exchange": "belo", "compra": 1435.00, "compraTotal": 1435.00, "venta": 1429.50, "ventaTotal": 1429.50, "timestamp": 1725410000 }
    ],
    "arbitraje": {
      "mejorCompra": { "exchange": "fiwind", "precioTotal": 1425.10 },
      "mejorVenta": { "exchange": "belo", "precioTotal": 1429.50 },
      "spreadPorcentaje": 0.31,
      "oportunidad": true
    }
  },
  "cached": true,
  "timestamp": "2026-09-04T04:00:00.000Z"
}
```

### 6. Backend ↔ Frontend Contract: CriptoYa Cotizaciones Bancarias (`/api/criptoya/bancos`)
```json
{
  "status": 200,
  "results": {
    "results": [
      { "codigo": "bna", "nombre": "Banco Nación", "compra": 1330.00, "venta": 1370.00, "spread": 40.00, "timestamp": 1725410000 },
      { "codigo": "galicia", "nombre": "Banco Galicia", "compra": 1335.00, "venta": 1375.00, "spread": 40.00, "timestamp": 1725410000 },
      { "codigo": "santander", "nombre": "Banco Santander", "compra": 1332.00, "venta": 1372.00, "spread": 40.00, "timestamp": 1725410000 }
    ],
    "promedio": {
      "compra": 1332.33,
      "venta": 1372.33
    }
  },
  "cached": true,
  "timestamp": "2026-09-04T04:00:00.000Z"
}
```

### 7. Backend ↔ Frontend Contract: Rendimientos Fintech ArgentinaDatos (`/api/finanzas/rendimientos`)
```json
{
  "status": 200,
  "moneda": "ARS",
  "results": [
    {
      "entidad": "letsbit",
      "nombre": "Let'sBit",
      "moneda": "ARS",
      "apy": 21.22,
      "rendimientoMensual": 1.77,
      "topeBonificado": null,
      "fecha": "2026-12-30",
      "retiroUsdBancario": false
    },
    {
      "entidad": "fiwind",
      "nombre": "Fiwind",
      "moneda": "ARS",
      "apy": 17.70,
      "rendimientoMensual": 1.48,
      "topeBonificado": 750000,
      "fecha": "2026-12-29",
      "retiroUsdBancario": false,
      "bonoApy": 25
    }
  ],
  "timestamp": "2026-12-30T15:26:50.000Z"
}
```

### 8. Backend ↔ Frontend Contract: Indicadores UVA y CER (`/api/criptoya/indicadores`)
```json
{
  "status": 200,
  "results": {
    "uva": {
      "valor": 1284.50,
      "timestamp": 1725410000,
      "fecha": "2026-09-04"
    },
    "cer": {
      "valor": 482.30,
      "timestamp": 1725410000,
      "fecha": "2026-09-04"
    }
  },
  "cached": true,
  "timestamp": "2026-09-04T04:00:00.000Z"
}
```

### 9. Backend ↔ Frontend Contract: Series Oficiales INDEC (`/api/indec/series`)
```json
{
  "data": [
    ["2024-01-01", 0.206, 4081.7, 715890, 143.5, 142.1],
    ["2024-02-01", 0.132, 4583.8, 804210, 143.0, 138.5]
  ],
  "meta": [
    {
      "frequency": "month",
      "start_date": "2004-01-01",
      "end_date": "2026-08-01"
    },
    {
      "field": {
        "id": "145.3_INGNACUAL_DICI_M_38",
        "description": "IPC. Tasa de variación mensual. Nivel General. Nacional."
      }
    },
    {
      "field": {
        "id": "148.3_INUCLEONAL_DICI_M_19",
        "description": "IPC. Núcleo. Nacional. Nivel índice."
      }
    },
    {
      "field": {
        "id": "158.1_REPTE_0_0_5",
        "description": "Remuneración Imponible Promedio de los Trabajadores Estables (RIPTE)."
      }
    },
    {
      "field": {
        "id": "143.3_NO_PR_2004_A_31",
        "description": "EMAE desestacionalizado. Base 2004."
      }
    },
    {
      "field": {
        "id": "143.3_NO_PR_2004_A_21",
        "description": "EMAE original. Base 2004."
      }
    }
  ],
  "count": 271,
  "params": {
    "ids": "145.3_INGNACUAL_DICI_M_38,148.3_INUCLEONAL_DICI_M_19,158.1_REPTE_0_0_5,143.3_NO_PR_2004_A_31,143.3_NO_PR_2004_A_21",
    "limit": "1000"
  },
  "cached": false
}
```

### 10. Backend ↔ Frontend Contracts v3.0 (Cotizaciones en Vivo, Plazos Fijos 360° e Hipotecarios BCRA)

- **`GET /api/mercado/cotizaciones-live[?nocache=true]`** (TTL `15s`):
  Consolida en paralelo DolarApi (`/dolares`, `/cotizaciones`), CriptoYa (`/dolar`), Data912 (`/mep`, `/ccl`) y BCRA Cambiarias, devolviendo `{ status: 200, live: { oficial, mep, ccl, blueCompra, blueVenta, mayorista, euro, real, cripto }, sources, updatedAt, fetchedAt, isFallback }`.
- **`GET /api/finanzas/plazos-fijos/panel[?nocache=true]`** (TTL `1800s`):
  Normaliza 33 bancos tradicionales (Clientes y No Clientes), 7 bancos UVA Precancelable y referencias oficiales BCRA (`idVariable=12` Depósitos 30d, `7` BADLAR privados, `44` TAMAR privados) en `{ status: 200, results: { tradicionales, uvaPrecancelable, resumen, referenciasBcra }, updatedAt }`.
- **`GET /api/finanzas/plazos-fijos/historico`** (TTL `3600s`):
  Combina serie diaria histórica de Depósitos 30 días (6.593 puntos desde 2000), BADLAR y TAMAR del BCRA, más cruce mensual TEM vs. IPC (322 meses) con cálculo de tasa real mensual en `{ status: 200, results: { diario, mensualReal, ultimosValores } }`.
- **`GET /api/transparencia/hipotecarios[?nocache=true]`** (TTL `1800s`):
  Consulta en vivo `BCRA Transparencia /v1.0/Prestamos/Hipotecarios` (26 entidades, 199 líneas UVA) con conversión exacta TEA→TNA, cálculo de `cftMax`, destinos normalizados, sub-líneas por banco y cascada de valor UVA oficial en vivo (`valorUvaReferencia`), respaldado por caché persistente de 7 días y catálogo curado.

### 11. Backend ↔ Frontend Contracts v3.1 (Catálogo BCRA Completo, Metodología On-Demand, Transparencia v1.0 y SWR)

- **`GET /api/monetarias[?categoria=...][&slim=true]`** (TTL `86400s`):
  Retorna el catálogo completo paginado (`limit=5000`, máx. 10 páginas) con las **4.037 variables** en **12 categorías** limpias `{ status: 200, metadata, categorias, results }`.
- **`GET /api/monetarias/:id[?limit=...][&desde=...][&hasta=...]`** (TTL `3600s`):
  Aplica `limit=3000` por defecto cuando el cliente omite `limit`, ordenando cronológicamente en $O(1)$ lexicográfico.
- **`GET /api/metodologia/:id`** (TTL `86400s`):
  Consulta individual bajo demanda de la nota metodológica del BCRA v4.0. Normaliza `404` upstream (incluso `HTTP 400 { status: 404 }`) a `HTTP 200 { status: 200, results: [], found: false }`.
- **`GET /api/transparencia/tarjetas`** (TTL `1800s`, fallback `7d` + `HTTP 200` en frío):
  `{ status: 200, totalEntidades, totalProductos, results: [{ id, entidad, nombre, segmento, comisionMantenimiento, comisionRenovacion, teaFinanciacion, teaAdelanto, ingresoMinimo, territorio, fechaInformacion }], isFallback, timestamp }`.
- **`GET /api/transparencia/prendarios`** (TTL `1800s`, fallback `7d` + `HTTP 200` en frío):
  `{ status: 200, totalEntidades, totalLineas, results: [{ id, entidad, nombre, destino, moneda, tna, tea, cftMaximo, ltvMax, plazoMaxMeses, montoMax, cuotaInicial, beneficiario, tipoTasa, fechaInformacion }], isFallback, timestamp }`.
- **`GET /api/transparencia/cajas-ahorro`** (TTL `1800s`, fallback `7d` + `HTTP 200` en frío):
  `{ status: 200, totalEntidades, results: [{ codigoEntidad, entidad, procesoSimplificado, fechaInformacion }], isFallback, timestamp }`.

### 12. Actualización v3.2.0-PROD (2026-12-30): Auditoría R1, Gráficos R2 y Rendimiento R3

- **R1 — Auditoría, corrección e integración de APIs (detalle completo en `docs/API_AUDIT.md`):**
  - **Correcciones de esquema en producción:** `schemaValidator.normalizeRendimientosData` aplana la nueva estructura anidada `item.rendimientos[]` de `ArgentinaDatos /finanzas/rendimientos` manteniendo retrocompatibilidad plana; `normalizeDolarData` / `extractDolarItem` recorre rutas prioritarias anidadas de `CriptoYa /api/dolar` (`cripto.usdt/usdc/ccb`, `mep`/`ccl.al30/gd30`); `GET /api/byma/indicadores` consulta `/finanzas/indices/riesgo-pais/actual` con fallback a `/ultimo`. Se mantiene descartada la API deprecada BCRA v3.0 (`HTTP 410 Gone`).
  - **Nuevos endpoints y extensiones USD:**
    - `GET /api/finanzas/cauciones` (`TTL 60s`, `SWR 300s`, fallback 7d y HTTP 200 en frío): curvas `ars`/`usd` y `resumen` con `volumenTotalArs` y `volumenTotalUsd` reales.
    - `GET /api/finanzas/riesgo-pais/historico` (`TTL 3600s`, `SWR`): serie histórica ordenada ascendente y deduplicada por fecha (`?limit=all` o `1..10000`, default `365`).
    - `GET /api/finanzas/plazos-fijos/panel` agrega `plazosFijosUsd` y `cuentasRemuneradasUsd` de forma aditiva; `GET /api/finanzas/rendimientos` fusiona `/finanzas/cuentas-remuneradas-usd` cuando `moneda=USD` o `TODAS`; `/api/argentinadatos` habilita `cauciones/(ars|usd)`, `tasas/plazoFijoUsd`, `cuentas-remuneradas-usd` e `indices/cer`.
- **R2 — Mejoras visuales, responsividad móvil y gráficos Chart.js:**
  - Corrección de desbordamientos horizontales en vistas móviles (`390×844` y `375×812`) en `public/style.css` (`min-width: 0` en contenedores flex, envoltura fluida en `.quick-ranges`, `.date-picker-group` y `.card-actions`).
  - Mejoras de gráficos existentes: tooltips e ejes `es-AR` con `mode: 'index'` en `indecChart` (`tabIndec.js`) y `dolaresChart` (`tabDolares.js`), plugin `maxMinLabelPlugin` + exportación PNG en `bymaBonoChart` (`tabByma.js`), y regeneración reactiva de gradientes por tema en `tabBcra.js`/`charts.js`.
  - Nuevos gráficos y vistas: evolución histórica de Riesgo País (`#bymaRiesgoPaisChart` con rangos `3M..Todo`), gráfico horizontal de Billeteras y selector `ARS`/`USDT`/`USD` en `tabCripto.js`, gráfico comparativo de Hipotecarios UVA (`#hipotecariosChart`) y subvista `#subviewCauciones` con curva por plazo `#caucionesChart` en `tabComparador.js`.
- **R3 — Mediciones comparativas Antes vs. Después (2026-12-30):**
  - **Suite reproducible (`scripts/baseline_r3_metrics.json` vs. `scripts/post_r3_metrics.json`):**
    - `FCP`: `220 ms` → `100 ms` (`-54,5%`); `DCL`: `220,1 ms` → `190,9 ms` (`-13,3%`).
    - Recarga local con `ETag`/`304` (`middleware/cacheMiddleware.js`): `80.241 B` → `4.910 B` (`-93,9%`).
    - Ráfaga concurrente (10 GET): `181,95 ms` → `164,66 ms`; `heavyPayloadWarmHit` p95: `5,38 ms` → `3,38 ms` (`-37,2%`); `catalog4037` warm p95: `2,54 ms`; `swrStaleResponse` p95: `2,01 ms`.
  - **Sonda independiente en navegador Chrome CDP (carga diferida por subvista en `tabComparador.js`):**
    - `#hipotecarios`: `158.907 B` → `10.650 B` (`-93,3%`).
    - `#comparador`: `158.907 B` → `49.358 B` (`-68,9%`).
  - **Suite automatizada `npm test` (cierre M3/Gate 2):** **466/466 pruebas aprobadas** (`176` suites, 0 fallos).

---
*Fin de PROJECT.md*
