/**
 * tests/official-transparencia-new.test.js
 * Pruebas de aceptación y regresión para nuevas APIs oficiales:
 * - BCRA Régimen de Transparencia: TarjetasCredito (/api/transparencia/tarjetas),
 *   Prestamos/Prendarios (/api/transparencia/prendarios), CajasAhorros (/api/transparencia/cajas-ahorro)
 * - BCRA Cambiarias (/api/bcra-cambiarias/*)
 * - INDEC nuevas series oficiales y preservación del snapshot histórico
 */

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { TestServer } = require('./helpers/setup');
const { cacheService } = require('../services/cacheService');
const httpClient = require('../services/httpClient');
const { clearInFlight } = require('../middleware/cacheMiddleware');

describe('Nuevas APIs Oficiales: BCRA Transparencia, Cambiarias e INDEC', () => {
  const testServer = new TestServer();
  let originalGet;
  let originalRequest;

  before(async () => {
    originalGet = httpClient.get;
    originalRequest = httpClient.request;
    await testServer.start();
  });

  after(async () => {
    httpClient.get = originalGet;
    httpClient.request = originalRequest;
    cacheService.clear();
    clearInFlight();
    await testServer.stop();
  });

  beforeEach(() => {
    httpClient.get = originalGet;
    httpClient.request = originalRequest;
    cacheService.clear();
    clearInFlight();
  });

  afterEach(() => {
    httpClient.get = originalGet;
    httpClient.request = originalRequest;
    cacheService.clear();
    clearInFlight();
  });

  describe('1. Nuevos Endpoints BCRA Transparencia (/api/transparencia/tarjetas, prendarios, cajas-ahorro)', () => {
    it('1.1. GET /api/transparencia/tarjetas mapea campos reales BCRA, sanitiza sentinelas 999999 y ordena null al final', async () => {
      let calls = 0;
      httpClient.get = async (url) => {
        if (String(url).includes('/transparencia/v1.0/TarjetasCredito')) {
          calls++;
          return {
            status: 200,
            data: {
              status: 200,
              results: [
                {
                  codigoEntidad: 15,
                  descripcionEntidad: 'ICBC ARGENTINA',
                  nombreCompleto: 'ICBC Visa Signature',
                  segmento: 'Black',
                  comisionMaximaAdministracionMantenimiento: 999999,
                  comisionMaximaRenovacion: 999999,
                  tasaEfectivaAnualMaximaFinanciacion: 110.25,
                  tasaEfectivaAnualMaximaAdelantoEfectivo: 120.5,
                  ingresoMinimoMensual: 999999,
                  territorioValidez: 'Internacional',
                  fechaInformacion: '2026-12-01'
                },
                {
                  codigoEntidad: 7,
                  descripcionEntidad: 'BANCO GALICIA',
                  nombreCompleto: 'Galicia Mastercard Gold',
                  segmento: 'Gold',
                  comisionMaximaAdministracionMantenimiento: 12000,
                  comisionMaximaRenovacion: 25000,
                  tasaEfectivaAnualMaximaFinanciacion: 90.0,
                  tasaEfectivaAnualMaximaAdelantoEfectivo: 95.0,
                  ingresoMinimoMensual: 1500000,
                  territorioValidez: 'Internacional',
                  fechaInformacion: '2026-12-01'
                },
                {
                  codigoEntidad: 11,
                  descripcionEntidad: 'BANCO DE LA NACION ARGENTINA',
                  nombreCorto: 'Visa Nativa',
                  segmento: 'Clásica',
                  comisionMaximaAdministracionMantenimiento: 5500,
                  comisionMaximaRenovacion: 0,
                  tasaEfectivaAnualMaximaFinanciacion: 85.4,
                  tasaEfectivaAnualMaximaAdelantoEfectivo: 92.1,
                  ingresoMinimoMensual: 650000,
                  territorioValidez: 'Nacional',
                  fechaInformacion: '2026-12-01'
                }
              ]
            }
          };
        }
        return originalGet.call(httpClient, url);
      };

      const res1 = await testServer.get('/api/transparencia/tarjetas');
      assert.equal(res1.status, 200);
      assert.equal(res1.headers.get('x-cache'), 'MISS');
      assert.equal(res1.data.status, 200);
      assert.equal(res1.data.isFallback, false);
      assert.equal(res1.data.results.length, 3);
      assert.equal(res1.data.totalEntidades, 3);
      assert.equal(res1.data.totalProductos, 3);

      // Orden ascendente por comisionMantenimiento dejando null al final
      const [first, second, third] = res1.data.results;
      assert.equal(first.nombre, 'Visa Nativa');
      assert.equal(first.comisionMantenimiento, 5500);
      assert.equal(first.comisionRenovacion, 0);
      assert.equal(first.teaFinanciacion, 85.4);
      assert.equal(first.teaAdelanto, 92.1);
      assert.equal(first.ingresoMinimo, 650000);
      assert.equal(first.territorio, 'Nacional');

      assert.equal(second.nombre, 'Galicia Mastercard Gold');
      assert.equal(second.comisionMantenimiento, 12000);
      assert.equal(second.comisionRenovacion, 25000);
      assert.equal(second.teaFinanciacion, 90);

      assert.equal(third.nombre, 'ICBC Visa Signature');
      assert.equal(third.comisionMantenimiento, null, 'Sentinela 999999 en mantenimiento debe sanitizarse a null');
      assert.equal(third.comisionRenovacion, null, 'Sentinela 999999 en renovación debe sanitizarse a null');
      assert.equal(third.ingresoMinimo, null, 'Sentinela 999999 en ingresoMinimo debe sanitizarse a null');

      const res2 = await testServer.get('/api/transparencia/tarjetas');
      assert.equal(res2.status, 200);
      assert.equal(res2.headers.get('x-cache'), 'HIT');
      assert.equal(calls, 1);
    });

    it('1.2. GET /api/transparencia/prendarios mapea campos reales BCRA, convierte TEA -> TNA y sanitiza sentinelas 999999 / 999999.99', async () => {
      httpClient.get = async (url) => {
        if (String(url).includes('/transparencia/v1.0/Prestamos/Prendarios')) {
          return {
            status: 200,
            data: {
              status: 200,
              results: [
                {
                  codigoEntidad: 17,
                  descripcionEntidad: 'BANCO BBVA ARGENTINA S.A.',
                  nombreCompleto: 'Préstamo Prendario BBVA 0km',
                  destinoFondos: 'Automóvil 0km',
                  denominacion: 'UVA',
                  tasaEfectivaAnualMaxima: 12.13,
                  costoFinancieroEfectivoTotalMaximo: 15.8,
                  relacionMontoTasacion: 80,
                  plazoMaximoOtorgable: 60,
                  montoMaximoOtorgable: 50000000,
                  cuotaInicial: 450000,
                  beneficiario: 'Público general',
                  tipoTasa: 'Fija',
                  fechaInformacion: '2026-12-01'
                },
                {
                  codigoEntidad: 29,
                  descripcionEntidad: 'BANCO CIUDAD DE BUENOS AIRES',
                  nombreCompleto: 'Prendario Sentinela',
                  destinoFondos: 'Utilitarios',
                  denominacion: 'Pesos',
                  tasaEfectivaAnualMaxima: 999999.99,
                  costoFinancieroEfectivoTotalMaximo: 999999.99,
                  relacionMontoTasacion: 999999,
                  plazoMaximoOtorgable: 999999,
                  montoMaximoOtorgable: 999999999999,
                  cuotaInicial: 999999999,
                  beneficiario: 'Público general',
                  tipoTasa: 'Variable',
                  fechaInformacion: '2026-12-01'
                }
              ]
            }
          };
        }
        return originalGet.call(httpClient, url);
      };

      const res = await testServer.get('/api/transparencia/prendarios');
      assert.equal(res.status, 200);
      assert.equal(res.data.status, 200);
      assert.equal(res.data.isFallback, false);
      assert.equal(res.data.results.length, 2);

      const validItem = res.data.results[0];
      assert.equal(validItem.nombre, 'Préstamo Prendario BBVA 0km');
      assert.equal(validItem.moneda, 'UVA');
      assert.equal(validItem.tea, 12.13);
      assert.ok(validItem.tna > 0 && validItem.tna < validItem.tea, `TEA 12.13 debe convertirse a TNA (~11.5), recibido ${validItem.tna}`);
      assert.equal(validItem.cftMaximo, 15.8);
      assert.equal(validItem.plazoMaxMeses, 60);
      assert.equal(validItem.ltvMax, 80);
      assert.equal(validItem.montoMax, 50000000);

      const sentinelItem = res.data.results[1];
      assert.equal(sentinelItem.nombre, 'Prendario Sentinela');
      assert.equal(sentinelItem.moneda, 'Pesos');
      assert.equal(sentinelItem.plazoMaxMeses, null, 'plazoMaximoOtorgable 999999 debe sanitizarse a null');
      assert.equal(sentinelItem.ltvMax, null, 'relacionMontoTasacion 999999 debe sanitizarse a null');
      assert.ok(sentinelItem.tea === null || sentinelItem.tea === 0, 'TEA 999999.99 debe sanitizarse a null o 0');
      assert.ok(sentinelItem.cftMaximo === null || sentinelItem.cftMaximo === 0, 'CFT 999999.99 debe sanitizarse a null o 0');
      assert.equal(sentinelItem.montoMax, null);
    });

    it('1.3. GET /api/transparencia/cajas-ahorro mapea procesoSimplificadoDebidaDiligencia a boolean true/false', async () => {
      httpClient.get = async (url) => {
        if (String(url).includes('/transparencia/v1.0/CajasAhorros')) {
          return {
            status: 200,
            data: {
              status: 200,
              results: [
                {
                  codigoEntidad: 11,
                  descripcionEntidad: 'BANCO DE LA NACION ARGENTINA',
                  procesoSimplificadoDebidaDiligencia: 'SI',
                  fechaInformacion: '2026-12-01'
                },
                {
                  codigoEntidad: 14,
                  descripcionEntidad: 'BANCO DE LA PROVINCIA DE BUENOS AIRES',
                  procesoSimplificadoDebidaDiligencia: 'NO',
                  fechaInformacion: '2026-12-01'
                }
              ]
            }
          };
        }
        return originalGet.call(httpClient, url);
      };

      const res = await testServer.get('/api/transparencia/cajas-ahorro');
      assert.equal(res.status, 200);
      assert.equal(res.data.status, 200);
      assert.equal(res.data.isFallback, false);
      assert.equal(res.data.totalEntidades, 2);

      const nacion = res.data.results.find((x) => x.codigoEntidad === 11);
      const prov = res.data.results.find((x) => x.codigoEntidad === 14);
      assert.ok(nacion && prov);
      assert.strictEqual(nacion.procesoSimplificado, true);
      assert.strictEqual(prov.procesoSimplificado, false);
    });

    it('1.4. Resiliencia Cold-Start: ante caída total upstream en frío, tarjetas/prendarios/cajas-ahorro responden HTTP 200 con isFallback: true', async () => {
      httpClient.get = async () => {
        const err = new Error('Upstream 502 Bad Gateway');
        err.response = { status: 502 };
        throw err;
      };

      for (const route of [
        '/api/transparencia/tarjetas',
        '/api/transparencia/prendarios',
        '/api/transparencia/cajas-ahorro'
      ]) {
        const res = await testServer.get(route);
        assert.equal(res.status, 200, `${route} debe responder HTTP 200 seguro en cold-start ante fallo upstream`);
        assert.equal(res.data.status, 200);
        assert.equal(res.data.isFallback, true);
        assert.ok(Array.isArray(res.data.results));
      }
    });
  });

  describe('2. Allowlist /api/bcra-transparencia & BCRA Cambiarias', () => {
    it('2.1. Mantiene /api/bcra-transparencia/Comisiones en allowlist y rechaza rutas no permitidas con HTTP 400', async () => {
      httpClient.request = async (config) => {
        if (String(config?.url || '').endsWith('/Comisiones')) {
          const err = new Error('Not found');
          err.response = { status: 404 };
          throw err;
        }
        return originalRequest.call(httpClient, config);
      };

      const rCom = await testServer.get('/api/bcra-transparencia/Comisiones');
      assert.notEqual(rCom.status, 400, '/Comisiones debe permanecer en allowlist');

      const rBad = await testServer.get('/api/bcra-transparencia/RutaProhibida');
      assert.equal(rBad.status, 400);
    });

    it('2.2. /api/bcra-cambiarias soporta /Maestros/Divisas y /Cotizaciones/:moneda con validación', async () => {
      httpClient.request = async (config) => {
        const u = String(config?.url || '');
        if (u.endsWith('/Maestros/Divisas')) {
          return { status: 200, data: { status: 200, results: [{ codigo: 'USD', denominacion: 'Dólar Estadounidense' }] } };
        }
        if (u.endsWith('/Cotizaciones/EUR')) {
          return { status: 200, data: { status: 200, results: [{ fecha: '2026-12-22', detalle: [{ codigoMoneda: 'EUR', tipoCotizacion: 1750 }] }] } };
        }
        return originalRequest.call(httpClient, config);
      };

      const rDiv = await testServer.get('/api/bcra-cambiarias/Maestros/Divisas');
      assert.equal(rDiv.status, 200);
      assert.equal(rDiv.data.results[0].codigo, 'USD');

      const rEur = await testServer.get('/api/bcra-cambiarias/Cotizaciones/EUR?limit=30');
      assert.equal(rEur.status, 200);

      const rBad = await testServer.get('/api/bcra-cambiarias/Cotizaciones/INVALID');
      assert.equal(rBad.status, 400);
    });
  });

  describe('3. INDEC Nuevas Series Oficiales & Preservación de Snapshot Histórico', () => {
    it('3.1. data/indec_series_snapshot.json preserva RIPTE 2023-01-01 = 205342 y las 10 series originales intactas', () => {
      const snapPath = path.join(__dirname, '..', 'data', 'indec_series_snapshot.json');
      const snap = JSON.parse(fs.readFileSync(snapPath, 'utf8'));
      const idx = snap.dates.indexOf('2023-01-01');
      assert.ok(idx >= 0, 'Debe existir 2023-01-01 en dates');
      assert.equal(snap.series['158.1_REPTE_0_0_5'].values[idx], 205342, 'RIPTE 2023-01-01 no debe alterarse');
      for (const id of [
        '145.3_INGNACNAL_DICI_M_15',
        '145.3_INGNACUAL_DICI_M_38',
        '148.3_INUCLEONAL_DICI_M_19',
        '143.3_NO_PR_2004_A_31',
        '143.3_NO_PR_2004_A_21',
        '158.1_REPTE_0_0_5'
      ]) {
        assert.ok(snap.series[id], `Debe preservar la serie original ${id}`);
      }
    });

    it('3.2. /api/indec/series atiende las nuevas series oficiales (SMVM y Balanza Comercial)', async () => {
      httpClient.get = async (url, config = {}) => {
        if (String(url).includes('series')) {
          return {
            status: 200,
            data: {
              data: [['2026-10-01', 271571.22, 7200, 5800, 1400]],
              meta: [
                { field: { id: 'indice_tiempo' } },
                { field: { id: '57.1_SMVMM_0_M_34' } },
                { field: { id: '77.3_IET_0_A_25' } },
                { field: { id: '78.3_IIT_0_A_25' } },
                { field: { id: '79.3_ISCT_0_A_27' } }
              ],
              count: 1
            }
          };
        }
        return originalGet.call(httpClient, url, config);
      };

      const ids = '57.1_SMVMM_0_M_34,77.3_IET_0_A_25,78.3_IIT_0_A_25,79.3_ISCT_0_A_27';
      const res = await testServer.get(`/api/indec/series?ids=${ids}&limit=12`);
      assert.equal(res.status, 200);
      assert.equal(res.data.data.length, 1);
      assert.equal(res.data.meta.length, 5);
    });
  });
});
