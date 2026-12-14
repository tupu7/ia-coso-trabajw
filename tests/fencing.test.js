'use strict';
// Fencing / pérdida de lease. Motor REAL (src/) + proveedores HTTP SIMULADOS + store de ARCHIVO. PostgreSQL: ver tests/postgres.test.js.
const { startMock, suite, assert, tmpFile } = require('./lib');
const { createStore, LeaseLostError } = require('../src/store'); const { runOrResumeExecution } = require('../src/orchestrator');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
module.exports = async function run() {
  const S = suite('fencing-sim'); const cat = 'simulada (proveedores HTTP simulados, store en archivo)'; const mock = await startMock();
  const fresh = async () => { mock.reset(); const store = createStore({ dataFilePath: tmpFile() }); const { execution } = await store.createOrGetExecution({ original_request: 'x', idempotency_key: 'k' + Math.random() }); return { store, id: execution.execution_id }; };

  await S.test('F1', 'Fencing token: sube en cada nueva propiedad y se conserva en la renovación del mismo propietario', cat, async () => {
    const { store, id } = await fresh(); const a = await store.acquireLease(id, 'A', 1); const a2 = await store.acquireLease(id, 'A', 1);
    assert.equal(await store.acquireLease(id, 'B', 1), null); await sleep(1100); const b = await store.acquireLease(id, 'B', 1);
    assert.equal(a.lease_epoch, 1); assert.equal(a2.lease_epoch, 1); assert.equal(b.lease_epoch, 2); return { tokens: [a.lease_epoch, a2.lease_epoch, b.lease_epoch] };
  });
  await S.test('F2', 'Un propietario antiguo no puede escribir tras perder el lease (updateExecution y saveEvaluatorRun)', cat, async () => {
    const { store, id } = await fresh(); const a = await store.acquireLease(id, 'A', 1); const fa = { owner: 'A', token: Number(a.lease_epoch) };
    await store.updateExecution(id, { current_stage: 'executor' }, fa); await sleep(1100);
    const b = await store.acquireLease(id, 'B', 30); const fb = { owner: 'B', token: Number(b.lease_epoch) };
    await assert.rejects(() => store.updateExecution(id, { current_stage: 'STALE' }, fa), LeaseLostError);
    await assert.rejects(() => store.saveEvaluatorRun({ execution_id: id, evaluator_role: 'TECHNICAL', status: 'success' }, fa), LeaseLostError);
    await store.updateExecution(id, { current_stage: 'refiner' }, fb);
    const row = await store.getExecution(id); assert.equal(row.current_stage, 'refiner'); assert.equal((await store.getEvaluatorRuns(id)).length, 0);
    return { final_stage: row.current_stage };
  });
  await S.test('F3', 'Pérdida real de lease en mitad de una ejecución: el propietario antiguo se detiene y no pisa los resultados del nuevo', cat, async () => {
    const { store, id } = await fresh();
    // Registro de escrituras exitosas por token
    const writes = []; const spy = new Proxy(store, { get(t, p) { if (p === 'updateExecution') return async (i, patch, f) => { const r = await t.updateExecution(i, patch, f); writes.push({ token: f && f.token, stage: patch.current_stage, t: Date.now() }); return r; }; const v = t[p]; return typeof v === 'function' ? v.bind(t) : v; } });
    mock.behave = ({ agent }) => (agent === 'executor' ? { delay: 1500 } : null);   // el Executor tarda 1.5 s
    const a = await store.acquireLease(id, 'A', 1); const fenceA = { owner: 'A', token: Number(a.lease_epoch), lost: false };   // A "se cuelga": sin heartbeat
    const runA = runOrResumeExecution({ executionId: id, store: spy, configOverrides: mock.overrides(), fence: fenceA }).then(() => 'completed', (e) => e.name);
    await sleep(1300);                                                                   // el lease de A vence mientras el Executor sigue en curso
    const b = await store.acquireLease(id, 'B', 60); assert.ok(b, 'B debe obtener el lease'); const fenceB = { owner: 'B', token: Number(b.lease_epoch), lost: false };
    const tTake = Date.now(); mock.behave = null;
    const stateB = await runOrResumeExecution({ executionId: id, store: spy, configOverrides: mock.overrides(), fence: fenceB });
    const resA = await runA;
    const staleWrites = writes.filter((w) => w.token === fenceA.token && w.t > tTake);
    assert.equal(resA, 'LeaseLostError'); assert.equal(staleWrites.length, 0, JSON.stringify(staleWrites));
    assert.equal(stateB.execution_status, 'completed'); const final = await store.getExecution(id); assert.equal(final.execution_status, 'completed'); assert.equal(Number(final.lease_epoch), 2);
    return { A_result: resA, stale_writes_after_takeover: staleWrites.length, final_status: final.execution_status };
  });
  await S.test('F4', 'Fence marcada como perdida (heartbeat fallido): la ejecución se detiene antes de la siguiente escritura', cat, async () => {
    const { store, id } = await fresh(); const a = await store.acquireLease(id, 'A', 60); const fence = { owner: 'A', token: Number(a.lease_epoch), lost: false };
    mock.behave = ({ agent }) => { if (agent === 'prompt_engineer') fence.lost = true; return null; };
    await assert.rejects(() => runOrResumeExecution({ executionId: id, store, configOverrides: mock.overrides(), fence }), LeaseLostError);
    const row = await store.getExecution(id); assert.notEqual(row.execution_status, 'failed'); assert.equal(row.optimized_prompt ?? null, null); return { status: row.execution_status };
  });

  await S.test('F5', 'FilePersistenceStore appendEvent rechaza escrituras con lease expirado (LeaseLostError)', cat, async () => {
    const { store, id } = await fresh(); const a = await store.acquireLease(id, 'A', 1); const fa = { owner: 'A', token: Number(a.lease_epoch) };
    await sleep(1100);
    const b = await store.acquireLease(id, 'B', 30);
    await assert.rejects(() => store.appendEvent({ execution_id: id, stage: 'executor', event_type: 'test', message: 'stale event' }, fa), LeaseLostError);
    await store.appendEvent({ execution_id: id, stage: 'executor', event_type: 'test', message: 'fresh event' }, { owner: 'B', token: Number(b.lease_epoch) });
    const evs = await store.getEvents(id);
    assert.equal(evs.length, 1);
    assert.equal(evs[0].message, 'fresh event');
  });

        await S.test('F6', 'releaseLease valida el fencing epoch y propietario: un intento de liberar con lease ya tomado por otro es rechazado con LeaseLostError', cat, async () => {
    const { store, id } = await fresh(); 
    const a1 = await store.acquireLease(id, 'A', 1); 
    const epoch1 = Number(a1.lease_epoch); // 1
    await sleep(1100);
    const b = await store.acquireLease(id, 'B', 60); // B takes over, epoch 2
    
    // A tries to release with old epoch 1 and owner 'A' -> should fail because B now owns it
    await assert.rejects(() => store.releaseLease(id, 'A', epoch1), LeaseLostError);
    let row = await store.getExecution(id);
    assert.equal(row.lease_owner, 'B', 'El lease de B no debe ser liberado por A');

    // B releases with correct owner 'B' and epoch 2 -> succeeds
    await store.releaseLease(id, 'B', Number(b.lease_epoch));
    row = await store.getExecution(id);
    assert.equal(row.lease_owner, null, 'El lease debe quedar libre');
  });
  await mock.close(); return S.save();
};
if (require.main === module) module.exports().then((f) => process.exit(f ? 1 : 0));
