'use strict';
/**
 * Gateway HTTP (opción A): API pública (dashboard/backend) e interna (n8n), autenticadas con tokens distintos.
 * El motor de src/ ejecuta el pipeline COMPLETO dentro del gateway (lease + fencing + heartbeat). n8n solo inicia trabajos, consulta estado y resultados y dispara la recuperación.
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { createStore } = require('../src/store');
const { runOrResumeExecution, runStage, nextStage, STAGES } = require('../src/orchestrator');
const cfgMgr = require('../src/config_manager');
const { loadConfig } = require('../src/config_loader');
const { callSingleProvider } = require('../src/provider_client');
const { buildJobDetail } = require('../src/job_detail');
const { runDiagnostics } = require('../src/diagnostics');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_BODY = 256 * 1024;
const MAX_REQUEST_CHARS = 50000;


// ---------------- Seguridad ----------------
const crypto_ = require('node:crypto');
const PLACEHOLDER = /change_?me|changeme|example|placeholder|your[_-]?(token|key|password|secret)/i;
/** Fail-fast: valida secretos obligatorios. Los mensajes nombran variables, NUNCA valores. */
function validateSecrets(env) {
  const bad = [];
  for (const k of ['GATEWAY_API_TOKEN', 'INTERNAL_API_TOKEN']) {
    const v = env[k] || '';
    if (!v) bad.push(`${k} es obligatoria`); else if (v.length < 32) bad.push(`${k} debe tener al menos 32 caracteres`); else if (PLACEHOLDER.test(v)) bad.push(`${k} contiene un valor de ejemplo`);
  }
  if (env.GATEWAY_API_TOKEN && env.GATEWAY_API_TOKEN === env.INTERNAL_API_TOKEN) bad.push('GATEWAY_API_TOKEN e INTERNAL_API_TOKEN deben ser distintos');
  const dashPassHash = env.DASHBOARD_PASSWORD_HASH || '';
  const dashPass = env.DASHBOARD_PASSWORD || '';
  if (!dashPassHash && !dashPass) {
    bad.push('DASHBOARD_PASSWORD_HASH o DASHBOARD_PASSWORD es obligatorio');
  } else if (dashPass && (dashPass.length < 16 || PLACEHOLDER.test(dashPass))) {
    bad.push('DASHBOARD_PASSWORD es débil o contiene un valor de ejemplo (mínimo 16 caracteres)');
  }
  if (env.DATABASE_URL) { try { const pw = decodeURIComponent(new URL(env.DATABASE_URL).password || ''); if (pw.length < 16 || PLACEHOLDER.test(pw)) bad.push('la contraseña de DATABASE_URL es débil o de ejemplo'); } catch { bad.push('DATABASE_URL inválida'); } }
  if (bad.length) { const e = new Error('Configuración de seguridad inválida: ' + bad.join('; ')); e.code = 'INSECURE_CONFIG'; throw e; }
}
const sha = (v) => crypto_.createHash('sha256').update(String(v)).digest();
const tokenEq = (given, expected) => crypto_.timingSafeEqual(sha(given), sha(expected));   // comparación en tiempo constante
const hostOf = (h) => { const v = String(h || '').trim().toLowerCase(); return v.startsWith('[') ? v.slice(0, v.indexOf(']') + 1) : v.split(':')[0]; };
const list = (v, d) => String(v || d).split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);

