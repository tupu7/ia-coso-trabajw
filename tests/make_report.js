const fs = require('fs'), path = require('path'); const R = path.join(__dirname, 'results');
const rd = (f) => { try { return JSON.parse(fs.readFileSync(path.join(R, f), 'utf8')); } catch { return null; } };
const logic = rd('logic-results.json'); const L = Object.fromEntries((logic?.results || []).map((r) => [r.id, r]));
const map = [
  ['T1', 'Ejecución normal de los 7 agentes', 'e2e'], ['T2', 'OpenRouter HTTP 429', ['T2']], ['T3', 'OpenRouter HTTP 503', ['T3', 'T3b']],
  ['T4', 'Groq devuelve un error', ['T4', 'T4b']], ['T5', 'JSON malformado', ['T5a', 'T5b', 'T5c']], ['T6', 'Un evaluador no responde', ['T6', 'T6b', 'T6c']],
  ['T7', 'Evaluadores contradictorios', ['T7']], ['T8', 'El juez detecta un error crítico', ['T8']], ['T9', 'Interrupción y recuperación', 'e2e'],
  ['T10', 'Cierre del navegador', 'e2e'], ['T11', 'Solicitud duplicada', 'e2e'], ['T12', 'Reinicio de servicios y persistencia', 'e2e'] ];
let md = `# Informe de validación técnica\n\nGenerado: ${new Date().toISOString()}\n\n` +
`**Alcance real de la evidencia.** Las pruebas "lógica simulada" ejecutan el código de los Code nodes (\`code/*.js\`, el mismo que se incrusta en los workflows) con proveedores simulados en Node ${logic?.node || '?'}. ` +
`No prueban n8n, PostgreSQL ni APIs reales. Las pruebas E2E requieren Docker, n8n y API keys reales; si no hay archivo de resultado figuran como PENDIENTE.\n\n| Prueba | Descripción | Estado | Evidencia |\n|---|---|---|---|\n`;
for (const [id, desc, src] of map) {
  let st, ev;
  if (src === 'e2e') { const r = rd(`e2e-${id}.json`); st = r ? `${r.status} (E2E)` : 'PENDIENTE (requiere stack real)'; ev = r ? '`' + JSON.stringify(r.evidence).slice(0, 160) + '`' : `\`tests/e2e/${{T1:'t01_normal',T9:'t09_recovery',T10:'t10_browser_closed',T11:'t11_duplicate',T12:'t12_restart'}[id]}.sh\``; }
  else { const rs = src.map((k) => L[k]).filter(Boolean); const all = rs.length === src.length && rs.every((r) => r.status === 'PASS'); st = all ? 'PASS (lógica simulada; E2E pendiente)' : 'FAIL'; ev = src.map((k) => `${k}:${L[k]?.status || 'n/a'}`).join(' '); }
  md += `| ${id} | ${desc} | ${st} | ${ev} |\n`;
}
md += `\n## Pruebas adicionales (lógica simulada)\n\n` + (logic?.results || []).filter((r) => ['CB', 'OR', 'SEC', 'DB1', 'BUD', 'DAY', 'DB0'].includes(r.id)).map((r) => `- ${r.id} — ${r.name}: **${r.status}**`).join('\n') + '\n';
md += `\n## Limitaciones conocidas\n\n- Los workflows se generan y validan estructuralmente (JSON, conexiones, sintaxis JS) pero **no se han importado en una instancia real de n8n** (sin red/Docker en el entorno de desarrollo).\n- El SQL de \`mc_provider_state\` y el de los workflows **no se ha ejecutado contra PostgreSQL**; \`fakeDb\` en los tests es un modelo de su semántica, no evidencia del SQL.\n- Los parámetros exactos de nodos (Postgres 2.5, Execute Workflow 1.1, Merge 3, Switch 3) deben confirmarse al importar en tu versión de n8n.\n- No hay evidencia de que las ramas del Council se ejecuten en paralelo (el modelo de ejecución v1 de n8n recorre las ramas una tras otra; no verificado aquí); ver docs/INTEGRATION_REPORT.md.\n- T2–T8 solo tienen evidencia de lógica simulada; la prueba real requiere API keys y forzar fallos en proveedores.\n`;
fs.writeFileSync(path.join(__dirname, '..', 'docs', 'VALIDATION_REPORT.md'), md); console.log(md);
