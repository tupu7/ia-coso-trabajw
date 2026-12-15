// tests/phase5_backend.test.js
'use strict';
const { startMock, suite, assert, tmpFile } = require('./lib');
const { createStore } = require('../src/store');
const { runStage } = require('../src/orchestrator');
const { loadConfig } = require('../src/config_loader');

module.exports = async function run() {
  const S = suite('phase5-backend-corrections');
  const config = loadConfig();

  await S.test('P3-GATES', 'Compuertas del Final Judge bloquean aprobaciones insuficientes con 1 evaluación', 'fase 3', async () => {
    const store = createStore({ dataFilePath: tmpFile() });
    const { execution } = await store.createOrGetExecution({ original_request: 'Test gates 1 eval' });

    // Save only 1 valid evaluation
    await store.saveEvaluatorRun({
      execution_id: execution.execution_id, evaluator_role: 'TECHNICAL', provider: 'google', model: 'flash',
      status: 'success', overall_score: 9, verdict: 'APPROVE', parsed_json: { verdict: 'APPROVE', overall_score: 9, critical_errors: [] }, error_message: null, latency_ms: 100
    });

    await store.updateExecution(execution.execution_id, {
      optimized_prompt: 'opt',
      executor_output: { solution: 'sol' },
      refined_solution: { refined_solution: 'ref' },
      evaluator_results: await store.getEvaluatorRuns(execution.execution_id),
      execution_status: 'processing',
      current_stage: 'council'
    });

    await runStage({ executionId: execution.execution_id, stage: 'final_judge', store, config });
    const updated = await store.getExecution(execution.execution_id);
    console.log('UPDATED FINAL VERDICT:', updated?.final_verdict);
    assert(updated && updated.final_verdict === 'INSUFFICIENT_EVIDENCE', '1 evaluacion debe resultar en INSUFFICIENT_EVIDENCE');
  });

  console.log('Pruebas de la Fase 5 completadas exitosamente.');
  return 0;
};

if (require.main === module) {
  module.exports().then(code => process.exit(code));
}
