'use strict';
// Pruebas del gateway REAL (HTTP real en localhost) con un RUNNER SIMULADO y store de ARCHIVO. No ejecutan el motor de IA ni PostgreSQL.
const assert = require('node:assert/strict'); const fs = require('node:fs'); const path = require('node:path'); const os = require('node:os');
const { createStore } = require('../src/store'); const { startGateway } = require('../frontend/server');
const results = []; const rec = (id, desc, ok, ev) => { results.push({ id, desc, status: ok ? 'PASS' : 'FAIL', evidence: ev }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${id} ${desc}${ok ? '' : '  ' + JSON.stringify(ev)}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mk = () => createStore({ dataFilePath: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'gw-')), 's.json') });
const J = async (url, opt) => { const r = await fetch(url, opt); let b = null; try { b = await r.json(); } catch {} return { status: r.status, body: b }; };
const post = (g, body, key, raw) => J(`http://127.0.0.1:${g.port}/jobs`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(key ? { 'Idempotency-Key': key } : {}) }, body: raw ?? JSON.stringify(body) });
function fakeRunner({ ms = 50, fail = false } = {}) { const calls = []; const fn = async ({ executionId, store }) => { calls.push(executionId); await store.updateExecution(executionId, { execution_status: 'processing' });
  await sleep(ms); if (fail) { await store.updateExecution(executionId, { execution_status: 'failed', current_stage: 'failed', error_logs: [{ message: 'boom' }] }); throw new Error('boom'); }
  await store.updateExecution(executionId, { execution_status: 'completed', current_stage: 'completed', final_verdict: 'APPROVED', final_result: { final_verdict: 'APPROVED' } }); }; fn.calls = calls; return fn; }

