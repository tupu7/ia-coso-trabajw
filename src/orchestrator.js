'use strict';

const { loadConfig, loadSchema } = require('./config_loader');
const { buildAgentMessages } = require('./prompt_builder');
const { executeWithResilience } = require('./provider_client');

// INTEGRACIÓN: el orquestador original (una sola función monolítica) se dividió en etapas
// invocables por separado (runStage) para que los workflows de n8n puedan dirigirlas.
// La lógica de cada etapa es la original; runOrResumeExecution sigue existiendo con el mismo contrato.

const STAGES = ['prompt_engineer', 'executor', 'refiner', 'council', 'final_judge'];

function buildChain(agentCfg) {
  return [agentCfg.primary, ...(agentCfg.fallback || [])];
}

function getAuditCompleteness(validCount) {
  if (validCount >= 3) return 'COMPLETE';
  if (validCount === 2) return 'PARTIAL';
  if (validCount === 1) return 'PROVISIONAL';
  return 'NONE';
}

/** Próxima etapa pendiente según lo ya persistido; 'done' si la ejecución terminó. */
function nextStage(state) {
  if (!state) return null;
  if (state.execution_status === 'completed') return 'done';
  if (!state.optimized_prompt) return 'prompt_engineer';
  if (!state.executor_output) return 'executor';
  if (!state.refined_solution) return 'refiner';
  // El council se considera terminado cuando sus resultados fueron persistidos en la ejecución
  if (!Array.isArray(state.evaluator_results) || state.evaluator_results.length === 0) return 'council';
  return 'final_judge';
}

async function stagePromptEngineer({ executionId, store, config, state }) {
  await store.updateExecution(executionId, { current_stage: 'prompt_engineer' });
  const { systemPrompt, userPrompt } = buildAgentMessages('prompt_engineer', state);
  const res = await executeWithResilience({
    executionId, stage: 'prompt_engineer', providerChain: buildChain(config.agents.prompt_engineer),
    config, store, systemPrompt, userPrompt, schema: loadSchema('prompt_engineer.schema.json'),
    maxTokens: config.agents.prompt_engineer.max_tokens,
  });
  if (!res.ok) throw new Error(res.error);
  return store.updateExecution(executionId, {
    optimized_prompt: res.data,
    constraints: res.data.constraints || [],
    acceptance_criteria: res.data.acceptance_criteria || [],
    provider_used: { ...(state.provider_used || {}), prompt_engineer: `${res.provider}:${res.model}` },
    retry_count: (state.retry_count || 0) + res.retriesUsed,
  });
}

async function stageExecutor({ executionId, store, config, state }) {
  await store.updateExecution(executionId, { current_stage: 'executor' });
  const { systemPrompt, userPrompt } = buildAgentMessages('executor', state);
  const res = await executeWithResilience({
    executionId, stage: 'executor', providerChain: buildChain(config.agents.executor),
    config, store, systemPrompt, userPrompt, schema: loadSchema('executor.schema.json'),
    maxTokens: config.agents.executor.max_tokens,
  });
  if (!res.ok) throw new Error(res.error);
  return store.updateExecution(executionId, {
    executor_output: res.data,
    provider_used: { ...(state.provider_used || {}), executor: `${res.provider}:${res.model}` },
    retry_count: (state.retry_count || 0) + res.retriesUsed,
  });
}

async function stageRefiner({ executionId, store, config, state }) {
  await store.updateExecution(executionId, { current_stage: 'refiner' });
  const { systemPrompt, userPrompt } = buildAgentMessages('refiner', state);
  const res = await executeWithResilience({
    executionId, stage: 'refiner', providerChain: buildChain(config.agents.refiner),
    config, store, systemPrompt, userPrompt, schema: loadSchema('refiner.schema.json'),
    maxTokens: config.agents.refiner.max_tokens,
  });
  const providerUsed = { ...(state.provider_used || {}) };
  const retries = (state.retry_count || 0) + res.retriesUsed;
  if (res.ok) {
    providerUsed.refiner = `${res.provider}:${res.model}`;
    return store.updateExecution(executionId, {
      refined_solution: res.data, refinement_skipped: false, provider_used: providerUsed, retry_count: retries,
    });
  }
  // Política original (Sección 3.2.D): nunca descartar la salida del Executor
  const errorLogs = [...(state.error_logs || []), { stage: 'refiner', message: res.error, timestamp: new Date().toISOString() }];
  providerUsed.refiner = 'skipped:executor_preserved';
  return store.updateExecution(executionId, {
    refined_solution: {
      refined_solution: state.executor_output.solution,
      changes_made: [], errors_corrected: [],
      unresolved_issues: ['Refinement skipped because all refiner providers failed.'],
      verification_required: ['Manual review recommended because refiner failed.'],
      acceptance_criteria_status: [],
    },
    refinement_skipped: true, provider_used: providerUsed, error_logs: errorLogs, retry_count: retries,
  });
}

