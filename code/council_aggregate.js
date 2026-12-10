// Agrega las evaluaciones del Council (Code node, Run Once for All Items).
const all = $input.all().map((i) => i.json);
const ok = all.filter((e) => e.status === 'success' && e.result);
const failed = all.filter((e) => !(e.status === 'success' && e.result)).map((e) => ({ evaluator_role: e.evaluator_role, error: e.error }));
const n = ok.length;
const completeness = n === 3 ? 'COMPLETE' : n >= 1 ? 'PARTIAL' : 'NONE';
const verdicts = ok.map((e) => e.result.verdict);
const hasCritical = ok.some((e) => Array.isArray(e.result.critical_errors) && e.result.critical_errors.length > 0);
const contradiction = verdicts.includes('REJECT') && verdicts.some((v) => v === 'APPROVE' || v === 'APPROVE_WITH_RESERVATIONS');
const note = { 3: 'Auditoría completa.', 2: 'Auditoría parcial: veredicto con advertencia.', 1: 'Resultado provisional: no cuenta como auditoría completa.', 0: 'Sin evaluaciones: no se puede aprobar.' }[n];
return [{ json: { council: { received: n, expected: 3, audit_completeness: completeness, provisional: n === 1, has_critical: hasCritical, contradiction, failed, note, evaluations: ok.map((e) => ({ evaluator_role: e.evaluator_role, provider: e.provider, ...e.result })) },
  evaluation_rows: all.map((e) => ({ evaluator_role: e.evaluator_role, status: e.status === 'success' && e.result ? 'success' : 'failed', provider: e.provider || null, result: e.result || null, error: e.error || null })) } }];
