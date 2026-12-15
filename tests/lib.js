'use strict';
// Infraestructura de pruebas: servidor de proveedores simulado (HTTP real) + mini framework.
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadPrompt } = require('../src/config_loader');
const { BUILTIN_SPECIALISTS } = require('../src/specialists');
const { TEMPLATES } = require('../src/workstreams');

const SYS = {
  prompt_engineer: loadPrompt('01_prompt_engineer.md'), executor: loadPrompt('02_executor.md'), refiner: loadPrompt('03_refiner.md'),
  council: loadPrompt('04_council_evaluator.md'), judge: loadPrompt('05_final_judge.md'),
};
const OK = {
  prompt_engineer: () => ({ objective: 'obj', optimized_prompt: 'haz X', functional_requirements: [], non_functional_requirements: [], constraints: ['c1'], acceptance_criteria: ['a1'], assumptions: [], missing_information: [] }),
  executor: () => ({ solution: 'solución X', implementation_details: [], technical_decisions: [], assumptions: [], limitations: [], self_review: { requirements_met: [], requirements_not_met: [], potential_errors: [] } }),
  refiner: () => ({ refined_solution: 'solución X refinada', changes_made: ['m'], errors_corrected: [], unresolved_issues: [], verification_required: [], acceptance_criteria_status: [] }),
  council: (role, o = {}) => ({ evaluator_role: role, overall_score: 8, verdict: 'APPROVE', critical_errors: [], major_issues: [], minor_issues: [], missing_requirements: [], unsupported_claims: [], recommendations: [], strengths: ['ok'], confidence: 0.9, ...o }),
  specialist: (o = {}) => ({ summary: 'especificación lista', deliverable_type: 'design_spec', deliverables: [{ name: 'spec', content: 'contenido de la especificación' }], assumptions: ['a1'], risks: [], acceptance_criteria_status: [], unresolved_issues: [], verification_required: ['revisión humana'], external_tools_needed: [], ...o }),
  judge: (o = {}) => ({ final_verdict: 'APPROVED', final_score: 8.5, audit_completeness: 'COMPLETE', executive_summary: 'ok', confirmed_errors: [], disputed_findings: [], unresolved_issues: [], requirements_compliance: [], final_solution: 'solución final', recommended_actions: [], reasoning_summary: 'r', ...o }),
};