async function stageCouncil({ executionId, store, config, state }) {
  await store.updateExecution(executionId, { current_stage: 'council' });
  const existingRuns = await store.getEvaluatorRuns(executionId);
  const existingSuccessRoles = new Set(existingRuns.filter((r) => r.status === 'success').map((r) => r.evaluator_role));
  const evaluatorDefs = [config.agents.council_technical, config.agents.council_adversarial, config.agents.council_completeness];
  const evalSchema = loadSchema('council_evaluator.schema.json');
  const providerUsed = { ...(state.provider_used || {}) };
  const errorLogs = [...(state.error_logs || [])];
  let totalRetries = state.retry_count || 0;

  // Fase 1: Concurrencia configurable basada en max_parallel_evaluators
  const maxParallel = Number(config.execution?.max_parallel_evaluators || 3);
  let index = 0;
  async function runNext() {
    if (index >= evaluatorDefs.length) return;
    const evalCfg = evaluatorDefs[index++];
    if (existingSuccessRoles.has(evalCfg.role)) {
      return runNext();
    }
    const key = `council_${evalCfg.role.toLowerCase()}`;
    const { systemPrompt, userPrompt } = buildAgentMessages('council_evaluator', state, { evaluator_role: evalCfg.role });
    const startedAt = new Date().toISOString();
    const res = await executeWithResilience({
      executionId, stage: key, providerChain: buildChain(evalCfg), config, store,
      systemPrompt, userPrompt, schema: evalSchema, maxTokens: evalCfg.max_tokens,
    });
    totalRetries += res.retriesUsed;
    if (res.ok) {
      providerUsed[key] = `${res.provider}:${res.model}`;
      await store.saveEvaluatorRun({
        execution_id: executionId, evaluator_role: evalCfg.role, provider: res.provider, model: res.model,
        status: 'success', overall_score: res.data.overall_score, verdict: res.data.verdict,
        parsed_json: res.data, error_message: null, latency_ms: res.latencyMs,
      });
    } else {
      providerUsed[key] = 'failed';
      errorLogs.push({ stage: key, message: res.error, timestamp: new Date().toISOString() });
      await store.saveEvaluatorRun({
        execution_id: executionId, evaluator_role: evalCfg.role, provider: evalCfg.primary,
        model: config.providers[evalCfg.primary]?.model || 'unknown', status: 'failed', overall_score: null,
        verdict: null, parsed_json: null, error_message: res.error, latency_ms: null,
      });
    }
    await store.appendEvent({ execution_id: executionId, stage: key, event_type: 'council_branch_finished',
      message: `${key} ${res.ok ? 'ok' : 'failed'}`, metadata: { started_at: startedAt, finished_at: new Date().toISOString() } });
    return runNext();
  }

  const workers = [];
  for (let w = 0; w < Math.min(maxParallel, evaluatorDefs.length); w++) {
    workers.push(runNext());
  }
  await Promise.all(workers);

  const allRuns = await store.getEvaluatorRuns(executionId);
  const valid = allRuns.filter((r) => r.status === 'success' && r.parsed_json);
  return store.updateExecution(executionId, {
    evaluator_results: allRuns, // si hay filas (éxito o fallo) el council se considera completado
    audit_completeness: getAuditCompleteness(valid.length),
    provider_used: providerUsed, error_logs: errorLogs, retry_count: totalRetries,
    current_stage: 'final_judge',
  });
}

