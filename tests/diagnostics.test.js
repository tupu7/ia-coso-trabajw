'use strict';
// FASE 5: diagnósticos y verificación del gateway aislado (puertos efímeros, store y configuración temporales, proveedores simulados).
const http = require('node:http');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const { startMock, suite, assert, tmpFile, tmpConfig } = require('./lib');
const { startGateway } = require('../frontend/server');
const { renderDiagnostics, renderProviders, renderAgents } = require('../frontend/render');

const GW = 'gw-token-0123456789abcdef0123456789abcdef'; const INT = 'int-token-0123456789abcdef0123456789abcd'; const PASS = 'dashboard-pass-0123456789'; const B = { Authorization: `Bearer ${GW}` };
const call = (port, method, p, body, headers = B) => new Promise((resolve, reject) => { const d = body === undefined ? null : JSON.stringify(body); const r = http.request({ host: '127.0.0.1', port, method, path: p, headers: { ...(d ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(d) } : {}), ...headers } }, (res) => { let raw = ''; res.on('data', (c) => (raw += c)); res.on('end', () => { let j = null; try { j = JSON.parse(raw); } catch {} resolve({ status: res.statusCode, body: j, headers: res.headers, raw }); }); }); r.on('error', reject); if (d) r.write(d); r.end(); });
const until = async (fn, ms = 20000) => { const t = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t > ms) throw new Error('timeout esperando condición'); await new Promise((r) => setTimeout(r, 100)); } };
const mkGw = (mock, cfgFile, extra = {}) => startGateway({ port: 0, internalPort: 0, env: { GATEWAY_API_TOKEN: GW, INTERNAL_API_TOKEN: INT, DASHBOARD_PASSWORD: PASS, DATA_FILE: tmpFile(), LEASE_SEC: '30' }, configOverrides: mock.overrides({ CONFIG_PATH: cfgFile }), dnsLookup: async () => [{ address: '93.184.216.34' }], ...extra });

