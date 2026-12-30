/**
 * tests/api-audit-and-new-endpoints.test.js
 * Pruebas de aceptación black-box para Milestone M1:
 * - Normalizadores actualizados (normalizeRendimientosData, normalizeDolarData)
 * - Indicadores BYMA con preferencia /riesgo-pais/actual y fallback /ultimo
 * - Nuevo endpoint GET /api/finanzas/cauciones (+ fallback en frío)
 * - Nuevo endpoint GET /api/finanzas/riesgo-pais/historico (orden, dedup, limit)
 * - Extensiones USD en /api/finanzas/plazos-fijos/panel y /api/finanzas/rendimientos?moneda=USD
 * - Validación condicional ETag / 304 Not Modified en middleware/cacheMiddleware.js
 * - Registro verificable en docs/API_AUDIT.md
 */

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const express = require('express');
const compression = require('compression');

const { TestServer } = require('./helpers/setup');
const { cacheService } = require('../services/cacheService');
const httpClient = require('../services/httpClient');
const schemaValidator = require('../services/schemaValidator');
const { cacheMiddleware, clearInFlight } = require('../middleware/cacheMiddleware');

function requestRaw(baseUrl, reqPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(reqPath, baseUrl);
    const req = http.request(url, {
      method: 'GET',
      headers: {
        'Accept': '*/*',
        ...headers
      }
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const rawBuffer = Buffer.concat(chunks);
        resolve({
          statusCode: res.statusCode,
          headers: res.headers,
          rawBuffer
        });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

describe('Milestone M1: Auditoría de APIs, Nuevos Endpoints y Revalidación ETag/304', () => {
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

  // ==========================================================================
  // 1. normalizeRendimientosData
  // ==========================================================================
  describe('1. schemaValidator.normalizeRendimientosData', () => {
    it('1.1. Aplana estructura anidada de ArgentinaDatos, preserva campos y ordena por APY descendente', () => {
      const payload = [
        {
          entidad: 'fiwind',
          retiroUsdBancario: true,
          rendimientos: [
            { moneda: 'ARS', apy: 32.5, fecha: '2026-12-30', bonusValue: 2.0, bonusThreshold: 500000 },
            { moneda: 'USD', apy: 4.5, fecha: '2026-12-30' }
          ]
        },
        {
          entidad: 'mercadopago',
          retiroUsdBancario: false,
          rendimientos: [
            { moneda: 'ARS', apy: 36.0, fecha: '2026-12-30' },
            { moneda: 'USDT', apy: 6.0, fecha: '2026-12-30' }
          ]
        },
        {
          entidad: 'sin_datos',
          retiroUsdBancario: false,
          rendimientos: []
        }
      ];

      const all = schemaValidator.normalizeRendimientosData(payload);
      assert.equal(all.length, 4, 'Debe aplanar los 4 rendimientos válidos e ignorar rendimientos: []');
      assert.equal(all[0].entidad, 'mercadopago');
      assert.equal(all[0].moneda, 'ARS');
      assert.equal(all[0].apy, 36);
      assert.equal(all[0].rendimientoMensual, 3);
      assert.equal(all[0].retiroUsdBancario, false);

      const arsOnly = schemaValidator.normalizeRendimientosData(payload, 'ars');
      assert.equal(arsOnly.length, 2, 'Debe filtrar por moneda ARS sin distinguir mayúsculas');
      assert.deepEqual(arsOnly.map(r => r.entidad), ['mercadopago', 'fiwind']);
      assert.equal(arsOnly[1].retiroUsdBancario, true);
      assert.equal(arsOnly[1].topeBonificado, 500000);
      assert.equal(arsOnly[1].bonoApy, 2);

      const usdOnly = schemaValidator.normalizeRendimientosData(payload, 'USD');
      assert.equal(usdOnly.length, 1);
      assert.equal(usdOnly[0].entidad, 'fiwind');
      assert.equal(usdOnly[0].apy, 4.5);
    });

    it('1.2. Maneja rendimientos: [] sin emitir filas ficticias con apy: 0', () => {
      const res = schemaValidator.normalizeRendimientosData([
        { entidad: 'billetera_vacia', retiroUsdBancario: true, rendimientos: [] },
        { entidad: 'otra_vacia', rendimientos: [] }
      ]);
      assert.deepEqual(res, []);
    });

    it('1.3. Mantiene retrocompatibilidad con el formato plano heredado', () => {
      const legacy = [
        { entidad: 'naranjax', moneda: 'ARS', apy: 42.0, bonusThreshold: 600000, bonusValue: 3.0, fecha: '2026-09-03' },
        { entidad: 'lemoncash', moneda: 'ARS', apy: 38.4, fecha: '2026-09-03' },
        { entidad: 'belo', moneda: 'USDT', apy: 0.08, fecha: '2026-09-03' }
      ];

      const ars = schemaValidator.normalizeRendimientosData(legacy, 'ARS');
      assert.equal(ars.length, 2);
      assert.equal(ars[0].entidad, 'naranjax');
      assert.equal(ars[0].apy, 42);
      assert.equal(ars[0].topeBonificado, 600000);
      assert.equal(ars[0].bonoApy, 3);
      assert.equal(ars[1].entidad, 'lemoncash');

      const usdt = schemaValidator.normalizeRendimientosData(legacy, 'USDT');
      assert.equal(usdt.length, 1);
      assert.equal(usdt[0].apy, 8);
    });
  });

  // ==========================================================================
  // 2. normalizeDolarData
  // ==========================================================================
  describe('2. schemaValidator.normalizeDolarData', () => {
    it('2.1. Lee estructura anidada actual de CriptoYa (cripto.usdt/usdc/ccb, mep/ccl.al30/gd30)', () => {
      const nested = {
        oficial: { price: 1050, ask: 1060, bid: 1040, variation: 0.1, timestamp: 1735560000 },
        blue: { price: 1250, ask: 1260, bid: 1240, variation: -0.2, timestamp: 1735560000 },
        mep: {
          al30: {
            '24hs': { price: 1180, variation: 0.4, timestamp: 1735560000 },
            ci: { price: 1175, variation: 0.3, timestamp: 1735560000 }
          },
          gd30: { '24hs': { price: 1190, variation: 0.5, timestamp: 1735560000 } }
        },
        ccl: {
          al30: {
            '24hs': { price: 1200, variation: 0.6, timestamp: 1735560000 },
            ci: { price: 1195, variation: 0.5, timestamp: 1735560000 }
          }
        },
        cripto: {
          ccb: { ask: 1245, bid: 1235, variation: 0.1, timestamp: 1735560000 },
          usdt: { ask: 1220, bid: 1210, variation: 0.2, timestamp: 1735560000 },
          usdc: { ask: 1225, bid: 1215, variation: 0.2, timestamp: 1735560000 }
        },
        tarjeta: { price: 1680, ask: 1680, bid: 1680, variation: 0, timestamp: 1735560000 },
        mayorista: { price: 1030, ask: 1032, bid: 1028, variation: 0.05, timestamp: 1735560000 }
      };

      const norm = schemaValidator.normalizeDolarData(nested);
      assert.equal(norm.mep.precio, 1180);
      assert.equal(norm.ccl.precio, 1200);
      assert.equal(norm.cripto.venta, 1220);
      assert.equal(norm.cripto.compra, 1210);
      assert.ok(norm.cripto.precio > 0);
      assert.ok(norm.brechas.mepVsOficial > 0, 'mepVsOficial no debe quedar en -100');
      assert.ok(norm.brechas.cclVsOficial > 0, 'cclVsOficial no debe quedar en -100');
      assert.ok(norm.brechas.criptoVsOficial > 0, 'criptoVsOficial no debe quedar en -100');
    });

    it('2.2. Hace fallback determinístico al siguiente nodo positivo cuando el candidato prioritario es 0 o null', () => {
      const partialZero = {
        oficial: { price: 1000, ask: 1000, bid: 1000 },
        blue: { price: 1200 },
        mep: {
          al30: { '24hs': { price: 0 }, ci: null },
          gd30: { '24hs': { price: 0 }, ci: { price: 1150, timestamp: 1735560100 } }
        },
        ccl: {
          al30: { '24hs': null, ci: { price: 1170, timestamp: 1735560100 } }
        },
        cripto: {
          usdt: { ask: 0, bid: 0 },
          usdc: null,
          ccb: { ask: 1210, bid: 1190, timestamp: 1735560100 }
        }
      };

      const norm = schemaValidator.normalizeDolarData(partialZero);
      assert.equal(norm.mep.precio, 1150);
      assert.equal(norm.ccl.precio, 1170);
      assert.equal(norm.cripto.venta, 1210);
      assert.equal(norm.cripto.compra, 1190);
    });

    it('2.3. Mantiene retrocompatibilidad con payload plano heredado y devuelve ceros seguros si todo es nulo', () => {
      const flat = {
        oficial: { price: 1050, ask: 1060, bid: 1040, variation: 0.1, timestamp: 1725400000 },
        blue: { price: 1350, ask: 1360, bid: 1340, variation: -0.5, timestamp: 1725400000 },
        mep: { price: 1280, ask: 1285, bid: 1275, variation: 0.2, timestamp: 1725400000 },
        ccl: { price: 1290, ask: 1295, bid: 1285, variation: 0.3, timestamp: 1725400000 },
        cripto: { price: 1310, ask: 1315, bid: 1305, variation: 0.0, timestamp: 1725400000 }
      };

      const normFlat = schemaValidator.normalizeDolarData(flat);
      assert.equal(normFlat.mep.precio, 1280);
      assert.equal(normFlat.ccl.precio, 1290);
      assert.equal(normFlat.cripto.precio, 1310);

      const empty = schemaValidator.normalizeDolarData({});
      assert.equal(empty.mep.precio, 0);
      assert.equal(empty.ccl.precio, 0);
      assert.equal(empty.cripto.precio, 0);
    });
  });

  // ==========================================================================
  // 3. GET /api/byma/indicadores (/actual -> /ultimo)
  // ==========================================================================
  describe('3. GET /api/byma/indicadores (riesgo-pais/actual con fallback /ultimo)', () => {
    it('3.1. Prefiere /finanzas/indices/riesgo-pais/actual e incluye variacionPorcentual y fechaActualizacion', async () => {
      const calledUrls = [];
      httpClient.get = async (url) => {
        calledUrls.push(String(url));
        if (String(url).includes('/finanzas/indices/riesgo-pais/actual')) {
          return {
            status: 200,
            data: {
              valor: 801,
              fecha: '2026-12-30',
              variacionPorcentual: -0.25,
              fechaActualizacion: '2026-12-30T14:30:00Z'
            }
          };
        }
        throw new Error(`Unexpected URL: ${url}`);
      };

      const res = await testServer.get('/api/byma/indicadores');
      assert.equal(res.status, 200);
      assert.ok(calledUrls.some(u => u.includes('/riesgo-pais/actual')), 'Debe consultar /riesgo-pais/actual primero');
      assert.equal(res.data.riesgoPais.valor, 801);
      assert.equal(res.data.riesgoPais.fecha, '2026-12-30');
      assert.equal(res.data.riesgoPais.variacionPorcentual, -0.25);
      assert.equal(res.data.riesgoPais.fechaActualizacion, '2026-12-30T14:30:00Z');
      assert.equal(typeof res.data.mepAl30, 'number');
      assert.equal(typeof res.data.mepGd30, 'number');
      assert.equal(typeof res.data.spreadCanje, 'number');
    });

    it('3.2. Hace fallback a /finanzas/indices/riesgo-pais/ultimo si /actual falla', async () => {
      const calledUrls = [];
      httpClient.get = async (url) => {
        calledUrls.push(String(url));
        if (String(url).includes('/finanzas/indices/riesgo-pais/actual')) {
          const err = new Error('Actual upstream unavailable');
          err.response = { status: 503 };
          throw err;
        }
        if (String(url).includes('/finanzas/indices/riesgo-pais/ultimo')) {
          return {
            status: 200,
            data: {
              valor: 803,
              fecha: '2026-12-29'
            }
          };
        }
        throw new Error(`Unexpected URL: ${url}`);
      };

      const res = await testServer.get('/api/byma/indicadores');
      assert.equal(res.status, 200);
      assert.ok(calledUrls.some(u => u.includes('/riesgo-pais/actual')));
      assert.ok(calledUrls.some(u => u.includes('/riesgo-pais/ultimo')));
      assert.equal(res.data.riesgoPais.valor, 803);
      assert.equal(res.data.riesgoPais.fecha, '2026-12-29');
    });
  });

  // ==========================================================================
  // 4. GET /api/finanzas/cauciones
  // ==========================================================================
  describe('4. GET /api/finanzas/cauciones', () => {
    it('4.1. Normaliza curvas ARS y USD y calcula volumenTotalArs como suma real de montoContado', async () => {
      httpClient.get = async (url) => {
        if (String(url).includes('/finanzas/cauciones/ars')) {
          return {
            status: 200,
            data: [
              { plazo: 7, tasaActual: 28.5, tasaMinDia: 27.5, tasaMaxDia: 29.0, montoContado: 200000000, fechaOperacion: '2026-12-30', fechaVencimiento: '2027-01-06' },
              { plazo: 1, tasaActual: 26.0, tasaMinDia: 25.4, tasaMaxDia: 26.2, montoContado: 4300000000, fechaOperacion: '2026-12-30', fechaVencimiento: '2026-12-31' },
              { plazo: 30, tasaActual: 29.5, tasaMinDia: 29.0, tasaMaxDia: 30.0, montoContado: 50000000, fechaOperacion: '2026-12-30', fechaVencimiento: '2027-01-29' }
            ]
          };
        }
        if (String(url).includes('/finanzas/cauciones/usd')) {
          return {
            status: 200,
            data: [
              { plazo: 5, tasaActual: 0.95, tasaMinDia: 0.9, tasaMaxDia: 1.25, montoContado: 124182, fechaOperacion: '2026-12-30', fechaVencimiento: '2027-01-04' },
              { plazo: 14, tasaActual: 2.1, tasaMinDia: 1.8, tasaMaxDia: 2.2, montoContado: 85000, fechaOperacion: '2026-12-30', fechaVencimiento: '2027-01-13' }
            ]
          };
        }
        return originalGet.call(httpClient, url);
      };

      const res = await testServer.get('/api/finanzas/cauciones');
      assert.equal(res.status, 200);
      assert.equal(res.data.status, 200);
      assert.equal(res.data.isFallback, false);
      assert.equal(res.data.ars.length, 3);
      assert.equal(res.data.usd.length, 2);

      // Ordenados ascendentemente por plazo
      assert.deepEqual(res.data.ars.map(x => x.plazo), [1, 7, 30]);
      assert.deepEqual(res.data.usd.map(x => x.plazo), [5, 14]);

      const { resumen } = res.data;
      assert.equal(resumen.plazosArs, 3);
      assert.equal(resumen.plazosUsd, 2);
      assert.equal(resumen.tasaCortaArs, 26.0);
      assert.equal(resumen.mejorTasaArs, 29.5);
      assert.equal(resumen.volumenTotalArs, 4550000000, 'volumenTotalArs debe ser la suma real de montoContado');
      assert.equal(resumen.tasaCortaUsd, 0.95);
      assert.equal(resumen.mejorTasaUsd, 2.1);
      assert.equal(resumen.fechaOperacion, '2026-12-30');
    });

    it('4.2. Devuelve HTTP 200 controlado (isFallback: true) si ambos upstreams fallan en frío', async () => {
      httpClient.get = async (url) => {
        if (String(url).includes('/finanzas/cauciones/')) {
          const err = new Error('ArgentinaDatos down');
          err.response = { status: 503 };
          throw err;
        }
        return originalGet.call(httpClient, url);
      };

      const res = await testServer.get('/api/finanzas/cauciones');
      assert.equal(res.status, 200);
      assert.equal(res.data.status, 200);
      assert.equal(res.data.isFallback, true);
      assert.deepEqual(res.data.ars, []);
      assert.deepEqual(res.data.usd, []);
      assert.equal(res.data.resumen.plazosArs, 0);
      assert.equal(res.data.resumen.plazosUsd, 0);
      assert.equal(res.data.resumen.volumenTotalArs, 0);
    });
  });

  // ==========================================================================
  // 5. GET /api/finanzas/riesgo-pais/historico
  // ==========================================================================
  describe('5. GET /api/finanzas/riesgo-pais/historico', () => {
    function buildSyntheticSeries(count = 400) {
      const start = Date.UTC(2025, 0, 1);
      const out = [];
      for (let i = 0; i < count; i++) {
        const d = new Date(start + i * 86400000).toISOString().slice(0, 10);
        out.push({ fecha: d, valor: 700 + i });
      }
      return out;
    }

    it('5.1. Ordena cronológicamente ascendente, deduplica por fecha y aplica tope por defecto 365', async () => {
      const base400 = buildSyntheticSeries(400);
      // Desordenar e introducir duplicado en la última fecha + dato inválido
      const lastDate = base400[base400.length - 1].fecha;
      const scrambled = [
        ...base400.slice(200),
        { fecha: '2025-01-01', valor: 9999 }, // duplicado de fecha inicial
        { fecha: lastDate, valor: 812 },      // actualización de última fecha
        { fecha: 'bad-date', valor: 500 },
        { fecha: '2026-01-01', valor: null },
        ...base400.slice(0, 200)
      ];

      httpClient.get = async (url) => {
        if (String(url).includes('/finanzas/indices/riesgo-pais')) {
          return { status: 200, data: scrambled };
        }
        return originalGet.call(httpClient, url);
      };

      const res = await testServer.get('/api/finanzas/riesgo-pais/historico');
      assert.equal(res.status, 200);
      assert.equal(res.data.isFallback, false);
      assert.equal(res.data.count, 365, 'El tope por defecto debe ser 365');
      assert.equal(res.data.results.length, 365);

      // Verificar orden estrictamente ascendente y sin duplicados
      const fechas = res.data.results.map(r => r.fecha);
      for (let i = 1; i < fechas.length; i++) {
        assert.ok(fechas[i] > fechas[i - 1], `Fechas deben ser estrictamente crecientes (${fechas[i - 1]} < ${fechas[i]})`);
      }
      assert.equal(res.data.latest.fecha, lastDate);
      assert.equal(res.data.latest.valor, 812, 'Deduplicación debe conservar el último valor válido del día');
    });

    it('5.2. Soporta ?limit=all, ?limit=10 y maneja ?limit inválido de forma segura', async () => {
      const base400 = buildSyntheticSeries(400);
      httpClient.get = async (url) => {
        if (String(url).includes('/finanzas/indices/riesgo-pais')) {
          return { status: 200, data: base400 };
        }
        return originalGet.call(httpClient, url);
      };

      const resAll = await testServer.get('/api/finanzas/riesgo-pais/historico?limit=all');
      assert.equal(resAll.status, 200);
      assert.equal(resAll.data.count, 400);
      assert.equal(resAll.data.results.length, 400);

      const res10 = await testServer.get('/api/finanzas/riesgo-pais/historico?limit=10');
      assert.equal(res10.status, 200);
      assert.equal(res10.data.count, 10);
      assert.equal(res10.data.results.length, 10);
      assert.equal(res10.data.results[9].fecha, base400[399].fecha);

      for (const badLimit of ['abc', '-5', '0', '999999']) {
        const resBad = await testServer.get(`/api/finanzas/riesgo-pais/historico?limit=${badLimit}`);
        assert.ok([200, 400].includes(resBad.status), `limit=${badLimit} debe retornar 200 normalizado o 400 controlado`);
        if (resBad.status === 200) {
          assert.equal(resBad.data.count, 365, `limit=${badLimit} normalizado debe aplicar default 365`);
        } else {
          assert.equal(resBad.data.error, true);
        }
      }
    });

    it('5.3. Devuelve HTTP 200 controlado en frío si falla upstream sin snapshot', async () => {
      httpClient.get = async (url) => {
        if (String(url).includes('/finanzas/indices/riesgo-pais')) {
          throw new Error('Upstream error');
        }
        return originalGet.call(httpClient, url);
      };

      const res = await testServer.get('/api/finanzas/riesgo-pais/historico');
      assert.equal(res.status, 200);
      assert.equal(res.data.isFallback, true);
      assert.equal(res.data.count, 0);
      assert.deepEqual(res.data.results, []);
      assert.equal(res.data.latest, null);
    });
  });

  // ==========================================================================
  // 6. Extensiones USD en plazos-fijos/panel y rendimientos?moneda=USD
  // ==========================================================================
  describe('6. Tasas USD aditivas en /api/finanzas/plazos-fijos/panel y /api/finanzas/rendimientos?moneda=USD', () => {
    it('6.1. /api/finanzas/plazos-fijos/panel incluye plazosFijosUsd y cuentasRemuneradasUsd sin romper campos existentes', async () => {
      httpClient.get = async (url) => {
        const u = String(url);
        if (u.includes('/finanzas/tasas/plazoFijoUsd')) {
          return {
            status: 200,
            data: [
              { entidad: 'BANCO NACION', logo: 'https://example.com/bna.png', tasa: 2.5, plazoMinimo: 30 },
              { entidad: 'BANCO GALICIA', tasa: 0.015 }
            ]
          };
        }
        if (u.includes('/finanzas/cuentas-remuneradas-usd')) {
          return {
            status: 200,
            data: [
              { entidad: 'BANCO SUPERVIELLE', tasa: 2.0, tope: 10000 }
            ]
          };
        }
        if (u.includes('/finanzas/tasas/plazoFijoPrecancelable')) {
          return { status: 200, data: [] };
        }
        if (u.includes('/finanzas/tasas/plazoFijo')) {
          return {
            status: 200,
            data: [{ entidad: 'BANCO DE LA NACION ARGENTINA', tnaClientes: 0.30, tnaNoClientes: 0.30 }]
          };
        }
        if (u.includes('/Monetarias/')) {
          return { status: 200, data: { results: [{ detalle: [{ valor: 30.0, fecha: '2026-12-30' }] }] } };
        }
        return originalGet.call(httpClient, url);
      };

      const res = await testServer.get('/api/finanzas/plazos-fijos/panel');
      assert.equal(res.status, 200);
      assert.ok(Array.isArray(res.data.tradicionales) && res.data.tradicionales.length > 0);
      assert.ok(Array.isArray(res.data.results));
      assert.ok(res.data.referencias);
      assert.ok(Array.isArray(res.data.plazosFijosUsd), 'Debe incluir arreglo plazosFijosUsd');
      assert.ok(Array.isArray(res.data.cuentasRemuneradasUsd), 'Debe incluir arreglo cuentasRemuneradasUsd');
      assert.equal(res.data.plazosFijosUsd.length, 2);
      assert.equal(res.data.cuentasRemuneradasUsd.length, 1);
      assert.ok(res.data.plazosFijosUsd.some(x => x.tasa === 2.5 || x.tna === 2.5));
      assert.ok(res.data.cuentasRemuneradasUsd.some(x => x.tasa === 2 || x.apy === 2));
    });

    it('6.2. /api/finanzas/rendimientos?moneda=USD fusiona cuentas-remuneradas-usd sin pisar entradas de /rendimientos', async () => {
      httpClient.get = async (url) => {
        const u = String(url);
        if (u.includes('/finanzas/rendimientos')) {
          return {
            status: 200,
            data: [
              {
                entidad: 'fiwind',
                retiroUsdBancario: true,
                rendimientos: [
                  { moneda: 'ARS', apy: 33.0, fecha: '2026-12-30' },
                  { moneda: 'USD', apy: 4.2, fecha: '2026-12-30', bonusThreshold: 5000 }
                ]
              },
              {
                entidad: 'supervielle',
                rendimientos: [
                  { moneda: 'USD', apy: 2.8, fecha: '2026-12-30', bonusThreshold: 25000 }
                ]
              }
            ]
          };
        }
        if (u.includes('/finanzas/cuentas-remuneradas-usd')) {
          return {
            status: 200,
            data: [
              { entidad: 'supervielle', tasa: 2.0, tope: 10000 },
              { entidad: 'galicia', tasa: 0.02, tope: 15000 }
            ]
          };
        }
        return originalGet.call(httpClient, url);
      };

      const res = await testServer.get('/api/finanzas/rendimientos?moneda=USD');
      assert.equal(res.status, 200);
      assert.equal(res.data.moneda, 'USD');
      assert.ok(Array.isArray(res.data.results));
      assert.equal(res.data.results.length, 3, 'Debe fusionar fiwind, supervielle (sin duplicar) y galicia');

      const sup = res.data.results.find(r => r.entidad === 'supervielle');
      assert.equal(sup.apy, 2.8, 'No debe pisar el detalle de /rendimientos');
      assert.equal(sup.topeBonificado, 25000);

      const gal = res.data.results.find(r => r.entidad === 'galicia');
      assert.ok(gal, 'Debe incluir banco remunerado USD proveniente de cuentas-remuneradas-usd');
      assert.equal(gal.moneda, 'USD');
      assert.equal(gal.apy, 2);
      assert.equal(gal.topeBonificado, 15000);
      assert.equal(gal.rendimientoMensual, Number((2 / 12).toFixed(2)));
    });
  });

  // ==========================================================================
  // 7. ETag y 304 Not Modified en middleware/cacheMiddleware.js
  // ==========================================================================
  describe('7. middleware/cacheMiddleware.js: ETag y 304 Not Modified', () => {
    let miniAppServer;
    let miniBaseUrl;
    let smallCalls = 0;
    let largeCalls = 0;

    before(async () => {
      const miniApp = express();
      miniApp.use(compression({ threshold: 1024 }));
      miniApp.get('/small', cacheMiddleware(60), (req, res) => {
        smallCalls++;
        res.json({ ok: true, count: smallCalls, msg: 'pequeno' });
      });
      miniApp.get('/large', cacheMiddleware(60), (req, res) => {
        largeCalls++;
        res.json({ ok: true, count: largeCalls, padding: 'x'.repeat(2500) });
      });

      await new Promise((resolve) => {
        miniAppServer = miniApp.listen(0, '127.0.0.1', () => {
          const addr = miniAppServer.address();
          miniBaseUrl = `http://127.0.0.1:${addr.port}`;
          resolve();
        });
      });
    });

    after(async () => {
      if (miniAppServer) {
        await new Promise((resolve) => miniAppServer.close(resolve));
      }
    });

    it('7.1. Emite ETag y Cache-Control: no-cache tanto en respuestas <1024B (sin gzip) como >=1024B (gzip)', async () => {
      smallCalls = 0;
      largeCalls = 0;

      // < 1024 B
      const s1 = await requestRaw(miniBaseUrl, '/small', { 'Accept-Encoding': 'gzip' });
      assert.equal(s1.statusCode, 200);
      assert.equal(s1.headers['content-encoding'], undefined, '<1024B no debe comprimirse');
      assert.ok(s1.headers['etag'], '<1024B debe emitir ETag');
      assert.equal(s1.headers['cache-control'], 'no-cache');

      const s2 = await requestRaw(miniBaseUrl, '/small', { 'Accept-Encoding': 'gzip' });
      assert.equal(s2.statusCode, 200);
      assert.equal(s2.headers['x-cache'], 'HIT');
      assert.equal(s2.headers['etag'], s1.headers['etag'], 'ETag debe mantenerse estable entre MISS y HIT');

      // >= 1024 B
      const l1 = await requestRaw(miniBaseUrl, '/large', { 'Accept-Encoding': 'gzip' });
      assert.equal(l1.statusCode, 200);
      assert.equal(l1.headers['content-encoding'], 'gzip', '>=1024B debe comprimirse con gzip');
      assert.ok(l1.headers['etag'], '>=1024B debe emitir ETag');
      assert.equal(l1.headers['cache-control'], 'no-cache');

      const l2 = await requestRaw(miniBaseUrl, '/large', { 'Accept-Encoding': 'gzip' });
      assert.equal(l2.statusCode, 200);
      assert.equal(l2.headers['x-cache'], 'HIT');
      assert.equal(l2.headers['etag'], l1.headers['etag']);
      const gunzipped = JSON.parse(zlib.gunzipSync(l2.rawBuffer).toString('utf8'));
      assert.equal(gunzipped.cached, true);
    });

    it('7.2. Responde 304 Not Modified sin cuerpo ni cabeceras Content-Encoding/Content-Length para If-None-Match (exacto, fuerte/débil, lista y *)', async () => {
      const firstSmall = await requestRaw(miniBaseUrl, '/small', { 'Accept-Encoding': 'gzip' });
      const smallEtag = firstSmall.headers['etag'];
      assert.ok(smallEtag);

      const firstLarge = await requestRaw(miniBaseUrl, '/large', { 'Accept-Encoding': 'gzip' });
      const largeEtag = firstLarge.headers['etag'];
      assert.ok(largeEtag);

      const strongVersion = smallEtag.replace(/^W\//i, '');
      const weakVersion = smallEtag.startsWith('W/') ? smallEtag : `W/${smallEtag}`;

      for (const inm of [
        smallEtag,
        strongVersion,
        weakVersion,
        `"otro-tag", ${smallEtag}, "mas"`,
        '*'
      ]) {
        const res304 = await requestRaw(miniBaseUrl, '/small', {
          'Accept-Encoding': 'gzip',
          'If-None-Match': inm
        });
        assert.equal(res304.statusCode, 304, `Debe responder 304 para If-None-Match=${inm}`);
        assert.equal(res304.rawBuffer.length, 0, '304 no debe enviar cuerpo');
        assert.equal(res304.headers['content-encoding'], undefined, '304 no debe incluir Content-Encoding');
        assert.equal(res304.headers['content-length'], undefined, '304 no debe incluir Content-Length de entidad');
        assert.equal(res304.headers['etag'], smallEtag);
      }

      // También sobre payload >= 1024 B comprimido
      const large304 = await requestRaw(miniBaseUrl, '/large', {
        'Accept-Encoding': 'gzip',
        'If-None-Match': largeEtag
      });
      assert.equal(large304.statusCode, 304);
      assert.equal(large304.rawBuffer.length, 0);
      assert.equal(large304.headers['content-encoding'], undefined);
      assert.equal(large304.headers['content-length'], undefined);

      // ETag distinto -> 200 completo
      const missInm = await requestRaw(miniBaseUrl, '/large', {
        'Accept-Encoding': 'gzip',
        'If-None-Match': '"non-matching-etag"'
      });
      assert.equal(missInm.statusCode, 200);
      assert.ok(missInm.rawBuffer.length > 0);
    });

    it('7.3. Nunca responde 304 cuando se solicita ?nocache=true o Cache-Control: no-cache', async () => {
      const first = await requestRaw(miniBaseUrl, '/small', { 'Accept-Encoding': 'gzip' });
      const etag = first.headers['etag'];
      assert.ok(etag);

      const bypassQuery = await requestRaw(miniBaseUrl, '/small?nocache=true', {
        'Accept-Encoding': 'gzip',
        'If-None-Match': etag
      });
      assert.equal(bypassQuery.statusCode, 200, '?nocache=true no debe devolver 304');
      assert.ok(bypassQuery.rawBuffer.length > 0);

      const bypassHeader = await requestRaw(miniBaseUrl, '/small', {
        'Accept-Encoding': 'gzip',
        'If-None-Match': etag,
        'Cache-Control': 'no-cache'
      });
      assert.equal(bypassHeader.statusCode, 200, 'Cache-Control: no-cache no debe devolver 304');
      assert.ok(bypassHeader.rawBuffer.length > 0);
    });
  });

  // ==========================================================================
  // 8. docs/API_AUDIT.md
  // ==========================================================================
  describe('8. Documentación verificable en docs/API_AUDIT.md', () => {
    it('8.1. docs/API_AUDIT.md existe y documenta los endpoints auditados y sus decisiones', () => {
      const auditPath = path.resolve(__dirname, '../docs/API_AUDIT.md');
      assert.equal(fs.existsSync(auditPath), true, 'Debe existir docs/API_AUDIT.md');
      const content = fs.readFileSync(auditPath, 'utf8');
      assert.ok(content.length > 500, 'docs/API_AUDIT.md debe contener la auditoría completa');

      const expectedTerms = [
        'api.bcra.gob.ar/estadisticas/v4.0',
        'v3.0',
        'criptoya.com/api/dolar',
        'finanzas/rendimientos',
        'riesgo-pais/actual',
        'riesgo-pais',
        'cauciones',
        'plazoFijoUsd',
        'cuentas-remuneradas-usd',
        'Mantener',
        'Actualizar',
        'Integrar',
        'Descartar'
      ];

      for (const term of expectedTerms) {
        assert.ok(
          content.toLowerCase().includes(term.toLowerCase()),
          `docs/API_AUDIT.md debe documentar "${term}"`
        );
      }
    });
  });
});