async function stageFinalJudge({ executionId, store, config, state }) {
  await store.updateExecution(executionId, { current_stage: 'final_judge' });
  const allRuns = await store.getEvaluatorRuns(executionId);
  const validEvaluations = allRuns.filter((r) => r.status === 'success' && r.parsed_json).map((r) => r.parsed_json);
  const auditCompleteness = getAuditCompleteness(validEvaluations.length);

  if (validEvaluations.length === 0 || validEvaluations.length === 1) {
    const haltedResult = {
      final_verdict: 'INSUFFICIENT_EVIDENCE', final_score: validEvaluations[0]?.overall_score || 0, audit_completeness: auditCompleteness,
      executive_summary: validEvaluations.length === 0 ? 'Audit halted: zero Council evaluations succeeded.' : 'Audit halted: only 1 Council evaluation succeeded (policy requires at least 2 for conditional or 3 for full approval).',
      confirmed_errors: [], disputed_findings: [],
      unresolved_issues: [validEvaluations.length === 0 ? 'No Council evaluator returned a valid evaluation.' : 'Insufficient Council evaluations (1/3). Full or partial approval prohibited by policy.'],
      requirements_compliance: [],
      final_solution: state.refined_solution?.refined_solution || state.executor_output?.solution || '',
      recommended_actions: ['Ensure at least 2-3 Council evaluations succeed before final judgment.'],
      reasoning_summary: 'Policy enforcement: insufficient valid evaluations to issue an approval.',
      gate_notes: [validEvaluations.length === 0 ? '0 evaluaciones: INSUFFICIENT_EVIDENCE' : '1/3 evaluaciones: INSUFFICIENT_EVIDENCE por política estricta'],
    };
    return store.updateExecution(executionId, {
      final_verdict: 'INSUFFICIENT_EVIDENCE', final_result: haltedResult, audit_completeness: auditCompleteness,
      execution_status: 'completed', current_stage: 'completed', lease_owner: null, lease_until: null,
    });
  }

  if (validEvaluations.length === 1) {
    const haltedResult = {
      final_verdict: 'INSUFFICIENT_EVIDENCE', final_score: validEvaluations[0].overall_score || 0, audit_completeness: auditCompleteness,
      executive_summary: 'Audit halted: Only 1/3 Council evaluations succeeded. Full approval prohibited.',
      confirmed_errors: [], disputed_findings: [],
      unresolved_issues: ['Insufficient Council evaluations (1/3). Policy requires at least 2 for conditional or 3 for full approval.'],
      requirements_compliance: [],
      final_solution: state.refined_solution?.refined_solution || state.executor_output?.solution || '',
      recommended_actions: ['Ensure all Council evaluators succeed before requesting final judgment.'],
      reasoning_summary: 'Policy enforcement: 1/3 evaluations results in INSUFFICIENT_EVIDENCE.',
      gate_notes: ['1/3 evaluaciones: asignado INSUFFICIENT_EVIDENCE por política estricta'],
    };
    return store.updateExecution(executionId, {
      final_verdict: 'INSUFFICIENT_EVIDENCE', final_result: haltedResult, audit_completeness: auditCompleteness,
      execution_status: 'completed', current_stage: 'completed', lease_owner: null, lease_until: null,
    });
  }

  const { systemPrompt, userPrompt } = buildAgentMessages('final_judge', state, { evaluations: validEvaluations, audit_completeness: auditCompleteness });
  const judgeRes = await executeWithResilience({
    executionId, stage: 'final_judge', providerChain: buildChain(config.agents.final_judge),
    config, store, systemPrompt, userPrompt, schema: loadSchema('final_judge.schema.json'),
    maxTokens: config.agents.final_judge.max_tokens,
  });
  if (!judgeRes.ok) throw new Error(judgeRes.error);

  const providerUsed = { ...(state.provider_used || {}), final_judge: `${judgeRes.provider}:${judgeRes.model}` };
  const judgeOutput = structuredClone(judgeRes.data);
  judgeOutput.recommended_actions = Array.isArray(judgeOutput.recommended_actions) ? judgeOutput.recommended_actions : [];
  const gateNotes = [];

  // Compuertas deterministas sobre la salida del juez (1–4 originales; 5–6 añadidas en la integración)
  judgeOutput.audit_completeness = auditCompleteness === 'PROVISIONAL' ? 'PARTIAL' : auditCompleteness;
  if (validEvaluations.length === 1 && judgeOutput.final_verdict === 'APPROVED') {
    judgeOutput.final_verdict = 'INSUFFICIENT_EVIDENCE';
    judgeOutput.recommended_actions.push('Only 1/3 Council evaluations available; full approval blocked by policy.');
    gateNotes.push('1/3 evaluaciones: aprobación completa bloqueada');
  }
  if (validEvaluations.length === 2 && judgeOutput.final_verdict === 'APPROVED') {
    judgeOutput.final_verdict = 'APPROVED_WITH_RESERVATIONS';
    judgeOutput.recommended_actions.push('Partial audit (2/3 evaluators); third evaluator failed.');
    gateNotes.push('2/3 evaluaciones: degradado a APPROVED_WITH_RESERVATIONS');
  }
  const hasCritical = validEvaluations.some((e) => (e.critical_errors || []).length > 0);
  const confirmed = (judgeOutput.confirmed_errors || []).length > 0;
  if (hasCritical && confirmed && judgeOutput.final_verdict !== 'REJECTED') {
    judgeOutput.final_verdict = 'REJECTED';
    gateNotes.push('Error crítico confirmado por el juez: REJECTED');
  }
  // (5) Añadida: un crítico que el juez ni confirma ni refuta no puede terminar en aprobación plena.
  if (hasCritical && !confirmed && (judgeOutput.disputed_findings || []).length === 0 && judgeOutput.final_verdict === 'APPROVED') {
    judgeOutput.final_verdict = 'APPROVED_WITH_RESERVATIONS';
    gateNotes.push('Error crítico de un evaluador sin resolver por el juez: máximo APPROVED_WITH_RESERVATIONS');
  }
  // (6) Añadida: evaluadores contradictorios quedan registrados (no se promedian).
  const verdicts = validEvaluations.map((e) => e.verdict);
  const contradiction = verdicts.includes('REJECT') && verdicts.some((v) => v !== 'REJECT');

  return store.updateExecution(executionId, {
    final_verdict: judgeOutput.final_verdict,
    final_result: {
      ...judgeOutput, audit_policy_status: auditCompleteness, refinement_skipped: state.refinement_skipped,
      evaluations_received: validEvaluations.length, evaluator_contradiction: contradiction, gate_notes: gateNotes,
    },
    audit_completeness: auditCompleteness, provider_used: providerUsed,
    retry_count: (state.retry_count || 0) + judgeRes.retriesUsed,
    execution_status: 'completed', current_stage: 'completed', lease_owner: null, lease_until: null,
  });
}

