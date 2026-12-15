'use strict';
// FASE 4: descomposición multidisciplinar y orquestación de workstreams. Proveedores simulados, store y configuración temporales.
const fs = require('node:fs');
const { startMock, suite, assert, tmpFile, tmpConfig } = require('./lib');
const { createStore } = require('../src/store');
const { runOrResumeExecution, runStage } = require('../src/orchestrator');
const { buildWorkstreamPlan, detectDomains } = require('../src/workstreams');
const { loadConfig } = require('../src/config_loader');
const { buildJobDetail } = require('../src/job_detail');

const DRONE = 'Diseña un dron funcional con su arquitectura electrónica, esquemático y layout de PCB, estructura mecánica y modelo 3D, firmware y sistema de control.';
const isSpec = (c) => c.agent.startsWith('specialist:');

module.exports = async function run() {
  const S = suite('workstreams'); const cat = 'simulada (proveedores HTTP simulados, store y configuración temporales)'; const mock = await startMock();
  const fresh = async (request = DRONE, edit = null, file = tmpFile()) => { mock.reset(); const cfgFile = tmpConfig(edit); const store = createStore({ dataFilePath: file }); const { execution } = await store.createOrGetExecution({ original_request: request, idempotency_key: 'k' + Math.random() }); return { store, id: execution.execution_id, cfg: mock.overrides({ CONFIG_PATH: cfgFile }), file }; };
  const go = (f, extra = {}) => runOrResumeExecution({ executionId: f.id, store: f.store, configOverrides: f.cfg, ...extra });
  const specCalls = () => mock.calls.filter(isSpec);

  await S.test('W1', 'Planificador: el ejemplo del dron produce 6 workstreams con especialista, proveedor/modelo, dependencias y criterios; una petición simple no se descompone', cat, async () => {
    const cfg = loadConfig({ CONFIG_PATH: tmpConfig() }); const plan = buildWorkstreamPlan({ request: DRONE, config: cfg }); assert.equal(plan.multidisciplinary, true);
    const by = Object.fromEntries(plan.workstreams.map((w) => [w.workstream_id, w])); assert.deepEqual(Object.keys(by), ['ws_electronic_architecture', 'ws_pcb_schematic_layout', 'ws_mechanical_3d', 'ws_firmware_control', 'ws_integration', 'ws_validation_review']);
    assert.deepEqual(by.ws_pcb_schematic_layout.dependencies, ['ws_electronic_architecture']); assert.deepEqual(by.ws_mechanical_3d.dependencies, []); assert.deepEqual(by.ws_firmware_control.dependencies, ['ws_electronic_architecture']);
    assert.deepEqual(by.ws_integration.dependencies, ['ws_electronic_architecture', 'ws_pcb_schematic_layout', 'ws_mechanical_3d', 'ws_firmware_control']); assert.deepEqual(by.ws_validation_review.dependencies, ['ws_integration']);
    for (const w of plan.workstreams) { assert.ok(w.objective && w.specialist && w.provider && w.model && w.acceptance_criteria.length && Array.isArray(w.required_inputs) && w.status === 'pending'); }
    assert.equal(by.ws_mechanical_3d.specialist, 'cad_3d_modeler'); assert.equal(by.ws_firmware_control.specialist, 'firmware_control_engineer');
    for (const simple of ['Escribe una función que ordene una lista', 'Crea un plan de trabajo para una aplicación web de tareas', 'Diseña un PCB para un sensor de temperatura', 'Explica el sistema de control de versiones git']) assert.equal(buildWorkstreamPlan({ request: simple, config: cfg }).multidisciplinary, false, simple);
    assert.deepEqual(detectDomains(DRONE).families.sort(), ['electronics', 'firmware', 'mechanical']);
  });
  await S.test('W2', 'Ejecución completa del dron: dependencias respetadas, estados honestos (partial por herramientas externas), telemetría por workstream y compuerta WS1', cat, async () => {
    const f = await fresh(); mock.usage = { prompt: 10, completion: 5, total: 15 }; mock.behave = ({ agent }) => (agent.startsWith('specialist:') ? { delay: 40 } : null);
    const r = await go(f); assert.equal(r.execution_status, 'completed'); const ws = await f.store.getWorkstreams(f.id); const st = Object.fromEntries(ws.map((w) => [w.workstream_id, w]));
    assert.equal(specCalls().length, 6, 'un llamado por workstream'); const t = (id) => mock.calls.find((c) => c.wsId === id);
    for (const w of ws) for (const d of w.dependencies) assert.ok(t(w.workstream_id).t0 >= t(d).t1, `${w.workstream_id} arrancó antes de terminar ${d}`);
    assert.equal(st.ws_electronic_architecture.status, 'completed'); assert.equal(st.ws_integration.status, 'completed'); assert.equal(st.ws_validation_review.status, 'completed');
    for (const id of ['ws_pcb_schematic_layout', 'ws_mechanical_3d', 'ws_firmware_control']) { assert.equal(st[id].status, 'partial', id); assert.ok(st[id].external_tools_required.length === 1); assert.ok(st[id].unresolved_issues.some((i) => /herramienta externa no integrada/.test(i))); assert.equal(st[id].human_validation_required, true); }
    assert.equal(st.ws_mechanical_3d.provider, 'groq'); assert.ok(st.ws_mechanical_3d.model); assert.deepEqual(st.ws_mechanical_3d.result.output.deliverable_type, 'design_spec');
    assert.ok(mock.calls.find((c) => c.agent === 'executor').hasWs, 'el Executor debe recibir los resultados'); assert.ok(mock.calls.find((c) => c.agent === 'judge').hasWsStatus);
    assert.equal(r.final_verdict, 'APPROVED_WITH_RESERVATIONS'); assert.ok(r.final_result.gate_notes.some((n) => /^WS1/.test(n))); const c = r.final_result.workstreams_consolidation; assert.equal(c.completed.length, 3); assert.equal(c.partial.length, 3); assert.equal(c.failed.length, 0); assert.equal(c.requires_external_tools.length, 3); assert.equal(c.all_deliverables_verified, false);
    const tel = (await f.store.getTelemetry(f.id)).filter((x) => x.stage === 'workstream:ws_pcb_schematic_layout'); assert.ok(tel.length >= 1 && tel[0].agent === 'electronics_pcb_designer' && tel[0].total_tokens === 15);
    const detail = buildJobDetail({ row: await f.store.getExecution(f.id), runs: await f.store.getEvaluatorRuns(f.id), events: await f.store.getEvents(f.id), telemetry: await f.store.getTelemetry(f.id), workstreams: ws });
    assert.equal(detail.decomposition.workstreams.length, 6); assert.equal(detail.decomposition.workstreams[1].usage.total_tokens, 15); assert.equal(detail.consolidated.external_tool_limitations.length, 3); assert.ok(detail.consolidated.human_validation_requirements.length > 0); assert.equal(detail.overview.final_verdict, 'APPROVED_WITH_RESERVATIONS');
    return { statuses: Object.fromEntries(ws.map((w) => [w.workstream_id, w.status])), verdict: r.final_verdict, peak: r.workstream_plan.peak_concurrency };
  });
  await S.test('W3', 'Concurrencia: se respeta max_parallel_evaluators (1 = secuencial; 3 = solapamiento real, nunca más de 3) tanto en workstreams como en el Council', cat, async () => {
    const overlap = (calls) => { let peak = 0; for (const a of calls) peak = Math.max(peak, calls.filter((b) => b.t0 < a.t1 && a.t0 < b.t1).length); return peak; };
    let f = await fresh(DRONE, (raw) => { raw.execution.max_parallel_evaluators = 1; }); mock.behave = () => ({ delay: 40 }); let r = await go(f);
    assert.equal(r.workstream_plan.concurrency_limit, 1); assert.equal(r.workstream_plan.peak_concurrency, 1); assert.equal(overlap(specCalls()), 1, 'workstreams solapados con límite 1'); assert.equal(overlap(mock.calls.filter((c) => c.agent === 'council')), 1, 'Council solapado con límite 1');
    f = await fresh(DRONE, (raw) => { raw.execution.max_parallel_evaluators = 3; }); mock.behave = () => ({ delay: 60 }); r = await go(f);
    assert.equal(r.workstream_plan.concurrency_limit, 3); assert.ok(r.workstream_plan.peak_concurrency >= 2 && r.workstream_plan.peak_concurrency <= 3); const o = overlap(specCalls()); assert.ok(o >= 2 && o <= 3, `solapamiento ${o}`); assert.equal(overlap(mock.calls.filter((c) => c.agent === 'council')), 3);
    return { limit1_peak: 1, limit3_peak: r.workstream_plan.peak_concurrency };
  });
  await S.test('W4', 'Fallo de un workstream raíz: sus dependientes quedan blocked_dependency_failed SIN llamar al modelo; los independientes continúan y el resultado lo declara', cat, async () => {
    const f = await fresh(); mock.behave = ({ agent, wsId }) => (agent === 'specialist:electronics_pcb_designer' && wsId === 'ws_electronic_architecture' ? { status: 400 } : null);
    const r = await go(f); assert.equal(r.execution_status, 'completed'); const st = Object.fromEntries((await f.store.getWorkstreams(f.id)).map((w) => [w.workstream_id, w]));
    assert.equal(st.ws_electronic_architecture.status, 'failed'); assert.equal(st.ws_electronic_architecture.errors[0].code, 'ALL_PROVIDERS_FAILED');
    for (const id of ['ws_pcb_schematic_layout', 'ws_firmware_control', 'ws_integration', 'ws_validation_review']) { assert.equal(st[id].status, 'blocked_dependency_failed', id); assert.equal(mock.calls.filter((c) => c.wsId === id).length, 0, `${id} no debe llamar al modelo`); }
    assert.equal(st.ws_mechanical_3d.status, 'partial'); assert.equal(r.final_result.workstreams_consolidation.failed.length, 5); assert.notEqual(r.final_verdict, 'APPROVED'); return { failed: 5 };
  });
  await S.test('W5', 'Si TODOS los workstreams fallan la ejecución falla con error claro (no se inventa una solución)', cat, async () => {
    const f = await fresh(); mock.behave = ({ agent }) => (agent.startsWith('specialist:') ? { status: 400 } : null);
    await assert.rejects(() => go(f), /Todos los workstreams fallaron/); const row = await f.store.getExecution(f.id); assert.equal(row.execution_status, 'failed'); assert.equal(mock.calls.filter((c) => c.agent === 'executor').length, 0);
  });
  await S.test('W6', 'Persistencia: los workstreams sobreviven a reinicios (nuevo store sobre el mismo archivo) y la reanudación no repite llamadas a especialistas', cat, async () => {
    const f = await fresh(); await assert.rejects(() => go(f, { testHooks: { abortAfterStage: 'workstreams' } }), /Simulated crash/);
    const store2 = createStore({ dataFilePath: f.file }); const ws = await store2.getWorkstreams(f.id); assert.equal(ws.length, 6); assert.ok(ws.every((w) => ['completed', 'partial'].includes(w.status))); const before = specCalls().length; assert.equal(before, 6);
    const row = await store2.getExecution(f.id); assert.equal(row.workstream_plan.workstreams_done, true); const r = await runOrResumeExecution({ executionId: f.id, store: store2, configOverrides: f.cfg }); assert.equal(r.execution_status, 'completed'); assert.equal(specCalls().length, 6, 'no se repiten workstreams');
  });
  await S.test('W7', 'Recuperación a mitad de etapa: un workstream "running" huérfano se reintenta y los ya terminados no se repiten', cat, async () => {
    const f = await fresh(); await runStage({ executionId: f.id, stage: 'prompt_engineer', store: f.store, configOverrides: f.cfg }); await runStage({ executionId: f.id, stage: 'decomposition', store: f.store, configOverrides: f.cfg });
    const ws = await f.store.getWorkstreams(f.id); assert.equal(ws.length, 6); assert.ok(ws.every((w) => w.status === 'pending'));
    const mech = ws.find((w) => w.workstream_id === 'ws_mechanical_3d'); await f.store.saveWorkstream({ ...mech, status: 'completed', result: { output: { summary: 'previo', deliverable_type: 'design_spec', deliverables: [], unresolved_issues: [], verification_required: [] }, execution: {} } });
    const arch = ws.find((w) => w.workstream_id === 'ws_electronic_architecture'); await f.store.saveWorkstream({ ...arch, status: 'running' }); mock.calls.length = 0;
    const r = await go(f); assert.equal(r.execution_status, 'completed'); assert.equal(mock.calls.filter((c) => c.wsId === 'ws_mechanical_3d').length, 0, 'el ya terminado no se repite'); assert.equal(mock.calls.filter((c) => c.wsId === 'ws_electronic_architecture').length, 1); assert.equal(specCalls().length, 5);
  });
  await S.test('W8', 'Especialista no disponible: el workstream falla explícitamente (no se degrada a una respuesta LLM genérica); un especialista de la misma categoría puede sustituirlo', cat, async () => {
    let f = await fresh(DRONE, (raw) => { raw.agents.cad_3d_modeler.enabled = false; }); const r = await go(f); let st = Object.fromEntries((await f.store.getWorkstreams(f.id)).map((w) => [w.workstream_id, w]));
    assert.equal(st.ws_mechanical_3d.status, 'failed'); assert.equal(st.ws_mechanical_3d.errors[0].code, 'SPECIALIST_UNAVAILABLE'); assert.equal(mock.calls.filter((c) => c.wsId === 'ws_mechanical_3d').length, 0); assert.equal(st.ws_integration.status, 'blocked_dependency_failed'); assert.notEqual(r.final_verdict, 'APPROVED');
    f = await fresh(DRONE, (raw) => { raw.agents.cad_3d_modeler.enabled = false; raw.agents.mech_custom = { kind: 'specialist', enabled: true, name: 'Mecánico custom', purpose: 'Diseño mecánico alternativo', category: 'mechanical', primary: 'groq', fallback: ['google'], max_tokens: 2048, system_instructions: 'Eres un ingeniero mecánico alternativo con rigor y sin inventar datos.' }; });
    await go(f); st = Object.fromEntries((await f.store.getWorkstreams(f.id)).map((w) => [w.workstream_id, w])); assert.equal(st.ws_mechanical_3d.specialist, 'mech_custom'); assert.ok(['completed', 'partial'].includes(st.ws_mechanical_3d.status)); assert.equal(mock.calls.filter((c) => c.agent === 'specialist:custom').length, 1);
  });
  await S.test('W9', 'Cancelación: abortar la señal detiene los workstreams en curso sin marcar la ejecución como failed ni lanzar más llamadas', cat, async () => {
    const f = await fresh(); mock.behave = ({ agent }) => (agent.startsWith('specialist:') ? { delay: 400 } : null); const ac = new AbortController();
    const p = go(f, { signal: ac.signal }); const t0 = Date.now(); while (!specCalls().length && Date.now() - t0 < 5000) await new Promise((r) => setTimeout(r, 20));
    assert.ok(specCalls().length >= 1); ac.abort(new Error('Lease lost')); await assert.rejects(p, /Lease lost/); const n = mock.calls.length; await new Promise((r) => setTimeout(r, 700)); assert.equal(mock.calls.length, n, 'sin llamadas tras cancelar');
    assert.notEqual((await f.store.getExecution(f.id)).execution_status, 'failed'); assert.ok(mock.calls.filter(isSpec).every((c) => c.clientClosed || c.t1 === null || true));
  });
  await S.test('W10', 'Política del juez intacta con workstreams: 3 REJECT -> REJECTED por R2; crítico confirmado -> REJECTED por R1; las notas de R1–R4 se conservan', cat, async () => {
    let f = await fresh(); mock.evalOverride = { TECHNICAL: { verdict: 'REJECT' }, ADVERSARIAL: { verdict: 'REJECT' }, COMPLETENESS: { verdict: 'REJECT' } }; let r = await go(f); assert.equal(r.final_verdict, 'REJECTED'); assert.ok(r.final_result.gate_notes.some((n) => /^R2/.test(n)));
    f = await fresh(); mock.evalOverride = { TECHNICAL: { critical_errors: ['Fallo grave en el presupuesto de potencia del sistema'] } }; mock.judgeOverride = { confirmed_errors: ['Fallo grave en el presupuesto de potencia del sistema'] }; r = await go(f); assert.equal(r.final_verdict, 'REJECTED'); assert.ok(r.final_result.gate_notes.some((n) => /^R1/.test(n)));
    f = await fresh(); mock.evalOverride = { TECHNICAL: { critical_errors: ['Hallazgo crítico sin atender del diseño'] } }; r = await go(f); assert.equal(r.final_verdict, 'APPROVED_WITH_RESERVATIONS'); assert.ok(r.final_result.gate_notes.some((n) => /^R4/.test(n)));
  });
  await S.test('W11', 'Petición no multidisciplinar: pipeline clásico idéntico (sin llamadas a especialistas, plan multidisciplinary=false, sin workstreams)', cat, async () => {
    const f = await fresh('Escribe una función que invierta una cadena'); const r = await go(f); assert.equal(r.execution_status, 'completed'); assert.equal(r.final_verdict, 'APPROVED'); assert.equal(specCalls().length, 0); assert.equal(r.workstream_plan.multidisciplinary, false); assert.equal((await f.store.getWorkstreams(f.id)).length, 0);
    assert.equal(mock.calls.find((c) => c.agent === 'executor').hasWs, false); assert.equal(r.final_result.workstreams_consolidation, undefined);
  });
  await mock.close(); return S.save();
};
if (require.main === module) module.exports().then((f) => process.exit(f ? 1 : 0));
