'use strict';

const { loadConfig, loadSchema } = require('./config_loader');
const { buildAgentMessages } = require('./prompt_builder');
const { executeWithResilience, throwIfAborted } = require('./provider_client');
const { LeaseLostError } = require('./store');
const { runPool } = require('./concurrency');
const { buildWorkstreamPlan, runWorkstreams, consolidate, summarizeWorkstream, USABLE } = require('./workstreams');

/** Envuelve el store: toda escritura de la ejecución exige el fencing token vigente; si el lease se perdió, lanza LeaseLostError. */
function fencedStore(store, fence) {
  const guard = () => { if (fence.lost) throw new LeaseLostError(); };
  return new Proxy(store, { get(t, p) {
    if (p === 'updateExecution') return (id, patch) => { guard(); return t.updateExecution(id, patch, fence); };
    if (p === 'saveEvaluatorRun') return (run) => { guard(); return t.saveEvaluatorRun(run, fence); };
    if (p === 'appendEvent') return (event) => { guard(); return t.appendEvent(event, fence); };
    if (p === 'recordTelemetry') return (entry) => { guard(); return t.recordTelemetry(entry, fence); };
    if (p === 'saveWorkstream') return (ws) => { guard(); return t.saveWorkstream(ws, fence); };
    const v = t[p]; return typeof v === 'function' ? v.bind(t) : v;
  } });
}

// INTEGRACIÓN: el orquestador original (una sola función monolítica) se dividió en etapas
// invocables por separado (runStage) para que los workflows de n8n puedan dirigirlas.
// La lógica de cada etapa es la original; runOrResumeExecution sigue existiendo con el mismo contrato.

const STAGES = ['prompt_engineer', 'decomposition', 'workstreams', 'executor', 'refiner', 'council', 'final_judge'];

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
  // Descomposición: ejecuciones antiguas sin plan que ya pasaron del Executor no la necesitan (compatibilidad).
  const plan = state.workstream_plan;
  if (!plan && !state.executor_output) return 'decomposition';
  if (plan && plan.multidisciplinary && !plan.workstreams_done && !state.executor_output) return 'workstreams';
  if (!state.executor_output) return 'executor';
  if (!state.refined_solution) return 'refiner';
  // El council se considera terminado cuando sus resultados fueron persistidos en la ejecución
  if (!Array.isArray(state.evaluator_results) || state.evaluator_results.length === 0) return 'council';
  return 'final_judge';
}

