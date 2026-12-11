'use strict';
const fs = require('node:fs'), path = require('node:path'); const R = path.join(__dirname, 'results');
const rd = (f) => { try { return JSON.parse(fs.readFileSync(path.join(R, f), 'utf8')); } catch { return null; } };
const suites = ['engine-sim', 'gateway-sim', 'postgres-real', 'n8n-real'].map((n) => ({ n, d: rd(n + '.json') })).filter((s) => s.d);
const all = {}; for (const s of suites) for (const r of s.d.results) all[r.id] = { ...r, suite: s.n };
const e2e = (id) => rd(`e2e-${id}.json`);
const cell = (ids) => { const rs = ids.map((i) => all[i]).filter(Boolean); if (!rs.length) return 'no ejecutada'; const bad = rs.filter((r) => r.status === 'FAIL'); const skip = rs.filter((r) => r.status === 'SKIPPED');
  return bad.length ? `FAIL (${bad.map((b) => b.id).join(',')})` : skip.length === rs.length ? 'omitida' : `PASS (${rs.filter((r) => r.status === 'PASS').map((r) => r.id).join(', ')})`; };
const rows = [
  ['T1', 'Ejecución normal de los 7 agentes', ['T1'], ['T1g', 'PG2'], ['N1']], ['T2', 'OpenRouter HTTP 429', ['T2'], [], []], ['T3', 'OpenRouter HTTP 503', ['T3'], [], []],
  ['T4', 'Error de Groq', ['T4'], [], []], ['T5', 'JSON malformado', ['T5'], [], []], ['T6', 'Evaluador que no responde', ['T6', 'T8b'], [], []],
  ['T7', 'Evaluadores contradictorios', ['T7'], [], []], ['T8', 'El juez detecta un error crítico', ['T8'], [], []],
  ['T9', 'Interrupción y recuperación', ['T9'], ['T9g', 'PG7', 'PG10'], ['N2']], ['T10', 'Cierre del navegador', [], ['T10'], []],
  ['T11', 'Solicitudes duplicadas / repetición deliberada', [], ['T11', 'T11b', 'PG9'], []], ['T12', 'Reinicio y persistencia', [], ['T12', 'PG9'], []],
];
let md = `# Informe de validación técnica\n\nGenerado: ${new Date().toISOString()} · Node ${suites[0]?.d.node || '?'}\n\n` +
`## Qué significa cada columna\n- **Simulada**: motor real (\`src/\`) contra proveedores falsos por HTTP y almacenamiento en archivo.\n- **Integración local**: gateway HTTP real y/o **PostgreSQL 16 real** (esquema \`01_schema.sql\`), proveedores falsos. Sin Docker ni n8n.\n- **n8n real**: n8n instalado con npm ejecutando los workflows importados (solo si existe \`results/n8n-real.json\`).\n- **E2E con Docker y APIs reales**: scripts de \`tests/e2e/\`. Solo cuentan si existe su archivo de resultado.\n\n` +
`| Prueba | Descripción | Simulada | Integración local / PostgreSQL real | n8n real | E2E Docker + APIs reales |\n|---|---|---|---|---|---|\n`;
for (const [id, desc, sim, loc, n8n] of rows) { const e = e2e(id); md += `| ${id} | ${desc} | ${sim.length ? cell(sim) : '—'} | ${loc.length ? cell(loc) : '—'} | ${n8n.length ? cell(n8n) : '—'} | ${e ? `${e.status} (E2E)` : 'PENDIENTE'} |\n`; }
md += `\n## Todas las pruebas ejecutadas\n\n| Suite | ID | Descripción | Estado |\n|---|---|---|---|\n`;
for (const s of suites) for (const r of s.d.results) md += `| ${s.n} | ${r.id} | ${r.desc} | ${r.status} |\n`;
const tot = suites.flatMap((s) => s.d.results); md += `\n**Total:** ${tot.filter((r) => r.status === 'PASS').length} PASS, ${tot.filter((r) => r.status === 'FAIL').length} FAIL, ${tot.filter((r) => r.status === 'SKIPPED').length} omitidas.\n`;
md += `\n## Evidencia destacada\n`;
for (const id of ['C1', 'PG3', 'PG5', 'PG6', 'T9', 'T12', 'CB1']) if (all[id]) md += `- **${id}** (${all[id].suite}): ${all[id].desc}. Evidencia: \`${JSON.stringify(all[id].evidence)}\`\n`;
md += `\n## Limitaciones (leer)\n- Ninguna API real (Gemini, Groq, OpenRouter) fue llamada: los nombres de modelo (p. ej. \`gemini-3.8-flash\`) siguen **sin verificar** contra tu cuenta.\n- Docker Desktop y \`docker-compose.yml\` no se ejecutaron en este entorno; el YAML se validó solo sintácticamente.\n- Las pruebas E2E T1, T9–T12 con Docker y APIs reales están **pendientes** hasta que ejecutes \`tests/e2e/*.sh\`.\n`;
fs.writeFileSync(path.join(__dirname, '..', 'docs', 'VALIDATION_REPORT.md'), md); console.log('docs/VALIDATION_REPORT.md generado');