const STAGE_FNS = {
  prompt_engineer: stagePromptEngineer, executor: stageExecutor, refiner: stageRefiner,
  council: stageCouncil, final_judge: stageFinalJudge,
};

async function markFailed(store, executionId, stage, err) {
  const row = await store.getExecution(executionId);
  const errorLogs = [...((row && row.error_logs) || []), { stage, message: err.message, timestamp: new Date().toISOString() }];
  await store.appendEvent({ execution_id: executionId, stage, event_type: 'execution_failed', message: err.message });
  // lease_owner/lease_until se liberan: un fallo definitivo no debe retener el job
  await store.updateExecution(executionId, { execution_status: 'failed', current_stage: 'failed', error_logs: errorLogs, lease_owner: null, lease_until: null });
}

/** Ejecuta UNA etapa (idempotente: si ya estaba hecha devuelve el estado sin repetirla). */
async function runStage({ executionId, stage, store, configOverrides = {} }) {
  const fn = STAGE_FNS[stage];
  if (!fn) throw new Error(`Unknown stage: ${stage}`);
  const config = loadConfig(configOverrides);
  let state = await store.getExecution(executionId);
  if (!state) throw new Error(`Execution ${executionId} does not exist`);
  if (nextStage(state) !== stage) return { state, skipped: true };
  if (state.execution_status !== 'processing') state = await store.updateExecution(executionId, { execution_status: 'processing' });
  try {
    state = await fn({ executionId, store, config, state });
    return { state, skipped: false };
  } catch (err) {
    await markFailed(store, executionId, stage, err);
    throw err;
  }
}

/**
 * Ejecuta o reanuda una ejecución completa desde su última etapa persistida.
 * Contrato original conservado (incluye testHooks.abortAfterStage).
 */
async function runOrResumeExecution({ executionId, store, configOverrides = {}, testHooks = {} }) {
  let state = await store.getExecution(executionId);
  if (!state) throw new Error(`Execution ${executionId} does not exist`);
  if (state.execution_status === 'completed') return state;
  for (let guard = 0; guard < 10; guard++) {
    const stage = nextStage(state);
    if (stage === 'done') return state;
    ({ state } = await runStage({ executionId, stage, store, configOverrides }));
    const hookKey = stage === 'final_judge' ? null : stage;
    if (hookKey && testHooks.abortAfterStage === hookKey) {
      await store.updateExecution(executionId, { execution_status: 'interrupted' });
      const err = new Error(`Simulated crash after ${hookKey}`);
      err.simulatedCrash = true;
      throw err;
    }
  }
  return state;
}

module.exports = { runOrResumeExecution, runStage, nextStage, getAuditCompleteness, STAGES };
