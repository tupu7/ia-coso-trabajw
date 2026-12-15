'use strict';
// FASE 1: telemetría real de proveedores, vista de detalle del job y su renderizado. Proveedores simulados; sin llamadas externas.
const http = require('node:http');
const { startMock, suite, assert, tmpFile } = require('./lib');
const { createStore, LeaseLostError } = require('../src/store');
const { runOrResumeExecution } = require('../src/orchestrator');
const { extractUsage } = require('../src/usage');
const { startGateway } = require('../frontend/server');
const { renderJobDetail } = require('../frontend/render');

const call = (port, method, path) => new Promise((resolve, reject) => { const r = http.request({ host: '127.0.0.1', port, method, path }, (res) => { let raw = ''; res.on('data', (c) => (raw += c)); res.on('end', () => { let j = null; try { j = JSON.parse(raw); } catch {} resolve({ status: res.statusCode, body: j, raw }); }); }); r.on('error', reject); r.end(); });

module.exports = async function run() {
  const S = suite('telemetry'); const cat = 'simulada (proveedores HTTP simulados, store en archivo)'; const mock = await startMock();
  const fresh = async (req = 'Escribe una función X') => { mock.reset(); const store = createStore({ dataFilePath: tmpFile() }); const { execution } = await store.createOrGetExecution({ original_request: req, idempotency_key: 'k' + Math.random() }); return { store, id: execution.execution_id }; };
  const go = (store, id, cfg) => runOrResumeExecution({ executionId: id, store, configOverrides: mock.overrides(cfg) });

  await S.test('U1', 'extractUsage: Gemini, OpenAI-compatible y Ollama se normalizan; sin datos o inválidos -> null (nunca estimado)', cat, async () => {
    assert.deepEqual(extractUsage('gemini', { usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 3, totalTokenCount: 9, thoughtsTokenCount: 1 } }), { prompt_tokens: 5, completion_tokens: 3, total_tokens: 9, available: true, extra: { thoughts_tokens: 1 } });
    const o = extractUsage('openai_compatible', { usage: { prompt_tokens: 4, completion_tokens: 6, total_tokens: 10 } }); assert.equal(o.total_tokens, 10);
    const l = extractUsage('ollama', { prompt_eval_count: 8, eval_count: 2 }); assert.deepEqual([l.prompt_tokens, l.completion_tokens, l.total_tokens], [8, 2, 10]);
    for (const [t, j] of [['gemini', {}], ['openai_compatible', { choices: [] }], ['ollama', { message: {} }], ['gemini', null], ['openai_compatible', { usage: { prompt_tokens: -1, completion_tokens: 'x', total_tokens: 1.5 } }]]) { const u = extractUsage(t, j); assert.equal(u.available, false); assert.equal(u.total_tokens, null); }
    assert.equal(extractUsage('ollama', { eval_count: 2 }).total_tokens, null, 'sin prompt_eval_count no se deriva total');
  });
  await S.test('U2', 'Telemetría persistida por etapa con tokens reales, proveedor/modelo, intento, latencia y HTTP (los 7 agentes)', cat, async () => {
    const { store, id } = await fresh(); mock.usage = { prompt: 11, completion: 7, total: 18 }; await go(store, id);
    const rows = await store.getTelemetry(id); const stages = new Set(rows.map((r) => r.stage));
    for (const s of ['prompt_engineer', 'executor', 'refiner', 'council_technical', 'council_adversarial', 'council_completeness', 'final_judge']) assert.ok(stages.has(s), `falta telemetría de ${s}`);
    for (const r of rows) { assert.equal(r.prompt_tokens, 11); assert.equal(r.completion_tokens, 7); assert.equal(r.total_tokens, 18); assert.equal(r.usage_available, true); assert.ok(r.provider && r.model && r.attempt >= 1 && r.http_status === 200 && r.success === true && typeof r.latency_ms === 'number' && r.agent); }
    return { rows: rows.length, stages: [...stages] };
  });
  await S.test('U3', 'Sin uso del proveedor: tokens null y usage_available=false (no se estima)', cat, async () => {
    const { store, id } = await fresh(); await go(store, id); const rows = await store.getTelemetry(id);
    assert.ok(rows.length >= 7); for (const r of rows) { assert.equal(r.prompt_tokens, null); assert.equal(r.total_tokens, null); assert.equal(r.usage_available, false); }
  });
  await S.test('U4', 'Intentos fallidos y reintentos quedan registrados (HTTP 503, is_retry, fallback con chain_index>0)', cat, async () => {
    const { store, id } = await fresh(); mock.usage = { prompt: 3, completion: 2, total: 5 };
    mock.behave = ({ provider, agent }) => (provider === 'openrouter' && agent === 'refiner' ? { status: 503 } : null);
    await go(store, id); const rows = (await store.getTelemetry(id)).filter((r) => r.stage === 'refiner');
    const failed = rows.filter((r) => !r.success); assert.ok(failed.length >= 2 && failed.every((r) => r.http_status === 503 && r.provider === 'openrouter' && r.usage_available === false && r.outcome === 'http_error'));
    assert.ok(failed.some((r) => r.is_retry && r.attempt >= 2)); const ok = rows.find((r) => r.success); assert.equal(ok.provider, 'google'); assert.ok(ok.chain_index >= 1); assert.equal(ok.total_tokens, 5);
    return { refiner_attempts: rows.length, failed: failed.length };
  });
  await S.test('U5', 'Salida con esquema inválido: el intento se registra con su uso real y outcome=schema_invalid', cat, async () => {
    const { store, id } = await fresh(); mock.usage = { prompt: 9, completion: 1, total: 10 };
    mock.behave = ({ provider, agent, idx }) => (provider === 'groq' && agent === 'executor' && idx === 1 ? { text: '{"solution":"x"' } : null);
    await go(store, id); const rows = (await store.getTelemetry(id)).filter((r) => r.stage === 'executor'); const bad = rows.find((r) => r.outcome === 'schema_invalid');
    assert.ok(bad && bad.success === false && bad.total_tokens === 10 && bad.http_status === 200);
  });
  await S.test('U6', 'Fencing: recordTelemetry rechaza escrituras de un propietario sin lease vigente', cat, async () => {
    const { store, id } = await fresh(); const a = await store.acquireLease(id, 'A', 1); const fa = { owner: 'A', token: Number(a.lease_epoch) };
    await store.recordTelemetry({ execution_id: id, stage: 's', agent: 'a', provider: 'p', attempt: 1, success: true }, fa);
    await new Promise((r) => setTimeout(r, 1100)); await assert.rejects(() => store.recordTelemetry({ execution_id: id, stage: 's', agent: 'a', provider: 'p', attempt: 2, success: true }, fa), LeaseLostError);
    assert.equal((await store.getTelemetry(id)).length, 1);
  });
  let detail;
  await S.test('U7', 'GET /jobs/detail: resumen, agentes con proveedor/modelo/tokens, evaluadores, juez; "completed" con REJECTED no se presenta como aprobado', cat, async () => {
    mock.reset(); mock.usage = { prompt: 11, completion: 7, total: 18 }; mock.judgeOverride = { confirmed_errors: ['El algoritmo es incorrecto en el caso límite'] }; mock.evalOverride = { TECHNICAL: { critical_errors: ['El algoritmo es incorrecto en el caso límite'], verdict: 'REJECT', overall_score: 2 } };
    const gw = await startGateway({ insecureNoAuth: true, port: 0, internalPort: 0, env: { DATA_FILE: tmpFile() }, configOverrides: mock.overrides() }); const P = gw.publicPort;
    try {
      const { execution } = await gw.store.createOrGetExecution({ original_request: 'Petición <img src=x onerror=alert(1)>', idempotency_key: 'd1' }); await go(gw.store, execution.execution_id);
      const r = await call(P, 'GET', `/jobs/detail?id=${execution.execution_id}`); assert.equal(r.status, 200); detail = r.body;
      assert.equal(detail.overview.execution_status, 'completed'); assert.equal(detail.overview.final_verdict, 'REJECTED'); assert.match(detail.overview.verdict_note, /NO implica aprobación/);
      assert.equal(detail.evaluators.length, 3); const tech = detail.evaluators.find((e) => e.role === 'TECHNICAL'); assert.equal(tech.verdict, 'REJECT'); assert.deepEqual(tech.critical_errors, ['El algoritmo es incorrecto en el caso límite']); assert.equal(tech.usage.total_tokens, 18);
      const ex = detail.agents.find((a) => a.stage === 'executor'); assert.ok(ex.provider_used && ex.model_used); assert.equal(ex.usage.total_tokens, 18); assert.ok(detail.judge.gate_notes.some((n) => /R1/.test(n)));
      assert.equal(detail.telemetry.usage_total.complete, true); assert.equal((await call(P, 'GET', '/jobs/detail?id=zzz')).status, 400); assert.equal((await call(P, 'GET', '/jobs/detail?id=11111111-1111-4111-8111-111111111111')).status, 404);
      return { verdict: detail.overview.final_verdict, status: detail.overview.execution_status, total_tokens: detail.telemetry.usage_total.total_tokens };
    } finally { await gw.close(); }
  });
  await S.test('U8', 'Renderizado del detalle: escapa HTML, muestra NOT AVAILABLE sin tokens y separa estado de veredicto', cat, async () => {
    const html = renderJobDetail(detail); assert.ok(!html.includes('<img src=x'), 'HTML sin escapar'); assert.ok(html.includes('&lt;img src=x'));
    assert.match(html, /REJECTED/); assert.match(html, /completed/); assert.match(html, /Juez final/); assert.match(html, /Evaluaciones del Council/); assert.match(html, /Solución consolidada/); assert.match(html, /completado no significa aprobado/);
    const noTok = JSON.parse(JSON.stringify(detail)); for (const a of noTok.agents) a.usage = { prompt_tokens: 'NOT AVAILABLE', completion_tokens: 'NOT AVAILABLE', total_tokens: 'NOT AVAILABLE' }; assert.match(renderJobDetail(noTok), /NOT AVAILABLE/);
  });
  await mock.close(); return S.save();
};
if (require.main === module) module.exports().then((f) => process.exit(f ? 1 : 0));
