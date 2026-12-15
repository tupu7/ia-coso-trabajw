'use strict';
// FASE 3: gestión de agentes y registro de especialistas. Configuración y store temporales; sin llamadas externas.
const http = require('node:http');
const fs = require('node:fs');
const { startMock, suite, assert, tmpFile, tmpConfig } = require('./lib');
const { startGateway } = require('../frontend/server');
const { validateSpecialist, listSpecialists, CORE_AGENT_IDS, toolAvailability } = require('../src/specialists');
const { loadConfig } = require('../src/config_loader');

const GW = 'gw-token-0123456789abcdef0123456789abcdef'; const INT = 'int-token-0123456789abcdef0123456789abcd'; const B = { Authorization: `Bearer ${GW}` };
const call = (port, method, p, body, headers = B) => new Promise((resolve, reject) => { const d = body === undefined ? null : JSON.stringify(body); const r = http.request({ host: '127.0.0.1', port, method, path: p, headers: { ...(d ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(d) } : {}), ...headers } }, (res) => { let raw = ''; res.on('data', (c) => (raw += c)); res.on('end', () => { let j = null; try { j = JSON.parse(raw); } catch {} resolve({ status: res.statusCode, body: j, raw }); }); }); r.on('error', reject); if (d) r.write(d); r.end(); });

