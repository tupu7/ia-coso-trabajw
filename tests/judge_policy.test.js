'use strict';
// Política determinista del juez: pruebas unitarias PURAS (sin proveedores ni almacenamiento).
const { suite, assert } = require('./lib'); const { applyJudgePolicy } = require('../src/orchestrator');
const ev = (verdict, crit = []) => ({ verdict, critical_errors: crit });
const J = (v, confirmed = [], disputed = []) => ({ final_verdict: v, confirmed_errors: confirmed, disputed_findings: disputed });
const CRIT = 'La consulta SQL concatena la entrada del usuario sin parametrizar (inyección SQL)';
const GOOD_DISPUTE = 'La consulta SQL concatena la entrada del usuario sin parametrizar: se descarta porque el código usa parámetros preparados en la línea 42, verificado.';
module.exports = async function run() {
  const S = suite('judge-policy'); const cat = 'unitaria (función pura)';
  const t = (id, d, fn) => S.test(id, d, cat, async () => fn());
  await t('J1', 'Crítico sin resolver + juez APPROVED -> como mucho APPROVED_WITH_RESERVATIONS', () => { const r = applyJudgePolicy({ validEvaluations: [ev('APPROVE_WITH_RESERVATIONS', [CRIT]), ev('APPROVE'), ev('APPROVE')], judgeOutput: J('APPROVED') }); assert.equal(r.verdict, 'APPROVED_WITH_RESERVATIONS'); return r.notes; });
  await t('J2', 'Crítico disputado con justificación verificable y sin votos REJECT -> puede mantenerse APPROVED', () => { const r = applyJudgePolicy({ validEvaluations: [ev('APPROVE_WITH_RESERVATIONS', [CRIT]), ev('APPROVE'), ev('APPROVE')], judgeOutput: J('APPROVED', [], [GOOD_DISPUTE]) }); assert.equal(r.verdict, 'APPROVED'); assert.equal(r.findings[0].status, 'disputed_justified'); });
  await t('J3', 'Disputa corta o genérica NO resuelve el hallazgo', () => { const r = applyJudgePolicy({ validEvaluations: [ev('APPROVE', [CRIT]), ev('APPROVE'), ev('APPROVE')], judgeOutput: J('APPROVED', [], ['no aplica', 'falso positivo']) }); assert.equal(r.verdict, 'APPROVED_WITH_RESERVATIONS'); assert.equal(r.findings[0].status, 'unresolved'); });
  await t('J4', 'Tres REJECT + juez APPROVED con disputas genéricas -> REJECTED', () => { const r = applyJudgePolicy({ validEvaluations: [ev('REJECT', [CRIT]), ev('REJECT', ['otro fallo grave en la autenticación']), ev('REJECT')], judgeOutput: J('APPROVED', [], [GOOD_DISPUTE, 'descartado por razones generales del diseño actual del sistema completo']) }); assert.equal(r.verdict, 'REJECTED'); });
  await t('J5', 'Todos rechazan pero el juez dice APPROVED_WITH_RESERVATIONS con disputas justificadas -> sigue REJECTED (no hay contradicción: R2 prevalece)', () => { const r = applyJudgePolicy({ validEvaluations: [ev('REJECT', [CRIT]), ev('REJECT'), ev('REJECT')], judgeOutput: J('APPROVED_WITH_RESERVATIONS', [], [GOOD_DISPUTE]) }); assert.equal(r.verdict, 'REJECTED'); });
  await t('J6', 'Dos REJECT y un APPROVE + juez APPROVED -> nunca APPROVED pleno', () => { const r = applyJudgePolicy({ validEvaluations: [ev('REJECT'), ev('REJECT'), ev('APPROVE')], judgeOutput: J('APPROVED') }); assert.equal(r.verdict, 'REJECTED'); const r2 = applyJudgePolicy({ validEvaluations: [ev('REJECT'), ev('APPROVE'), ev('APPROVE')], judgeOutput: J('APPROVED') }); assert.equal(r2.verdict, 'APPROVED_WITH_RESERVATIONS'); });
  await t('J7', 'Crítico confirmado por el juez -> REJECTED', () => { const r = applyJudgePolicy({ validEvaluations: [ev('APPROVE', [CRIT]), ev('APPROVE'), ev('APPROVE')], judgeOutput: J('APPROVED', [CRIT]) }); assert.equal(r.verdict, 'REJECTED'); });
  await t('J8', 'Caso positivo: sin críticos ni rechazos, el juez puede aprobar', () => { const r = applyJudgePolicy({ validEvaluations: [ev('APPROVE'), ev('APPROVE'), ev('APPROVE')], judgeOutput: J('APPROVED') }); assert.equal(r.verdict, 'APPROVED'); });
  await t('J9', 'El juez nunca mejora un REJECTED y las reglas nunca lo suben', () => { const r = applyJudgePolicy({ validEvaluations: [ev('APPROVE'), ev('APPROVE'), ev('APPROVE')], judgeOutput: J('REJECTED') }); assert.equal(r.verdict, 'REJECTED'); });
  return S.save();
};
if (require.main === module) module.exports().then((f) => process.exit(f ? 1 : 0));
