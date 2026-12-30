# Auditoría Verificable de APIs Externas e Integraciones (`bcra-monetarias`)

**Fecha de auditoría:** 2026-12-30  
**Alcance:** Verificación en vivo de disponibilidad, código HTTP, latencia, compatibilidad de esquema y decisiones de mantenimiento, actualización, integración o descarte sobre todas las APIs externas consumidas o candidatas para el portal `bcra-monetarias`.

---

## 1. Resumen Ejecutivo de Hallazgos Críticos

Durante la inspección en vivo contra los proveedores externos se detectaron **3 desviaciones críticas de esquema/endpoint en producción** y **4 oportunidades de integración de datos de alto valor**:

1. **Ruptura de esquema en `api.argentinadatos.com/v1/finanzas/rendimientos` (Corregido — `Actualizar`)**:
   - El endpoint devolvía anteriormente objetos planos `{ entidad, moneda, apy, fecha }`.
   - En la respuesta actual (`HTTP 200`, `370 ms`), devuelve 14 objetos con arreglo anidado: `{ entidad, retiroUsdBancario, rendimientos: [{ moneda, apy, fecha, bonusValue, bonusThreshold }] }` (incluyendo entradas con `rendimientos: []` como `youhodler`).
   - `schemaValidator.normalizeRendimientosData` fue actualizado para aplanar `item.rendimientos[]`, preservar `retiroUsdBancario`, `bonoApy` y `topeBonificado`, ignorar listas vacías sin emitir filas ficticias y conservar 100% de retrocompatibilidad con objetos planos heredados.
2. **Ruptura parcial de esquema en `criptoya.com/api/dolar` (Corregido — `Actualizar`)**:
   - Los nodos `cripto`, `mep` y `ccl` pasaron a estructura anidada (`cripto.usdt`/`usdc`/`ccb` y `mep`/`ccl.al30.24hs`/`ci`/`gd30`).
   - `schemaValidator.normalizeDolarData` / `extractDolarItem` fue actualizado con recorrido determinístico por orden de prioridad hasta la primera cotización positiva válida (`price > 0 || ask > 0 || bid > 0`), eliminando las brechas erróneas en `-100%` y manteniendo compatibilidad con payloads planos heredados.
3. **Actualización intradiaria de Riesgo País en `api.argentinadatos.com/v1/finanzas/indices/riesgo-pais/actual` (Corregido — `Actualizar`)**:
   - `/riesgo-pais/ultimo` solo entrega el cierre del día anterior (`2026-12-29`), mientras que `/riesgo-pais/actual` (`HTTP 200`, `268 ms`) publica el valor intradiario actualizado (`801`, `variacionPorcentual: -0.25`, `fechaActualizacion`).
   - `GET /api/byma/indicadores` ahora consulta `/riesgo-pais/actual` como fuente primaria con fallback automático a `/riesgo-pais/ultimo` y caché persistente de 7 días.
4. **Nuevas integraciones relevantes (`Integrar`)**:
   - **Curva de Cauciones Bursátiles (`cauciones/ars` y `cauciones/usd`)**: nuevo endpoint `GET /api/finanzas/cauciones` con caché SWR y cálculo real de `volumenTotalArs` / `volumenTotalUsd`.
   - **Serie histórica de Riesgo País (`finanzas/indices/riesgo-pais`)**: nuevo endpoint `GET /api/finanzas/riesgo-pais/historico` (7.777 registros históricos desde 1999) ordenado cronológicamente y deduplicado por fecha, con soporte `?limit=all` o `1..10000` (default `365`).
   - **Tasas en USD (`tasas/plazoFijoUsd` y `cuentas-remuneradas-usd`)**: integradas aditivamente en `GET /api/finanzas/plazos-fijos/panel` (`plazosFijosUsd`, `cuentasRemuneradasUsd`) y fusionadas sin duplicados en `GET /api/finanzas/rendimientos` cuando `moneda=USD` o `TODAS`. Note que la ruta real publicada por ArgentinaDatos es `/v1/finanzas/cuentas-remuneradas-usd` (`HTTP 200`, `276 ms`), mientras que `/v1/finanzas/tasas/cuentas-remuneradas-usd` responde `HTTP 404`.

---

## 2. Registro Verificable de Endpoints Auditados