module.exports = async function run() {
  const S = suite('agents-specialists'); const cat = 'simulada (gateway aislado en modo seguro, configuración temporal)'; const mock = await startMock();
  const cfgFile = tmpConfig(); const gw = await startGateway({ port: 0, internalPort: 0, env: { GATEWAY_API_TOKEN: GW, INTERNAL_API_TOKEN: INT, DASHBOARD_PASSWORD: 'dashboard-pass-0123456789', DATA_FILE: tmpFile() }, configOverrides: mock.overrides({ CONFIG_PATH: cfgFile }), dnsLookup: async () => [{ address: '93.184.216.34' }] }); const P = gw.publicPort;
  const raw = () => JSON.parse(fs.readFileSync(cfgFile, 'utf8'));

  await S.test('A1', 'Listado: los 7 agentes originales (instrucciones en solo lectura) + 5 especialistas ejecutables con contrato completo', cat, async () => {
    const r = await call(P, 'GET', '/admin/agents'); assert.equal(r.status, 200); const by = Object.fromEntries(r.body.agents.map((a) => [a.id, a]));
    for (const id of CORE_AGENT_IDS) { assert.equal(by[id].kind, 'core'); assert.equal(by[id].enabled, true); assert.match(by[id].system_instructions_source, /solo lectura/); assert.ok(by[id].system_instructions.length > 50); assert.ok(by[id].primary); }
    for (const id of ['electronics_pcb_designer', 'cad_3d_modeler', 'firmware_control_engineer', 'hardware_validation_engineer', 'software_architect']) { const a = by[id]; assert.equal(a.kind, 'specialist'); assert.equal(a.executable, true, `${id}: ${a.registry_issues}`); assert.equal(a.execution_mechanism, 'llm_design_spec'); assert.ok(a.purpose && a.responsibilities.length && a.system_instructions && a.category); }
    assert.deepEqual(by.cad_3d_modeler.required_external_tools, ['cad_modeler']); assert.ok(r.body.tools.every((t) => t.available === false)); return { agents: r.body.agents.length };
  });
  await S.test('A2', 'Registrar un especialista nuevo cumple el contrato y se persiste; luego se puede configurar (ruta, tokens, deshabilitar)', cat, async () => {
    const body = { id: 'rf_antenna_designer', name: 'Diseñador de RF', purpose: 'Especifica antenas y enlaces de radio', category: 'electronics', primary: 'groq', fallback: ['google'], max_tokens: 3000, system_instructions: 'Eres un ingeniero de RF senior. Especificas antenas y presupuestos de enlace sin inventar datos.', responsibilities: ['Presupuesto de enlace'], required_external_tools: ['eda_kicad'] };
    const c = await call(P, 'POST', '/admin/agents', body); assert.equal(c.status, 201, c.raw); const a = raw().agents.rf_antenna_designer; assert.equal(a.kind, 'specialist'); assert.equal(a.max_tokens, 3000);
    const u = await call(P, 'PUT', '/admin/agents/rf_antenna_designer', { primary: 'google', fallback: ['groq'], max_tokens: 2048, enabled: false }); assert.equal(u.status, 200, u.raw); assert.equal(raw().agents.rf_antenna_designer.enabled, false); assert.equal(raw().agents.rf_antenna_designer.primary, 'google');
    const l = (await call(P, 'GET', '/admin/agents')).body.agents.find((x) => x.id === 'rf_antenna_designer'); assert.equal(l.enabled, false); assert.equal(l.executable, false);
    assert.ok(loadConfig(mock.overrides({ CONFIG_PATH: cfgFile })).agents.rf_antenna_designer);
  });
  await S.test('A3', 'Rechazos de creación: id reservado/duplicado, instrucciones vacías o cortas, proveedor inexistente/deshabilitado, fallback inválido, herramienta desconocida', cat, async () => {
    const ok = { id: 'new_spec', name: 'Nuevo', purpose: 'Propósito válido', category: 'software', primary: 'google', system_instructions: 'Instrucciones suficientemente largas para el rol.' };
    const cases = [[{ ...ok, id: 'executor' }, 409, /reservado/], [{ ...ok, id: 'rf_antenna_designer' }, 409, /ya existe/], [{ ...ok, id: 'X' }, 400, /id inválido/], [{ ...ok, system_instructions: 'corto' }, 400, /system_instructions/], [{ ...ok, primary: 'nope' }, 400, /primary inexistente/], [{ ...ok, primary: 'ollama' }, 400, /primary deshabilitado/], [{ ...ok, fallback: ['nope'] }, 400, /fallback inexistente/], [{ ...ok, fallback: ['groq', 'groq'] }, 400, /duplicado/], [{ ...ok, fallback: ['ollama'] }, 400, /fallback deshabilitado/], [{ ...ok, category: 'magia' }, 400, /category/], [{ ...ok, required_external_tools: ['teleport'] }, 400, /desconocida/], [{ ...ok, max_tokens: 10 }, 400, /max_tokens/], [{ ...ok, api_key: 'x' }, 400, /nunca se envían/], [{ ...ok, system_instructions: undefined }, 400, /obligatorio/]];
    for (const [b, st, re] of cases) { const r = await call(P, 'POST', '/admin/agents', b); assert.equal(r.status, st, `${JSON.stringify(b).slice(0, 80)} -> ${r.status} ${r.raw}`); assert.match(r.body.error, re); }
    assert.ok(!raw().agents.new_spec);
  });
  await S.test('A4', 'Agentes centrales: ruta y max_tokens editables; no se pueden deshabilitar ni cambiar sus instrucciones; fallbacks nuevos deben estar habilitados', cat, async () => {
    assert.equal((await call(P, 'PUT', '/admin/agents/executor', { enabled: false })).status, 409); assert.equal((await call(P, 'PUT', '/admin/agents/executor', { system_instructions: 'x'.repeat(50) })).status, 400);
    assert.equal((await call(P, 'PUT', '/admin/agents/executor', { fallback: ['google', 'ollama'] })).status, 200, 'ollama ya estaba en la ruta: tolerado'); const bad = await call(P, 'PUT', '/admin/agents/council_technical', { fallback: ['google', 'ollama'], primary: 'groq' }); assert.equal(bad.status, 200);
    assert.equal((await call(P, 'PUT', '/admin/agents/refiner', { primary: 'ollama' })).status, 400); const ok = await call(P, 'PUT', '/admin/agents/final_judge', { max_tokens: 5000, name: 'Juez final' }); assert.equal(ok.status, 200); assert.equal(raw().agents.final_judge.max_tokens, 5000);
    assert.equal((await call(P, 'PUT', '/admin/agents/inexistente', { max_tokens: 1000 })).status, 404);
    assert.equal((await call(P, 'POST', '/admin/providers', { id: 'tmp_off', type: 'openai_compatible', base_url: 'https://api.tmp-off.test/v1', model: 'm', api_key_env: 'TMP_OFF_KEY', enabled: false })).status, 201);
    assert.equal((await call(P, 'PUT', '/admin/agents/software_architect', { fallback: ['google', 'tmp_off'] })).status, 400, 'fallback nuevo deshabilitado');
  });
  await S.test('A5', 'Contrato de ejecución: validateSpecialist detecta rol incompleto, ruta inválida y mecanismo no soportado (no basta con añadir un JSON)', cat, async () => {
    const cfg = loadConfig({ CONFIG_PATH: tmpConfig() }); const mk = (o) => ({ kind: 'specialist', primary: 'google', fallback: [], max_tokens: 1000, ...o });
    assert.deepEqual(validateSpecialist('electronics_pcb_designer', cfg.agents.electronics_pcb_designer, cfg), []);
    const i1 = validateSpecialist('ghost_role', mk({}), cfg); assert.ok(i1.some((x) => /instrucciones/.test(x)) && i1.some((x) => /propósito/.test(x)) && validateSpecialist('ghost_role', mk({ category: 'zzz' }), cfg).some((x) => /Categoría/.test(x)), i1.join('|'));
    assert.ok(validateSpecialist('ghost_role', mk({ name: 'G', purpose: 'p', category: 'software', system_instructions: 'x'.repeat(30), execution_mechanism: 'magic' }), cfg).some((x) => /Mecanismo/.test(x)));
    assert.ok(validateSpecialist('electronics_pcb_designer', mk({ primary: 'ollama' }), cfg).some((x) => /deshabilitado/.test(x))); assert.ok(validateSpecialist('electronics_pcb_designer', mk({ primary: 'zzz' }), cfg).some((x) => /inexistente/.test(x)));
    assert.equal(listSpecialists(cfg).length, 5); assert.equal(toolAvailability('eda_kicad').available, false);
  });
  await S.test('A6', 'La configuración inválida no se escribe (validación global) y siempre hay respaldo del estado anterior', cat, async () => {
    const before = fs.readFileSync(cfgFile, 'utf8'); const r = await call(P, 'PUT', '/admin/providers/groq', { enabled: false }); assert.equal(r.status, 409); assert.equal(fs.readFileSync(cfgFile, 'utf8'), before);
    assert.ok(fs.readdirSync(require('node:path').join(require('node:path').dirname(cfgFile), 'backups')).length >= 3);
  });
  await gw.close(); await mock.close(); return S.save();
};
if (require.main === module) module.exports().then((f) => process.exit(f ? 1 : 0));
