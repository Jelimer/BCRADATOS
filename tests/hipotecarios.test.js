const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { defaultTestServer } = require('./helpers/setup');

describe('Comparador de Préstamos Hipotecarios UVA (/api/transparencia/hipotecarios)', () => {
  before(async () => {
    await defaultTestServer.start();
  });

  after(async () => {
    await defaultTestServer.stop();
  });

  it('Debe responder HTTP 200 con la estructura oficial del comparador hipotecario', async () => {
    const res = await defaultTestServer.get('/api/transparencia/hipotecarios');
    assert.equal(res.status, 200, 'Debe responder status 200');
    assert.ok(res.data, 'Debe contener un cuerpo de respuesta');
    assert.equal(res.data.status, 200, 'El status interno debe ser 200');
    assert.ok(Array.isArray(res.data.results), 'results debe ser un arreglo');
    assert.ok(res.data.results.length >= 10, 'Debe incluir al menos 10 entidades bancarias activas');
    assert.ok(res.data.valorUvaReferencia > 1000, 'Debe incluir un valor de UVA de referencia realista');
    assert.ok(['bcra_transparencia_live', 'cache_fallback', 'curated_fallback'].includes(res.data.dataSource), 'Debe informar dataSource válido');
    assert.ok(res.data.resumenMercado && res.data.resumenMercado.totalEntidades >= 10, 'Debe incluir resumenMercado con métricas agregadas');
  });

  it('Cada entidad bancaria debe poseer todos los campos financieros y requisitos exigidos', async () => {
    const res = await defaultTestServer.get('/api/transparencia/hipotecarios');
    const bancos = res.data.results;

    bancos.forEach(banco => {
      assert.ok(typeof banco.id === 'string' && banco.id.length > 0, 'Debe tener id');
      assert.ok(typeof banco.entidad === 'string' && banco.entidad.length > 0, 'Debe tener nombre de entidad');
      assert.ok(typeof banco.linea === 'string' && banco.linea.length > 0, 'Debe tener nombre de línea');
      assert.ok(typeof banco.tnaClientes === 'number' && banco.tnaClientes > 0 && banco.tnaClientes < 25, 'TNA Clientes debe ser un número coherente');
      assert.ok(typeof banco.tnaNoClientes === 'number' && banco.tnaNoClientes >= banco.tnaClientes, 'TNA No Clientes debe ser mayor o igual a clientes');
      assert.ok(typeof banco.cftMaximo === 'number' && banco.cftMaximo > 0, 'Debe informar CFT máximo positivo');
      assert.ok(banco.plazoMaxAnos >= 10 && banco.plazoMaxAnos <= 30, 'Plazo máximo debe estar entre 10 y 30 años');
      assert.ok(banco.ltvMax >= 50 && banco.ltvMax <= 100, 'Financiación LTV debe estar entre 50% y 100%');
      assert.ok(banco.relacionCuotaIngreso >= 20 && banco.relacionCuotaIngreso <= 40, 'Relación cuota/ingreso debe estar entre 20% y 40%');
      assert.ok(typeof banco.antiguedadDependencia === 'string', 'Debe detallar antigüedad laboral en relación de dependencia');
      assert.ok(typeof banco.codeudores === 'string', 'Debe detallar requisitos de codeudores');
      assert.ok(typeof banco.edadLimite === 'string', 'Debe detallar edad límite');
      assert.ok(typeof banco.destinos === 'string', 'Debe detallar destinos del crédito');
      assert.ok(Array.isArray(banco.lineasDetalle), 'Debe exponer lineasDetalle como arreglo');
    });
  });

  it('Debe incluir bancos clave del sistema financiero argentino', async () => {
    const res = await defaultTestServer.get('/api/transparencia/hipotecarios');
    const bancos = res.data.results;
    const ids = bancos.map(b => b.id);

    assert.ok(ids.includes('bna'), 'Debe incluir Banco Nación');
    assert.ok(ids.includes('hipotecario'), 'Debe incluir Banco Hipotecario');
    assert.ok(ids.includes('ciudad'), 'Debe incluir Banco Ciudad');
    assert.ok(ids.includes('santander'), 'Debe incluir Banco Santander');
    assert.ok(ids.includes('galicia'), 'Debe incluir Banco Galicia');
    assert.ok(ids.includes('bbva'), 'Debe incluir Banco BBVA');
    assert.ok(ids.includes('macro'), 'Debe incluir Banco Macro');
    assert.ok(ids.includes('bancor'), 'Debe incluir Bancor');
  });
});
