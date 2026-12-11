'use strict';
const { startMock, suite, assert, tmpFile } = require('./lib');
const { createStore } = require('../src/store');
const { runOrResumeExecution, nextStage } = require('../src/orchestrator');

module.exports = async function run() {
  const S = suite('engine-sim');
  const mock = await startMock();
  const fresh = async (request = 'Escribe una función X') => {
    mock.reset(); const store = createStore({ dataFilePath: tmpFile() });
    const { execution } = await store.createOrGetExecution({ original_request: request, idempotency_key: 'k' + Math.random() });
    return { store, id: execution.execution_id };
  };
  const go = (store, id, extra = {}) => runOrResumeExecution({ executionId: id, store, configOverrides: mock.overrides(extra.cfg), testHooks: extra.hooks || {} });
  const cat = 'simulada (proveedores HTTP simulados, store en archivo)';

  await S.test('T1', 'Ejecución normal de los 7 agentes', cat, async () => {
    const { store, id } = await fresh(); const r = await go(store, id);
    assert.equal(r.execution_status, 'completed'); assert.equal(r.final_verdict, 'APPROVED'); assert.equal(r.audit_completeness, 'COMPLETE');
    const per = {}; mock.calls.forEach((c) => { const k = c.role ? `council_${c.role}` : c.agent; per[k] = (per[k] || 0) + 1; });
    assert.equal(Object.keys(per).length, 7, JSON.stringify(per));
    return { calls_per_agent: per, provider_used: r.provider_used };
  });
  await S.test('T2', 'OpenRouter 429 (Retry-After) -> reintentos y fallback a Gemini en el Refiner', cat, async () => {
    const { store, id } = await fresh();
    mock.behave = ({ provider, agent }) => (provider === 'openrouter' ? { status: 429, headers: { 'Retry-After': '0' } } : null);
    const r = await go(store, id);
    assert.equal(r.execution_status, 'completed'); assert.match(r.provider_used.refiner, /^google:/); assert.equal(r.refinement_skipped, false);
    const orCalls = mock.count((c) => c.provider === 'openrouter');
    const health = await store.getProviderHealth('openrouter');
    return { openrouter_calls: orCalls, daily_counter: health.daily_requests, circuit: health.circuit_state, refiner: r.provider_used.refiner };
  });
  await S.test('T3', 'OpenRouter 503 -> fallback; si todos los proveedores del Refiner fallan se conserva al Executor', cat, async () => {
    let s = await fresh();
    mock.behave = ({ provider }) => (provider === 'openrouter' ? { status: 503 } : null);
    let r = await go(s.store, s.id); assert.match(r.provider_used.refiner, /^google:/);
    s = await fresh();
    mock.behave = ({ provider, agent }) => (agent === 'refiner' && provider !== 'ollama' ? { status: 503 } : null);
    r = await go(s.store, s.id);
    assert.equal(r.refinement_skipped, true); assert.equal(r.refined_solution.refined_solution, 'solución X'); assert.equal(r.execution_status, 'completed');
    return { refiner: r.provider_used.refiner };
  });
  await S.test('T4', 'Error de Groq en el Executor -> fallback a Gemini', cat, async () => {
    const { store, id } = await fresh();
    mock.behave = ({ provider, agent }) => (provider === 'groq' && agent === 'executor' ? { status: 500 } : null);
    const r = await go(store, id); assert.match(r.provider_used.executor, /^google:/);
    const ev = (await store.getEvents(id)).filter((e) => e.event_type === 'provider_error' && e.provider === 'groq');
    assert.ok(ev.length >= 1); return { groq_errors_logged: ev.length, executor: r.provider_used.executor };
  });
  await S.test('T5', 'JSON malformado: no se acepta (reintento/fallback); JSON en Markdown se normaliza', cat, async () => {
    let s = await fresh();
    mock.behave = ({ provider, agent }) => (provider === 'groq' && agent === 'executor' ? { text: '{"solution": "x"' } : null);
    let r = await go(s.store, s.id); assert.match(r.provider_used.executor, /^google:/);
    const bad = (await s.store.getEvents(s.id)).filter((e) => e.event_type === 'json_validation_error'); assert.ok(bad.length >= 1);
    s = await fresh();
    mock.behave = ({ provider, agent }) => (agent === 'executor' && provider === 'groq' ? { text: 'Claro:\n```json\n' + JSON.stringify(require('./lib').OK.executor()) + '\n```' } : null);
    r = await go(s.store, s.id); assert.match(r.provider_used.executor, /^groq:/);
    return { malformed_events: bad.length, markdown_normalized_provider: r.provider_used.executor };
  });
  await S.test('T6', 'Un evaluador no responde -> auditoría PARTIAL y nunca APPROVED pleno', cat, async () => {
    const { store, id } = await fresh();
    mock.behave = ({ agent, role }) => (agent === 'council' && role === 'ADVERSARIAL' ? { status: 503 } : null);
    const r = await go(store, id, { cfg: { CIRCUIT_BREAKER_THRESHOLD: 50 } }); // umbral alto: aísla la lógica del Council del circuit breaker (ver CB1)
    assert.equal(r.audit_completeness, 'PARTIAL'); assert.equal(r.final_verdict, 'APPROVED_WITH_RESERVATIONS');
    const runs = await store.getEvaluatorRuns(id); assert.equal(runs.filter((x) => x.status === 'failed').length, 1);
    return { statuses: runs.map((x) => `${x.evaluator_role}:${x.status}`), gate_notes: r.final_result.gate_notes };
  });
  await S.test('CB1', 'Hallazgo: el circuit breaker es por proveedor y compartido entre agentes (un evaluador caído puede dejar sin proveedores al juez)', cat, async () => {
    const { store, id } = await fresh();
    mock.behave = ({ agent, role }) => (agent === 'council' && role === 'ADVERSARIAL' ? { status: 503 } : null);
    let failed = null; try { await go(store, id); } catch (e) { failed = e.message; }
    const row = await store.getExecution(id); const gh = await store.getProviderHealth('google'); const qh = await store.getProviderHealth('groq');
    assert.ok(failed && /final_judge/.test(failed)); assert.equal(row.execution_status, 'failed');
    assert.equal(gh.circuit_state, 'OPEN'); assert.equal(qh.circuit_state, 'OPEN');
    // La recuperación manual tras el enfriamiento sí lo completa sin repetir etapas anteriores
    await store.updateProviderHealth('google', { circuit_state: 'CLOSED', consecutive_failures: 0, opened_until: null });
    await store.updateProviderHealth('groq', { circuit_state: 'CLOSED', consecutive_failures: 0, opened_until: null });
    mock.behave = null; await store.resetFailed(id); const r = await go(store, id); assert.equal(r.execution_status, 'completed');
    return { failed_with: failed, recovered_after_cooldown: true };
  });
  await S.test('T7', 'Evaluadores contradictorios: se registran y el juez no puede aprobar por mayoría', cat, async () => {
    const { store, id } = await fresh();
    mock.evalOverride = { ADVERSARIAL: { verdict: 'REJECT', overall_score: 3, critical_errors: ['no valida entrada'] } };
    const r = await go(store, id);
    assert.equal(r.final_result.evaluator_contradiction, true); assert.equal(r.final_verdict, 'APPROVED_WITH_RESERVATIONS');
    return { verdict: r.final_verdict, gate_notes: r.final_result.gate_notes };
  });
  await S.test('T8', 'El juez confirma un error crítico -> REJECTED', cat, async () => {
    const { store, id } = await fresh();
    mock.evalOverride = { TECHNICAL: { verdict: 'REJECT', critical_errors: ['fórmula incorrecta'] } };
    mock.judgeOverride = { final_verdict: 'APPROVED', confirmed_errors: ['fórmula incorrecta'] };
    const r = await go(store, id); assert.equal(r.final_verdict, 'REJECTED'); return { gate_notes: r.final_result.gate_notes };
  });
  await S.test('T8b', '0 evaluaciones -> INSUFFICIENT_EVIDENCE sin llamar al juez', cat, async () => {
    const { store, id } = await fresh(); mock.behave = ({ agent }) => (agent === 'council' ? { status: 503 } : null);
    const r = await go(store, id); assert.equal(r.final_verdict, 'INSUFFICIENT_EVIDENCE'); assert.equal(mock.count((c) => c.agent === 'judge'), 0);
  });
  await S.test('T9', 'Interrupción tras el Executor y recuperación sin repetir etapas completadas', cat, async () => {
    const { store, id } = await fresh();
    await assert.rejects(go(store, id, { hooks: { abortAfterStage: 'executor' } }), /Simulated crash/);
    assert.equal((await store.getExecution(id)).execution_status, 'interrupted');
    const before = { pe: mock.count((c) => c.agent === 'prompt_engineer'), ex: mock.count((c) => c.agent === 'executor') };
    const r = await go(store, id);
    assert.equal(r.execution_status, 'completed');
    assert.equal(mock.count((c) => c.agent === 'prompt_engineer'), before.pe); assert.equal(mock.count((c) => c.agent === 'executor'), before.ex);
    return { prompt_engineer_calls: before.pe, executor_calls: before.ex, resumed_from: 'refiner' };
  });
  await S.test('C1', 'Council: las 3 ramas se solapan en el tiempo (paralelismo real del motor)', cat, async () => {
    const { store, id } = await fresh(); mock.behave = ({ agent }) => (agent === 'council' ? { delay: 500 } : null);
    const t = Date.now(); await go(store, id); const council = mock.calls.filter((c) => c.agent === 'council');
    assert.equal(council.length, 3);
    const maxStart = Math.max(...council.map((c) => c.t0)), minEnd = Math.min(...council.map((c) => c.t1));
    assert.ok(maxStart < minEnd, 'las ramas no se solapan');
    const span = Math.max(...council.map((c) => c.t1)) - Math.min(...council.map((c) => c.t0));
    assert.ok(span < 1100, `duración del council ${span}ms (secuencial sería ≥1500ms)`);
    return { council_wall_ms: span, sequential_would_be_ms: 1500, starts_ms: council.map((c) => c.t0 - Math.min(...council.map((x) => x.t0))) };
  });
  await S.test('Q1', 'Cuota diaria de OpenRouter: 30 reservas concurrentes con límite 5 -> exactamente 5 permitidas', cat, async () => {
    const store = createStore({ dataFilePath: tmpFile() }); await store.getProviderHealth('openrouter', 5);
    const rs = await Promise.all(Array.from({ length: 30 }, () => store.reserveProviderCall('openrouter', 5)));
    const allowed = rs.filter((r) => r.allowed).length; assert.equal(allowed, 5);
    assert.equal((await store.getProviderHealth('openrouter')).daily_requests, 5); return { allowed };
  });
  await S.test('Q2', 'Cuota diaria: con límite agotado el proveedor se omite y se usa el fallback', cat, async () => {
    const { store, id } = await fresh(); await store.getProviderHealth('openrouter', 50);
    const r = await go(store, id, { cfg: { OPENROUTER_DAILY_LIMIT: 1 } });
    // el límite 1 permite una sola llamada a OpenRouter (council_completeness); el Refiner (primero) la consume y el evaluador cae al fallback
    assert.equal(mock.count((c) => c.provider === 'openrouter'), 1); assert.equal(r.execution_status, 'completed');
    return { openrouter_calls: 1, completeness_provider: r.provider_used.council_completeness };
  });
  await S.test('L1', 'Lease: un segundo proceso no puede tomar el job hasta que expire', cat, async () => {
    const { store, id } = await fresh();
    assert.ok(await store.acquireLease(id, 'A', 600)); assert.equal(await store.acquireLease(id, 'B', 600), null); assert.ok(await store.acquireLease(id, 'A', 600));
    await store.updateExecution(id, { lease_until: new Date(Date.now() - 1000).toISOString() });
    assert.ok(await store.acquireLease(id, 'B', 600)); return { ok: true };
  });
  await S.test('L2', 'Recuperación: solo se listan jobs sin lease vigente y con inactividad suficiente', cat, async () => {
    const { store, id } = await fresh(); await store.acquireLease(id, 'A', 600);
    assert.equal((await store.findInterruptedExecutions({ staleSec: 0 })).length, 0);
    await store.updateExecution(id, { lease_until: new Date(Date.now() - 1000).toISOString(), execution_status: 'processing' });
    assert.equal((await store.findInterruptedExecutions({ staleSec: 0 })).length, 1);
    assert.equal((await store.findInterruptedExecutions({ staleSec: 3600 })).length, 0);
  });
  await S.test('N1', 'nextStage deriva la etapa pendiente del estado persistido', cat, async () => {
    assert.equal(nextStage({ execution_status: 'queued' }), 'prompt_engineer');
    assert.equal(nextStage({ execution_status: 'processing', optimized_prompt: {}, executor_output: {}, refined_solution: {}, evaluator_results: [] }), 'council');
    assert.equal(nextStage({ execution_status: 'processing', optimized_prompt: {}, executor_output: {}, refined_solution: {}, evaluator_results: [{}] }), 'final_judge');
    assert.equal(nextStage({ execution_status: 'completed' }), 'done');
  });
  await mock.close();
  return S.save();
};
if (require.main === module) module.exports().then((f) => process.exit(f ? 1 : 0));