module.exports = async function run() {
  const S = suite('diagnostics'); const cat = 'simulada (gateway aislado en modo seguro con puertos efímeros, store y configuración temporales)'; const mock = await startMock(); mock.reset();
  process.env.GEMINI_API_KEY = 'k1'; process.env.GROQ_API_KEY = 'k2'; process.env.OPENROUTER_API_KEY = 'k3';
  const gw = await mkGw(mock, tmpConfig()); const P = gw.publicPort; let diag;

  await S.test('D1', 'Diagnóstico: cuatro secciones separadas, sin contactar proveedores; integraciones externas ausentes y pruebas en vivo marcadas NOT_TESTED', cat, async () => {
    mock.calls.length = 0; const r = await call(P, 'GET', '/admin/diagnostics'); assert.equal(r.status, 200); diag = r.body; assert.equal(diag.contacted_external_providers, false); assert.equal(mock.calls.length, 0);
    assert.deepEqual(Object.keys(diag.sections), ['local_config', 'internal_health', 'recorded_provider_health', 'live_tests']); const all = Object.values(diag.sections).flat(); const get = (id) => all.find((c) => c.id === id);
    assert.equal(get('config_structure').status, 'PASS'); assert.equal(get('schemas').status, 'PASS'); assert.equal(get('agent_registry').status, 'PASS', get('agent_registry').detail); assert.equal(get('workstream_registry').status, 'PASS'); assert.equal(get('workstream_templates').status, 'PASS'); assert.equal(get('store').status, 'PASS'); assert.equal(get('store_features').status, 'PASS');
    assert.equal(get('credential:google').credential_status, 'CONFIGURED'); assert.equal(get('integration:eda_kicad').status, 'WARNING'); assert.equal(get('integration:eda_kicad').kind, 'unsupported_integration');
    for (const p of ['google', 'groq', 'openrouter', 'ollama']) { assert.equal(get(`live:${p}`).status, 'NOT_TESTED'); assert.equal(get(`recorded:${p}`).status, 'NOT_TESTED'); }
    assert.ok(!r.raw.includes('k1') || !/"k1"/.test(r.raw)); assert.equal(diag.summary.FAIL, 0); return { summary: diag.summary, overall: diag.overall };
  });
  await S.test('D2', 'Historial registrado tras ejecutar un job: éxito/errores por proveedor distinguidos de la conectividad actual', cat, async () => {
    mock.reset(); mock.behave = ({ provider, agent }) => (provider === 'openrouter' && agent === 'refiner' ? { status: 503 } : null);
    const c = await call(P, 'POST', '/jobs', { request: 'Tarea simple para historial' }, { ...B, 'Idempotency-Key': 'hist-1' }); await until(async () => (await call(P, 'GET', `/jobs/status?id=${c.body.execution_id}`)).body.status === 'completed');
    const d = (await call(P, 'GET', '/admin/diagnostics')).body; const g = d.sections.recorded_provider_health.find((x) => x.id === 'recorded:google'); const o = d.sections.recorded_provider_health.find((x) => x.id === 'recorded:openrouter');
    assert.equal(g.status, 'PASS'); assert.ok(g.last_success_at); assert.match(o.title, /NO es conectividad actual/); assert.ok(o.consecutive_failures >= 1); assert.ok(['WARNING', 'PASS'].includes(o.status)); const l = (await call(P, 'GET', '/admin/providers')).body.providers.find((p) => p.id === 'google'); assert.ok(l.last_success_at);
  });
  await S.test('D3', 'Identificación exacta de fallos: especialista habilitado sin instrucciones, proveedor primario inexistente o ausente se reportan con id y motivo', cat, async () => {
    const bad = tmpConfig((raw) => { raw.agents.software_architect.system_instructions = 'x'; raw.agents.cad_3d_modeler.primary = 'no_existe'; delete raw.agents.firmware_control_engineer.primary; });
    const g2 = await mkGw(mock, bad); try { const d = (await call(g2.publicPort, 'GET', '/admin/diagnostics')).body; assert.equal(d.overall, 'FAIL'); const ids = d.failed_checks.map((f) => f.id); assert.ok(ids.includes('config_structure') && ids.includes('agent_registry'), ids.join(','));
      const reg = d.failed_checks.find((f) => f.id === 'agent_registry').reason; assert.match(reg, /cad_3d_modeler: Proveedor primario inexistente: no_existe/); assert.match(reg, /firmware_control_engineer: Falta proveedor primario/); assert.ok(d.failed_checks.find((f) => f.id === 'config_structure').reason.includes('no_existe'));
      assert.equal(d.sections.local_config.find((c) => c.id === 'workstream_registry').status, 'FAIL'); return { failed: ids }; } finally { await g2.close(); }
    });
  await S.test('D4', 'Credencial ausente se informa por nombre de variable (MISSING) sin valores; proveedor deshabilitado sin clave no es error', cat, async () => {
    const saved = process.env.GROQ_API_KEY; delete process.env.GROQ_API_KEY; try { const d = (await call(P, 'GET', '/admin/diagnostics')).body; const c = d.sections.local_config.find((x) => x.id === 'credential:groq'); assert.equal(c.credential_status, 'MISSING'); assert.equal(c.status, 'WARNING'); assert.match(c.detail, /GROQ_API_KEY/); } finally { process.env.GROQ_API_KEY = saved; }
  });
  await S.test('D5', 'Smoke del gateway aislado: login/sesión, envío autenticado, idempotencia, estado, resultado, historial, recuperación, administración y diagnóstico', cat, async () => {
    assert.equal((await call(P, 'POST', '/jobs', { request: 'x' }, {})).status, 401); const login = await call(P, 'POST', '/auth/login', { password: PASS }, {}); assert.equal(login.status, 200); const ck = { Cookie: login.headers['set-cookie'][0].split(';')[0], 'X-CSRF-Token': login.body.csrfToken };
    assert.equal((await call(P, 'GET', '/auth/session', undefined, ck)).body.authenticated, true); mock.reset();
    const a = await call(P, 'POST', '/jobs', { request: 'Smoke job' }, { ...ck, 'Idempotency-Key': 'smoke-1' }); assert.equal(a.status, 202); const b = await call(P, 'POST', '/jobs', { request: 'Smoke job' }, { ...ck, 'Idempotency-Key': 'smoke-1' }); assert.equal(b.status, 200); assert.equal(b.body.duplicate, true); const id = a.body.execution_id;
    await until(async () => (await call(P, 'GET', `/jobs/status?id=${id}`, undefined, ck)).body.status === 'completed'); const res = await call(P, 'GET', `/jobs/result?id=${id}`, undefined, ck); assert.equal(res.status, 200); assert.equal(res.body.final_result.final_verdict, 'APPROVED');
    assert.ok((await call(P, 'GET', '/jobs', undefined, ck)).body.jobs.some((j) => j.execution_id === id)); assert.equal((await call(P, 'POST', `/recover?id=${id}`, undefined, ck)).status, 202); const det = await call(P, 'GET', `/jobs/detail?id=${id}`, undefined, ck); assert.equal(det.status, 200); assert.equal(det.body.evaluators.length, 3);
    for (const e of ['/admin/providers', '/admin/agents', '/admin/diagnostics']) assert.equal((await call(P, 'GET', e, undefined, ck)).status, 200, e); assert.equal((await call(P, 'POST', '/auth/logout', undefined, ck)).status, 200); assert.equal((await call(P, 'GET', '/admin/agents', undefined, { Cookie: ck.Cookie })).status, 401);
    assert.equal((await call(gw.internalPort, 'GET', '/admin/providers', undefined, { Authorization: `Bearer ${INT}` })).status, 404, 'la API interna no expone administración');
  });
  await S.test('D6', 'Activos estáticos de la UI: index.html con navegación, render.js sin autenticación, script inline con sintaxis válida; CSP intacta', cat, async () => {
    const idx = await call(P, 'GET', '/', undefined, {}); assert.equal(idx.status, 200); for (const k of ['data-view="providers"', 'data-view="agents"', 'data-view="diag"', '/assets/render.js', 'openDetail']) assert.ok(idx.raw.includes(k), k); assert.match(idx.headers['content-security-policy'], /default-src 'self'/);
    const js = await call(P, 'GET', '/assets/render.js', undefined, {}); assert.equal(js.status, 200); assert.match(js.headers['content-type'], /javascript/); new vm.Script(js.raw);
    const inline = idx.raw.split('<script>')[1].split('</script>')[0]; new vm.Script(inline); assert.equal((await call(P, 'GET', '/assets/other.js', undefined, {})).status, 401); assert.equal((await call(P, 'GET', '/assets/../src/store.js', undefined, {})).status, 401);
  });
  await S.test('D7', 'Render de proveedores, agentes y diagnóstico: escapa contenido, muestra NOT_CHECKED/CONFIGURED y fallos', cat, async () => {
    const prov = (await call(P, 'GET', '/admin/providers')).body; const html = renderProviders({ ...prov, providers: prov.providers.map((p, i) => (i ? p : { ...p, label: '<b>x</b>' })) }); assert.ok(!html.includes('<b>x</b>')); assert.match(html, /NOT_CHECKED/); assert.match(html, /CONFIGURED/); assert.match(html, /NOT_REQUIRED/); assert.match(html, /ENABLED no significa AVAILABLE/);
    assert.match(renderAgents((await call(P, 'GET', '/admin/agents')).body), /EJECUTABLE/); const dd = renderDiagnostics({ ...diag, failed_checks: [{ id: 'x', title: 't', reason: '<script>alert(1)</script>' }] }); assert.ok(!dd.includes('<script>alert')); assert.match(dd, /proveedores externos contactados: no/);
  });
  await gw.close(); await mock.close(); return S.save();
};
if (require.main === module) module.exports().then((f) => process.exit(f ? 1 : 0));
