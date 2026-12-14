'use strict';
// Cancelación real al perder el lease (V5.3).
// Cadena verificada: Gateway -> Heartbeat -> AbortController -> runOrResumeExecution -> runStage -> etapa -> executeWithResilience -> callSingleProvider -> fetch.
// Motor y Gateway REALES; proveedores HTTP SIMULADOS (el mock detecta si el cliente cerró la conexión); store de ARCHIVO.
const http = require('node:http');
const { startMock, suite, assert, tmpFile } = require('./lib');
const { createStore } = require('../src/store');
const { loadConfig } = require('../src/config_loader');
const { callSingleProvider, executeWithResilience } = require('../src/provider_client');
const { runOrResumeExecution } = require('../src/orchestrator');
const { startGateway } = require('../frontend/server');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 8000) => { const t = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t > ms) throw new Error('timeout esperando condición'); await sleep(50); } };
const post = (port, path, body) => new Promise((resolve, reject) => {
  const data = JSON.stringify(body);
  const req = http.request({ host: '127.0.0.1', port, method: 'POST', path, headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } }, (res) => {
    let raw = ''; res.on('data', (c) => (raw += c)); res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(raw || 'null') }));
  });
  req.on('error', reject); req.write(data); req.end();
});

module.exports = async function run() {
  const S = suite('abort'); const cat = 'simulada (Gateway/motor reales, proveedores HTTP simulados, store en archivo)';
  const mock = await startMock();
  const freshStore = async () => { mock.reset(); const store = createStore({ dataFilePath: tmpFile() }); const { execution } = await store.createOrGetExecution({ original_request: 'x', idempotency_key: 'k' + Math.random() }); return { store, id: execution.execution_id }; };
  const hangingCfg = () => loadConfig(mock.overrides({ REQUEST_TIMEOUT_MS: 30000 }));   // el timeout propio NO puede ser lo que corta la llamada
  const reason = () => new Error('Lease lost');

  await S.test('AB1', 'callSingleProvider: abortar la señal cierra la conexión HTTP en curso (no espera al timeout) y propaga el motivo', cat, async () => {
    mock.reset(); mock.behave = () => ({ hang: true });
    const cfg = hangingCfg(); const ac = new AbortController();
    const t0 = Date.now();
    const p = callSingleProvider({ providerName: 'groq', providerCfg: cfg.providers.groq, systemPrompt: 's', userPrompt: 'u', maxTokens: 10, timeoutMs: 30000, signal: ac.signal });
    await until(() => mock.calls.length === 1); ac.abort(reason());
    await assert.rejects(p, /Lease lost/);
    const elapsed = Date.now() - t0; assert.ok(elapsed < 2000, `tardó ${elapsed} ms`);
    await until(() => mock.calls[0].clientClosed === true); return { elapsed_ms: elapsed, server_saw_client_close: true };
  });

  await S.test('AB2', 'Señal ya abortada: no se abre ninguna conexión', cat, async () => {
    mock.reset(); const cfg = hangingCfg(); const ac = new AbortController(); ac.abort(reason());
    await assert.rejects(callSingleProvider({ providerName: 'groq', providerCfg: cfg.providers.groq, systemPrompt: 's', userPrompt: 'u', maxTokens: 10, timeoutMs: 30000, signal: ac.signal }), /Lease lost/);
    await sleep(100); assert.equal(mock.calls.length, 0); return { provider_calls: 0 };
  });

  await S.test('AB3', 'Sin señal el comportamiento anterior se conserva: el timeout propio sigue devolviendo fallo reintentable 408', cat, async () => {
    mock.reset(); mock.behave = () => ({ hang: true }); const cfg = hangingCfg();
    const r = await callSingleProvider({ providerName: 'groq', providerCfg: cfg.providers.groq, systemPrompt: 's', userPrompt: 'u', maxTokens: 10, timeoutMs: 300 });
    assert.equal(r.ok, false); assert.equal(r.status, 408); assert.equal(r.retryable, true); return { status: r.status };
  });

  await S.test('AB4', 'Espera entre reintentos interrumpible: al abortar durante el backoff no hay más llamadas ni más reintentos', cat, async () => {
    const { store, id } = await freshStore(); mock.behave = () => ({ status: 503 });
    const cfg = loadConfig(mock.overrides({ BACKOFF_MS: [20000, 20000, 20000], REQUEST_TIMEOUT_MS: 5000 }));
    const ac = new AbortController(); const t0 = Date.now();
    const p = executeWithResilience({ executionId: id, stage: 'executor', providerChain: [cfg.agents.executor.primary], config: cfg, store, systemPrompt: 's', userPrompt: 'u', schema: require('../src/config_loader').loadSchema('executor.schema.json'), maxTokens: 10, signal: ac.signal });
    await until(() => mock.calls.length === 1); await sleep(150);   // ya está esperando 20 s de backoff
    ac.abort(reason());
    await assert.rejects(p, /Lease lost/); const elapsed = Date.now() - t0; assert.ok(elapsed < 3000, `tardó ${elapsed} ms (backoff de 20 s no interrumpido)`);
    await sleep(200); assert.equal(mock.calls.length, 1, 'no debe haber llamadas tras la cancelación'); return { elapsed_ms: elapsed, provider_calls: mock.calls.length };
  });

  // --- Gateway completo: pérdida de lease detectada por el heartbeat ---
  // Inyección de fallo: tras la adquisición inicial, las renovaciones del heartbeat ven otro lease_epoch (otro propietario lo tomó).
  async function gatewayLosingLease(behave, realStore = null) {
    mock.reset(); mock.behave = behave;
    const real = realStore || createStore({ dataFilePath: tmpFile() }); let stolen = false;
    const store = new Proxy(real, { get(t, p) { if (p === 'acquireLease') return async (...a) => { const r = await t.acquireLease(...a); return r && stolen ? { ...r, lease_epoch: Number(r.lease_epoch) + 1 } : r; }; const v = t[p]; return typeof v === 'function' ? v.bind(t) : v; } });
    const gw = await startGateway({ insecureNoAuth: true, port: 0, internalPort: 0, env: { LEASE_SEC: '1' }, configOverrides: mock.overrides({ REQUEST_TIMEOUT_MS: 30000 }), store });
    const r = await post(gw.publicPort, '/jobs', { request: 'tarea' }); assert.equal(r.status, 202); const id = r.body.id || r.body.execution_id || r.body.job_id;
    return { gw, store: real, id, steal: () => { stolen = true; } };
  }

  await S.test('AB5', 'Gateway: el heartbeat detecta el lease perdido y la llamada HTTP en curso se cancela de inmediato (sin esperar al timeout de 30 s)', cat, async () => {
    const h = await gatewayLosingLease(({ agent }) => (agent === 'prompt_engineer' ? { hang: true } : null));
    try {
      await until(() => mock.calls.some((c) => c.agent === 'prompt_engineer')); const t0 = Date.now(); h.steal();
      const rec = mock.calls.find((c) => c.agent === 'prompt_engineer');
      await until(() => rec.clientClosed === true, 6000); const elapsed = Date.now() - t0;
      assert.ok(elapsed < 5000, `cancelación en ${elapsed} ms`);
      await until(() => h.gw.activeRuns.size === 0, 3000);
      const n = mock.calls.length; await sleep(600); assert.equal(mock.calls.length, n, 'no debe haber nuevas llamadas a proveedores tras perder el lease');
      const row = await h.store.getExecution(h.id); assert.notEqual(row.execution_status, 'failed', 'perder el lease no marca la ejecución como failed (otro propietario puede reanudarla)');
      return { cancelled_in_ms: elapsed, provider_calls: mock.calls.length, status: row.execution_status };
    } finally { await h.gw.close(); }
  });

  await S.test('AB6', 'Gateway + Council: al perder el lease se cancelan las TRES ramas paralelas y no se llega al Final Judge', cat, async () => {
    const h = await gatewayLosingLease(({ agent }) => (agent === 'council' ? { hang: true } : null));
    try {
      await until(() => mock.calls.filter((c) => c.agent === 'council').length === 3, 10000); const t0 = Date.now(); h.steal();
      const councilCalls = mock.calls.filter((c) => c.agent === 'council');
      await until(() => councilCalls.every((c) => c.clientClosed === true), 6000); const elapsed = Date.now() - t0;
      await until(() => h.gw.activeRuns.size === 0, 3000); await sleep(500);
      assert.equal(mock.count((c) => c.agent === 'judge'), 0, 'no debe ejecutarse el Final Judge');
      assert.equal(mock.count((c) => c.agent === 'council'), 3, 'sin reintentos de evaluadores tras la cancelación');
      const row = await h.store.getExecution(h.id); assert.notEqual(row.execution_status, 'failed'); assert.notEqual(row.execution_status, 'completed');
      return { roles_cancelled: councilCalls.map((c) => c.role), cancelled_in_ms: elapsed, status: row.execution_status };
    } finally { await h.gw.close(); }
  });

  await S.test('AB7', 'runOrResumeExecution con señal abortada entre etapas: se detiene antes de la siguiente etapa y no marca failed', cat, async () => {
    const { store, id } = await freshStore(); const a = await store.acquireLease(id, 'A', 60); const fence = { owner: 'A', token: Number(a.lease_epoch), lost: false };
    const ac = new AbortController(); mock.behave = ({ agent }) => { if (agent === 'prompt_engineer') setTimeout(() => ac.abort(reason()), 0); return null; };
    await assert.rejects(runOrResumeExecution({ executionId: id, store, configOverrides: mock.overrides(), fence, signal: ac.signal }), /Lease lost/);
    assert.equal(mock.count((c) => c.agent === 'executor'), 0); const row = await store.getExecution(id); assert.notEqual(row.execution_status, 'failed');
    return { executor_calls: 0, status: row.execution_status };
  });

  await S.test('AB8', 'Apagado del Gateway: close() aborta las ejecuciones en curso (conexión HTTP cerrada)', cat, async () => {
    const h = await gatewayLosingLease(({ agent }) => (agent === 'prompt_engineer' ? { hang: true } : null));
    await until(() => mock.calls.some((c) => c.agent === 'prompt_engineer')); const rec = mock.calls.find((c) => c.agent === 'prompt_engineer');
    await h.gw.close(); await until(() => rec.clientClosed === true, 3000); return { closed: true };
  });

  // --- Mismo escenario con PostgreSQL REAL (solo si TEST_DATABASE_URL apunta a una base aislada cuyo nombre contiene "test") ---
  const URL_PG = process.env.TEST_DATABASE_URL || ''; const pgOk = URL_PG && /\/[^/?]*test[^/?]*(\?|$)/i.test(URL_PG);
  if (!pgOk) { S.results.push({ id: 'AB9', desc: 'Cancelación por lease perdido con PostgreSQL real', category: 'integración PostgreSQL', status: 'SKIPPED', evidence: 'TEST_DATABASE_URL no definido o sin "test" en el nombre de la base' }); console.log('SKIP  [abort] AB9 PostgreSQL real no configurado'); }
  else {
    const { Pool } = require('pg'); const pool = new Pool({ connectionString: URL_PG });
    try {
      const pgStore = createStore({ postgresPool: pool }); await pgStore.ensureSchema(); await pool.query('TRUNCATE agent_executions CASCADE');
      await S.test('AB9', 'PostgreSQL REAL + Gateway: lease perdido -> llamada HTTP en curso cancelada, sin nuevas llamadas, ejecución no marcada failed', 'integración PostgreSQL (proveedores simulados)', async () => {
        const h = await gatewayLosingLease(({ agent }) => (agent === 'prompt_engineer' ? { hang: true } : null), pgStore);
        try {
          await until(() => mock.calls.some((c) => c.agent === 'prompt_engineer')); const t0 = Date.now(); h.steal();
          const rec = mock.calls.find((c) => c.agent === 'prompt_engineer'); await until(() => rec.clientClosed === true, 6000); const elapsed = Date.now() - t0;
          await until(() => h.gw.activeRuns.size === 0, 3000); const n = mock.calls.length; await sleep(600); assert.equal(mock.calls.length, n);
          const row = await h.store.getExecution(h.id); assert.notEqual(row.execution_status, 'failed'); return { cancelled_in_ms: elapsed, status: row.execution_status };
        } finally { await h.gw.close().catch(() => {}); }
      });
    } finally { await pool.end().catch(() => {}); }
  }

  await mock.close(); return S.save();
};
if (require.main === module) module.exports().then((f) => process.exit(f ? 1 : 0));
