// Compuerta determinista sobre el veredicto del juez (Code node). No confía ciegamente en el LLM.
const r = $input.first().json;               // salida del Provider Manager
const council = r.council;       // resumen del council
if (!r.ok) throw new Error('Juez sin respuesta válida: ' + JSON.stringify(r.errors).slice(0, 500));
const j = { ...r.parsed };
const rank = { REJECTED: 0, INSUFFICIENT_EVIDENCE: 0, APPROVED_WITH_RESERVATIONS: 1, APPROVED: 2 };
const notes = [];
const cap = (v) => { if (rank[j.final_verdict] > rank[v]) { notes.push(`Veredicto limitado a ${v}`); j.final_verdict = v; } };
j.audit_completeness = council.audit_completeness;          // nunca lo decide el LLM
if (council.received === 0) { j.final_verdict = 'INSUFFICIENT_EVIDENCE'; notes.push('Sin evaluaciones del Council'); }
if (Array.isArray(j.confirmed_errors) && j.confirmed_errors.length && rank[j.final_verdict] > 0) { j.final_verdict = 'REJECTED'; notes.push('Errores confirmados por el juez'); }
if (council.has_critical && (!Array.isArray(j.disputed_findings) || !j.disputed_findings.length) && !(j.confirmed_errors || []).length) cap('APPROVED_WITH_RESERVATIONS');
if (council.audit_completeness !== 'COMPLETE') cap('APPROVED_WITH_RESERVATIONS');
if (council.provisional) { j.provisional = true; }
j.gate_notes = notes;
return [{ json: { execution_id: r.execution_id, judge: j } }];