### 2.1. Banco Central de la República Argentina (BCRA)

| Endpoint Externo | Método | HTTP | Latencia | Esquema & Compatibilidad | Decisión | Motivo |
|---|---|---:|---:|---|---|---|
| `https://api.bcra.gob.ar/estadisticas/v4.0/monetarias` | GET | 200 | 154 ms | `{ status, metadata, results }` (paginado, 4.037 variables) | **Mantener** | Fuente oficial vigente; paginación consolidada en `bcraCatalogService.js` y SWR habilitado (`swrTimeoutMs: 35000`). |
| `https://api.bcra.gob.ar/estadisticas/v4.0/Monetarias/:id` | GET | 200 | 90 ms | `{ status, metadata, results: [{ detalle }] }` | **Mantener** | Series diarias oficiales para detalle y `/api/monetarias/resumen` (lotes optimizados a `batchSize = 8` + SWR `swrTimeoutMs: 35000`). |
| `https://api.bcra.gob.ar/estadisticas/v4.0/Metodologia` y `/:id` | GET | 200 | 52 ms | `{ status, results }` (404 normalizado a `found: false`) | **Mantener** | Diccionario metodológico oficial con SWR (`swrTimeoutMs: 35000`) y consulta individual bajo demanda. |
| `https://api.bcra.gob.ar/estadisticas/v3.0/monetarias` | GET | 410 | 56 ms | `410 Gone` (API retirada) | **Descartar** | Versión v3.0 deprecada por el BCRA; el sistema ya opera íntegramente sobre v4.0. |
| `https://api.bcra.gob.ar/estadisticascambiarias/v1.0/Maestros/Divisas` | GET | 200 | 76 ms | `{ status, results: [{ codigo, denominacion }] }` | **Mantener** | Catálogo oficial de 44 divisas para selector cambiario. |
| `https://api.bcra.gob.ar/estadisticascambiarias/v1.0/Cotizaciones` | GET | 200 | 731 ms | `{ status, results: { fecha, detalle } }` | **Mantener** | Cotizaciones oficiales de referencia y series de 30 días. |
| `https://api.bcra.gob.ar/transparencia/v1.0/PlazosFijos`, `PaquetesProductos`, `Prestamos/*`, `TarjetasCredito`, `CajasAhorros` | GET | 200 | 85–106 ms | `{ status, results }` con sanitización de centinelas `999999` | **Mantener** | Fuente oficial del Régimen de Transparencia; se agrega SWR en rutas proxy y normalizadas para mantener p95 < 10 ms. |
| `https://api.bcra.gob.ar/centraldedeudores/v1.0/Deudas/:id` | GET | 200/404 | 60 ms | 404 significa sin deuda (normalizado a HTTP 200 Situación 1) | **Mantener** | Operativo para consultas por CUIT/CUIL/CDI con normalización defensiva. |
| `https://api.bcra.gob.ar/cheques/v1.0/denunciados/:bco/:num` | GET | 200/404 | 797 ms | 404 significa sin denuncia (normalizado a HTTP 200 apto) | **Mantener** | Operativo para verificación de cheques denunciados. |
| `https://api.bcra.gob.ar/*/SectorExterno*` (rutas candidatas) | GET | 404 | 73–100 ms | Sin endpoint REST público activo | **Descartar** | Rutas no expuestas en la API pública del BCRA. |

### 2.2. Mercados Cambiarios, Cripto y Bursátil (DolarApi, CriptoYa, Data912, BYMA)

