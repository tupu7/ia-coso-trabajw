'use strict';
// API key ausente: error de configuración que NO consume cuota, NO cuenta como fallo y NO abre el circuit breaker.
const { startMock, suite, assert, tmpFile } = require('./lib'); const { createStore } = require('../src/store'); const { runOrResumeExecution } = require('../src/orchestrator');
module.exports = async function run() {
  const S = suite('provider-keys'); const cat = 'simulada (proveedores HTTP simulados, store en archivo)'; const mock = await startMock();
  await S.test('K1', 'Sin GROQ_API_KEY: Groq se omite sin llamadas, sin cuota, sin fallos y sin abrir el circuito; el resto de proveedores completa la ejecución', cat, async () => {
    mock.reset(); const saved = process.env.GROQ_API_KEY; delete process.env.GROQ_API_KEY;
    try {
      const store = createStore({ dataFilePath: tmpFile() }); const { execution } = await store.createOrGetExecution({ original_request: 'x', idempotency_key: 'k' });
      const r = await runOrResumeExecution({ executionId: execution.execution_id, store, configOverrides: mock.overrides() }); const h = await store.getProviderHealth('groq'); const ev = await store.getEvents(execution.execution_id);
      assert.equal(r.execution_status, 'completed'); assert.equal(mock.count((c) => c.provider === 'groq'), 0);
      assert.equal(h.daily_requests, 0); assert.equal(h.consecutive_failures, 0); assert.equal(h.circuit_state, 'CLOSED');
      assert.ok(ev.some((e) => e.event_type === 'provider_misconfigured' && e.provider === 'groq'));
      return { groq: { calls: 0, daily_requests: h.daily_requests, failures: h.consecutive_failures, circuit: h.circuit_state }, misconfigured_events: ev.filter((e) => e.event_type === 'provider_misconfigured').length };
    } finally { process.env.GROQ_API_KEY = saved; }
  });
  await S.test('K2', 'Sin ninguna clave: la etapa falla con error claro y no toca cuotas ni circuitos de ningún proveedor', cat, async () => {
    mock.reset(); const saved = { g: process.env.GEMINI_API_KEY, q: process.env.GROQ_API_KEY, o: process.env.OPENROUTER_API_KEY }; delete process.env.GEMINI_API_KEY; delete process.env.GROQ_API_KEY; delete process.env.OPENROUTER_API_KEY;
    try {
      const store = createStore({ dataFilePath: tmpFile() }); const { execution } = await store.createOrGetExecution({ original_request: 'x', idempotency_key: 'k2' });
      await assert.rejects(() => runOrResumeExecution({ executionId: execution.execution_id, store, configOverrides: mock.overrides({ OLLAMA_ENABLED: false }) }));
      for (const p of ['google', 'groq', 'openrouter']) { const h = await store.getProviderHealth(p); assert.equal(h.daily_requests, 0); assert.equal(h.consecutive_failures, 0); assert.equal(h.circuit_state, 'CLOSED'); }
      assert.equal(mock.calls.length, 0); return { http_calls: 0 };
    } finally { process.env.GEMINI_API_KEY = saved.g; process.env.GROQ_API_KEY = saved.q; process.env.OPENROUTER_API_KEY = saved.o; }
  });
  await mock.close(); return S.save();
};
if (require.main === module) module.exports().then((f) => process.exit(f ? 1 : 0));
