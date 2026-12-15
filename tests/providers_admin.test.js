'use strict';
// FASE 2: gestión de proveedores. Gateway aislado en modo SEGURO (token + sesión + CSRF), configuración temporal, proveedores simulados.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { startMock, suite, assert, tmpFile, tmpConfig } = require('./lib');
const { startGateway } = require('../frontend/server');
const { DEFAULT_CONFIG_PATH } = require('../src/config_loader');

const GW_TOKEN = 'gw-token-0123456789abcdef0123456789abcdef'; const INT_TOKEN = 'int-token-0123456789abcdef0123456789abcd'; const PASS = 'dashboard-pass-0123456789';
const call = (port, method, p, body, headers = {}) => new Promise((resolve, reject) => {
  const data = body === undefined ? null : JSON.stringify(body);
  const r = http.request({ host: '127.0.0.1', port, method, path: p, headers: { ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}), ...headers } }, (res) => { let raw = ''; res.on('data', (c) => (raw += c)); res.on('end', () => { let j = null; try { j = JSON.parse(raw); } catch {} resolve({ status: res.statusCode, body: j, headers: res.headers, raw }); }); });
  r.on('error', reject); if (data) r.write(data); r.end();
});
const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');

module.exports = async function run() {
  const S = suite('providers-admin'); const cat = 'simulada (gateway aislado en modo seguro, configuración y store temporales, proveedores simulados)';
  const realCfgHash = sha(DEFAULT_CONFIG_PATH); const mock = await startMock(); mock.reset();
  const cfgFile = tmpConfig(); const publicIp = async () => [{ address: '93.184.216.34' }];
  const gw = await startGateway({ port: 0, internalPort: 0, env: { GATEWAY_API_TOKEN: GW_TOKEN, INTERNAL_API_TOKEN: INT_TOKEN, DASHBOARD_PASSWORD: PASS, DATA_FILE: tmpFile() }, configOverrides: mock.overrides({ CONFIG_PATH: cfgFile }), dnsLookup: publicIp });
  const gwStrict = await startGateway({ port: 0, internalPort: 0, env: { GATEWAY_API_TOKEN: GW_TOKEN, INTERNAL_API_TOKEN: INT_TOKEN, DASHBOARD_PASSWORD: PASS, DATA_FILE: tmpFile() }, configOverrides: { CONFIG_PATH: tmpConfig() }, dnsLookup: publicIp });
  const B = { Authorization: `Bearer ${GW_TOKEN}` }; const P = gw.publicPort;
  const raw = () => JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
  process.env.GROQ_API_KEY = 'super-secret-groq-value'; process.env.GEMINI_API_KEY = 'super-secret-gemini-value'; delete process.env.OPENROUTER_API_KEY;

  await S.test('P1', 'Listado: metadatos seguros, estado de credenciales sin exponerlas, UNKNOWN/NOT AVAILABLE, sin llamadas externas', cat, async () => {
    mock.calls.length = 0; const r = await call(P, 'GET', '/admin/providers', undefined, B); assert.equal(r.status, 200);
    assert.ok(!r.raw.includes('super-secret'), 'se filtró una clave'); const by = Object.fromEntries(r.body.providers.map((p) => [p.id, p]));
    assert.equal(by.google.credential_status, 'CONFIGURED'); assert.equal(by.openrouter.credential_status, 'MISSING'); assert.equal(by.ollama.credential_status, 'NOT_REQUIRED'); assert.equal(by.groq.api_key_env, 'GROQ_API_KEY');
    assert.equal(by.groq.limits_source, 'NOT AVAILABLE'); assert.equal(by.groq.daily_limit, 'UNKNOWN'); assert.equal(by.openrouter.daily_limit, 50); assert.equal(by.openrouter.limits_source, 'user_configured');
    assert.equal(by.google.enabled, true); assert.equal(by.google.availability, 'NOT_CHECKED'); assert.equal(by.ollama.enabled, false); assert.ok(['CLOSED', 'OPEN', 'HALF_OPEN'].includes(by.google.circuit_state)); assert.equal(by.google.last_success_at, null);
    assert.equal(mock.calls.length, 0, 'el listado no debe contactar proveedores'); assert.ok(!/key=|token=/i.test(r.raw)); return { providers: Object.keys(by), http_calls: 0 };
  });
  await S.test('P2', 'Crear proveedor: validación, solo api_key_env (sin claves), escritura atómica y respaldo con marca de tiempo', cat, async () => {
    const before = fs.readFileSync(cfgFile, 'utf8');
    const r = await call(P, 'POST', '/admin/providers', { id: 'acme_llm', type: 'openai_compatible', base_url: 'https://api.acme-llm.test/v1/', model: 'acme-large-1', api_key_env: 'ACME_LLM_API_KEY', free_tier_limits: { rpd: 100 } }, B);
    assert.equal(r.status, 201, r.raw); assert.match(r.body.backup, /^models\..*\.json$/); const cfg = raw(); assert.deepEqual(cfg.providers.acme_llm, { enabled: true, type: 'openai_compatible', base_url: 'https://api.acme-llm.test/v1', model: 'acme-large-1', api_key_env: 'ACME_LLM_API_KEY', free_tier_limits: { rpd: 100 } });
    const bdir = path.join(path.dirname(cfgFile), 'backups'); const backups = fs.readdirSync(bdir); assert.ok(backups.length >= 1); assert.equal(fs.readFileSync(path.join(bdir, r.body.backup), 'utf8'), before);
    assert.ok(!fs.readdirSync(path.dirname(cfgFile)).some((f) => f.endsWith('.tmp')), 'quedó un temporal'); assert.ok(!JSON.stringify(cfg).includes('super-secret'));
    const l = (await call(P, 'GET', '/admin/providers', undefined, B)).body.providers.find((p) => p.id === 'acme_llm'); assert.equal(l.credential_status, 'MISSING'); assert.equal((await call(P, 'POST', '/admin/providers', { id: 'acme_llm', type: 'gemini', base_url: 'https://api.acme-llm.test/v1', model: 'm', api_key_env: 'X_KEY' }, B)).status, 409);
    return { backup: r.body.backup };
  });
  await S.test('P3', 'Rechazos: claves en el cuerpo, tipos no LLM, ids/campos inválidos y variables de entorno sensibles', cat, async () => {
    const ok = { id: 'zeta', type: 'openai_compatible', base_url: 'https://api.zeta-llm.test/v1', model: 'm1', api_key_env: 'ZETA_API_KEY' };
    const cases = [[{ ...ok, api_key: 'sk-123' }, /nunca se envían/], [{ ...ok, secret: 'x' }, /nunca se envían/], [{ ...ok, type: 'meshy' }, /type debe ser/], [{ ...ok, id: 'Bad-Id' }, /id inválido/], [{ ...ok, id: '__proto__' }, /id inválido|reserv/], [{ ...ok, extra: 1 }, /no permitido/], [{ ...ok, api_key_env: 'GATEWAY_API_TOKEN' }, /sensibles/], [{ ...ok, api_key_env: 'DATABASE_URL' }, /sensibles/], [{ ...ok, api_key_env: 'lower' }, /MAYÚSCULAS/], [{ ...ok, api_key_env: undefined }, /api_key_env es obligatorio/], [{ ...ok, model: 'bad model;rm' }, /model inválido/], [{ ...ok, free_tier_limits: { rpd: -1 } }, /entero positivo/]];
    for (const [body, re] of cases) { const r = await call(P, 'POST', '/admin/providers', body, B); assert.equal(r.status, 400, JSON.stringify(body)); assert.match(r.body.error, re); }
    assert.ok(!raw().providers.zeta); assert.ok(!fs.readFileSync(cfgFile, 'utf8').includes('sk-123'));
  });
  await S.test('P4', 'Anti-SSRF: loopback, redes privadas, metadatos, IPv6, formas ofuscadas, credenciales/query y DNS que resuelve a IP interna', cat, async () => {
    const urls = ['https://127.0.0.1/v1', 'https://localhost/v1', 'https://169.254.169.254/latest', 'https://10.0.0.5/v1', 'https://192.168.1.10/v1', 'https://[::1]/v1', 'https://[::ffff:127.0.0.1]/v1', 'https://2130706433/v1', 'https://metadata.google.internal/v1', 'http://api.zeta-llm.test/v1', 'https://user:pw@api.zeta-llm.test/v1', 'https://api.zeta-llm.test/v1?x=1', 'ftp://api.zeta-llm.test', 'https://intranet/v1', 'file:///etc/passwd'];
    for (const u of urls) { const r = await call(gwStrict.publicPort, 'POST', '/admin/providers', { id: 'ssrf', type: 'openai_compatible', base_url: u, model: 'm', api_key_env: 'SSRF_KEY' }, B); assert.equal(r.status, 400, `${u} -> ${r.status}`); }
    const gwDns = await startGateway({ port: 0, internalPort: 0, env: { GATEWAY_API_TOKEN: GW_TOKEN, INTERNAL_API_TOKEN: INT_TOKEN, DASHBOARD_PASSWORD: PASS, DATA_FILE: tmpFile() }, configOverrides: { CONFIG_PATH: tmpConfig() }, dnsLookup: async () => [{ address: '10.1.2.3' }] });
    try { const r = await call(gwDns.publicPort, 'POST', '/admin/providers', { id: 'rebind', type: 'openai_compatible', base_url: 'https://evil-rebind.test/v1', model: 'm', api_key_env: 'REB_KEY' }, B); assert.equal(r.status, 400); assert.match(r.body.error, /resuelve a una dirección no permitida/); } finally { await gwDns.close(); }
    const ol = await call(gwStrict.publicPort, 'POST', '/admin/providers', { id: 'local_ollama', type: 'ollama', base_url: 'http://127.0.0.1:11434', model: 'qwen3:8b' }, B); assert.equal(ol.status, 201, ol.raw);
    const meta = await call(gwStrict.publicPort, 'POST', '/admin/providers', { id: 'ol_meta', type: 'ollama', base_url: 'http://169.254.169.254', model: 'x' }, B); assert.equal(meta.status, 400);
    return { rejected_urls: urls.length };
  });
  await S.test('P5', 'Actualizar/habilitar/deshabilitar; no se puede deshabilitar el primario de agentes habilitados; conflicto por config_version', cat, async () => {
    const u = await call(P, 'PUT', '/admin/providers/acme_llm', { model: 'acme-large-2', enabled: false }, B); assert.equal(u.status, 200, u.raw); assert.equal(raw().providers.acme_llm.model, 'acme-large-2'); assert.equal(raw().providers.acme_llm.enabled, false);
    const d = await call(P, 'PUT', '/admin/providers/google', { enabled: false }, B); assert.equal(d.status, 409); assert.match(d.body.error, /primario de agentes habilitados/); assert.equal(raw().providers.google.enabled, true);
    assert.equal((await call(P, 'PUT', '/admin/providers/google', { type: 'ollama' }, B)).status, 400); assert.equal((await call(P, 'PUT', '/admin/providers/nope', { model: 'x' }, B)).status, 404);
    const stale = await call(P, 'PUT', '/admin/providers/groq', { model: 'openai/gpt-oss-120b', if_version: 'deadbeefdeadbeef' }, B); assert.equal(stale.status, 409); assert.match(stale.body.error, /config_version/);
    const v = (await call(P, 'GET', '/admin/providers', undefined, B)).body.config_version; assert.equal((await call(P, 'PUT', '/admin/providers/groq', { label: 'Groq', if_version: v }, B)).status, 200);
  });
  await S.test('P6', 'Autenticación: sin credenciales 401; sesión sin CSRF 403 en escritura; con CSRF 200; token interno no sirve', cat, async () => {
    assert.equal((await call(P, 'GET', '/admin/providers')).status, 401); assert.equal((await call(P, 'PUT', '/admin/providers/groq', { label: 'x' })).status, 401); assert.equal((await call(P, 'GET', '/admin/providers', undefined, { Authorization: `Bearer ${INT_TOKEN}` })).status, 401);
    const login = await call(P, 'POST', '/auth/login', { password: PASS }); assert.equal(login.status, 200); const cookie = login.headers['set-cookie'][0].split(';')[0]; const csrf = login.body.csrfToken;
    assert.equal((await call(P, 'GET', '/admin/providers', undefined, { Cookie: cookie })).status, 200);
    assert.equal((await call(P, 'PUT', '/admin/providers/groq', { label: 'G' }, { Cookie: cookie })).status, 403); assert.equal((await call(P, 'PUT', '/admin/providers/groq', { label: 'G' }, { Cookie: cookie, 'X-CSRF-Token': 'wrong' })).status, 403);
    assert.equal((await call(P, 'PUT', '/admin/providers/groq', { label: 'G' }, { Cookie: cookie, 'X-CSRF-Token': csrf })).status, 200); assert.equal((await call(P, 'GET', '/admin/diagnostics', undefined, {})).status, 401);
    assert.equal((await call(P, 'GET', '/admin/providers', undefined, { Authorization: `Bearer ${GW_TOKEN}`, Host: 'evil.test' })).status, 403);
  });
  await S.test('P7', 'Prueba de conexión: exige confirmación explícita; con ella consume exactamente 1 solicitud y registra telemetría', cat, async () => {
    mock.calls.length = 0; const no = await call(P, 'POST', '/admin/providers/groq/test', {}, B); assert.equal(no.status, 400); assert.match(no.body.error, /consume 1 solicitud externa/); assert.equal(mock.calls.length, 0);
    mock.usage = { prompt: 4, completion: 2, total: 6 }; mock.behave = () => ({ text: '{"ok":true}' });
    const ok = await call(P, 'POST', '/admin/providers/groq/test', { confirm_external_request: true }, B); assert.equal(ok.status, 200, ok.raw); assert.equal(ok.body.ok, true); assert.equal(ok.body.consumed_external_request, true); assert.equal(mock.calls.length, 1);
    const t = (await gw.store.getTelemetry(null).catch(() => [])); const diag = (await call(P, 'GET', '/admin/diagnostics', undefined, B)).body; assert.equal(diag.sections.live_tests.find((c) => c.id === 'live:groq').status, 'PASS');
    assert.equal((await call(P, 'POST', '/admin/providers/acme_llm/test', { confirm_external_request: true }, B)).status, 409, 'proveedor deshabilitado');
  });
  await S.test('P8', 'La configuración real (config/models.json) no se modificó durante las pruebas', cat, async () => { assert.equal(sha(DEFAULT_CONFIG_PATH), realCfgHash); });
  await gw.close(); await gwStrict.close(); await mock.close(); return S.save();
};
if (require.main === module) module.exports().then((f) => process.exit(f ? 1 : 0));