| Endpoint Externo | Método | HTTP | Latencia | Esquema & Compatibilidad | Decisión | Motivo |
|---|---|---:|---:|---|---|---|
| `https://dolarapi.com/v1/dolares` | GET | 200 | 96 ms | Array JSON plano con `casa`, `compra`, `venta`, `fechaActualizacion` | **Mantener** | Fuente primaria estable para cotizaciones en vivo. |
| `https://dolarapi.com/v1/cotizaciones` | GET | 200 | 42 ms | Array JSON de divisas (`EUR`, `BRL`, `CLP`, `UYU`) | **Mantener** | Alimenta divisas consolidadas en `/api/mercado/cotizaciones-live`. |
| `https://dolarapi.com/v1/ambito/dolares` | GET | 200 | 61 ms | Esquema redundante respecto de `/v1/dolares` | **Descartar** | Duplica información ya cubierta con menor latencia por `/v1/dolares`. |
| `https://criptoya.com/api/dolar` | GET | 200 | 172 ms | **Incompatible con parser previo**: `cripto`, `mep` y `ccl` anidados (`usdt`/`usdc`/`ccb`, `al30`/`gd30`) | **Actualizar** | Se actualiza `schemaValidator.normalizeDolarData` para resolver rutas anidadas prioritarias sin romper compatibilidad plana. |
| `https://criptoya.com/api/usdt/ars` | GET | 200 | 692 ms | Diccionario por exchange (`ask`, `totalAsk`, `bid`, `totalBid`) | **Mantener** | Compatible con `normalizeCriptoData` y cálculo de arbitraje. |
| `https://criptoya.com/api/bancostodos` | GET | 200 | 66 ms | Diccionario por entidad bancaria (`ask`, `bid`, `time`) | **Mantener** | Compatible con `normalizeBancosData`. |
| `https://criptoya.com/api/uva` y `/api/cer` | GET | 200 | 194–601 ms | `{ value, time }` compatible con `normalizeIndicadoresData` | **Mantener** | Referencia diaria oficial/mercado para UVA y CER. |
| `https://data912.com/live/mep`, `/ccl`, `/arg_bonds`, `/arg_notes` | GET | 200 | 55–182 ms | Arrays de cotizaciones bursátiles líquidas | **Mantener** | Fuente veloz para MEP/CCL implícito y panel de renta fija. |
| `https://open.bymadata.com.ar/vanoms-be-core/rest/api/bymadata/free/public-bonds` (+ `/lebacs`, `/fichatecnica`, `/chart/historical-series/history`) | POST/GET | 200 | 393 ms | Requiere `bymaHttpsAgent` aislado + snapshot persistente 24/7 | **Mantener** | Operativo con enriquecimiento de LECAPs/BONCAPs y respaldo fuera de horario. |

### 2.3. INDEC y ArgentinaDatos

| Endpoint Externo | Método | HTTP | Latencia | Esquema & Compatibilidad | Decisión | Motivo |
|---|---|---:|---:|---|---|---|
| `https://apis.datos.gob.ar/series/api/series/` | GET | 200 | 82 ms | Formato matricial `{ data, meta, count }` + snapshot persistente 17 series | **Mantener** | Operativo con timeout 5s e hidratación de RIPTE (sin SWR para respetar expiración TTL estricta). |
| `https://api.argentinadatos.com/v1/finanzas/rendimientos` | GET | 200 | 370 ms | **Incompatible con parser previo**: array anidado `{ entidad, retiroUsdBancario, rendimientos: [...] }` | **Actualizar** | Se corrige `normalizeRendimientosData` para aplanar `rendimientos[]` y recuperar APYs reales en ARS/USD/cripto. |
| `https://api.argentinadatos.com/v1/finanzas/indices/riesgo-pais/actual` | GET | 200 | 268 ms | `{ valor, fecha, variacionPorcentual, fechaActualizacion }` | **Actualizar** | Reemplaza `/ultimo` como fuente primaria en `/api/byma/indicadores` para reflejar variación intradiaria. |
| `https://api.argentinadatos.com/v1/finanzas/indices/riesgo-pais` | GET | 200 | 322 ms | Array histórico (7.777 puntos `{ valor, fecha }`) | **Integrar** | Nuevo endpoint `GET /api/finanzas/riesgo-pais/historico` con ordenamiento ascendente, deduplicación y `?limit`. |
| `https://api.argentinadatos.com/v1/finanzas/cauciones/ars` y `/usd` | GET | 200 | 280–295 ms | Curvas por plazo (`plazo, tasaActual, tasaMinDia, tasaMaxDia, montoContado`) | **Integrar** | Nuevo endpoint `GET /api/finanzas/cauciones` con curvas ARS/USD y resumen agregado. |
| `https://api.argentinadatos.com/v1/finanzas/tasas/plazoFijoUsd` | GET | 200 | 277 ms | Tasas en dólares por entidad (`tna`, `tea`, `tasas[]`) | **Integrar** | Campo aditivo `plazosFijosUsd` en `/api/finanzas/plazos-fijos/panel` y habilitado en `/api/argentinadatos`. |
| `https://api.argentinadatos.com/v1/finanzas/cuentas-remuneradas-usd` | GET | 200 | 276 ms | `[{ entidad, tasa, tope }]` (4 bancos/agentes USD) | **Integrar** | Integrado en `/api/finanzas/plazos-fijos/panel` (`cuentasRemuneradasUsd`) y fusionado en `/api/finanzas/rendimientos?moneda=USD` / `TODAS`. |
| `https://api.argentinadatos.com/v1/finanzas/tasas/cuentas-remuneradas-usd` | GET | 404 | 282 ms | Ruta inexistente (`404 Not Found`) | **Descartar** | La ruta válida publicada es `/v1/finanzas/cuentas-remuneradas-usd`. |
| `https://api.argentinadatos.com/v1/finanzas/indices/cer` | GET | 200 | 393 ms | Array histórico diario `{ fecha, valor }` (9.099 puntos) | **Integrar** | Habilitado en la lista blanca de `/api/argentinadatos`. |
| `https://api.argentinadatos.com/v1/finanzas/tasas/plazoFijo`, `plazoFijoPrecancelable`, `depositos30Dias`, `indices/inflacion`, `uva` | GET | 200 | 3240 ms (PF) | Compatibles con `normalizePlazosFijosPanel` y `normalizePlazosFijosHistorico` | **Mantener** | Alimentan Plazos Fijos 360° y cruce mensual contra inflación. |
| `https://api.argentinadatos.com/v1/finanzas/fci/mercadoDinero/ultimo` | GET | 200 | 563 ms | 632 registros VCP sin tasa diaria precalculada | **Descartar** | Redundante frente a `rendimientos` + `cauciones` en esta etapa; requeriría cálculo histórico de VCP para estimar TIR. |

