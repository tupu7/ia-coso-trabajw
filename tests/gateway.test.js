'use strict';
const http = require('node:http');
const { startMock, suite, assert, tmpFile } = require('./lib');
const { createStore } = require('../src/store');
const { startGateway } = require('../frontend/server');
const { runOrResumeExecution } = require('../src/orchestrator');

const call = (port, method, path, body, headers = {}) => new Promise((resolve, reject) => {
  const data = body === undefined ? null : (typeof body === 'string' ? body : JSON.stringify(body));
  const req = http.request({ host: '127.0.0.1', port, method, path, headers: { ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}), ...headers } }, (res) => {
    let raw = ''; res.on('data', (c) => (raw += c)); res.on('end', () => { let j = null; try { j = JSON.parse(raw); } catch {} resolve({ status: res.statusCode, body: j, headers: res.headers, raw }); });
  });
  req.on('error', reject); if (data) req.write(data); req.end();
});
const until = async (fn, ms = 20000) => { const t = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t > ms) throw new Error('timeout esperando condición'); await new Promise((r) => setTimeout(r, 100)); } };

module.exports = async function run() {
  const S = suite('gateway-sim');
  const cat = 'integración local (gateway HTTP real, proveedores simulados, store en archivo; sin Docker/n8n)';
  const mock = await startMock(); mock.reset();
  const dataFile = tmpFile();
  const mk = (extra = {}) => startGateway({ insecureNoAuth: true, port: 0, internalPort: 0, env: { DATA_FILE: dataFile, ...extra.env }, configOverrides: mock.overrides(), store: extra.store });
  let gw = await mk(); let P = gw.publicPort;
  const done = (id, port = P) => until(async () => { const r = await call(port, 'GET', `/jobs/status?id=${id}`); return r.body && r.body.status === 'completed' ? r : null; });

  await S.test('A1', 'API: códigos HTTP y validación de entradas', cat, async () => {
    assert.equal((await call(P, 'POST', '/jobs', { request: '' })).status, 400);
    assert.equal((await call(P, 'POST', '/jobs', '{malformado')).status, 400);
    assert.equal((await call(P, 'POST', '/jobs', { request: 'x'.repeat(50001) })).status, 400);
    assert.equal((await call(P, 'POST', '/jobs', { request: 'hola' }, { 'Idempotency-Key': '   ' })).status, 400);
    assert.equal((await call(P, 'GET', '/jobs/status?id=abc')).status, 400);
    assert.equal((await call(P, 'GET', '/jobs/status?id=11111111-1111-4111-8111-111111111111')).status, 404);
    assert.equal((await call(P, 'GET', '/nada')).status, 404);
    const big = await call(P, 'POST', '/jobs', 'x'.repeat(300 * 1024)); assert.equal(big.status, 413);
    const h = await call(P, 'GET', '/health'); assert.equal(h.status, 200); assert.equal(h.body.db, true);
    return { health: h.body };
  });
  let firstId;
  await S.test('T1g', 'POST /jobs -> 202, se procesa en segundo plano y GET /jobs/result entrega el veredicto', cat, async () => {
    const r = await call(P, 'POST', '/jobs', { request: 'Tarea uno' }, { 'Idempotency-Key': 'k-1' });
    assert.equal(r.status, 202); firstId = r.body.execution_id;
    const early = await call(P, 'GET', `/jobs/result?id=${firstId}`); assert.ok([200, 202].includes(early.status));
    await done(firstId);
    const res = await call(P, 'GET', `/jobs/result?id=${firstId}`);
    assert.equal(res.status, 200); assert.equal(res.body.final_result.final_verdict, 'APPROVED'); assert.equal(res.body.evaluator_results.length, 3);
    const list = await call(P, 'GET', '/jobs'); assert.ok(list.body.jobs.some((j) => j.execution_id === firstId));
    return { verdict: res.body.final_result.final_verdict, early_status: early.status };
  });
  await S.test('T11', 'Solicitudes duplicadas: misma Idempotency-Key o mismo texto sin clave -> mismo trabajo, ejecutado una vez', cat, async () => {
    mock.reset();
    const a = await call(P, 'POST', '/jobs', { request: 'Tarea dup' }, { 'Idempotency-Key': 'dup-1' });
    const b = await call(P, 'POST', '/jobs', { request: 'Tarea dup' }, { 'Idempotency-Key': 'dup-1' });
    assert.equal(a.status, 202); assert.equal(b.status, 200); assert.equal(b.body.duplicate, true); assert.equal(a.body.execution_id, b.body.execution_id);
    const c = await call(P, 'POST', '/jobs', { request: 'Sin clave' }); const d = await call(P, 'POST', '/jobs', { request: 'Sin clave' });
    assert.equal(c.status, 202); assert.equal(d.status, 200); assert.equal(c.body.execution_id, d.body.execution_id);
    await done(a.body.execution_id); await done(c.body.execution_id);
    assert.equal(mock.count((x) => x.agent === 'prompt_engineer'), 2, 'cada trabajo debe ejecutar el Prompt Engineer una sola vez');
    return { prompt_engineer_calls_for_4_posts: 2 };
  });
  await S.test('T11b', 'Repetir deliberadamente la misma petición con una Idempotency-Key nueva crea otro trabajo', cat, async () => {
    const a = await call(P, 'POST', '/jobs', { request: 'Tarea dup' }, { 'Idempotency-Key': 'dup-2' });
    assert.equal(a.status, 202); assert.notEqual(a.body.execution_id, (await call(P, 'POST', '/jobs', { request: 'Tarea dup' }, { 'Idempotency-Key': 'dup-1' })).body.execution_id);
    await done(a.body.execution_id);
  });
  await S.test('T10', 'Cierre del navegador: el cliente envía y corta la conexión sin leer la respuesta; el trabajo termina igual', cat, async () => {
    mock.reset(); mock.delayMs = 150;
    const key = 'close-' + Date.now(); const body = JSON.stringify({ request: 'Tarea con cierre de conexión' });
    await new Promise((resolve) => { const req = http.request({ host: '127.0.0.1', port: P, method: 'POST', path: '/jobs', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), 'Idempotency-Key': key } }); req.on('error', () => {}); req.write(body); req.end(); setTimeout(() => { req.destroy(); resolve(); }, 30); });
    const row = await until(async () => (await createStore({ dataFilePath: dataFile }).listExecutions(50)).find((r) => r.idempotency_key === `key:${key}`));
    const fin = await done(row.execution_id); mock.delayMs = 0;
    return { execution_id: row.execution_id, status: fin.body.status };
  });
  await S.test('T12', 'Reinicio del servicio: un gateway nuevo sobre el mismo almacenamiento conserva trabajos y resultados', cat, async () => {
    const before = (await call(P, 'GET', `/jobs/result?id=${firstId}`)).body.final_result;
    await gw.close(); gw = await mk(); P = gw.publicPort;
    const after = await call(P, 'GET', `/jobs/result?id=${firstId}`);
    assert.equal(after.status, 200); assert.deepEqual(after.body.final_result, before);
    return { restored_execution: firstId, verdict: after.body.final_result.final_verdict };
  });
  await S.test('T9g', 'Interrupción a mitad + POST /recover?id= reanuda sin repetir etapas ya completadas', cat, async () => {
    mock.reset(); const store = createStore({ dataFilePath: dataFile });
    const { execution } = await store.createOrGetExecution({ original_request: 'Tarea interrumpida', idempotency_key: 'int-1' }); const id = execution.execution_id;
    await assert.rejects(runOrResumeExecution({ executionId: id, store, configOverrides: mock.overrides(), testHooks: { abortAfterStage: 'refiner' } }), /Simulated crash/);
    const pe0 = mock.count((c) => c.agent === 'prompt_engineer'), ex0 = mock.count((c) => c.agent === 'executor'), rf0 = mock.count((c) => c.agent === 'refiner');
    const rec = await call(P, 'POST', `/recover?id=${id}`); assert.equal(rec.status, 202);
    await done(id);
    assert.equal(mock.count((c) => c.agent === 'prompt_engineer'), pe0); assert.equal(mock.count((c) => c.agent === 'executor'), ex0); assert.equal(mock.count((c) => c.agent === 'refiner'), rf0);
    return { repeated_stage_calls: 0, resumed_at: 'council' };
  });
  await S.test('S1', 'Seguridad: CORS solo para orígenes configurados; sin cabeceras abiertas por defecto', cat, async () => {
    const r1 = await call(P, 'GET', '/health', undefined, { Origin: 'http://evil.example' }); assert.equal(r1.headers['access-control-allow-origin'], undefined);
    const g2 = await mk({ env: { CORS_ORIGINS: 'http://localhost:8080' } });
    const r2 = await call(g2.publicPort, 'GET', '/health', undefined, { Origin: 'http://localhost:8080' }); assert.equal(r2.headers['access-control-allow-origin'], 'http://localhost:8080');
    const r3 = await call(g2.publicPort, 'GET', '/health', undefined, { Origin: 'http://evil.example' }); assert.equal(r3.headers['access-control-allow-origin'], undefined);
    await g2.close(); assert.ok(!/GEMINI|GROQ|OPENROUTER|test-key/.test(JSON.stringify((await call(P, 'GET', '/jobs')).body)));
  });
  await S.test('I3', 'API interna para n8n (opción A): /internal/jobs, /status y /result ejecutan el pipeline completo en el gateway; no existen endpoints de etapas', cat, async () => {
    mock.reset(); const I = gw.internalPort;
    const c = await call(I, 'POST', '/internal/jobs', { request: 'Tarea desde n8n' }, { 'Idempotency-Key': 'int-1' }); assert.equal(c.status, 202); const id = c.body.execution_id;
    await until(async () => { const r = await call(I, 'GET', `/internal/jobs/status?id=${id}`); return r.body && r.body.status === 'completed' ? r : null; });
    const res = await call(I, 'GET', `/internal/jobs/result?id=${id}`); assert.equal(res.status, 200); assert.ok(res.body.final_result);
    const dup = await call(I, 'POST', '/internal/jobs', { request: 'Tarea desde n8n' }, { 'Idempotency-Key': 'int-1' }); assert.equal(dup.status, 200); assert.equal(dup.body.duplicate, true);
    assert.equal((await call(I, 'POST', '/internal/stages/executor', { execution_id: id })).status, 404); assert.equal((await call(I, 'POST', `/internal/executions/${id}/next`, {})).status, 404);
    assert.equal(mock.count((x) => x.agent === 'prompt_engineer'), 1); return { final_verdict: res.body.final_verdict };
  });
  await gw.close(); await mock.close();
  return S.save();
};
if (require.main === module) module.exports().then((f) => process.exit(f ? 1 : 0));
