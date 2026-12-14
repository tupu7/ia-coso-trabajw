'use strict';
// Seguridad del gateway: gateway REAL (HTTP en localhost), store de archivo, runner del motor con proveedores simulados.
const http = require('node:http'); const { startMock, suite, assert, tmpFile } = require('./lib'); const { startGateway, validateSecrets } = require('../frontend/server');
const GT = 'g'.repeat(40) + 'A1'; const IT = 'i'.repeat(40) + 'B2';
const raw = (port, p, { method = 'GET', headers = {}, body } = {}) => new Promise((resolve, reject) => { const r = http.request({ host: '127.0.0.1', port, path: p, method, headers }, (res) => { let b = ''; res.on('data', (c) => (b += c)); res.on('end', () => resolve({ status: res.statusCode, body: b, headers: res.headers })); }); r.on('error', reject); if (body) r.write(body); r.end(); });
module.exports = async function run() {
  const S = suite('security'); const cat = 'integración local (gateway HTTP real; proveedores simulados; store en archivo)'; const mock = await startMock();
  const gw = await startGateway({ port: 0, internalPort: 0, env: { DATA_FILE: tmpFile(), GATEWAY_API_TOKEN: GT, INTERNAL_API_TOKEN: IT, DASHBOARD_PASSWORD: 'StrongDashboardPassword123!', CORS_ORIGINS: 'http://dash.local' }, configOverrides: mock.overrides() });
  const P = gw.publicPort; const I = gw.internalPort; const auth = (t) => ({ Authorization: `Bearer ${t}` });
  const post = (port, p, h, o = {}) => raw(port, p, { method: 'POST', headers: { 'Content-Type': 'application/json', ...h }, body: JSON.stringify(o) });

  await S.test('S1', 'Sin token: 401 en todos los endpoints protegidos (públicos e internos)', cat, async () => {
    const codes = [(await raw(P, '/jobs')).status, (await post(P, '/jobs', {}, { request: 'x' })).status, (await raw(P, '/jobs/status?id=x')).status, (await post(P, '/recover', {})).status,
      (await raw(I, '/internal/interrupted')).status, (await post(I, '/internal/stages/executor', {}, {})).status, (await raw(I, '/internal/providers/health')).status, (await raw(I, '/internal/error-log')).status];
    assert.ok(codes.every((c) => c === 401), JSON.stringify(codes)); return { codes };
  });
  await S.test('S2', 'Token incorrecto y tokens intercambiados: 401 (el token público no sirve en la API interna ni al revés)', cat, async () => {
    const c = [(await raw(P, '/jobs', { headers: auth('x'.repeat(42)) })).status, (await raw(I, '/internal/interrupted', { headers: auth(GT) })).status, (await raw(P, '/jobs', { headers: auth(IT) })).status];
    assert.deepEqual(c, [401, 401, 401]); return { codes: c };
  });
  await S.test('S3', 'Token válido: 200 en público e interno', cat, async () => { const a = await raw(P, '/jobs', { headers: auth(GT) }); const b = await raw(I, '/internal/interrupted', { headers: auth(IT) }); assert.equal(a.status, 200); assert.equal(b.status, 200); });
  await S.test('S4', 'DNS rebinding: Host no permitido -> 403 incluso con token válido', cat, async () => {
    const r = await raw(P, '/jobs', { headers: { ...auth(GT), Host: 'evil.example.com' } }); const ok = await raw(P, '/jobs', { headers: { ...auth(GT), Host: 'localhost:8080' } }); const ri = await raw(I, '/internal/interrupted', { headers: { ...auth(IT), Host: 'evil.example.com' } });
    assert.equal(r.status, 403); assert.equal(ri.status, 403); assert.equal(ok.status, 200); return { evil: r.status, internal_evil: ri.status, localhost: ok.status };
  });
  await S.test('S5', 'Origin: no permitido -> 403 con token válido; permitido -> 200; la API interna rechaza cualquier Origin', cat, async () => {
    const bad = await raw(P, '/jobs', { headers: { ...auth(GT), Origin: 'http://evil.example' } }); const good = await raw(P, '/jobs', { headers: { ...auth(GT), Origin: 'http://dash.local' } }); const int = await raw(I, '/internal/interrupted', { headers: { ...auth(IT), Origin: 'http://dash.local' } });
    assert.equal(bad.status, 403); assert.equal(good.status, 200); assert.equal(int.status, 403); assert.equal(good.headers['access-control-allow-origin'], 'http://dash.local'); return { bad: bad.status, good: good.status, internal: int.status };
  });
  await S.test('S6', 'Las tres comprobaciones son independientes: Origin permitido NO sustituye al token, Host correcto NO sustituye al token', cat, async () => {
    const a = await raw(P, '/jobs', { headers: { Origin: 'http://dash.local' } }); const b = await raw(P, '/jobs', { headers: { Host: 'localhost' } });
    assert.equal(a.status, 401); assert.equal(b.status, 401); return { origin_only: a.status, host_only: b.status };
  });
  await S.test('S7', '/health sin token devuelve solo {status} (sin modo, versiones ni estado interno)', cat, async () => {
    const r = await raw(P, '/health'); assert.equal(r.status, 200); assert.deepEqual(Object.keys(JSON.parse(r.body)), ['status']);
  });
  await S.test('S8', 'Respuestas de error sin secretos ni detalles internos (stage_failed genérico; tokens y claves ausentes de todas las respuestas)', cat, async () => {
    const saved = process.env.GEMINI_API_KEY; process.env.GEMINI_API_KEY = 'SECRETO-DE-PRUEBA-123';
    try {
      const j = await post(P, '/jobs', auth(GT), { request: 'x' }); const all = [j.body, (await raw(P, '/jobs/status?id=nope', { headers: auth(GT) })).body, (await raw(P, '/ruta-inexistente', { headers: auth(GT) })).body, (await raw(P, '/jobs', { headers: { Authorization: 'Bearer mal' } })).body].join('|');
      for (const s of ['SECRETO-DE-PRUEBA-123', GT, IT, 'node_modules', 'at Object.']) assert.ok(!all.includes(s), `filtración: ${s}`);
    } finally { process.env.GEMINI_API_KEY = saved; }
  });
  await S.test('S9', 'Fail-fast: sin tokens, tokens cortos, de ejemplo, iguales o con contraseña de BD débil el gateway NO arranca; el mensaje no contiene valores', cat, async () => {
    const base = { GATEWAY_API_TOKEN: GT, INTERNAL_API_TOKEN: IT, DASHBOARD_PASSWORD: 'StrongDashboardPassword123!' };
    assert.doesNotThrow(() => validateSecrets(base));
    const cases = [{}, { ...base, GATEWAY_API_TOKEN: 'corto' }, { ...base, INTERNAL_API_TOKEN: 'change_me_' + 'x'.repeat(40) }, { ...base, INTERNAL_API_TOKEN: GT }, { ...base, DATABASE_URL: 'postgres://u:change_me_strong_postgres_password@h/db' }, { ...base, DATABASE_URL: 'postgres://u:corta@h/db' }];
    for (const c of cases) { let msg = null; try { validateSecrets(c); } catch (e) { msg = e.message; } assert.ok(msg, 'debió fallar: ' + JSON.stringify(Object.keys(c))); assert.ok(!msg.includes(GT) && !msg.includes('corta') && !msg.includes('change_me_strong'), 'el mensaje contiene un valor'); }
    await assert.rejects(() => startGateway({ port: 0, internalPort: 0, env: { DATA_FILE: tmpFile() } }), /Configuración de seguridad inválida/);
    return { cases: cases.length };
  });

  await S.test('S10', 'Autenticación del Dashboard: login, sesión HttpOnly, CSRF, logout y rate limiting', cat, async () => {
    // Start a gateway instance with DASHBOARD_PASSWORD='StrongDashboardPassword123!'
    const gw2 = await startGateway({ port: 0, internalPort: 0, env: { DATA_FILE: tmpFile(), GATEWAY_API_TOKEN: GT, INTERNAL_API_TOKEN: IT, DASHBOARD_PASSWORD: 'StrongDashboardPassword123!', CORS_ORIGINS: 'http://dash.local' }, configOverrides: mock.overrides() });
    const P2 = gw2.publicPort;
    const postJson = (p, h, o) => raw(P2, p, { method: 'POST', headers: { 'Content-Type': 'application/json', ...h }, body: JSON.stringify(o) });

    // 1. Without session, GET /jobs or POST /jobs -> 401
    const rNoAuth = await raw(P2, '/jobs');
    assert.equal(rNoAuth.status, 401);

    // 2. Incorrect login -> 401
    const rBadLogin = await postJson('/auth/login', {}, { password: 'WrongPassword' });
    assert.equal(rBadLogin.status, 401);

    // 3. Correct login -> 200 with Set-Cookie and CSRF token
    const rGoodLogin = await postJson('/auth/login', {}, { password: 'StrongDashboardPassword123!' });
    assert.equal(rGoodLogin.status, 200);
    const bodyLogin = JSON.parse(rGoodLogin.body);
    assert.ok(bodyLogin.csrfToken);
    const setCookie = rGoodLogin.headers['set-cookie'];
    assert.ok(setCookie); const cookieStr = Array.isArray(setCookie) ? setCookie[0] : setCookie;
    assert.ok(cookieStr.includes('HttpOnly'));
    assert.ok(cookieStr.includes('SameSite=Strict'));

    const sessionCookieMatch = cookieStr.match(/session=([^;]+)/);
    assert.ok(sessionCookieMatch);
    const sessionCookie = sessionCookieMatch[0];
    const csrfToken = bodyLogin.csrfToken;

    // 4. GET /auth/session with cookie -> authenticated: true
    const rSession = await raw(P2, '/auth/session', { headers: { Cookie: sessionCookie } });
    assert.equal(rSession.status, 200);
    assert.equal(JSON.parse(rSession.body).authenticated, true);

    // 5. POST /jobs without CSRF token -> 403
    const rNoCsrf = await postJson('/jobs', { Cookie: sessionCookie }, { request: 'test job' });
    assert.equal(rNoCsrf.status, 403);

    // 6. POST /jobs with session cookie and correct CSRF token -> 202
    const rJob = await postJson('/jobs', { Cookie: sessionCookie, 'X-CSRF-Token': csrfToken }, { request: 'test job' });
    assert.equal(rJob.status, 202);

    // 7. Logout -> invalidates session
    const rLogout = await postJson('/auth/logout', { Cookie: sessionCookie, 'X-CSRF-Token': csrfToken }, {});
    assert.equal(rLogout.status, 200);
    const rSessionAfter = await raw(P2, '/auth/session', { headers: { Cookie: sessionCookie } });
    assert.equal(JSON.parse(rSessionAfter.body).authenticated, false);

    // 8. Rate limiting on repeated login attempts (5 failed attempts -> 429)
    for (let i = 0; i < 5; i++) {
      await postJson('/auth/login', {}, { password: 'Bad' });
    }
    const rRate = await postJson('/auth/login', {}, { password: 'Bad' });
    assert.equal(rRate.status, 429);

    await gw2.close();
  });

  await gw.close(); await mock.close(); return S.save();
};
if (require.main === module) module.exports().then((f) => process.exit(f ? 1 : 0));