---

## 3. Cambios Aplicados en el Proyecto (Backend, Caché y Contratos)

1. **`services/schemaValidator.js`**:
   - Actualización de `normalizeRendimientosData` (aplanamiento seguro de `rendimientos[]`, preservación de `retiroUsdBancario`, `bonoApy`, `topeBonificado` y retrocompatibilidad plana).
   - Actualización de `normalizeDolarData` / `extractDolarItem` (recorrido prioritario en `cripto`, `mep` y `ccl` sobre nodos positivos).
   - Incorporación de `normalizeCaucionesData`, `normalizeRiesgoPaisHistorico`, `normalizePlazosFijosUsd` y `normalizeCuentasRemuneradasUsd`.
2. **`server.js`**:
   - Actualización de `GET /api/byma/indicadores` (`/riesgo-pais/actual` primario + fallback `/ultimo` + caché persistente).
   - Nuevos endpoints `GET /api/finanzas/cauciones` y `GET /api/finanzas/riesgo-pais/historico`.
   - Extensión aditiva USD en `GET /api/finanzas/plazos-fijos/panel` y fusión USD en `GET /api/finanzas/rendimientos`.
   - Ampliación de la lista blanca de `/api/argentinadatos` (`cauciones/(ars|usd)`, `tasas/plazoFijoUsd`, `cuentas-remuneradas-usd`, `indices/cer`, `riesgo-pais/actual`).
   - Activación de `staleWhileRevalidate: true` en `/api/monetarias`, `/api/monetarias/:id`, `/api/metodologia` (con `swrTimeoutMs: 35000`), `/api/bcra-transparencia`, `/api/transparencia/{hipotecarios,tarjetas,prendarios,cajas-ahorro}` y `/api/finanzas/plazos-fijos/historico` (manteniendo `/api/indec/series` sin SWR para preservar expiración estricta de TTL).
   - Optimización de concurrencia en `/api/monetarias/resumen` (`batchSize` incrementado de `6` a `8`).
3. **`middleware/cacheMiddleware.js`**:
   - Desacoplamiento de generación de `ETag` respecto del umbral de compresión gzip (`1024 B`), emitiendo `ETag` y `Cache-Control: no-cache` en todas las respuestas JSON cacheadas sin comprimir payloads `< 1024 B`.
   - Validación condicional `If-None-Match` (fuerte, débil `W/"..."`, listas y `*`) respondiendo `HTTP 304 Not Modified` sin cuerpo ni `Content-Encoding` / `Content-Length` (y respetando bypass `?nocache=true` o `Cache-Control: no-cache`).
