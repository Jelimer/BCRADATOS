const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { TestServer } = require('./helpers/setup');
const { cacheService } = require('../services/cacheService');
const httpClient = require('../services/httpClient');
const { clearInFlight } = require('../middleware/cacheMiddleware');
const schemaValidator = require('../services/schemaValidator');

describe('Nuevas APIs Oficiales: Cotizaciones Live, Histórico Plazos Fijos e Hipotecarios BCRA', () => {
  // =========================================================================
  // 1. Pruebas unitarias puras en schemaValidator.js
  // =========================================================================
  describe('1. Normalizadores puros (schemaValidator)', () => {
    it('1.1. teaToTna convierte exactamente tasas TEA del BCRA a TNA comercial', () => {
      assert.equal(schemaValidator.teaToTna(7.76), 7.5);
      assert.equal(schemaValidator.teaToTna(9.92), 9.5);
      assert.equal(schemaValidator.teaToTna(12.13), 11.5);
      assert.equal(schemaValidator.teaToTna(4.28), 4.2);
      assert.equal(schemaValidator.teaToTna(0), 0);
      assert.equal(schemaValidator.teaToTna(-5), 0);
    });

    it('1.2. normalizePlazosFijosHistorico maneja correctamente picos >100% TNA (ej. 1.3042 -> 130.42%) y calcula tasa real', () => {
      const res = schemaValidator.normalizePlazosFijosHistorico({
        depositos30d: [
          { fecha: '2023-11-13', valor: 1.3042 },
          { fecha: '2026-10-15', valor: 0.2168 },
          { fecha: '2026-12-02', valor: 0.203 }
        ],
        bcraVar12: [
          { fecha: '2026-12-03', valor: 21.67 }
        ],
        badlar: [
          { fecha: '2026-12-03', valor: 23.5625 }
        ],
        tamar: [
          { fecha: '2026-12-03', valor: 24.75 }
        ],
        inflacion: [
          { fecha: '2026-10-31', valor: 2.2 }
        ]
      });

      assert.equal(res.diario.length, 4);
      assert.equal(res.diario[0].pf30d, 130.42, '1.3042 ratio decimal debe normalizarse a 130.42% TNA');
      assert.equal(res.diario[3].pf30d, 21.67);
      assert.equal(res.diario[3].badlar, 23.56);
      assert.equal(res.diario[3].tamar, 24.75);
      assert.equal(res.mensualVsInflacion.length, 1);
      assert.equal(res.mensualVsInflacion[0].periodo, '2026-10');
      assert.equal(res.mensualVsInflacion[0].tem, 1.78);
      assert.equal(res.mensualVsInflacion[0].inflacionMensual, 2.2);
      assert.equal(res.mensualVsInflacion[0].tasaRealMensual, -0.41);
      assert.equal(res.resumen.ultimoPf30d, 21.67);
      assert.equal(res.resumen.ultimoBadlar, 23.56);
      assert.equal(res.resumen.ultimoTamar, 24.75);
    });

    it('1.3. normalizePlazosFijosPanel limpia entidades y cae a BCRA filtrado sin mezclar mutuales ni TEA como TNA', () => {
      const fromArg = schemaValidator.normalizePlazosFijosPanel(
        [
          { entidad: 'BANCO DE LA NACION ARGENTINA', tnaClientes: 0.21, tnaNoClientes: 0.19, enlace: 'https://www.bna.com.ar' },
          { entidad: 'BANCO CMF S.A.', tnaClientes: 0.24, tnaNoClientes: 0.24 }
        ],
        [],
        [
          { id: 'bna', entidad: 'Banco de la Nación Argentina', tna: 0.01, tnaPrecancelacion: 0.83, plazoMinDias: 180, plazoPrecancelacionDias: 30 }
        ]
      );
      assert.equal(fromArg.source, 'argentinadatos');
      assert.equal(fromArg.tradicionales.length, 2);
      assert.equal(fromArg.tradicionales[0].entidad, 'Banco CMF S.A.');
      assert.equal(fromArg.tradicionales[0].tnaClientes, 24);
      assert.equal(fromArg.precancelablesUva.length, 1);
      assert.equal(fromArg.precancelablesUva[0].tnaSobreUva, 1);

      // Fallback BCRA filtrado: debe excluir mutual y 1 día, y convertir TEA a TNA
      const fromBcra = schemaValidator.normalizePlazosFijosPanel(
        [],
        [
          { codigoEntidad: 72614, descripcionEntidad: 'MUTUAL DE DOCENTES', plazoMinimoInvertirDias: 1, tasaEfectivaAnualMinima: 97.08, denominacion: 'Pesos' },
          { codigoEntidad: 11, descripcionEntidad: 'BANCO DE LA NACION ARGENTINA', plazoMinimoInvertirDias: 30, tasaEfectivaAnualMinima: 24.0, denominacion: 'Pesos' }
        ],
        []
      );
      assert.equal(fromBcra.source, 'bcra_transparencia_filtered');
      assert.equal(fromBcra.tradicionales.length, 1);
      assert.ok(fromBcra.tradicionales[0].tna < 24.0 && fromBcra.tradicionales[0].tna > 21.0, 'Debe convertir TEA 24% a TNA equivalente (~21.71%)');
    });

    it('1.4. normalizeBcraHipotecarios agrupa líneas UVA por banco, separa clientes vs no clientes y construye resumenMercado', () => {
      const sampleBcra = [
        {
          codigoEntidad: 15,
          descripcionEntidad: 'INDUSTRIAL AND COMMERCIAL BANK OF CHINA (ARGENTINA) S.A.U.',
          denominacion: 'UVA',
          destinoFondos: 'Vivienda propia, única y permanente',
          beneficiario: 'Clientes que acrediten sueldos en la entidad',
          tasaEfectivaAnualMaxima: 7.12,
          costoFinancieroEfectivoTotalMaximo: 9.82,
          relacionMontoTasacion: 80,
          plazoMaximoOtorgable: 240,
          montoMaximoOtorgable: 450000000,
          relacionCuotaIngreso: 25,
          ingresoMinimoMensual: 999999,
          antiguedadLaboralMinimaMeses: 12,
          edadMaximaSolicitada: 65,
          cargoMaximoCancelacionAnticipada: 4,
          fechaInformacion: '2026-09-24',
          nombreCorto: 'PH UVA DIRECT'
        },
        {
          codigoEntidad: 15,
          descripcionEntidad: 'INDUSTRIAL AND COMMERCIAL BANK OF CHINA (ARGENTINA) S.A.U.',
          denominacion: 'UVA',
          destinoFondos: 'Vivienda propia, única y permanente',
          beneficiario: 'Todos los beneficiarios',
          tasaEfectivaAnualMaxima: 10.36,
          costoFinancieroEfectivoTotalMaximo: 12.05,
          relacionMontoTasacion: 80,
          plazoMaximoOtorgable: 240,
          montoMaximoOtorgable: 450000000,
          relacionCuotaIngreso: 25,
          ingresoMinimoMensual: 999999,
          antiguedadLaboralMinimaMeses: 12,
          edadMaximaSolicitada: 65,
          cargoMaximoCancelacionAnticipada: 4,
          fechaInformacion: '2026-09-24',
          nombreCorto: 'PH UVA GRAL'
        },
        {
          codigoEntidad: 11,
          descripcionEntidad: 'BANCO DE LA NACION ARGENTINA',
          denominacion: 'Pesos',
          destinoFondos: 'Construcción',
          tasaEfectivaAnualMaxima: 45,
          plazoMaximoOtorgable: 120
        }
      ];

      const norm = schemaValidator.normalizeBcraHipotecarios(sampleBcra, []);
      assert.equal(norm.banks.length, 1, 'Debe ignorar líneas en Pesos y agrupar las 2 líneas UVA de ICBC en 1 banco');
      assert.equal(norm.banks[0].id, 'icbc');
      assert.equal(norm.banks[0].tnaClientes, schemaValidator.teaToTna(7.12));
      assert.equal(norm.banks[0].tnaNoClientes, schemaValidator.teaToTna(10.36));
      assert.equal(norm.banks[0].cftMaximo, 9.82);
      assert.equal(norm.banks[0].plazoMaxAnos, 20);
      assert.equal(norm.banks[0].ltvMax, 80);
      assert.equal(norm.banks[0].lineasDetalle.length, 2);
      assert.equal(norm.resumenMercado.totalEntidades, 1);
      assert.equal(norm.resumenMercado.totalLineasUva, 2);
      assert.equal(norm.fechaUltimaDDJJ, '2026-09-24');
    });
  });

  // =========================================================================
  // 2. Integración HTTP con mocks determinísticos y bypass ?nocache=true
  // =========================================================================
  describe('2. Endpoints consolidados en server.js (con mocks y resiliencia)', () => {
    const testServer = new TestServer();
    let origGet;

    before(async () => {
      origGet = httpClient.get;
      await testServer.start();
    });

    after(async () => {
      httpClient.get = origGet;
      cacheService.clear();
      clearInFlight();
      await testServer.stop();
    });

    beforeEach(() => {
      httpClient.get = origGet;
      cacheService.clear();
      clearInFlight();
    });

    afterEach(() => {
      httpClient.get = origGet;
      cacheService.clear();
      clearInFlight();
    });

    it('2.1. GET /api/mercado/cotizaciones-live consolida DolarApi, Data912 y CriptoYa y soporta ?nocache=true', async () => {
      let calls = 0;
      httpClient.get = async (url) => {
        const u = String(url);
        calls++;
        if (u.includes('dolarapi.com/v1/dolares')) {
          return {
            status: 200,
            data: [
              { casa: 'oficial', compra: 1595, venta: 1645, fechaActualizacion: '2026-12-07T14:00:00.000Z' },
              { casa: 'blue', compra: 1640, venta: 1660, fechaActualizacion: '2026-12-07T14:05:00.000Z' },
              { casa: 'bolsa', compra: 1641, venta: 1659 },
              { casa: 'contadoconliqui', compra: 1745, venta: 1750 },
              { casa: 'mayorista', compra: 1612, venta: 1621 },
              { casa: 'cripto', compra: 1735, venta: 1745 },
              { casa: 'tarjeta', compra: 2073, venta: 2138.5 }
            ]
          };
        }
        if (u.includes('dolarapi.com/v1/cotizaciones')) {
          return { status: 200, data: [{ moneda: 'EUR', venta: 1757.3 }, { moneda: 'BRL', venta: 284.27 }] };
        }
        if (u.includes('data912.com/live/mep')) {
          return { status: 200, data: [{ ticker: 'AL30', mark: 1650.5 }] };
        }
        if (u.includes('data912.com/live/ccl')) {
          return { status: 200, data: [{ ticker: 'GD30', CCL_mark: 1755.2 }] };
        }
        throw new Error('Optional upstream down');
      };

      const res1 = await testServer.get('/api/mercado/cotizaciones-live');
      assert.equal(res1.status, 200);
      assert.equal(res1.headers.get('x-cache'), 'MISS');
      assert.equal(res1.data.live.oficial, 1645);
      assert.equal(res1.data.live.blueVenta, 1660);
      assert.equal(res1.data.live.mep, 1650.5);
      assert.equal(res1.data.live.ccl, 1755.2);
      assert.equal(res1.data.live.euro, 1757.3);
      assert.equal(res1.data.live.real, 284.27);
      assert.equal(res1.data.sources.mep, 'Data912');
      assert.equal(res1.data.sources.oficial, 'DolarApi');

      // Segunda llamada debe responder desde caché (HIT)
      const callsAfterFirst = calls;
      const res2 = await testServer.get('/api/mercado/cotizaciones-live');
      assert.equal(res2.headers.get('x-cache'), 'HIT');
      assert.equal(calls, callsAfterFirst);

      // Llamada con ?nocache=true debe forzar BYPASS y volver a consultar upstream
      const res3 = await testServer.get('/api/mercado/cotizaciones-live?nocache=true');
      assert.equal(res3.headers.get('x-cache'), 'BYPASS');
      assert.ok(calls > callsAfterFirst, 'BYPASS debe refrescar desde upstream');
    });

    it('2.2. GET /api/finanzas/plazos-fijos/panel entrega 33 bancos o fallback filtrado y referencias BCRA', async () => {
      httpClient.get = async (url) => {
        const u = String(url);
        if (u.includes('tasas/plazoFijoPrecancelable')) {
          return { status: 200, data: [{ id: 'bna', entidad: 'Banco Nación', tna: 0.01, tnaPrecancelacion: 0.83 }] };
        }
        if (u.includes('tasas/plazoFijo')) {
          return { status: 200, data: [{ entidad: 'Banco Nación', tnaClientes: 0.21, tnaNoClientes: 0.19, enlace: 'https://www.bna.com.ar' }] };
        }
        if (u.includes('Monetarias/12')) return { status: 200, data: { results: [{ detalle: [{ fecha: '2026-12-03', valor: 21.67 }] }] } };
        if (u.includes('Monetarias/7')) return { status: 200, data: { results: [{ detalle: [{ fecha: '2026-12-03', valor: 23.56 }] }] } };
        if (u.includes('Monetarias/44')) return { status: 200, data: { results: [{ detalle: [{ fecha: '2026-12-03', valor: 24.75 }] }] } };
        throw new Error('Unexpected URL ' + u);
      };

      const res = await testServer.get('/api/finanzas/plazos-fijos/panel');
      assert.equal(res.status, 200);
      assert.equal(res.data.source, 'argentinadatos');
      assert.equal(res.data.tradicionales.length, 1);
      assert.equal(res.data.precancelablesUva.length, 1);
      assert.equal(res.data.referencias.depositos30d, 21.67);
      assert.equal(res.data.referencias.badlar, 23.56);
      assert.equal(res.data.referencias.tamar, 24.75);
    });

    it('2.3. GET /api/finanzas/plazos-fijos/historico consolida series diarias + cruce mensual vs. inflación', async () => {
      httpClient.get = async (url) => {
        const u = String(url);
        if (u.includes('depositos30Dias')) {
          return { status: 200, data: [{ fecha: '2026-10-15', valor: 0.2168 }, { fecha: '2026-12-02', valor: 0.203 }] };
        }
        if (u.includes('Monetarias/12')) return { status: 200, data: { results: [{ detalle: [{ fecha: '2026-12-03', valor: 21.67 }] }] } };
        if (u.includes('Monetarias/7')) return { status: 200, data: { results: [{ detalle: [{ fecha: '2026-12-03', valor: 23.56 }] }] } };
        if (u.includes('Monetarias/44')) return { status: 200, data: { results: [{ detalle: [{ fecha: '2026-12-03', valor: 24.75 }] }] } };
        if (u.includes('indices/inflacion')) return { status: 200, data: [{ fecha: '2026-10-31', valor: 2.2 }] };
        throw new Error('Unexpected URL ' + u);
      };

      const res = await testServer.get('/api/finanzas/plazos-fijos/historico');
      assert.equal(res.status, 200);
      assert.equal(res.data.diario.length, 3);
      assert.equal(res.data.mensualVsInflacion.length, 1);
      assert.equal(res.data.resumen.ultimoPf30d, 21.67);
      assert.equal(res.data.resumen.tasaRealMensual, -0.41);
    });
  });
});
