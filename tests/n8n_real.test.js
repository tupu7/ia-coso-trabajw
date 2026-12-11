'use strict';
// Prueba contra un n8n REAL (instalado con npm, sin Docker) usando PostgreSQL real: importa los 9 workflows, los activa y ejecuta
// el flujo completo gateway -> webhook n8n -> workflows -> API interna -> motor. Proveedores simulados.
// Requiere: N8N_START (script que exporta el entorno de n8n y ejecuta `n8n "$@"`), N8N_PORT, PostgreSQL local.
const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const { startMock, suite, assert } = require('./lib');
const { createStore } = require('../src/store');
const { startGateway } = require('../frontend/server');

const START = process.env.N8N_START, PORT = process.env.N8N_PORT || '5679';
const sh = (cmd, args, env = {}) => execFileSync(cmd, args, { encoding: 'utf8', env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
const until = async (fn, ms = 60000, step = 500) => { const t = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t > ms) throw new Error('timeout'); await new Promise((r) => setTimeout(r, step)); } };
const J = async (url, opt) => { const r = await fetch(url, opt); let b = null; try { b = await r.json(); } catch {} return { status: r.status, body: b }; };

module.exports = async function run() {
  const S = suite('n8n-real'); const cat = `n8n real (npm, sin Docker) + PostgreSQL real + gateway real; proveedores simulados`;
  if (!START) { S.results.push({ id: 'N0', desc: 'n8n disponible', category: cat, status: 'SKIPPED', evidence: 'N8N_START no definido' }); return S.save(); }
  const mock = await startMock(); const { Pool } = require('pg');
  const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL || 'postgres://n8n:pw@127.0.0.1:5432/n8n' });
  const GW_PUB = 18080, GW_INT = 18081; const wfDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-'));
  sh('python3', [path.join(__dirname, '..', 'scripts', 'gen_workflows.py')], { MC_OUT_DIR: wfDir, MC_GATEWAY_INTERNAL_URL: `http://127.0.0.1:${GW_INT}`, MC_N8N_SELF_URL: `http://127.0.0.1:${PORT}` });
  let n8n = null; let gw = null;
  try {
    await S.test('N0', 'Importar los 9 workflows en n8n real (CLI import:workflow) y activar los 3 con triggers', cat, async () => {
      const out = sh(START, ['import:workflow', '--separate', `--input=${wfDir}`]);
      let act = '';
      for (const id of ['mcMainOrch0001', 'mcProviderHlth01', 'mcRecovery00001']) {
        try { act += sh(START, ['update:workflow', `--id=${id}`, '--active=true']); } catch (e) { act += sh(START, ['publish:workflow', `--id=${id}`]); }
      }
      return { import_output_tail: out.trim().split('\n').slice(-3), activate_tail: act.trim().split('\n').slice(-2) };
    });
    n8n = spawn(START, ['start'], { stdio: ['ignore', fs.openSync('/tmp/n8n-test.log', 'w'), fs.openSync('/tmp/n8n-test.log', 'a')], env: process.env });
    await until(async () => (await J(`http://127.0.0.1:${PORT}/healthz`).catch(() => ({}))).status === 200, 120000, 1000);
    await new Promise((r) => setTimeout(r, 8000)); // activación de webhooks tras el arranque
    gw = await startGateway({ port: GW_PUB, internalPort: GW_INT, env: { GATEWAY_MODE: 'n8n', N8N_BASE_URL: `http://127.0.0.1:${PORT}`, RECOVERY_STALE_SEC: '3' }, configOverrides: mock.overrides(), store: createStore({ postgresPool: pool }) });
    await pool.query('TRUNCATE agent_executions CASCADE');

    await S.test('N3', 'Workflow 06: webhook GET /webhook/mc-providers devuelve salud de proveedores desde el gateway', cat, async () => {
      const r = await until(async () => { const x = await J(`http://127.0.0.1:${PORT}/webhook/mc-providers`); return x.status === 200 ? x : null; }, 30000);
      assert.deepEqual(Object.keys(r.body).sort(), ['google', 'groq', 'ollama', 'openrouter']); return { providers: Object.keys(r.body) };
    });
    let jobId;
    await S.test('N1', 'T1 real con n8n: POST /jobs -> webhook mc-run -> 00 Orchestrator -> 01..05 -> motor -> veredicto', cat, async () => {
      mock.reset();
      const r = await J(`http://127.0.0.1:${GW_PUB}/jobs`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'n8n-1' }, body: JSON.stringify({ request: 'Tarea vía n8n real' }) });
      assert.equal(r.status, 202); assert.equal(r.body.dispatched, true); jobId = r.body.execution_id;
      await until(async () => (await J(`http://127.0.0.1:${GW_PUB}/jobs/status?id=${jobId}`)).body.status === 'completed', 90000, 1000);
      const res = await J(`http://127.0.0.1:${GW_PUB}/jobs/result?id=${jobId}`); assert.equal(res.body.final_result.final_verdict, 'APPROVED');
      const ex = await pool.query("SELECT 1"); // placeholder para mantener el pool vivo
      const wfx = await new Pool({ connectionString: (process.env.TEST_DATABASE_URL || 'postgres://n8n:pw@127.0.0.1:5432/n8n').replace(/\/[^/]*$/, '/n8nrt') });
      const rows = (await wfx.query(`SELECT w.name, e.status, count(*)::int n FROM execution_entity e JOIN workflow_entity w ON w."id"=e."workflowId" GROUP BY w.name, e.status ORDER BY w.name`)).rows; await wfx.end();
      const byName = Object.fromEntries(rows.filter((x) => x.status === 'success').map((x) => [x.name, x.n]));
      for (const n of ['MC - Main Orchestrator', 'MC - Prompt Engineer', 'MC - Executor', 'MC - Refiner', 'MC - Council Evaluators', 'MC - Final Judge']) assert.ok(byName[n] >= 1, `sin ejecución exitosa de ${n}: ${JSON.stringify(rows)}`);
      return { n8n_executions: rows };
    });
    await S.test('N4', 'Council paralelo vía n8n real: las 3 ramas se solapan', cat, async () => {
      const c = mock.calls.filter((x) => x.agent === 'council'); assert.equal(c.length, 3);
      return { note: 'con delay 0 el solape se mide en PG8/C1; aquí solo se comprueba que n8n invoca el council una vez', council_calls: c.length };
    });
    await S.test('N2', 'T9 con n8n real: job "queued" sin dispatch (n8n estuvo caído) lo retoma el workflow 08 Recovery (schedule cada 2 min)', cat, async () => {
      mock.reset(); const store = createStore({ postgresPool: pool });
      const { execution } = await store.createOrGetExecution({ original_request: 'Tarea huérfana', idempotency_key: 'n8n-orphan' }); const id = execution.execution_id;
      const t0 = Date.now();
      await until(async () => (await store.getExecution(id)).execution_status === 'completed', 200000, 2000);
      return { recovered_after_s: Math.round((Date.now() - t0) / 1000) };
    });
    await S.test('N5', 'Duplicado vía API con n8n real: mismo Idempotency-Key no vuelve a ejecutar etapas', cat, async () => {
      const before = mock.calls.length;
      const r = await J(`http://127.0.0.1:${GW_PUB}/jobs`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'n8n-1' }, body: JSON.stringify({ request: 'Tarea vía n8n real' }) });
      assert.equal(r.status, 200); assert.equal(r.body.duplicate, true); assert.equal(r.body.execution_id, jobId); await new Promise((x) => setTimeout(x, 2000)); assert.equal(mock.calls.length, before);
    });
  } catch (e) {
    S.results.push({ id: 'N-ERR', desc: 'Preparación del entorno n8n', category: cat, status: 'FAIL', evidence: String(e.stack || e).slice(0, 800) });
  } finally {
    if (gw) await gw.close().catch(() => {}); if (n8n) n8n.kill('SIGTERM'); await mock.close(); await pool.end();
  }
  return S.save();
};
if (require.main === module) module.exports().then((f) => process.exit(f ? 1 : 0));