async function startGateway(opts = {}) {
  const env = { ...process.env, ...opts.env };
  if (!opts.insecureNoAuth) validateSecrets(env);   // sin tokens válidos el gateway NO arranca
  const pubHosts = list(env.ALLOWED_HOSTS, 'localhost,127.0.0.1,[::1]'); const intHosts = list(env.INTERNAL_ALLOWED_HOSTS, 'gateway,localhost,127.0.0.1');
  const corsOrigins = (env.CORS_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
  const staleSec = Number(env.RECOVERY_STALE_SEC || 120);
  const configOverrides = opts.configOverrides || {};
  const errorRing = [];
  const lastLiveTests = {};
  const adminOpts = { configOverrides, allowPrivateProviderUrls: Boolean(opts.allowPrivateProviderUrls), dnsLookup: opts.dnsLookup || null };
  let pool = null;
  let store;
  if (opts.store) store = opts.store;
  else if (!env.DATABASE_URL) store = createStore({ dataFilePath: env.DATA_FILE });
  else {
    const { Pool } = require('pg');
    pool = new Pool({ connectionString: env.DATABASE_URL, max: 10 });
    store = createStore({ postgresPool: pool });
  }
  await store.ensureSchema();

  const log = (level, msg, extra = {}) => console[level === 'error' ? 'error' : 'log'](JSON.stringify({ t: new Date().toISOString(), level, msg, ...extra }));

  // ---------------- Sesiones y Autenticación del Dashboard ----------------
  const sessions = new Map(); // sessionId -> { createdAt, expiresAt, csrfToken, ip }
  const loginAttempts = new Map(); // ip -> { count, lockedUntil }
  const SESSION_TTL_MS = Number(env.SESSION_TTL_MS || 8 * 3600 * 1000); // 8 hours
  const MAX_LOGIN_ATTEMPTS = 5;
  const LOCKOUT_MS = 15 * 60 * 1000; // 15 minutes

  // Password hash setup
  let storedPasswordHash = env.DASHBOARD_PASSWORD_HASH || '';
  if (!storedPasswordHash && env.DASHBOARD_PASSWORD) {
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = crypto.scryptSync(env.DASHBOARD_PASSWORD, salt, 64).toString('hex');
    storedPasswordHash = `${salt}:${hash}`;
  }
  function verifyPassword(password) {
    if (!storedPasswordHash) return false;
    try {
      const [salt, hash] = storedPasswordHash.split(':');
      if (!salt || !hash) return false;
      const computed = crypto.scryptSync(password, salt, 64).toString('hex');
      return crypto.timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(computed, 'hex'));
    } catch {
      return false;
    }
  }

  function parseCookies(req) {
    const list = {};
    const rc = req.headers.cookie;
    if (rc && typeof rc === 'string') {
      rc.split(';').forEach((cookie) => {
        const parts = cookie.split('=');
        list[parts.shift().trim()] = decodeURIComponent(parts.join('='));
      });
    }
    return list;
  }

  function getClientIp(req) {
    return req.headers['x-forwarded-for'] || req.socket.remoteAddress || '127.0.0.1';
  }

  // Cleanup expired sessions periodically
  setInterval(() => {
    const now = Date.now();
    for (const [id, s] of sessions.entries()) {
      if (s.expiresAt < now) sessions.delete(id);
    }
  }, 60000);

  // ---------------- utilidades ----------------
  const send = (req, res, code, body, headers = {}) => {
    const h = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...headers };
    const origin = req.headers.origin;
    if (origin && corsOrigins.includes(origin)) { h['Access-Control-Allow-Origin'] = origin; h['Vary'] = 'Origin'; }
    res.writeHead(code, h);
    res.end(typeof body === 'string' ? body : JSON.stringify(body));
  };
  const readBody = (req) => new Promise((resolve, reject) => {
    let size = 0; let over = false; const chunks = [];
    req.on('data', (c) => { size += c.length; if (over) return; if (size > MAX_BODY) { over = true; chunks.length = 0; reject(Object.assign(new Error('Body too large'), { status: 413 })); } else chunks.push(c); });
    req.on('end', () => {
      if (over) return;
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(Object.assign(new Error('Invalid JSON body'), { status: 400 })); }
    });
    req.on('error', reject);
  });
  const publicView = (row) => ({
    execution_id: row.execution_id,
    status: row.execution_status,
    current_stage: row.current_stage,
    next_stage: nextStage(row),
    audit_completeness: row.audit_completeness,
    final_verdict: row.final_verdict,
    provider_used: row.provider_used,
    retry_count: row.retry_count,
    refinement_skipped: row.refinement_skipped,
    last_error: (row.error_logs || []).slice(-1)[0] || null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  });

  // ---------------- ejecución ----------------
  const LEASE_SEC = Number(env.LEASE_SEC || 120);
  // Heartbeat con fencing: si la renovación falla/otro propietario toma el lease, la ejecución se marca como perdida y deja de escribir.
  function startHeartbeat(id, fence, abortController) {
    let lastOk = Date.now();
    const t = setInterval(async () => {
      try {
        const r = await store.acquireLease(id, fence.owner, LEASE_SEC);
        if (!r || Number(r.lease_epoch) !== fence.token) {
          fence.lost = true;
          if (abortController) abortController.abort(new Error('Lease lost'));
          clearInterval(t);
          log('error', 'lease_lost', { id });
        } else {
          lastOk = Date.now();
        }
      } catch {
        if (Date.now() - lastOk > LEASE_SEC * 1000) {
          fence.lost = true;
          if (abortController) abortController.abort(new Error('Lease lost unrenewable'));
          clearInterval(t);
          log('error', 'lease_lost_unrenewable', { id });
        }
      }
    }, Math.max(100, (LEASE_SEC * 1000) / 3));
    return () => clearInterval(t);
  }
  const running = new Set(); // solo para modo standalone
  const activeRuns = new Map(); // id -> AbortController de la ejecución en curso (para cancelación y apagado)
  async function runStandalone(id) {
    if (running.has(id)) return;
    running.add(id);
    const owner = `standalone-${process.pid}-${crypto.randomUUID()}`;
    try {
      const row = await store.acquireLease(id, owner, LEASE_SEC); if (!row) return;
      const fence = { owner, token: Number(row.lease_epoch), lost: false };
      // AbortController de la ejecución: el heartbeat lo aborta al perder el lease y la señal se propaga
      // runOrResumeExecution -> runStage -> etapa -> executeWithResilience -> callSingleProvider -> fetch.
      const abortController = new AbortController();
      activeRuns.set(id, abortController);
      const stop = startHeartbeat(id, fence, abortController);
      try { await runOrResumeExecution({ executionId: id, store, configOverrides, fence, signal: abortController.signal }); }
      finally { stop(); activeRuns.delete(id); }
    } catch (e) {
      if (e.simulatedCrash) { /* fallo simulado en pruebas */ }
      else if (e.name === 'LeaseLostError' || /^Lease lost/.test(e.message || '')) log('warn', 'standalone_run_cancelled_lease_lost', { id, error: e.message });
      else log('error', 'standalone_run_failed', { id, error: e.message });
    } finally { running.delete(id); await store.releaseLease(id, owner).catch(() => {}); }
  }
  async function dispatch(id) {
    setImmediate(() => runStandalone(id));   // el motor ejecuta el pipeline completo; n8n NUNCA dirige las etapas
    return { dispatched: true };
  }

  // ---------------- API pública ----------------
  async function publicHandler(req, res) {
    const url = new URL(req.url, 'http://x');
    const route = `${req.method} ${url.pathname}`;
    try {
      if (req.method === 'OPTIONS') return send(req, res, 204, '', { 'Access-Control-Allow-Methods': 'GET,POST,PUT,OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type,Idempotency-Key,X-CSRF-Token' });
      
      // Rutas de Autenticación de Dashboard
      if (route === 'GET /auth/session') {
        const cookies = parseCookies(req);
        const sessId = cookies.session;
        const sess = sessId ? sessions.get(sessId) : null;
        const authenticated = !!(sess && sess.expiresAt > Date.now());
        return send(req, res, 200, { authenticated, csrfToken: authenticated ? sess.csrfToken : null });
      }

      if (route === 'POST /auth/login') {
        const ip = getClientIp(req);
        const attempt = loginAttempts.get(ip) || { count: 0, lockedUntil: 0 };
        const now = Date.now();
        if (attempt.lockedUntil > now) {
          const waitMin = Math.ceil((attempt.lockedUntil - now) / 60000);
          return send(req, res, 429, { error: `Demasiados intentos fallidos. Inténtelo de nuevo en ${waitMin} minutos.` });
        }
        const body = await readBody(req);
        const password = typeof body.password === 'string' ? body.password : '';
        if (!verifyPassword(password)) {
          attempt.count += 1;
          if (attempt.count >= MAX_LOGIN_ATTEMPTS) {
            attempt.lockedUntil = now + LOCKOUT_MS;
            attempt.count = 0;
          }
          loginAttempts.set(ip, attempt);
          return send(req, res, 401, { error: 'Credenciales inválidas' });
        }
        loginAttempts.delete(ip);
        const sessId = crypto.randomUUID();
        const csrfToken = crypto.randomUUID();
        const expiresAt = now + SESSION_TTL_MS;
        sessions.set(sessId, { createdAt: now, expiresAt, csrfToken, ip });

        const isSecure = req.headers['x-forwarded-proto'] === 'https' || req.socket.encrypted;
        const cookieOpts = `session=${sessId}; Path=/; HttpOnly; SameSite=Strict${isSecure ? '; Secure' : ''}`;
        res.setHeader('Set-Cookie', cookieOpts);
        return send(req, res, 200, { ok: true, csrfToken });
      }

      if (route === 'POST /auth/logout') {
        const cookies = parseCookies(req);
        const sessId = cookies.session;
        if (sessId) sessions.delete(sessId);
        const isSecure = req.headers['x-forwarded-proto'] === 'https' || req.socket.encrypted;
        const cookieOpts = `session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${isSecure ? '; Secure' : ''}`;
        res.setHeader('Set-Cookie', cookieOpts);
        return send(req, res, 200, { ok: true });
      }

      if (route === 'GET /' || route === 'GET /index.html') {
        const html = fs.readFileSync(path.join(__dirname, 'index.html'));
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'", 'X-Content-Type-Options': 'nosniff' });
        return res.end(html);
      }
      if (route === 'POST /jobs') {
        const body = await readBody(req);
        const text = typeof body.request === 'string' ? body.request.trim() : '';
        if (!text || text.length > MAX_REQUEST_CHARS) return send(req, res, 400, { error: `El campo "request" es obligatorio (1-${MAX_REQUEST_CHARS} caracteres).` });
        const header = req.headers['idempotency-key'];
        if (header !== undefined && (!String(header).trim() || String(header).length > 200)) return send(req, res, 400, { error: 'Idempotency-Key inválida (1-200 caracteres).' });
        const key = header ? `key:${String(header).trim()}` : `sha256:${crypto.createHash('sha256').update(text).digest('hex')}`;
        const { execution, deduplicated } = await store.createOrGetExecution({ original_request: text, idempotency_key: key });
        const base = { execution_id: execution.execution_id, status: execution.execution_status, status_url: `/jobs/status?id=${execution.execution_id}`, result_url: `/jobs/result?id=${execution.execution_id}` };
        if (deduplicated) return send(req, res, 200, { ...base, duplicate: true });
        const d = await dispatch(execution.execution_id);
        return send(req, res, 202, { ...base, dispatched: d.dispatched });
      }
      if (route === 'GET /jobs/status' || route === 'GET /jobs/result') {
        const id = url.searchParams.get('id') || '';
        if (!UUID.test(id)) return send(req, res, 400, { error: 'Parámetro "id" inválido (se espera un UUID).' });
        const row = await store.getExecution(id);
        if (!row) return send(req, res, 404, { error: 'not_found' });
        if (url.pathname.endsWith('/status')) return send(req, res, 200, publicView(row));
        if (row.execution_status !== 'completed') return send(req, res, 202, { ...publicView(row), message: 'Resultado aún no disponible' });
        return send(req, res, 200, { ...publicView(row), final_result: row.final_result, evaluator_results: (row.evaluator_results || []).map((e) => ({ evaluator_role: e.evaluator_role, status: e.status, provider: e.provider, verdict: e.verdict, overall_score: e.overall_score, error_message: e.error_message })) });
      }
      if (route === 'GET /jobs') {
        const limit = Math.min(Math.max(parseInt(url.searchParams.get('limit') || '20', 10) || 20, 1), 100);
        const rows = await store.listExecutions(limit);
        return send(req, res, 200, { jobs: rows.map((r) => ({ ...publicView(r), request: String(r.original_request).slice(0, 120) })) });
      }
      if (route === 'GET /health') {
        let db = false; try { db = await store.healthCheck(); } catch { db = false; }
        return send(req, res, db ? 200 : 503, { status: db ? 'ok' : 'degraded', db });
      }
      if (route === 'POST /recover') {
        const id = url.searchParams.get('id');
        const ids = [];
        if (id) {
          if (!UUID.test(id)) return send(req, res, 400, { error: 'Parámetro "id" inválido.' });
          const row = await store.getExecution(id);
          if (!row) return send(req, res, 404, { error: 'not_found' });
          if (row.execution_status === 'failed') await store.resetFailed(id);
          ids.push(id);
        } else for (const r of await store.findInterruptedExecutions({ staleSec })) ids.push(r.execution_id);
        const out = []; for (const i of ids) out.push({ execution_id: i, ...(await dispatch(i)) });
        return send(req, res, 202, { recovered: out });
      }
      if (route === 'GET /assets/render.js') {
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' });
        return res.end(fs.readFileSync(path.join(__dirname, 'render.js')));
      }
      if (route === 'GET /jobs/detail') {
        const id = url.searchParams.get('id') || '';
        if (!UUID.test(id)) return send(req, res, 400, { error: 'Parámetro "id" inválido (se espera un UUID).' });
        const row = await store.getExecution(id);
        if (!row) return send(req, res, 404, { error: 'not_found' });
        const [runs, events, telemetry, workstreams] = await Promise.all([store.getEvaluatorRuns(id), store.getEvents(id), store.getTelemetry(id), store.getWorkstreams(id)]);
        return send(req, res, 200, buildJobDetail({ row, runs, events, telemetry, workstreams }));
      }
      // ---- Administración (misma autenticación de sesión/Bearer + CSRF en métodos de escritura) ----
      if (route === 'GET /admin/providers') return send(req, res, 200, await cfgMgr.listProviders({ store, opts: adminOpts, env: process.env }));
      if (route === 'POST /admin/providers') return send(req, res, 201, await cfgMgr.createProvider({ body: await readBody(req), opts: adminOpts }));
      const pm = /^\/admin\/providers\/([a-z][a-z0-9_]{1,31})(\/test)?$/.exec(url.pathname);
      if (pm && req.method === 'PUT' && !pm[2]) return send(req, res, 200, await cfgMgr.updateProvider({ id: pm[1], body: await readBody(req), opts: adminOpts }));
      if (pm && req.method === 'POST' && pm[2]) {
        const body = await readBody(req);
        if (body.confirm_external_request !== true) return send(req, res, 400, { error: 'Esta prueba consume 1 solicitud externa real. Envíe confirm_external_request=true para confirmarlo.' });
        const cfg = loadConfig(configOverrides); const pc = cfg.providers[pm[1]];
        if (!pc) return send(req, res, 404, { error: 'provider_not_found' });
        if (!pc.enabled) return send(req, res, 409, { error: 'El proveedor está deshabilitado' });
        const resv = await store.reserveProviderCall(pm[1], pc.free_tier_limits?.rpd ?? null);
        if (!resv.allowed) return send(req, res, 429, { error: 'Cuota diaria agotada; la prueba no se ejecutó' });
        const r = await callSingleProvider({ providerName: pm[1], providerCfg: pc, systemPrompt: 'Responde únicamente con el JSON {"ok":true}', userPrompt: 'ping', maxTokens: 32, timeoutMs: Math.min(cfg.execution.request_timeout_ms || 30000, 30000) });
        const u = r.usage || {};
        await store.recordTelemetry({ execution_id: null, stage: 'provider_test', agent: 'provider_test', provider: pm[1], model: pc.model, attempt: 1, latency_ms: r.latencyMs, http_status: r.status, success: Boolean(r.ok), outcome: r.ok ? 'success' : 'http_error', error_message: r.ok ? null : r.error, prompt_tokens: u.prompt_tokens, completion_tokens: u.completion_tokens, total_tokens: u.total_tokens, usage_available: Boolean(u.available) });
        lastLiveTests[pm[1]] = { ok: Boolean(r.ok), at: new Date().toISOString(), error: r.ok ? null : String(r.error).slice(0, 200) };
        return send(req, res, 200, { provider: pm[1], consumed_external_request: true, ok: Boolean(r.ok), http_status: r.status ?? null, latency_ms: r.latencyMs ?? null, error: r.ok ? null : String(r.error).slice(0, 200) });
      }
      if (route === 'GET /admin/agents') return send(req, res, 200, cfgMgr.listAgents({ opts: adminOpts }));
      if (route === 'POST /admin/agents') return send(req, res, 201, await cfgMgr.createAgent({ body: await readBody(req), opts: adminOpts }));
      const am = /^\/admin\/agents\/([a-z][a-z0-9_]{2,47})$/.exec(url.pathname);
      if (am && req.method === 'PUT') return send(req, res, 200, await cfgMgr.updateAgent({ id: am[1], body: await readBody(req), opts: adminOpts }));
      if (route === 'GET /admin/diagnostics') return send(req, res, 200, await runDiagnostics({ store, opts: adminOpts, env: process.env, gateway: { insecureNoAuth: Boolean(opts.insecureNoAuth), activeRuns: activeRuns.size, lastLiveTests } }));
      return send(req, res, 404, { error: 'route_not_found' });
    } catch (e) {
      if (e.status) return send(req, res, e.status, { error: e.message, ...(e.details ? { details: e.details } : {}) }, e.status === 413 ? { Connection: 'close' } : {});
      log('error', 'public_handler', { route, error: e.message });
      return send(req, res, 500, { error: 'internal_error' });
    }
  }

  // ---------------- API interna (solo red Docker) ----------------
  async function internalHandler(req, res) {
    const url = new URL(req.url, 'http://x');
    const route = `${req.method} ${url.pathname}`;
    try {
      // API de trabajos para n8n (opción A): mismas operaciones que la API pública. El pipeline completo lo ejecuta SIEMPRE el gateway/motor.
      if (/^\/internal\/(jobs|jobs\/status|jobs\/result|recover)$/.test(url.pathname)) { req.url = req.url.replace(/^\/internal/, ''); return publicHandler(req, res); }
      if (route === 'GET /internal/interrupted') {
        const rows = await store.findInterruptedExecutions({ staleSec });
        return send(req, res, 200, { executions: rows.map((r) => ({ execution_id: r.execution_id, status: r.execution_status })) });
      }
      if (route === 'GET /internal/providers/health') {
        const out = {}; for (const p of ['google', 'groq', 'openrouter', 'ollama']) out[p] = await store.getProviderHealth(p);
        return send(req, res, 200, out);
      }
      if (route === 'POST /internal/error-log') {
        const b = await readBody(req); const entry = { t: new Date().toISOString(), workflow: String(b.workflow || '').slice(0, 200), node: String(b.node || '').slice(0, 200), message: String(b.message || '').slice(0, 1000) };
        errorRing.push(entry); if (errorRing.length > 200) errorRing.shift(); log('error', 'n8n_error', entry);
        return send(req, res, 200, { ok: true });
      }
      if (route === 'GET /internal/error-log') return send(req, res, 200, { errors: errorRing });
      return send(req, res, 404, { error: 'route_not_found' });
    } catch (e) {
      if (e.status) return send(req, res, e.status, { error: e.message });
      log('error', 'internal_handler', { route, error: e.message });
      return send(req, res, 500, { error: 'internal_error' });
    }
  }

  // Tres comprobaciones INDEPENDIENTES, todas obligatorias (ninguna sustituye a otra): Host, Origin, token o sesión.
  function checkAccess(req, kind) {
    if (opts.insecureNoAuth) return { ok: true, authed: true };
    const hostOk = (kind === 'public' ? pubHosts : intHosts).includes(hostOf(req.headers.host));
    if (!hostOk) return { ok: false, code: 403, error: 'host_not_allowed' };                       // protección contra DNS rebinding
    const origin = req.headers.origin;
    if (origin && (kind === 'internal' || !corsOrigins.includes(origin))) return { ok: false, code: 403, error: 'origin_not_allowed' };
    
    // Check Bearer Token (for API clients / automated tests / n8n internal)
    const m = /^Bearer (.+)$/.exec(String(req.headers.authorization || ''));
    const expected = kind === 'public' ? env.GATEWAY_API_TOKEN : env.INTERNAL_API_TOKEN;
    const bearerAuthed = !!m && tokenEq(m[1], expected);

    if (bearerAuthed) return { ok: true, authed: true, authType: 'bearer' };

    // For public kind, also check session cookie
    if (kind === 'public') {
      const cookies = parseCookies(req);
      const sessId = cookies.session;
      const sess = sessId ? sessions.get(sessId) : null;
      if (sess && sess.expiresAt > Date.now()) {
        // If method is POST/PUT/DELETE, verify CSRF token
        if (['POST', 'PUT', 'DELETE', 'PATCH'].includes(req.method)) {
          const csrfHeader = req.headers['x-csrf-token'];
          if (!csrfHeader || csrfHeader !== sess.csrfToken) {
            return { ok: false, code: 403, error: 'csrf_token_invalid' };
          }
        }
        return { ok: true, authed: true, authType: 'session' };
      }
    }

    return { ok: true, authed: false };
  }

  const secured = (kind, handler) => async (req, res) => {
    const v = checkAccess(req, kind);
    if (!v.ok) return send(req, res, v.code, { error: v.error });
    const urlObj = new URL(req.url, 'http://x');
    const path = urlObj.pathname;
    
    if (!v.authed) {
      // Únicas rutas sin token ni sesión: sonda de salud mínima, página estática, comprobación de sesión y login/logout
      if (kind === 'public' && req.method === 'GET' && path === '/health') { let db = false; try { db = await store.healthCheck(); } catch { db = false; } return send(req, res, db ? 200 : 503, { status: db ? 'ok' : 'degraded' }); }
      if (kind === 'public' && req.method === 'GET' && (path === '/' || path === '/index.html' || path === '/auth/session' || path === '/assets/render.js')) return handler(req, res);
      if (kind === 'public' && req.method === 'POST' && path === '/auth/login') return handler(req, res);
      return send(req, res, 401, { error: 'unauthorized' }, { 'WWW-Authenticate': 'Bearer' });
    }
    return handler(req, res);
  };

  const publicServer = http.createServer(secured('public', publicHandler));
  const internalServer = http.createServer(secured('internal', internalHandler));
  publicServer.requestTimeout = 30000; internalServer.requestTimeout = 60000;
  const pubPort = opts.port ?? Number(env.PORT || 8080);
  const intPort = opts.internalPort ?? Number(env.INTERNAL_PORT || 8081);
  const host = env.BIND_HOST || '0.0.0.0';
  await new Promise((r) => publicServer.listen(pubPort, host, r));
  await new Promise((r) => internalServer.listen(intPort, host, r));
  log('info', 'gateway_started', { public_port: publicServer.address().port, internal_port: internalServer.address().port });
  return {
    store, publicPort: publicServer.address().port, internalPort: internalServer.address().port, runStandalone, sessions, activeRuns,
    async close() { for (const c of activeRuns.values()) c.abort(new Error('Gateway shutting down')); await new Promise((r) => publicServer.close(r)); await new Promise((r) => internalServer.close(r)); if (pool) await pool.end(); },
  };
}

module.exports = { startGateway, validateSecrets };
if (require.main === module) startGateway().catch((e) => { console.error(e); process.exit(1); });
