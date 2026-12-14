'use strict';
// Idempotencia concurrente a través del gateway REAL (HTTP) con el motor real, proveedores simulados y store de ARCHIVO. PostgreSQL: pendiente (postgres.test.js).
const http = require('node:http'); const { startMock, suite, assert, tmpFile } = require('./lib'); const { startGateway } = require('../frontend/server');
const post = (port, key, body) => new Promise((resolve, reject) => { const d = JSON.stringify(body); const r = http.request({ host: '127.0.0.1', port, path: '/jobs', method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(d), 'Idempotency-Key': key } }, (res) => { let b = ''; res.on('data', (c) => (b += c)); res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(b) })); }); r.on('error', reject); r.end(d); });
module.exports = async function run() {
  const S = suite('concurrency'); const cat = 'simulada (gateway HTTP real, motor real, proveedores simulados, store en archivo)'; const mock = await startMock();
  const gw = await startGateway({ insecureNoAuth: true, port: 0, internalPort: 0, env: { DATA_FILE: tmpFile() }, configOverrides: mock.overrides() });
  await S.test('C2', '30 solicitudes simultáneas con la MISMA Idempotency-Key -> un solo trabajo (un 202, 29 duplicados) y una sola ejecución del pipeline', cat, async () => {
    mock.reset(); const rs = await Promise.all(Array.from({ length: 30 }, () => post(gw.publicPort, 'misma-clave', { request: 'tarea única' })));
    const ids = new Set(rs.map((r) => r.body.execution_id)); const created = rs.filter((r) => r.status === 202).length;
    assert.equal(ids.size, 1); assert.equal(created, 1); assert.equal(rs.filter((r) => r.status === 200 && r.body.duplicate).length, 29);
    const id = [...ids][0]; const t0 = Date.now(); for (;;) { const e = await gw.store.getExecution(id); if (e.execution_status === 'completed') break; if (Date.now() - t0 > 20000) throw new Error('timeout'); await new Promise((r) => setTimeout(r, 50)); }
    assert.equal(mock.count((c) => c.agent === 'prompt_engineer'), 1); return { jobs: ids.size, created, prompt_engineer_calls: mock.count((c) => c.agent === 'prompt_engineer') };
  });
  await S.test('C3', '30 solicitudes con claves DISTINTAS (mismo texto) -> 30 trabajos independientes', cat, async () => {
    const rs = await Promise.all(Array.from({ length: 30 }, (_, i) => post(gw.publicPort, 'clave-' + i, { request: 'mismo texto' })));
    assert.equal(new Set(rs.map((r) => r.body.execution_id)).size, 30); assert.ok(rs.every((r) => r.status === 202)); return { jobs: 30 };
  });
  await new Promise((r) => setTimeout(r, 1500)); await gw.close(); await mock.close(); return S.save();
};
if (require.main === module) module.exports().then((f) => process.exit(f ? 1 : 0));