/** Proveedores simulados: google (/google), groq (/groq), openrouter (/openrouter), ollama (/ollama). */
async function startMock() {
  const calls = [];
  const m = { calls, behave: null, evalOverride: {}, judgeOverride: {}, specialistOverride: {}, usage: null, delayMs: 0 };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', async () => {
      const provider = req.url.split('/')[1];
      let body = {}; try { body = JSON.parse(raw); } catch {}
      let system = '', user = '';
      if (provider === 'google') { system = body.systemInstruction?.parts?.[0]?.text || ''; user = body.contents?.[0]?.parts?.[0]?.text || ''; }
      else { system = body.messages?.[0]?.content || ''; user = body.messages?.[1]?.content || ''; }
      let agent = Object.keys(SYS).find((k) => SYS[k] === system) || null; let wsId = null;
      if (!agent) {
        const sp = Object.entries(BUILTIN_SPECIALISTS).find(([, d]) => system.startsWith(d.system_instructions));
        if (sp || system.includes('CONTRATO DE EJECUCIÓN')) { agent = `specialist:${sp ? sp[0] : 'custom'}`; wsId = (TEMPLATES.find((t) => user.includes(`field="workstream_objective">\n${t.objective}`)) || {}).id || null; }
        else agent = 'unknown';
      }
      const role = agent === 'council' ? (user.match(/evaluator_role: (\w+)/) || [])[1] : null;
      const rec = { provider, agent, role, wsId, hasWs: user.includes('workstream_results'), hasWsStatus: user.includes('workstream_status'), t0: Date.now(), t1: null };
      calls.push(rec);
      res.on('close', () => { if (!res.writableFinished) rec.clientClosed = true; rec.closedAt = Date.now(); }); // el cliente cerró la conexión antes de recibir respuesta
      const idx = calls.filter((c) => c.provider === provider && c.agent === agent && c.role === role).length;
      let plan = m.behave ? m.behave({ provider, agent, role, idx, wsId }) : null;
      plan = plan || {};
      const delay = plan.delay ?? m.delayMs;
      if (delay) await new Promise((r) => setTimeout(r, delay));
      rec.t1 = Date.now(); rec.status = plan.status || 200;
      if (plan.status && plan.status !== 200) { res.writeHead(plan.status, { 'Content-Type': 'application/json', ...(plan.headers || {}) }); return res.end('{"error":"simulated"}'); }
      if (plan.hang) return; // nunca responde (timeout)
      let text = plan.text;
      if (text === undefined) {
        const data = agent.startsWith('specialist:') ? OK.specialist(m.specialistOverride && m.specialistOverride[wsId]) : agent === 'council' ? OK.council(role, m.evalOverride[role]) : agent === 'judge' ? OK.judge(m.judgeOverride) : (OK[agent] ? OK[agent]() : {});
        text = JSON.stringify(data);
      }
      const payload = provider === 'google' ? { candidates: [{ content: { parts: [{ text }] } }] } : provider === 'ollama' ? { message: { content: text } } : { choices: [{ message: { content: text } }] };
      if (m.usage && !plan.noUsage) { const u = m.usage; if (provider === 'google') payload.usageMetadata = { promptTokenCount: u.prompt, candidatesTokenCount: u.completion, totalTokenCount: u.total }; else if (provider === 'ollama') { payload.prompt_eval_count = u.prompt; payload.eval_count = u.completion; } else payload.usage = { prompt_tokens: u.prompt, completion_tokens: u.completion, total_tokens: u.total }; }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  m.port = server.address().port;
  m.overrides = (extra = {}) => ({
    GOOGLE_BASE_URL: `http://127.0.0.1:${m.port}/google`, GROQ_BASE_URL: `http://127.0.0.1:${m.port}/groq`,
    OPENROUTER_BASE_URL: `http://127.0.0.1:${m.port}/openrouter`, OLLAMA_BASE_URL: `http://127.0.0.1:${m.port}/ollama`,
    BACKOFF_MS: [0, 0, 0], REQUEST_TIMEOUT_MS: 3000, ...extra,
  });
  m.count = (f) => calls.filter(f).length;
  m.reset = () => { calls.length = 0; m.behave = null; m.evalOverride = {}; m.judgeOverride = {}; m.specialistOverride = {}; m.usage = null; m.delayMs = 0; };
  m.close = () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); });
  return m;
}

process.env.GEMINI_API_KEY = 'test-key'; process.env.GROQ_API_KEY = 'test-key'; process.env.OPENROUTER_API_KEY = 'test-key';
const tmpFile = (name) => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'council-')), name || 'state.json');

function suite(name) {
  const results = [];
  const ctx = {
    name, results,
    async test(id, desc, category, fn) {
      try { const evidence = await fn(); results.push({ id, desc, category, status: 'PASS', evidence: evidence ?? null }); console.log(`PASS  [${name}] ${id} ${desc}`); }
      catch (e) { results.push({ id, desc, category, status: 'FAIL', evidence: String(e && e.message || e) }); console.log(`FAIL  [${name}] ${id} ${desc}\n      ${e && e.message}`); }
    },
    save() { fs.mkdirSync(path.join(__dirname, 'results'), { recursive: true }); fs.writeFileSync(path.join(__dirname, 'results', `${name}.json`), JSON.stringify({ generated_at: new Date().toISOString(), node: process.version, results }, null, 2)); return results.filter((r) => r.status === 'FAIL').length; },
  };
  return ctx;
}
const assert = require('node:assert/strict');
/** Copia aislada de config/models.json (con edición opcional) para pruebas que no deben tocar la configuración real. */
function tmpConfig(edit = null) {
  const { DEFAULT_CONFIG_PATH } = require('../src/config_loader');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'council-cfg-')); const f = path.join(dir, 'models.json');
  const raw = JSON.parse(fs.readFileSync(DEFAULT_CONFIG_PATH, 'utf8')); if (edit) edit(raw);
  fs.writeFileSync(f, JSON.stringify(raw, null, 2)); return f;
}
module.exports = { startMock, suite, assert, tmpFile, tmpConfig, OK };
