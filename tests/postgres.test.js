'use strict';
// Pruebas contra un PostgreSQL REAL con db/init/01_schema.sql + 02_lease_and_recovery.sql. Proveedores simulados.
const { startMock, suite, assert } = require('./lib');
const { createStore } = require('../src/store');
const { startGateway } = require('../frontend/server');
const { runOrResumeExecution } = require('../src/orchestrator');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const URL_PG = process.env.TEST_DATABASE_URL || '';
// Strict check: database name must contain "test" and NOT be a production db name
const isTestDb = /\/[^/?]*test[^/?]*(\?|$)/i.test(URL_PG);
const DB_OK = URL_PG && isTestDb;

const call = (port, method, path, body, headers = {}) => new Promise((resolve, reject) => {
  const data = body === undefined ? null : JSON.stringify(body);
  const req = http.request({ host: '127.0.0.1', port, method, path, headers: { ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}), ...headers } }, (res) => {
    let raw = ''; res.on('data', (c) => (raw += c)); res.on('end', () => { let j = null; try { j = JSON.parse(raw); } catch {} resolve({ status: res.statusCode, body: j }); });
  }); req.on('error', reject); if (data) req.write(data); req.end();
});
const until = async (fn, ms = 20000) => { const t = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t > ms) throw new Error('timeout'); await new Promise((r) => setTimeout(r, 100)); } };

