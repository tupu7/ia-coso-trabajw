'use strict';
// Gateway HTTP: API pública + UI + lease/heartbeat + recuperación. Usa el motor de src/ como única implementación.
const http = require('node:http'); const fs = require('node:fs'); const path = require('node:path'); const crypto = require('node:crypto');
const ROOT = path.resolve(__dirname, '..'); const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i; const MAX_BODY = 1_000_000;

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0, over = false; const ch = [];
    req.on('data', (c) => { size += c.length; if (over) return; if (size > MAX_BODY) { over = true; ch.length = 0; } else ch.push(c); });
    req.on('end', () => {
      if (over) return reject(Object.assign(new Error('Cuerpo demasiado grande'), { status: 413 }));
      const t = Buffer.concat(ch).toString('utf8'); if (!t) return resolve({});
      try { resolve(JSON.parse(t)); } catch { reject(Object.assign(new Error('JSON inválido'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

async function startGateway({ port = 8080, host = '127.0.0.1', store, runner, leaseSec = 120, recoverySec = 0, staleSec = 30, log = () => {} } = {}) {
  const owner = `gw-${process.pid}-${crypto.randomBytes(3).toString('hex')}`; const running = new Set();
  const hbMs = Math.max(100, Math.floor((leaseSec * 1000) / 3));
  async function launch(id) {
    if (running.has(id)) return false;
    running.add(id);   // reserva SÍNCRONA antes de cualquier await: evita que lanzamientos simultáneos del mismo proceso pasen todos
    let row; try { row = await store.acquireLease(id, owner, leaseSec); } catch (e) { running.delete(id); throw e; }
    if (!row) { running.delete(id); return false; }
    const hb = setInterval(() => store.acquireLease(id, owner, leaseSec).catch(() => {}), hbMs);
    Promise.resolve().then(() => runner({ executionId: id, store })).catch((e) => log('error', 'run_failed', { id, error: e.message }))
      .finally(async () => { clearInterval(hb); running.delete(id); await store.releaseLease(id, owner).catch(() => {}); });
    return true;
  }
  async function recoverAll() { const out = []; for (const e of await store.findRecoverable(staleSec)) if (await launch(e.execution_id)) out.push(e.execution_id); return out; }
  const send = (res, code, body, type = 'application/json') => { const p = type === 'application/json' ? JSON.stringify(body) : body;
    res.writeHead(code, { 'Content-Type': type + '; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...(code === 413 ? { Connection: 'close' } : {}) }); res.end(p); };
  const lastError = (e) => { const l = e.error_logs || []; return l.length ? l[l.length - 1].message : null; };
  const brief = (e) => ({ execution_id: e.execution_id, status: e.execution_status, current_stage: e.current_stage, final_verdict: e.final_verdict, audit_completeness: e.audit_completeness,
    retry_count: e.retry_count, provider_used: e.provider_used, last_error: lastError(e), created_at: e.created_at, updated_at: e.updated_at });

  const server = http.createServer(async (req, res) => {
    try {
      const u = new URL(req.url, 'http://x'); const p = u.pathname.replace(/\/+$/, '') || '/';
      if (req.method === 'GET' && p === '/') return send(res, 200, fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8'), 'text/html');
      if (req.method === 'GET' && p === '/health') { try { await store.healthCheck(); return send(res, 200, { status: 'ok', db: true, running: running.size }); } catch { return send(res, 503, { status: 'degraded', db: false }); } }
      if (req.method === 'POST' && p === '/jobs') {
        const b = await readBody(req); const text = typeof b.request === 'string' ? b.request.trim() : '';
        if (!text || text.length > 50000) return send(res, 400, { error: 'El campo "request" es obligatorio (1-50000 caracteres).' });
        let key = req.headers['idempotency-key']; if (key !== undefined && !/^[\x21-\x7e]{1,200}$/.test(String(key))) return send(res, 400, { error: 'Idempotency-Key inválida (1-200 caracteres ASCII imprimibles).' });
        key = key || 'sha256:' + crypto.createHash('sha256').update(text).digest('hex');
        const { execution, deduplicated } = await store.createOrGetExecution({ original_request: text, idempotency_key: key });
        const status_url = `/jobs/status?id=${execution.execution_id}`;
        if (deduplicated) return send(res, 200, { execution_id: execution.execution_id, status: execution.execution_status, duplicate: true, status_url });
        await launch(execution.execution_id); return send(res, 202, { execution_id: execution.execution_id, status: 'processing', status_url });
      }
      if (req.method === 'GET' && (p === '/jobs/status' || p === '/jobs/result')) {
        const id = u.searchParams.get('id') || ''; if (!UUID.test(id)) return send(res, 400, { error: 'id inválido' });
        const e = await store.getExecution(id); if (!e) return send(res, 404, { error: 'not_found' });
        if (p === '/jobs/status') return send(res, 200, brief(e));
        if (e.execution_status === 'completed') return send(res, 200, { ...brief(e), final_result: e.final_result });
        if (e.execution_status === 'failed') return send(res, 409, { ...brief(e), error: 'La ejecución falló; use POST /recover?id= tras el enfriamiento de proveedores.' });
        return send(res, 202, { ...brief(e), message: 'Resultado aún no disponible' });
      }
      if (req.method === 'GET' && p === '/jobs') { const n = Math.min(Math.max(Number(u.searchParams.get('limit')) || 20, 1), 100);
        return send(res, 200, { jobs: (await store.listExecutions(n)).map((e) => ({ ...brief(e), request: String(e.original_request).slice(0, 120) })) }); }
      if (req.method === 'POST' && p === '/recover') {
        const id = u.searchParams.get('id');
        if (id) { if (!UUID.test(id)) return send(res, 400, { error: 'id inválido' }); const e = await store.getExecution(id); if (!e) return send(res, 404, { error: 'not_found' });
          if (e.execution_status === 'failed') await store.reopenFailed(id); return send(res, 200, { recovered: (await launch(id)) ? [id] : [] }); }
        return send(res, 200, { recovered: await recoverAll() });
      }
      return send(res, 404, { error: 'ruta no encontrada' });
    } catch (e) {
      if (e.status) return send(res, e.status, { error: e.message });
      log('error', 'handler', { error: e.message }); return send(res, 500, { error: 'Error interno' });
    }
  });
  await new Promise((r) => server.listen(port, host, r));
  const timer = recoverySec > 0 ? setInterval(() => recoverAll().catch(() => {}), recoverySec * 1000) : null;
  return { server, port: server.address().port, launch, recoverAll, running, close: async () => { if (timer) clearInterval(timer); await new Promise((r) => server.close(r)); } };
}

async function main() {
  const { createStore } = require('../src/store'); const { runOrResumeExecution } = require('../src/orchestrator'); const env = process.env;
  let store;
  if (env.DATABASE_URL) { const { Pool } = require('pg'); const pool = new Pool({ connectionString: env.DATABASE_URL });
    await pool.query(fs.readFileSync(path.join(ROOT, 'db', 'init', '02_lease.sql'), 'utf8')); store = createStore({ postgresPool: pool }); }
  else store = createStore({ dataFilePath: env.DATA_FILE || path.join(ROOT, 'data', 'council-state.json') });
  const g = await startGateway({ port: Number(env.PORT || 8080), host: env.HOST || '0.0.0.0', store, leaseSec: Number(env.LEASE_SEC || 120), recoverySec: Number(env.RECOVERY_INTERVAL_SEC || 60),
    staleSec: Number(env.RECOVERY_STALE_SEC || 30), runner: ({ executionId, store: s }) => runOrResumeExecution({ executionId, store: s }), log: (l, m, d) => console.log(JSON.stringify({ t: new Date().toISOString(), level: l, msg: m, ...d })) });
  console.log(JSON.stringify({ msg: 'gateway_listening', port: g.port, db: env.DATABASE_URL ? 'postgres' : 'file' }));
}
module.exports = { startGateway };
if (require.main === module) main().catch((e) => { console.error(e); process.exit(1); });
