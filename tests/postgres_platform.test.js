'use strict';
// Telemetría, workstreams y pipeline multidisciplinar contra un PostgreSQL REAL (migración 04). Sale con código 3 si no hay BD de pruebas aislada.
const { startMock, suite, assert, tmpConfig, tmpFile } = require('./lib');
const { createStore, LeaseLostError } = require('../src/store');
const { runOrResumeExecution } = require('../src/orchestrator');
const { buildJobDetail } = require('../src/job_detail');

const URL_PG = process.env.TEST_DATABASE_URL || ''; const DB_OK = URL_PG && /\/[^/?]*test[^/?]*(\?|$)/i.test(URL_PG);
const DRONE = 'Diseña un dron con arquitectura electrónica, PCB, estructura mecánica 3D y firmware con sistema de control.';

module.exports = async function run() {
  const S = suite('postgres-platform'); const cat = 'integración con PostgreSQL real (proveedores simulados)';
  if (!DB_OK) { console.log('SKIP  TEST_DATABASE_URL no definido o sin "test" en el nombre'); S.results.push({ id: 'PGP0', desc: 'BD de pruebas aislada', category: cat, status: 'SKIPPED', evidence: 'TEST_DATABASE_URL ausente' }); S.save(); return 3; }
  const { Pool } = require('pg'); const pool = new Pool({ connectionString: URL_PG, max: 10 }); const store = createStore({ postgresPool: pool }); const mock = await startMock();
  await store.ensureSchema(); await store.ensureSchema();
  const mk = async (req) => (await store.createOrGetExecution({ original_request: req, idempotency_key: `pgp-${Math.random()}` })).execution;

  await S.test('PGP1', 'Migración 04 idempotente: tablas provider_telemetry/workstreams, columnas last_success_at/last_error_at/workstream_plan y CHECK de etapas ampliado', cat, async () => {
    const q = async (sql) => (await pool.query(sql)).rows; assert.equal((await q("select to_regclass('provider_telemetry') t, to_regclass('workstreams') w"))[0].t, 'provider_telemetry'); assert.equal((await q("select to_regclass('workstreams') w"))[0].w, 'workstreams');
    const cols = (await q("select column_name from information_schema.columns where table_name in ('provider_health','agent_executions')")).map((r) => r.column_name); for (const c of ['last_success_at', 'last_error_at', 'workstream_plan']) assert.ok(cols.includes(c), c);
    const e = await mk('x'); await store.updateExecution(e.execution_id, { current_stage: 'decomposition' }); await store.updateExecution(e.execution_id, { current_stage: 'workstreams' }); await assert.rejects(() => store.updateExecution(e.execution_id, { current_stage: 'inventada' }), /check/i);
  });
  await S.test('PGP2', 'Telemetría en PG: tokens nulos cuando no hay uso, enteros cuando existe, y fencing que rechaza al propietario antiguo', cat, async () => {
    const e = await mk('t'); const id = e.execution_id; await store.recordTelemetry({ execution_id: id, stage: 'executor', agent: 'executor', provider: 'groq', model: 'm', attempt: 1, chain_index: 0, latency_ms: 12, http_status: 200, success: true, outcome: 'success', prompt_tokens: 5, completion_tokens: 3, total_tokens: 8, usage_available: true, metadata: { usage_extra: { thoughts_tokens: 1 } } });
    await store.recordTelemetry({ execution_id: id, stage: 'executor', agent: 'executor', provider: 'groq', model: 'm', attempt: 2, is_retry: true, http_status: 503, success: false, outcome: 'http_error', error_message: 'x' });
    const rows = await store.getTelemetry(id); assert.equal(rows.length, 2); assert.equal(rows[0].total_tokens, 8); assert.equal(rows[0].usage_available, true); assert.equal(rows[1].total_tokens, null); assert.equal(rows[1].usage_available, false); assert.equal(rows[1].is_retry, true);
    const a = await store.acquireLease(id, 'A', 1); const fa = { owner: 'A', token: Number(a.lease_epoch) }; await store.recordTelemetry({ execution_id: id, stage: 's', agent: 'a', provider: 'p', attempt: 1, success: true }, fa);
    await new Promise((r) => setTimeout(r, 1300)); await assert.rejects(() => store.recordTelemetry({ execution_id: id, stage: 's', agent: 'a', provider: 'p', attempt: 2, success: true }, fa), LeaseLostError); assert.equal((await store.getTelemetry(id)).length, 3);
  });
  await S.test('PGP3', 'Workstreams en PG: upsert, orden por seq, JSONB intacto y fencing', cat, async () => {
    const e = await mk('w'); const id = e.execution_id; const base = { execution_id: id, objective: 'o', specialist: 's', dependencies: ['a'], acceptance_criteria: ['c'], required_inputs: ['i'] };
    await store.saveWorkstream({ ...base, workstream_id: 'b', seq: 1 }); await store.saveWorkstream({ ...base, workstream_id: 'a', seq: 0 }); await store.saveWorkstream({ ...base, workstream_id: 'a', seq: 0, status: 'completed', result: { output: { summary: 'ok' } }, external_tools_required: ['eda_kicad'], human_validation_required: true });
    const ws = await store.getWorkstreams(id); assert.deepEqual(ws.map((w) => w.workstream_id), ['a', 'b']); assert.equal(ws[0].status, 'completed'); assert.equal(ws[0].result.output.summary, 'ok'); assert.deepEqual(ws[0].external_tools_required, ['eda_kicad']); assert.deepEqual(ws[1].dependencies, ['a']); assert.equal(ws[0].human_validation_required, true);
    const a = await store.acquireLease(id, 'A', 1); const fa = { owner: 'A', token: Number(a.lease_epoch) }; await store.saveWorkstream({ ...base, workstream_id: 'c', seq: 2 }, fa); await new Promise((r) => setTimeout(r, 1300)); await assert.rejects(() => store.saveWorkstream({ ...base, workstream_id: 'd', seq: 3 }, fa), LeaseLostError); assert.equal((await store.getWorkstreams(id)).length, 3);
  });
  await S.test('PGP4', 'Pipeline multidisciplinar completo sobre PG: workstreams, telemetría con tokens, plan persistido, detalle del job y veredicto con compuerta WS1', cat, async () => {
    mock.reset(); mock.usage = { prompt: 10, completion: 5, total: 15 }; const cfg = mock.overrides({ CONFIG_PATH: tmpConfig() }); const e = await mk(DRONE); const id = e.execution_id;
    const r = await runOrResumeExecution({ executionId: id, store, configOverrides: cfg }); assert.equal(r.execution_status, 'completed'); assert.equal(r.final_verdict, 'APPROVED_WITH_RESERVATIONS'); assert.equal(r.workstream_plan.multidisciplinary, true); assert.equal(r.workstream_plan.workstreams_done, true);
    const ws = await store.getWorkstreams(id); assert.equal(ws.length, 6); assert.equal(ws.filter((w) => w.status === 'partial').length, 3); const tel = await store.getTelemetry(id); assert.ok(tel.length >= 13); assert.ok(tel.every((t) => t.total_tokens === 15));
    const d = buildJobDetail({ row: await store.getExecution(id), runs: await store.getEvaluatorRuns(id), events: await store.getEvents(id), telemetry: tel, workstreams: ws }); assert.equal(d.decomposition.workstreams.length, 6); assert.equal(d.overview.multidisciplinary, true); assert.equal(d.evaluators.length, 3); assert.equal(d.telemetry.usage_total.complete, true);
    const fileStore = createStore({ dataFilePath: tmpFile() }); const fe = (await fileStore.createOrGetExecution({ original_request: DRONE, idempotency_key: 'f' })).execution; mock.calls.length = 0; const fr = await runOrResumeExecution({ executionId: fe.execution_id, store: fileStore, configOverrides: cfg });
    const fws = await fileStore.getWorkstreams(fe.execution_id); assert.deepEqual(fws.map((w) => [w.workstream_id, w.status]), ws.map((w) => [w.workstream_id, w.status]), 'file y PG deben coincidir'); assert.equal(fr.final_verdict, r.final_verdict); return { pg_telemetry_rows: tel.length };
  });
  await mock.close(); await pool.end(); return S.save();
};
if (require.main === module) module.exports().then((f) => process.exit(f === 3 ? 3 : (f ? 1 : 0)));
module.exports.NOT_TESTED_CODE = 3;
