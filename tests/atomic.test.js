'use strict';
// Pruebas del motor REAL (src/) con proveedor HTTP simulado y almacenamiento en archivo (NO PostgreSQL).
// Demuestran la lógica de cuota/circuit breaker bajo concurrencia. El SQL de PostgreSQL se prueba aparte (tests/postgres.test.js).
const http = require('node:http'); const assert = require('node:assert/strict'); const fs = require('node:fs'); const path = require('node:path'); const os = require('node:os');
const SRC = process.env.SRC_DIR || path.join(__dirname, '..', 'src');
const { createStore } = require(path.join(SRC, 'store')); const { loadConfig, loadSchema } = require(path.join(SRC, 'config_loader'));
const { executeWithResilience } = require(path.join(SRC, 'provider_client'));
const results = []; const rec = (id, desc, ok, evidence) => { results.push({ id, desc, status: ok ? 'PASS' : 'FAIL', evidence }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${id} ${desc}${ok ? '' : '  ' + JSON.stringify(evidence)}`); };
const GOOD = { solution: 's', implementation_details: [], technical_decisions: [], assumptions: [], limitations: [], self_review: { requirements_met: [], requirements_not_met: [], potential_errors: [] } };
function mock(handler) { let calls = 0; const srv = http.createServer((req, res) => { calls++; req.resume(); req.on('end', () => handler(req, res, calls)); });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ srv, url: `http://127.0.0.1:${srv.address().port}`, calls: () => calls }))); }
const store0 = () => createStore({ dataFilePath: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'st-')), 's.json') });
process.env.OPENROUTER_API_KEY = 'test'; process.env.GROQ_API_KEY = 'test';
const cfg = (url, o = {}) => loadConfig({ OPENROUTER_BASE_URL: url, GROQ_BASE_URL: url, BACKOFF_MS: [1, 1, 1], MAX_RETRIES: 3, CIRCUIT_BREAKER_THRESHOLD: 99, ...o });
const run = (store, config, chain, id) => executeWithResilience({ executionId: id, stage: 'executor', providerChain: chain, config, store, systemPrompt: 's', userPrompt: 'u', schema: loadSchema('executor.schema.json'), maxTokens: 64 });

(async () => {
  // A1: 6 ejecuciones concurrentes contra OpenRouter caído (503) con límite diario 5: nunca más de 5 llamadas HTTP reales
  { const m = await mock((q, s) => { s.statusCode = 503; s.end('{}'); }); const st = store0();
    const { execution } = await st.createOrGetExecution({ original_request: 'x', idempotency_key: 'k' });
    await Promise.all(Array.from({ length: 6 }, () => run(st, cfg(m.url, { OPENROUTER_DAILY_LIMIT: '5' }), ['openrouter'], execution.execution_id)));
    const h = await st.getProviderHealth('openrouter'); m.srv.close();
    rec('A1', 'Cuota diaria OpenRouter (límite 5) con 6 ejecuciones concurrentes: máx. 5 llamadas reales', m.calls() <= 5 && h.daily_requests === m.calls(), { http_calls: m.calls(), counter: h.daily_requests }); }
  // A2: el contador coincide exactamente con las llamadas enviadas (sin incrementos perdidos), proveedor sano
  { const m = await mock((q, s) => { s.setHeader('content-type', 'application/json'); s.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(GOOD) } }] })); }); const st = store0();
    const { execution } = await st.createOrGetExecution({ original_request: 'x', idempotency_key: 'k' });
    const rs = await Promise.all(Array.from({ length: 20 }, () => run(st, cfg(m.url, { OPENROUTER_DAILY_LIMIT: '50' }), ['openrouter'], execution.execution_id)));
    const h = await st.getProviderHealth('openrouter'); m.srv.close();
    rec('A2', '20 llamadas concurrentes exitosas: contador = llamadas reales (sin incrementos perdidos)', rs.every((r) => r.ok) && h.daily_requests === 20 && m.calls() === 20, { http_calls: m.calls(), counter: h.daily_requests }); }
  // A3: fallos concurrentes: el circuit breaker cuenta todos los fallos y se abre
  { const m = await mock((q, s) => { s.statusCode = 500; s.end('{}'); }); const st = store0();
    const { execution } = await st.createOrGetExecution({ original_request: 'x', idempotency_key: 'k' });
    await Promise.all(Array.from({ length: 4 }, () => run(st, cfg(m.url, { CIRCUIT_BREAKER_THRESHOLD: 3, MAX_RETRIES: 0 }), ['groq'], execution.execution_id)));
    const h = await st.getProviderHealth('groq'); m.srv.close();
    rec('A3', 'Fallos concurrentes: contador de fallos = llamadas fallidas y circuito OPEN', h.circuit_state === 'OPEN' && h.consecutive_failures === m.calls(), { state: h.circuit_state, failures: h.consecutive_failures, http_calls: m.calls() }); }
  // A4: circuito abierto evita llamadas nuevas
  { const m = await mock((q, s) => { s.statusCode = 500; s.end('{}'); }); const st = store0();
    const { execution } = await st.createOrGetExecution({ original_request: 'x', idempotency_key: 'k' });
    const c = cfg(m.url, { CIRCUIT_BREAKER_THRESHOLD: 2, MAX_RETRIES: 0 });
    await run(st, c, ['groq'], execution.execution_id); await run(st, c, ['groq'], execution.execution_id); const before = m.calls();
    const r = await run(st, c, ['groq'], execution.execution_id); m.srv.close();
    rec('A4', 'Circuito OPEN: no hay llamadas nuevas y se registra circuit_open', !r.ok && m.calls() === before && r.attemptsLog.some((a) => a.reason === 'circuit_open'), { calls: m.calls(), before }); }
  // A5: respeta Retry-After y reintentos limitados (máx. 1+3 llamadas por proveedor)
  { const m = await mock((q, s) => { s.statusCode = 429; s.setHeader('retry-after', '0'); s.end('{}'); }); const st = store0();
    const { execution } = await st.createOrGetExecution({ original_request: 'x', idempotency_key: 'k' });
    const r = await run(st, cfg(m.url), ['groq'], execution.execution_id); m.srv.close();
    rec('A5', 'HTTP 429 -> reintentos limitados (1 + 3) y resultado ok:false controlado', !r.ok && m.calls() === 4, { calls: m.calls() }); }
  fs.mkdirSync(path.join(__dirname, 'results'), { recursive: true });
  fs.writeFileSync(path.join(__dirname, 'results', 'atomic-sim.json'), JSON.stringify({ generated_at: new Date().toISOString(), node: process.version, src: SRC, results }, null, 2));
  const bad = results.filter((r) => r.status === 'FAIL').length; console.log(`\n${results.length - bad}/${results.length} pasaron`); process.exit(bad ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
