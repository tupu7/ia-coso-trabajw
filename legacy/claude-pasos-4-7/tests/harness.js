const fs = require('fs'); const path = require('path');
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const load = (n) => fs.readFileSync(path.join(__dirname, '..', 'code', n), 'utf8');
const mk = (items) => { const w = items.map((j) => ({ json: j })); return { first: () => w[0], all: () => w }; };
// Code nodes sin estado (council_aggregate, judge_gate)
function run(name, items, { env = {}, helpers = {} } = {}) {
  const fn = new AsyncFunction('$input', '$env', load(name));
  return fn.call({ helpers }, mk(items), env);
}
// Tabla mc_provider_state simulada. applyDeltas replica la semántica del UPDATE de 03_mc_provider_state.sql;
// es un modelo, NO evidencia de que el SQL funcione en PostgreSQL (eso requiere la prueba de integración real).
function fakeDb(day = '2026-12-10') {
  const t = {}; for (const p of ['google', 'groq', 'openrouter', 'ollama']) t[p] = { provider: p, fails: 0, open_until_ms: 0, day, day_count: 0 };
  return { t, today: day, clock: 1_000_000,
    rows() { return Object.values(t).map((r) => ({ ...r, now_ms: this.clock, today: this.today })); },
    applyDeltas(ds) { for (const d of ds) { const s = t[d.provider]; if (!s) continue;
      s.fails = d.reset ? 0 : s.fails + d.fail_delta;
      if (d.open_ms > 0) s.open_until_ms = this.clock + d.open_ms;
      s.day_count = (s.day !== this.today ? 0 : s.day_count) + d.or_calls; s.day = this.today; } } };
}
// Ejecuta provider_manager.js como lo hará n8n: estado leído de BD -> Code node -> deltas -> BD
async function runPM(req, { env = {}, helpers = {}, db = fakeDb(), applyDeltas = true } = {}) {
  const fn = new AsyncFunction('$input', '$env', '$', load('provider_manager.js'));
  const $ = (name) => { if (name !== 'When called') throw new Error('nodo inesperado ' + name); return mk([req]); };
  const [o] = await fn.call({ helpers }, mk(db.rows()), env, $);
  if (applyDeltas) db.applyDeltas(o.json.deltas);
  return { out: o.json.result, deltas: o.json.deltas, db };
}
module.exports = { run, runPM, fakeDb, load };