async function stagePromptEngineer({ executionId, store, config, state, signal = null }) {
  await store.updateExecution(executionId, { current_stage: 'prompt_engineer' });
  const { systemPrompt, userPrompt } = buildAgentMessages('prompt_engineer', state);
  const res = await executeWithResilience({
    executionId, stage: 'prompt_engineer', providerChain: buildChain(config.agents.prompt_engineer),
    config, store, systemPrompt, userPrompt, schema: loadSchema('prompt_engineer.schema.json'),
    maxTokens: config.agents.prompt_engineer.max_tokens,
    signal,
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

/** Descomposición determinista: decide si la petición es multidisciplinar y persiste los workstreams. Sin llamadas a modelos. */
async function stageDecomposition({ executionId, store, config, state }) {
  await store.updateExecution(executionId, { current_stage: 'decomposition' });
  const plan = buildWorkstreamPlan({ request: state.original_request, config });
  const { workstreams, ...meta } = plan;
  if (!plan.multidisciplinary) return store.updateExecution(executionId, { workstream_plan: { ...meta, created_at: new Date().toISOString() } });
  for (const ws of workstreams) await store.saveWorkstream({ ...ws, execution_id: executionId });
  await store.appendEvent({ execution_id: executionId, stage: 'decomposition', event_type: 'workstreams_planned',
    message: `Petición multidisciplinar: ${workstreams.length} workstreams (${meta.domains_detected.join(', ')})`, metadata: { workstream_ids: workstreams.map((w) => w.workstream_id) } });
  return store.updateExecution(executionId, { workstream_plan: { ...meta, workstream_ids: workstreams.map((w) => w.workstream_id), workstreams_done: false, created_at: new Date().toISOString() } });
}

async function stageWorkstreams({ executionId, store, config, state, signal = null }) {
  await store.updateExecution(executionId, { current_stage: 'workstreams' });
  const r = await runWorkstreams({ executionId, store, config, state, signal });
  const usable = r.workstreams.filter((w) => USABLE.has(w.status));
  if (!usable.length) throw new Error('Todos los workstreams fallaron o quedaron bloqueados: no hay entregables que consolidar');
  const providerUsed = { ...(state.provider_used || {}) };
  let retries = state.retry_count || 0;
  for (const w of r.workstreams) {
    providerUsed[`workstream:${w.workstream_id}`] = USABLE.has(w.status) ? `${w.provider}:${w.model}` : w.status;
    retries += (w.result && w.result.execution && w.result.execution.retries) || 0;
  }
  return store.updateExecution(executionId, {
    workstream_plan: { ...state.workstream_plan, workstreams_done: true, peak_concurrency: r.peak_concurrency, concurrency_limit: r.limit, finished_at: new Date().toISOString() },
    provider_used: providerUsed, retry_count: retries,
  });
}

async function stageExecutor({ executionId, store, config, state, signal = null }) {
  await store.updateExecution(executionId, { current_stage: 'executor' });
  const wsList = state.workstream_plan && state.workstream_plan.multidisciplinary ? (await store.getWorkstreams(executionId)).map((w) => summarizeWorkstream(w, { withDeliverables: true })) : null;
  const { systemPrompt, userPrompt } = buildAgentMessages('executor', state, { workstreams: wsList });
  const res = await executeWithResilience({
    executionId, stage: 'executor', providerChain: buildChain(config.agents.executor),
    config, store, systemPrompt, userPrompt, schema: loadSchema('executor.schema.json'),
    maxTokens: config.agents.executor.max_tokens,
    signal,
  });
  if (!res.ok) throw new Error(res.error);
  return store.updateExecution(executionId, {
    executor_output: res.data,
    provider_used: { ...(state.provider_used || {}), executor: `${res.provider}:${res.model}` },
    retry_count: (state.retry_count || 0) + res.retriesUsed,
  });
}

async function stageRefiner({ executionId, store, config, state, signal = null }) {
  await store.updateExecution(executionId, { current_stage: 'refiner' });
  const { systemPrompt, userPrompt } = buildAgentMessages('refiner', state);
  const res = await executeWithResilience({
    executionId, stage: 'refiner', providerChain: buildChain(config.agents.refiner),
    config, store, systemPrompt, userPrompt, schema: loadSchema('refiner.schema.json'),
    maxTokens: config.agents.refiner.max_tokens,
    signal,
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

async function stageCouncil({ executionId, store, config, state, signal = null }) {
  await store.updateExecution(executionId, { current_stage: 'council' });
  const existingRuns = await store.getEvaluatorRuns(executionId);
  const existingSuccessRoles = new Set(existingRuns.filter((r) => r.status === 'success').map((r) => r.evaluator_role));
  const evaluatorDefs = [config.agents.council_technical, config.agents.council_adversarial, config.agents.council_completeness];
  const evalSchema = loadSchema('council_evaluator.schema.json');
  const providerUsed = { ...(state.provider_used || {}) };
  const errorLogs = [...(state.error_logs || [])];
  let totalRetries = state.retry_count || 0;

  // Evaluadores independientes. La concurrencia respeta execution.max_parallel_evaluators (por defecto 3 = los tres a la vez).
  // runPool aborta las demás ramas si una falla o si se pierde el lease, y espera a que terminen antes de propagar.
  const wsStatus = state.workstream_plan && state.workstream_plan.multidisciplinary ? (await store.getWorkstreams(executionId)).map((w) => summarizeWorkstream(w)) : null;
  const evalLimit = Math.max(1, Math.floor(Number(config.execution.max_parallel_evaluators) || evaluatorDefs.length));
  await runPool(evaluatorDefs, evalLimit, async (evalCfg, _i, branchSignal) => {
    throwIfAborted(branchSignal);
    if (existingSuccessRoles.has(evalCfg.role)) return;
    const key = `council_${evalCfg.role.toLowerCase()}`;
    const { systemPrompt, userPrompt } = buildAgentMessages('council_evaluator', state, { evaluator_role: evalCfg.role, workstreams: wsStatus });
    const startedAt = new Date().toISOString();
    const res = await executeWithResilience({
      executionId, stage: key, providerChain: buildChain(evalCfg), config, store,
      systemPrompt, userPrompt, schema: evalSchema, maxTokens: evalCfg.max_tokens, signal: branchSignal,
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
  }, signal);

  const allRuns = await store.getEvaluatorRuns(executionId);
  const valid = allRuns.filter((r) => r.status === 'success' && r.parsed_json);
  return store.updateExecution(executionId, {
    evaluator_results: allRuns, // si hay filas (éxito o fallo) el council se considera completado
    audit_completeness: getAuditCompleteness(valid.length),
    provider_used: providerUsed, error_logs: errorLogs, retry_count: totalRetries,
    current_stage: 'final_judge',
  });
}

// ---------------- Política determinista del juez ----------------
// Precedencia (de mayor a menor): R1 crítico confirmado => REJECTED; R2 mayoría estricta de evaluadores rechaza (incluye unanimidad) => REJECTED (el juez solo arbitra objeciones minoritarias);
// R3 algún evaluador rechaza => nunca APPROVED; R4 hallazgo crítico sin resolver => nunca APPROVED.
// Un hallazgo crítico está RESUELTO solo si confirmed_errors lo confirma, o disputed_findings contiene una entrada que lo referencia
// (contención de texto o solapamiento de términos >= 60 %) y que aporta justificación (>= 40 caracteres). El juez nunca mejora el veredicto por encima de lo que estas reglas permiten.
const MIN_JUSTIFICATION = 40;
const norm = (s) => String(s ?? '').toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
function refers(entry, finding) {
  const a = norm(entry); const b = norm(finding); if (!a || !b) return false;
  if (a.includes(b) || b.includes(a)) return true;
  const ta = new Set(a.split(' ').filter((w) => w.length > 2)); const tb = b.split(' ').filter((w) => w.length > 2); if (!ta.size || !tb.length) return false;
  return tb.filter((w) => ta.has(w)).length / tb.length >= 0.6;
}
function applyJudgePolicy({ validEvaluations, judgeOutput }) {
  const notes = []; let v = judgeOutput.final_verdict;
  const confirmed = (judgeOutput.confirmed_errors || []).map(String); const disputed = (judgeOutput.disputed_findings || []).map(String);
  const findings = validEvaluations.flatMap((e, i) => (e.critical_errors || []).map((text) => ({ evaluator_index: i, text })));
  for (const f of findings) f.status = confirmed.some((c) => refers(c, f.text)) ? 'confirmed' : disputed.some((d) => d.length >= MIN_JUSTIFICATION && refers(d, f.text)) ? 'disputed_justified' : 'unresolved';
  const n = validEvaluations.length; const rejects = validEvaluations.filter((e) => e.verdict === 'REJECT').length;
  if (findings.length > 0 && confirmed.length > 0 && v !== 'REJECTED') { v = 'REJECTED'; notes.push('R1: error crítico confirmado por el juez -> REJECTED'); }
  if (findings.some((f) => f.status === 'confirmed') && v !== 'REJECTED') { v = 'REJECTED'; notes.push('R1: hallazgo crítico confirmado -> REJECTED'); }
  if (n >= 2 && rejects * 2 > n && v !== 'REJECTED') { v = 'REJECTED'; notes.push('R2: la mayoría estricta de evaluadores rechaza; el juez no puede revertirlo'); }
  if (rejects > 0 && v === 'APPROVED') { v = 'APPROVED_WITH_RESERVATIONS'; notes.push('R3: algún evaluador rechaza; aprobación plena no permitida'); }
  if (findings.some((f) => f.status === 'unresolved') && v === 'APPROVED') { v = 'APPROVED_WITH_RESERVATIONS'; notes.push('R4: hallazgo crítico sin resolver con justificación verificable; aprobación plena no permitida'); }
  return { verdict: v, notes, findings };
}

async function stageFinalJudge({ executionId, store, config, state, signal = null }) {
  await store.updateExecution(executionId, { current_stage: 'final_judge' });
  const allRuns = await store.getEvaluatorRuns(executionId);
  const validEvaluations = allRuns.filter((r) => r.status === 'success' && r.parsed_json).map((r) => r.parsed_json);
  const auditCompleteness = getAuditCompleteness(validEvaluations.length);
  const isMulti = Boolean(state.workstream_plan && state.workstream_plan.multidisciplinary);
  const wsRows = isMulti ? await store.getWorkstreams(executionId) : [];
  const consolidation = isMulti ? consolidate(wsRows) : null;

  if (validEvaluations.length === 0) {
    const haltedResult = {
      final_verdict: 'INSUFFICIENT_EVIDENCE', final_score: 0, audit_completeness: 'NONE',
      executive_summary: 'Audit halted: zero Council evaluations succeeded.',
      confirmed_errors: [], disputed_findings: [],
      unresolved_issues: ['No Council evaluator returned a valid evaluation.'], requirements_compliance: [],
      final_solution: state.refined_solution?.refined_solution || state.executor_output?.solution || '',
      recommended_actions: ['Inspect provider health and retry execution recovery.'],
      reasoning_summary: 'Policy requires at least 2 evaluations for conditional approval or 3 for full approval.',
      ...(consolidation ? { workstreams_consolidation: consolidation } : {}),
    };
    return store.updateExecution(executionId, {
      final_verdict: 'INSUFFICIENT_EVIDENCE', final_result: haltedResult, audit_completeness: 'NONE',
      execution_status: 'completed', current_stage: 'completed', lease_owner: null, lease_until: null,
    });
  }

  const { systemPrompt, userPrompt } = buildAgentMessages('final_judge', state, { evaluations: validEvaluations, audit_completeness: auditCompleteness, workstreams: isMulti ? wsRows.map((w) => summarizeWorkstream(w)) : null });
  const judgeRes = await executeWithResilience({
    executionId, stage: 'final_judge', providerChain: buildChain(config.agents.final_judge),
    config, store, systemPrompt, userPrompt, schema: loadSchema('final_judge.schema.json'),
    maxTokens: config.agents.final_judge.max_tokens,
    signal,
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
  const policy = applyJudgePolicy({ validEvaluations, judgeOutput });
  judgeOutput.final_verdict = policy.verdict; gateNotes.push(...policy.notes);
  // Compuerta WS1 (solo restringe; R1–R4 no se tocan): con trabajo parcial, fallido o dependiente de herramientas externas no hay aprobación plena.
  if (consolidation && judgeOutput.final_verdict === 'APPROVED' && (consolidation.partial.length || consolidation.failed.length || consolidation.requires_external_tools.length)) {
    judgeOutput.final_verdict = 'APPROVED_WITH_RESERVATIONS'; gateNotes.push('WS1: hay workstreams parciales, fallidos o que requieren herramientas externas; aprobación plena no permitida');
    judgeOutput.recommended_actions.push('Completar o validar manualmente los workstreams parciales/fallidos y las herramientas externas pendientes.');
  }
  const contradiction = validEvaluations.some((e) => e.verdict === 'REJECT') && validEvaluations.some((e) => e.verdict !== 'REJECT');

  return store.updateExecution(executionId, {
    final_verdict: judgeOutput.final_verdict,
    final_result: {
      ...judgeOutput, audit_policy_status: auditCompleteness, refinement_skipped: state.refinement_skipped,
      evaluations_received: validEvaluations.length, evaluator_contradiction: contradiction, gate_notes: gateNotes, critical_findings: policy.findings,
      ...(consolidation ? { workstreams_consolidation: consolidation } : {}),
    },
    audit_completeness: auditCompleteness, provider_used: providerUsed,
    retry_count: (state.retry_count || 0) + judgeRes.retriesUsed,
    execution_status: 'completed', current_stage: 'completed', lease_owner: null, lease_until: null,
  });
}

const STAGE_FNS = {
  prompt_engineer: stagePromptEngineer, decomposition: stageDecomposition, workstreams: stageWorkstreams, executor: stageExecutor, refiner: stageRefiner,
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
async function runStage({ executionId, stage, store: rawStore, configOverrides = {}, fence = null, signal = null }) {
  throwIfAborted(signal);
  const store = fence ? fencedStore(rawStore, fence) : rawStore;
  const fn = STAGE_FNS[stage];
  if (!fn) throw new Error(`Unknown stage: ${stage}`);
  const config = loadConfig(configOverrides);
  let state = await store.getExecution(executionId);
  if (!state) throw new Error(`Execution ${executionId} does not exist`);
  if (nextStage(state) !== stage) return { state, skipped: true };
  if (state.execution_status !== 'processing') state = await store.updateExecution(executionId, { execution_status: 'processing' });
  try {
    state = await fn({ executionId, store, config, state, signal });
    return { state, skipped: false };
  } catch (err) {
    if (err.name === 'LeaseLostError' || (signal && signal.aborted)) throw (signal?.reason || err); // propietario antiguo: NO escribe ni marca failed
    await markFailed(store, executionId, stage, err);
    throw err;
  }
}

/**
 * Ejecuta o reanuda una ejecución completa desde su última etapa persistida.
 * Contrato original conservado (incluye testHooks.abortAfterStage).
 */
async function runOrResumeExecution({ executionId, store, configOverrides = {}, testHooks = {}, fence = null, signal = null }) {
  let state = await store.getExecution(executionId);
  if (!state) throw new Error(`Execution ${executionId} does not exist`);
  if (state.execution_status === 'completed') return state;
  for (let guard = 0; guard < 14; guard++) {
    const stage = nextStage(state);
    if (stage === 'done') return state;
    throwIfAborted(signal);
    if (fence && fence.lost) throw new LeaseLostError();
    ({ state } = await runStage({ executionId, stage, store, configOverrides, fence, signal }));
    const hookKey = stage === 'final_judge' ? null : stage;
    if (hookKey && testHooks.abortAfterStage === hookKey) {
      await (fence ? fencedStore(store, fence) : store).updateExecution(executionId, { execution_status: 'interrupted' });
      const err = new Error(`Simulated crash after ${hookKey}`);
      err.simulatedCrash = true;
      throw err;
    }
  }
  return state;
}

module.exports = { applyJudgePolicy, fencedStore, runOrResumeExecution, runStage, nextStage, getAuditCompleteness, STAGES };
