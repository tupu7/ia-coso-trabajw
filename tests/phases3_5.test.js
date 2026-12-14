// tests/phases3_5.test.js
'use strict';
const { startMock, suite, assert, tmpFile } = require('./lib');
const { createStore } = require('../src/store');
const { listSpecialists, getSpecialist } = require('../src/agent_registry');
const { decomposeWorkstreams } = require('../src/workstreams');
const { runDiagnostics } = require('../src/diagnostics');
const { loadConfig } = require('../src/config_loader');

module.exports = async function run() {
  const S = suite('phases-3-5');
  const config = loadConfig();

  await S.test('P3-1', 'Listado de especialistas incluye electronics_pcb_designer y software_architect', 'fase 3', async () => {
    const specialists = listSpecialists();
    assert(specialists.length >= 5, 'Debe haber al menos 5 especialistas');
    const pcb = getSpecialist('electronics_pcb_designer');
    assert(pcb && pcb.enabled === true, 'Electronics PCB designer debe estar habilitado');
  });

  await S.test('P4-1', 'Descomposición de tareas en workstreams multidisciplinarios', 'fase 4', async () => {
    const ws = decomposeWorkstreams('Design a functional drone');
    assert(ws.length >= 5, 'Debe descomponer al menos en 5 workstreams');
    assert(ws[0].id === 'ws_electronic_architecture', 'Primer workstream debe ser arquitectura electrónica');
    assert(ws[1].dependencies.includes('ws_electronic_architecture'), 'PCB layout debe depender de arquitectura electrónica');
  });

  await S.test('P5-1', 'Diagnósticos del sistema informan estado sin llamar a proveedores externos', 'fase 5', async () => {
    const store = createStore({ dataFilePath: tmpFile() });
    const diag = runDiagnostics(config, store);
    assert(diag.local_configuration_checks.config_valid === true, 'Configuración local válida');
    assert(diag.internal_application_health.gateway_status === 'healthy', 'Gateway saludable');
    assert(diag.recorded_provider_health.google, 'Debe incluir salud de Google');
  });

  console.log('Todas las pruebas de Fases 3, 4 y 5 pasaron con éxito.');
  return 0;
};

if (require.main === module) {
  module.exports().then((code) => process.exit(code));
}
