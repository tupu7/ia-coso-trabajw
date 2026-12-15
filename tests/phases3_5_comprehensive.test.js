// tests/phases3_5_comprehensive.test.js
'use strict';
const { startMock, suite, assert, tmpFile } = require('./lib');
const { createStore } = require('../src/store');
const { listSpecialists, getSpecialist, registerOrUpdateSpecialist } = require('../src/agent_registry');
const { decomposeWorkstreams, validateGraph, executeWorkstreamGraph } = require('../src/workstreams');
const { runDiagnostics } = require('../src/diagnostics');
const { loadConfig } = require('../src/config_loader');
const { startGateway } = require('../frontend/server');

module.exports = async function run() {
  const S = suite('phases-3-5-comprehensive');
  const config = loadConfig();

  await S.test('P3-CRUD', 'Registro, validación y persistencia de especialistas', 'fase 3', async () => {
    const id = 'test_spec_' + Date.now();
    const created = registerOrUpdateSpecialist(id, {
      name: 'Test Specialist',
      purpose: 'Testing agent registry mutation',
      primary: 'google',
      fallback: ['groq']
    }, config);
    assert(created.id === id, 'Especialista creado con ID correcto');
    const fetched = getSpecialist(id);
    assert(fetched && fetched.name === 'Test Specialist', 'Especialista recuperado correctamente');
  });

  await S.test('P4-DECOMP', 'Descomposición dependiente de la petición y validación de grafos', 'fase 4', async () => {
    const wsDrone = decomposeWorkstreams('Build a quadcopter drone with flight controller');
    assert(wsDrone.length >= 4, 'Descompone drones en varios workstreams');
    assert(validateGraph(wsDrone) === true, 'Grafo de workstreams válido sin ciclos');

    const badWs = [
      { id: 'a', objective: 'A', specialist_id: 'electronics_pcb_designer', dependencies: ['b'] },
      { id: 'b', objective: 'B', specialist_id: 'electronics_pcb_designer', dependencies: ['a'] }
    ];
    let cyclicError = false;
    try {
      validateGraph(badWs);
    } catch (e) {
      if (e.message.includes('cyclic')) cyclicError = true;
    }
    assert(cyclicError, 'Debe detectar dependencias cíclicas');

    const res = await executeWorkstreamGraph(wsDrone, config, null, 'exec-1');
    assert(res.every(w => w.status === 'completed'), 'Todos los workstreams deben completarse con éxito');
  });

  await S.test('P5-DIAG', 'Diagnósticos del sistema reales y robustos', 'fase 5', async () => {
    const store = createStore({ dataFilePath: tmpFile() });
    const diag = await runDiagnostics(config, store);
    assert(diag.local_configuration_checks.config_valid === true, 'Configuración válida');
    assert(diag.local_configuration_checks.schemas_valid === true, 'Esquemas válidos');
    assert(diag.internal_application_health.store_connectivity === 'connected', 'Store conectado');
    assert(diag.recorded_provider_health.google, 'Incluye salud de Google');
  });

  await S.test('GATEWAY-ENDPOINTS', 'Prueba de integración HTTP de endpoints en gateway aislado', 'fase 3-5', async () => {
    const store = createStore({ dataFilePath: tmpFile() });
    const gw = await startGateway({ mode: 'standalone', port: 0, internalPort: 0, store });
    try {
      const pubPort = gw.publicPort;
      // Test GET /internal/agents via internal or direct handler if exposed or mock request
      // Let's test using http.get against pubPort or internalPort
      const http = require('node:http');
      
      const agentsRes = await new Promise((resolve) => {
        http.get(`http://127.0.0.1:${gw.internalPort}/internal/agents`, (res) => {
          let data = '';
          res.on('data', chunk => data += chunk);
          res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(data) }));
        });
      });
      assert(agentsRes.status === 200, 'GET /internal/agents responde 200');
      assert(agentsRes.body.specialists.length > 0, 'Devuelve lista de especialistas');

      const diagRes = await new Promise((resolve) => {
        http.get(`http://127.0.0.1:${gw.internalPort}/api/health/details`, (res) => {
          let data = '';
          res.on('data', chunk => data += chunk);
          res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(data) }));
        });
      });
      assert(diagRes.status === 200, 'GET /internal/diagnostics responde 200');
      assert(diagRes.body.local_configuration_checks && diagRes.body.local_configuration_checks.config_valid === true, 'Diagnósticos devuelven config válida');

    } finally {
      await gw.close();
    }
  });

  console.log('Todas las pruebas exhaustivas de Fases 3, 4 y 5 pasaron con éxito.');
  return 0;
};

if (require.main === module) {
  module.exports().then(code => process.exit(code));
}
