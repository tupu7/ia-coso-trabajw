'use strict';
// Fencing contra PostgreSQL REAL (no simulado). Usa un SCHEMA temporal propio; no toca tablas reales. Sin TEST_DATABASE_URL: PENDIENTE (exit 3).
const fs = require('node:fs'); const path = require('node:path'); const crypto = require('node:crypto');
const results = []; const rec = (id, desc, ok, ev) => { results.push({ id, desc, status: ok ? 'PASS' : 'FAIL', evidence: ev }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${id} ${desc}${ok ? '' : '  ' + JSON.stringify(ev)}`); };
const ids = ['PF1', 'PF2', 'PF3', 'PF4'];
const save = () => { fs.mkdirSync(path.join(__dirname, 'results'), { recursive: true }); fs.writeFileSync(path.join(__dirname, 'results', 'postgres-fencing.json'), JSON.stringify({ generated_at: new Date().toISOString(), node: process.version, results }, null, 2)); };
const URL_ = process.env.TEST_DATABASE_URL;
if (!URL_) { for (const id of ids) results.push({ id, desc: 'fencing PostgreSQL real', status: 'SKIPPED', evidence: 'TEST_DATABASE_URL no definido; NO se ejecutó' }); save(); console.log('NOT TESTED: sin PostgreSQL (TEST_DATABASE_URL). Use scripts/pg_test.ps1'); process.exit(3); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  const { Pool } = require('pg'); const { createStore, LeaseLostError } = require('../src/store');
  const schema = 'council_fence_' + crypto.randomBytes(4).toString('hex'); const admin = new Pool({ connectionString: URL_, max: 2 });
  await admin.query(`CREATE SCHEMA ${schema}`); const pool = new Pool({ connectionString: URL_, max: 30, options: `-c search_path=${schema}` });
  try {
    for (const f of ['01_schema.sql', '02_lease_and_recovery.sql']) await pool.query(fs.readFileSync(path.join(__dirname, '..', 'db', 'init', f), 'utf8'));
    const store = createStore({ postgresPool: pool }); const mk = async (k) => (await store.createOrGetExecution({ original_request: 'x', idempotency_key: k })).execution;
    { const e = await mk('pf1'); const r = await Promise.all(Array.from({ length: 20 }, (_, i) => store.acquireLease(e.execution_id, 'o' + i, 30))); const w = r.filter(Boolean);
      rec('PF1', '20 procesos piden el lease a la vez: gana uno solo y su fencing token es 1', w.length === 1 && Number(w[0].lease_epoch) === 1, { winners: w.length, token: w[0] && w[0].lease_epoch }); }
    { const e = await mk('pf2'); const a = await store.acquireLease(e.execution_id, 'A', 1); const fa = { owner: 'A', token: Number(a.lease_epoch) }; await store.updateExecution(e.execution_id, { current_stage: 'executor' }, fa); await sleep(1200);
      const b = await store.acquireLease(e.execution_id, 'B', 30); const fb = { owner: 'B', token: Number(b.lease_epoch) };
      let r1 = null, r2 = null; try { await store.updateExecution(e.execution_id, { current_stage: 'STALE' }, fa); } catch (x) { r1 = x; } try { await store.saveEvaluatorRun({ execution_id: e.execution_id, evaluator_role: 'TECHNICAL', provider: 'google', model: 'm', status: 'success' }, fa); } catch (x) { r2 = x; }
      await store.updateExecution(e.execution_id, { current_stage: 'refiner' }, fb); const row = await store.getExecution(e.execution_id); const runs = await store.getEvaluatorRuns(e.execution_id);
      rec('PF2', 'Propietario antiguo rechazado en updateExecution y saveEvaluatorRun; el nuevo escribe; token 2', r1 instanceof LeaseLostError && r2 instanceof LeaseLostError && row.current_stage === 'refiner' && runs.length === 0 && Number(b.lease_epoch) === 2, { stage: row.current_stage, evaluator_rows: runs.length, token: b.lease_epoch }); }
    { let stale = 0; const N = 25;
      for (let i = 0; i < N; i++) { const e = await mk('pf3-' + i); const a = await store.acquireLease(e.execution_id, 'A', 1); const fa = { owner: 'A', token: Number(a.lease_epoch) }; await sleep(1050);
        const [bRes, aRes] = await Promise.all([store.acquireLease(e.execution_id, 'B', 30), store.saveEvaluatorRun({ execution_id: e.execution_id, evaluator_role: 'TECHNICAL', provider: 'google', model: 'm', status: 'success' }, fa).then(() => 'wrote', (x) => (x instanceof LeaseLostError ? 'rejected' : 'error:' + x.message))]);
        const rows = await store.getEvaluatorRuns(e.execution_id); if (aRes === 'wrote' && bRes) { /* A escribió justo ANTES de que B tomara: permitido si el lease de A seguía vigente; no puede ocurrir porque expiró */ stale++; } if (aRes.startsWith('error')) stale += 100; if (aRes === 'rejected' && rows.length) stale++; }
      rec('PF3', `${N} carreras reales (A escribe mientras B toma el lease expirado): A nunca escribe tras expirar`, stale === 0, { violations: stale }); }

    { const e = await mk('pf4'); const a = await store.acquireLease(e.execution_id, 'A', 1); const fa = { owner: 'A', token: Number(a.lease_epoch) }; await sleep(1200);
      const b = await store.acquireLease(e.execution_id, 'B', 30); const fb = { owner: 'B', token: Number(b.lease_epoch) };
      let errA = null; try { await store.appendEvent({ execution_id: e.execution_id, stage: 'executor', event_type: 'test', message: 'stale write' }, fa); } catch (x) { errA = x; }
      await store.appendEvent({ execution_id: e.execution_id, stage: 'executor', event_type: 'test', message: 'fresh write' }, fb);
      const evs = await store.getEvents(e.execution_id);
      rec('PF4', 'Propietario antiguo rechazado en appendEvent con lease expirado; el nuevo propietario escribe con éxito', errA instanceof LeaseLostError && evs.length === 1 && evs[0].message === 'fresh write', { error_a: errA?.message, events_count: evs.length, message: evs[0]?.message }); }
  } finally { await pool.end().catch(() => {}); await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {}); await admin.end(); }
  save(); const bad = results.filter((r) => r.status === 'FAIL').length; console.log(`\n${results.length - bad}/${results.length} (PostgreSQL REAL)`); process.exit(bad ? 1 : 0);
})().catch((e) => { results.push({ id: 'PF-ERR', desc: 'error de ejecución', status: 'FAIL', evidence: String(e.stack || e).slice(0, 600) }); save(); console.error(e); process.exit(2); });