(async () => {
  { const store = mk(); const r = fakeRunner(); const g = await startGateway({ port: 0, store, runner: r }); const base = `http://127.0.0.1:${g.port}`;
    const a = await post(g, { request: '' }); const b = await post(g, null, null, '{no json'); const c = await post(g, { request: 'x'.repeat(50001) }); const d = await post(g, { request: 'ok' }, 'bad key con espacios');
    const big = await post(g, { request: 'x'.repeat(1_200_000) }).catch((e) => ({ status: 'ERR:' + e.cause?.code }));
    const s1 = await J(`${base}/jobs/status?id=nope`); const s2 = await J(`${base}/jobs/status?id=00000000-0000-4000-8000-000000000000`); const nf = await J(`${base}/xyz`);
    rec('G1', 'Validación y códigos HTTP: 400 (vacío, JSON roto, >50000, clave inválida, id inválido), 404 (id/ruta), 413 (cuerpo >1 MB)',
      [a.status, b.status, c.status, d.status, s1.status].every((x) => x === 400) && s2.status === 404 && nf.status === 404 && (big.status === 413 || String(big.status).startsWith('ERR:')), { a: a.status, b: b.status, c: c.status, d: d.status, big: big.status, s1: s1.status, s2: s2.status, nf: nf.status });
    await g.close(); }
  { const store = mk(); const r = fakeRunner({ ms: 20 }); const g = await startGateway({ port: 0, store, runner: r });
    const a = await post(g, { request: 'tarea' }, 'k1'); const b = await post(g, { request: 'tarea' }, 'k1'); const c = await post(g, { request: 'tarea' }, 'k2'); const d1 = await post(g, { request: 'sin clave' }); const d2 = await post(g, { request: 'sin clave' });
    await sleep(150);
    rec('G2', 'Idempotencia: misma clave -> 200 duplicate y 1 ejecución; clave nueva con el mismo texto -> trabajo nuevo; sin clave, texto idéntico -> duplicado',
      a.status === 202 && b.status === 200 && b.body.duplicate === true && b.body.execution_id === a.body.execution_id && c.status === 202 && c.body.execution_id !== a.body.execution_id && d1.status === 202 && d2.status === 200 && r.calls.length === 3, { codes: [a.status, b.status, c.status, d1.status, d2.status], runs: r.calls.length });
    const res = await J(`http://127.0.0.1:${g.port}/jobs/result?id=${a.body.execution_id}`);
    rec('G6', 'GET /jobs/result: 200 con final_result cuando está completado', res.status === 200 && res.body.final_result.final_verdict === 'APPROVED', { status: res.status });
    await g.close(); }
  { const store = mk(); const r = fakeRunner({ ms: 400 }); const g = await startGateway({ port: 0, store, leaseSec: 5, runner: r });
    const { execution } = await store.createOrGetExecution({ original_request: 'x', idempotency_key: 'l1' });
    const launches = await Promise.all([g.launch(execution.execution_id), g.launch(execution.execution_id), g.launch(execution.execution_id)]); await sleep(600);
    rec('G3', 'Lease: 3 lanzamientos simultáneos de la misma ejecución -> el runner corre una sola vez', launches.filter(Boolean).length === 1 && r.calls.length === 1, { launches, runs: r.calls.length });
    const g2 = await startGateway({ port: 0, store, leaseSec: 5, runner: r }); const e2 = (await store.createOrGetExecution({ original_request: 'y', idempotency_key: 'l2' })).execution;
    const got = await Promise.all([g.launch(e2.execution_id), g2.launch(e2.execution_id)]); await sleep(600);
    rec('G3b', 'Lease entre dos procesos gateway distintos sobre el mismo store: solo uno ejecuta', got.filter(Boolean).length === 1, { got });
    await g.close(); await g2.close(); }
  { const store = mk(); const r = fakeRunner({ ms: 2500 }); const g = await startGateway({ port: 0, store, leaseSec: 1, staleSec: 0, runner: r });
    const a = await post(g, { request: 'larga' }, 'hb'); await sleep(1500); const mid = await store.getExecution(a.body.execution_id);
    const rec1 = await J(`http://127.0.0.1:${g.port}/recover`, { method: 'POST' });
    rec('G5', 'Heartbeat: durante una etapa larga el lease se renueva y la recuperación NO relanza la ejecución viva', Date.parse(mid.lease_until) > Date.now() && rec1.body.recovered.length === 0 && r.calls.length === 1, { lease_in_future: Date.parse(mid.lease_until) > Date.now(), recovered: rec1.body.recovered, runs: r.calls.length });
    await sleep(1500); await g.close(); }
  { const store = mk(); const r = fakeRunner({ ms: 30 }); const g = await startGateway({ port: 0, store, leaseSec: 1, staleSec: 0, runner: r });
    const dead = (await store.createOrGetExecution({ original_request: 'muerto', idempotency_key: 'd' })).execution; await store.acquireLease(dead.execution_id, 'proceso-muerto', 1);
    const live = (await store.createOrGetExecution({ original_request: 'vivo', idempotency_key: 'v' })).execution; await store.acquireLease(live.execution_id, 'otro-vivo', 60);
    const early = await J(`http://127.0.0.1:${g.port}/recover`, { method: 'POST' }); await sleep(1200);
    const late = await J(`http://127.0.0.1:${g.port}/recover`, { method: 'POST' }); await sleep(200);
    const ed = await store.getExecution(dead.execution_id); const ev = await store.getExecution(live.execution_id);
    rec('G4', 'Recuperación: con lease vigente no se reanuda; al vencer el lease de un proceso muerto sí, y la ejecución con lease vivo queda intacta',
      early.body.recovered.length === 0 && late.body.recovered.includes(dead.execution_id) && !late.body.recovered.includes(live.execution_id) && ed.execution_status === 'completed' && ev.execution_status === 'queued', { early: early.body.recovered.length, late: late.body.recovered.length, dead: ed.execution_status, live: ev.execution_status });
    await g.close(); }
  { const store = mk(); const bad = fakeRunner({ ms: 20, fail: true }); const g = await startGateway({ port: 0, store, leaseSec: 5, staleSec: 0, runner: bad });
    const a = await post(g, { request: 'falla' }, 'f1'); await sleep(200); const st = await J(`http://127.0.0.1:${g.port}/jobs/status?id=${a.body.execution_id}`); const rs = await J(`http://127.0.0.1:${g.port}/jobs/result?id=${a.body.execution_id}`);
    const auto = await J(`http://127.0.0.1:${g.port}/recover`, { method: 'POST' }); const row = await store.getExecution(a.body.execution_id);
    rec('G7', 'Ejecución failed: lease liberado, /jobs/result responde 409, la recuperación automática NO la relanza', st.body.status === 'failed' && rs.status === 409 && auto.body.recovered.length === 0 && !row.lease_until, { status: st.body.status, result_code: rs.status, auto: auto.body.recovered.length });
    const ok = fakeRunner({ ms: 20 }); await g.close(); const g2 = await startGateway({ port: 0, store, leaseSec: 5, staleSec: 0, runner: ok });
    const manual = await J(`http://127.0.0.1:${g2.port}/recover?id=${a.body.execution_id}`, { method: 'POST' }); await sleep(200); const done = await store.getExecution(a.body.execution_id);
    rec('G8', 'POST /recover?id= reabre una ejecución failed y la completa', manual.body.recovered.length === 1 && done.execution_status === 'completed', { recovered: manual.body.recovered.length, final: done.execution_status });
    await g2.close(); }
  fs.mkdirSync(path.join(__dirname, 'results'), { recursive: true });
  fs.writeFileSync(path.join(__dirname, 'results', 'gateway-sim.json'), JSON.stringify({ generated_at: new Date().toISOString(), node: process.version, results }, null, 2));
  const bad = results.filter((r) => r.status === 'FAIL').length; console.log(`\n${results.length - bad}/${results.length} pasaron`); process.exit(bad ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
