'use strict';
/**
 * Gateway asíncrono local (puerto público 8080 + puerto interno 8081 solo para n8n).
 *  - API pública: POST /jobs, GET /jobs/status?id=, GET /jobs/result?id=, GET /jobs, GET /health, POST /recover
 *  - API interna (red Docker, NO publicada): etapas del motor src/ que los workflows de n8n invocan.
 * GATEWAY_MODE=n8n        -> tras crear un job dispara el webhook de n8n (workflow 00 Main Orchestrator)
 * GATEWAY_MODE=standalone -> ejecuta el motor en proceso (pruebas sin Docker, store en archivo)
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { createStore } = require('../src/store');
const { loadConfig } = require('../src/config_loader');
const { runOrResumeExecution, runStage, nextStage, STAGES } = require('../src/orchestrator');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_BODY = 256 * 1024;
const MAX_REQUEST_CHARS = 50000;

async function startGateway(opts = {}) {
  const env = { ...process.env, ...opts.env };
  const mode = env.GATEWAY_MODE || 'standalone';
  const n8nBase = (env.N8N_BASE_URL || 'http://n8n:5678').replace(/\/$/, '');
  const corsOrigins = (env.CORS_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
  const staleSec = Number(env.RECOVERY_STALE_SEC || 120);
  const configOverrides = opts.configOverrides || {};
  const errorRing = [];
  let pool = null;
  let store;
  if (opts.store) store = opts.store;
  else if (mode === 'standalone' || !env.DATABASE_URL) store = createStore({ dataFilePath: env.DATA_FILE });
  else {
    const { Pool } = require('pg');
    pool = new Pool({ connectionString: env.DATABASE_URL, max: 10 });
    store = createStore({ postgresPool: pool });
  }
  await store.ensureSchema();

  const log = (level, msg, extra = {}) => console[level === 'error' ? 'error' : 'log'](JSON.stringify({ t: new Date().toISOString(), level, msg, ...extra }));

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
  const running = new Set(); // solo para modo standalone
  async function runStandalone(id) {
    if (running.has(id)) return;
    running.add(id);
    const owner = `standalone-${process.pid}-${crypto.randomUUID()}`;
    try {
      if (!(await store.acquireLease(id, owner, 600))) return;
      const hb = setInterval(() => store.acquireLease(id, owner, 600).catch(() => {}), 60000);
      try { await runOrResumeExecution({ executionId: id, store, configOverrides }); } finally { clearInterval(hb); }
    } catch (e) {
      if (!e.simulatedCrash) log('error', 'standalone_run_failed', { id, error: e.message });
    } finally { running.delete(id); await store.releaseLease(id, owner).catch(() => {}); }
  }
  async function dispatch(id) {
    if (mode === 'standalone') { setImmediate(() => runStandalone(id)); return { dispatched: true }; }
    try {
      const r = await fetch(`${n8nBase}/webhook/mc-run`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ execution_id: id }), signal: AbortSignal.timeout(8000) });
      if (!r.ok) throw new Error(`n8n respondió HTTP ${r.status}`);
      return { dispatched: true };
    } catch (e) {
      log('error', 'dispatch_failed', { id, error: e.message });
      await store.appendEvent({ execution_id: id, stage: 'dispatch', event_type: 'dispatch_failed', message: e.message }).catch(() => {});
      return { dispatched: false, error: e.message }; // el job queda 'queued': el workflow de recuperación lo retomará
    }
  }

  // ---------------- API pública ----------------
  async function publicHandler(req, res) {
    const url = new URL(req.url, 'http://x');
    const route = `${req.method} ${url.pathname}`;
    try {
      if (req.method === 'OPTIONS') return send(req, res, 204, '', { 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type,Idempotency-Key' });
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
        let n8n = null;
        if (mode === 'n8n') { try { n8n = (await fetch(`${n8nBase}/healthz`, { signal: AbortSignal.timeout(2500) })).ok; } catch { n8n = false; } }
        const ok = db && (n8n === null || n8n);
        return send(req, res, db ? 200 : 503, { status: ok ? 'ok' : 'degraded', mode, db, n8n });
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
      return send(req, res, 404, { error: 'route_not_found' });
    } catch (e) {
      if (e.status) return send(req, res, e.status, { error: e.message }, e.status === 413 ? { Connection: 'close' } : {});
      log('error', 'public_handler', { route, error: e.message });
      return send(req, res, 500, { error: 'internal_error' });
    }
  }

  // ---------------- API interna (solo red Docker) ----------------
  async function internalHandler(req, res) {
    const config = loadConfig();
    const url = new URL(req.url, 'http://x');
    const route = `${req.method} ${url.pathname}`;
    try {
      let m;
      if ((m = url.pathname.match(/^\/internal\/executions\/([^/]+)\/(next|stage-failed)$/)) && req.method === 'POST') {
        const id = m[1]; if (!UUID.test(id)) return send(req, res, 400, { error: 'invalid id' });
        const body = await readBody(req); const owner = String(body.owner || 'n8n');
        const row = await store.getExecution(id);
        if (!row) return send(req, res, 404, { error: 'not_found' });
        if (m[2] === 'next') {
          if (row.execution_status === 'completed') return send(req, res, 200, { lease: false, next_stage: 'done' });
          if (row.execution_status === 'failed') return send(req, res, 200, { lease: false, next_stage: 'failed' });
          const leased = await store.acquireLease(id, owner, 600);
          if (!leased) return send(req, res, 200, { lease: false, next_stage: nextStage(row), reason: 'lease_held_by_other' });
          return send(req, res, 200, { lease: true, next_stage: nextStage(leased) });
        }
        // stage-failed: error transitorio de infraestructura; se deja 'interrupted' para que la recuperación reintente
        if (!['completed', 'failed'].includes(row.execution_status)) {
          await store.appendEvent({ execution_id: id, stage: row.current_stage, event_type: 'stage_infra_failure', message: String(body.error || 'unknown').slice(0, 500) });
          await store.updateExecution(id, { execution_status: 'interrupted', lease_owner: null, lease_until: null });
        }
        return send(req, res, 200, { ok: true });
      }
      if ((m = url.pathname.match(/^\/internal\/stages\/([a-z_]+)$/)) && req.method === 'POST') {
        const stage = m[1]; if (!STAGES.includes(stage)) return send(req, res, 400, { error: 'unknown stage' });
        const body = await readBody(req); const id = String(body.execution_id || ''); const owner = String(body.owner || 'n8n');
        if (!UUID.test(id)) return send(req, res, 400, { error: 'invalid execution_id' });
        if (!(await store.acquireLease(id, owner, 600))) {
          const row = await store.getExecution(id);
          if (row && row.execution_status === 'completed') return send(req, res, 200, { execution_id: id, stage, skipped: true, execution_status: 'completed', next_stage: 'done' });
          return send(req, res, 409, { error: 'lease_not_acquired' });
        }
        // Heartbeat: renueva el lease mientras la etapa corre (reintentos + backoff pueden superar los 10 min)
        const hb = setInterval(() => store.acquireLease(id, owner, 600).catch(() => {}), 60000);
        try {
          const { state, skipped } = await runStage({ executionId: id, stage, store, configOverrides });
          return send(req, res, 200, { execution_id: id, stage, skipped, execution_status: state.execution_status, next_stage: nextStage(state) });
        } catch (e) {
          log('error', 'stage_failed', { id, stage, error: e.message });
          return send(req, res, 500, { execution_id: id, stage, error: e.message });
        } finally { clearInterval(hb); }
      }
      if (route === 'GET /internal/interrupted') {
        const rows = await store.findInterruptedExecutions({ staleSec });
        return send(req, res, 200, { executions: rows.map((r) => ({ execution_id: r.execution_id, status: r.execution_status })) });
      }
      
      // FASE 3 & 5 endpoints
      if (route === 'GET /internal/agents') {
        const { listSpecialists } = require('../src/agent_registry');
        return send(req, res, 200, { agents: config.agents, specialists: listSpecialists() });
      }
      if (route === 'GET /internal/diagnostics') {
        const { runDiagnostics } = require('../src/diagnostics');
        return send(req, res, 200, runDiagnostics(config, store));
      }
      if (route === 'GET /internal/workstreams') {
        const { decomposeWorkstreams } = require('../src/workstreams');
        const reqText = query.get('request') || 'Design a functional drone';
        return send(req, res, 200, { workstreams: decomposeWorkstreams(reqText) });
      }

      
      if (route === 'GET /internal/agents') {
        const { listSpecialists } = require('../src/agent_registry');
        return send(req, res, 200, { agents: config.agents, specialists: listSpecialists() });
      }
      if (route === 'POST /internal/agents' || route === 'PUT /internal/agents') {
        const { registerOrUpdateSpecialist } = require('../src/agent_registry');
        const b = await readBody(req);
        try {
          const spec = registerOrUpdateSpecialist(b.id, b, config);
          return send(req, res, 200, { ok: true, specialist: spec });
        } catch (e) {
          return send(req, res, 400, { error: e.message });
        }
      }
      if (route === 'GET /api/health/details' || route === 'GET /internal/diagnostics') {
        const { runDiagnostics } = require('../src/diagnostics');
        const diag = await runDiagnostics(config, store);
        return send(req, res, 200, diag);
      }
      if (route === 'GET /internal/workstreams') {
        const { decomposeWorkstreams } = require('../src/workstreams');
        const u = new URL(req.url, 'http://localhost');
        const reqText = u.searchParams.get('request') || 'Design a functional drone';
        return send(req, res, 200, { workstreams: decomposeWorkstreams(reqText) });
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

  const publicServer = http.createServer(publicHandler);
  const internalServer = http.createServer(internalHandler);
  publicServer.requestTimeout = 30000; internalServer.requestTimeout = 60000;
  const pubPort = opts.port ?? Number(env.PORT || 8080);
  const intPort = opts.internalPort ?? Number(env.INTERNAL_PORT || 8081);
  const host = env.BIND_HOST || '0.0.0.0';
  await new Promise((r) => publicServer.listen(pubPort, host, r));
  await new Promise((r) => internalServer.listen(intPort, host, r));
  log('info', 'gateway_started', { mode, public_port: publicServer.address().port, internal_port: internalServer.address().port });
  return {
    store, publicPort: publicServer.address().port, internalPort: internalServer.address().port, runStandalone,
    async close() { await new Promise((r) => publicServer.close(r)); await new Promise((r) => internalServer.close(r)); if (pool) await pool.end(); },
  };
}

module.exports = { startGateway };
if (require.main === module) startGateway().catch((e) => { console.error(e); process.exit(1); });