module.exports = async function run() {
  const S = suite('postgres-real');
  const cat = 'integración con PostgreSQL real (sin Docker/n8n; proveedores simulados)';
  if (!DB_OK) {
    S.results.push({ id: 'PG0', desc: 'PostgreSQL de pruebas configurado y aislado', category: cat, status: 'SKIPPED', evidence: 'TEST_DATABASE_URL no definido o la base no contiene "test" en su nombre (protección obligatoria contra truncado accidental). NO se ejecutó.' });
    console.log('SKIP  PostgreSQL test database not isolated/configured');
    return S.save();
  }
  const { Pool } = require('pg');
  let pool = new Pool({ connectionString: URL_PG });
  try { await pool.query('SELECT 1'); } catch (e) {
    S.results.push({ id: 'PG0', desc: 'PostgreSQL disponible', category: cat, status: 'SKIPPED', evidence: `No hay PostgreSQL en ${URL_PG.replace(/:[^:@]*@/, ':***@')}: ${e.message}` });
    console.log('SKIP  PostgreSQL not reachable');
    await pool.end().catch(() => {});
    return S.save();
  }

  const mock = await startMock();

  // Apply 01_schema.sql and 02_lease_and_recovery.sql in correct order
  const schema01 = fs.readFileSync(path.join(__dirname, '..', 'db', 'init', '01_schema.sql'), 'utf8');
  const schema02 = fs.readFileSync(path.join(__dirname, '..', 'db', 'init', '02_lease_and_recovery.sql'), 'utf8');
  await pool.query(schema01);
  await pool.query(schema02);

  const reset = async () => {
    await pool.query('TRUNCATE agent_executions CASCADE');
    await pool.query("UPDATE provider_health SET circuit_state='CLOSED', consecutive_failures=0, opened_until=NULL, daily_requests=0, quota_date=CURRENT_DATE, last_error=NULL");
    mock.reset();
  };

  let store = createStore({ postgresPool: pool });
  await store.ensureSchema();

  const newJob = async (text = 'Tarea PG') => (await store.createOrGetExecution({ original_request: text, idempotency_key: 'pg-' + Math.random() })).execution.execution_id;

  await S.test('PG1', 'Migración idempotente: ensureSchema + 01_schema.sql + 02_lease_and_recovery.sql ejecutados múltiples veces sin error', cat, async () => {
    await pool.query(schema01);
    await pool.query(schema02);
    await store.ensureSchema();
    await store.ensureSchema();
    const c = await pool.query("SELECT column_name FROM information_schema.columns WHERE table_name='agent_executions' AND column_name IN ('lease_owner','lease_until','lease_epoch')");
    assert.equal(c.rowCount, 3);
  });

  await S.test('PG2', 'T1 real: ejecución completa de los 7 agentes persistida en tablas reales (respeta los CHECK del esquema)', cat, async () => {
    await reset(); const id = await newJob();
    const r = await runOrResumeExecution({ executionId: id, store, configOverrides: mock.overrides() });
    assert.equal(r.execution_status, 'completed'); assert.equal(r.final_verdict, 'APPROVED');
    const ev = await pool.query('SELECT evaluator_role, status, provider FROM evaluator_runs WHERE execution_id=$1 ORDER BY evaluator_role', [id]); assert.equal(ev.rowCount, 3);
    const events = await pool.query("SELECT count(*)::int n FROM execution_events WHERE execution_id=$1 AND event_type='stage_provider_success'", [id]); assert.equal(events.rows[0].n, 7);
    return { evaluators: ev.rows, success_events: events.rows[0].n };
  });

  await S.test('PG3', 'Cuota atómica: 30 reservas concurrentes de OpenRouter con límite 5 -> exactamente 5 (SQL real)', cat, async () => {
    await reset(); await store.getProviderHealth('openrouter', 5);
    const rs = await Promise.all(Array.from({ length: 30 }, () => store.reserveProviderCall('openrouter', 5)));
    assert.equal(rs.filter((r) => r.allowed).length, 5);
    assert.equal((await pool.query("SELECT daily_requests FROM provider_health WHERE provider='openrouter'")).rows[0].daily_requests, 5);
  });

  await S.test('PG4', 'Reinicio de día: la cuota se reinicia atómicamente cuando quota_date es anterior', cat, async () => {
    await reset(); await pool.query("UPDATE provider_health SET daily_requests=5, quota_date=CURRENT_DATE-1, daily_limit=5 WHERE provider='openrouter'");
    const r = await store.reserveProviderCall('openrouter', 5); assert.equal(r.allowed, true); assert.equal(r.row.daily_requests, 1);
  });

  await S.test('PG5', 'Circuit breaker atómico: 20 fallos concurrentes con umbral 5 -> contador exacto 20 y circuito OPEN con cooldown', cat, async () => {
    await reset();
    await Promise.all(Array.from({ length: 20 }, () => store.recordProviderFailure('groq', { threshold: 5, cooldownSec: 300, error: 'x' })));
    const h = (await pool.query("SELECT * FROM provider_health WHERE provider='groq'")).rows[0];
    assert.equal(h.consecutive_failures, 20); assert.equal(h.circuit_state, 'OPEN'); assert.ok(new Date(h.opened_until).getTime() > Date.now());
    await store.recordProviderSuccess('groq'); assert.equal((await pool.query("SELECT circuit_state FROM provider_health WHERE provider='groq'")).rows[0].circuit_state, 'CLOSED');
  });

  await S.test('PG6', 'Lease con carrera: 10 procesos intentan tomar el mismo job -> solo uno gana', cat, async () => {
    await reset(); const id = await newJob();
    const rs = await Promise.all(Array.from({ length: 10 }, (_, i) => store.acquireLease(id, 'proc-' + i, 600)));
    assert.equal(rs.filter(Boolean).length, 1);
    const winner = rs.find(Boolean).lease_owner;
    await pool.query("UPDATE agent_executions SET lease_until = NOW() - interval '1 second' WHERE execution_id=$1", [id]);
    assert.ok(await store.acquireLease(id, 'proc-new', 600)); return { first_winner: winner };
  });

  await S.test('PG7', 'T9 real: interrupción + reinicio simulado (nuevo Pool y nuevo store) reanuda sin repetir etapas', cat, async () => {
    await reset(); const id = await newJob();
    await assert.rejects(runOrResumeExecution({ executionId: id, store, configOverrides: mock.overrides(), testHooks: { abortAfterStage: 'executor' } }), /Simulated crash/);
    const n = (a) => mock.count((c) => c.agent === a); const before = { pe: n('prompt_engineer'), ex: n('executor') };
    await pool.end(); pool = new Pool({ connectionString: URL_PG }); store = createStore({ postgresPool: pool });
    const row = await store.getExecution(id); assert.equal(row.execution_status, 'interrupted'); assert.ok(row.executor_output);
    const r = await runOrResumeExecution({ executionId: id, store, configOverrides: mock.overrides() });
    assert.equal(r.execution_status, 'completed'); assert.equal(n('prompt_engineer'), before.pe); assert.equal(n('executor'), before.ex);
    return { repeated_calls: 0 };
  });

  await S.test('PG8', 'Council paralelo con BD real: las 3 ramas se solapan y la cuota/circuitos no pierden incrementos', cat, async () => {
    await reset(); const id = await newJob(); mock.behave = ({ agent }) => (agent === 'council' ? { delay: 400 } : null);
    await runOrResumeExecution({ executionId: id, store, configOverrides: mock.overrides() });
    const c = mock.calls.filter((x) => x.agent === 'council'); assert.ok(Math.max(...c.map((x) => x.t0)) < Math.min(...c.map((x) => x.t1)));
    const totalReq = (await pool.query('SELECT sum(daily_requests)::int s FROM provider_health')).rows[0].s;
    assert.equal(totalReq, mock.calls.length, 'el contador total debe igualar las llamadas reales'); return { counter_total: totalReq, real_calls: mock.calls.length };
  });

  await S.test('PG9', 'Gateway + PostgreSQL: POST /jobs, polling, cierre del gateway y nuevo gateway con otro pool conserva el resultado', cat, async () => {
    await reset(); let gw = await startGateway({ insecureNoAuth: true, port: 0, internalPort: 0, env: { GATEWAY_MODE: 'standalone' }, configOverrides: mock.overrides(), store });
    const r = await call(gw.publicPort, 'POST', '/jobs', { request: 'gateway pg' }, { 'Idempotency-Key': 'gw-pg-1' }); assert.equal(r.status, 202); const id = r.body.execution_id;
    const dup = await call(gw.publicPort, 'POST', '/jobs', { request: 'gateway pg' }, { 'Idempotency-Key': 'gw-pg-1' }); assert.equal(dup.status, 200); assert.equal(dup.body.execution_id, id);
    await until(async () => (await call(gw.publicPort, 'GET', `/jobs/status?id=${id}`)).body.status === 'completed');
    const before = (await call(gw.publicPort, 'GET', `/jobs/result?id=${id}`)).body.final_result; await gw.close();
    const pool2 = new Pool({ connectionString: URL_PG }); const gw2 = await startGateway({ insecureNoAuth: true, port: 0, internalPort: 0, env: { GATEWAY_MODE: 'standalone' }, configOverrides: mock.overrides(), store: createStore({ postgresPool: pool2 }) });
    const after = await call(gw2.publicPort, 'GET', `/jobs/result?id=${id}`); assert.deepEqual(after.body.final_result, before);
    assert.equal((await pool.query('SELECT count(*)::int n FROM agent_executions')).rows[0].n, 1); await gw2.close(); await pool2.end();
    pool = new Pool({ connectionString: URL_PG }); store = createStore({ postgresPool: pool });
  });

  await S.test('PG10', 'Recuperación en PostgreSQL: un job "processing" con lease vencido se detecta y se reanuda vía /recover', cat, async () => {
    await reset(); const id = await newJob('job colgado');
    await store.acquireLease(id, 'proceso-muerto', 600); await store.updateExecution(id, { execution_status: 'processing' });
    assert.equal((await store.findInterruptedExecutions({ staleSec: 0 })).length, 0, 'con lease vigente no se debe recuperar');
    await pool.query('ALTER TABLE agent_executions DISABLE TRIGGER trg_agent_executions_updated_at');
    await pool.query("UPDATE agent_executions SET lease_until = NOW() - interval '1 minute', updated_at = NOW() - interval '10 minutes' WHERE execution_id=$1", [id]);
    await pool.query('ALTER TABLE agent_executions ENABLE TRIGGER trg_agent_executions_updated_at');
    assert.equal((await store.findInterruptedExecutions({ staleSec: 120 })).length, 1);
    const gw = await startGateway({ insecureNoAuth: true, port: 0, internalPort: 0, env: { GATEWAY_MODE: 'standalone' }, configOverrides: mock.overrides(), store });
    const rec = await call(gw.publicPort, 'POST', '/recover'); assert.equal(rec.body.recovered.length, 1);
    await until(async () => (await store.getExecution(id)).execution_status === 'completed'); await gw.close();
  });

  await mock.close(); await pool.end();
  return S.save();
};
if (require.main === module) module.exports().then((f) => process.exit(f ? 1 : 0));
