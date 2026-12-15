'use strict';

/**
 * Vista completa de una ejecución para el botón "Abrir": resumen, descomposición, agentes, evaluadores del Council,
 * juez final y solución consolidada. Todo sale de datos persistidos; lo que no existe se muestra como null/NOT AVAILABLE.
 * Importante: "completed" (estado de ejecución) NO equivale a "APPROVED" (veredicto).
 */
const { aggregateUsage } = require('./usage');
const { consolidate } = require('./workstreams');

const AGENT_STAGES = [
  { stage: 'prompt_engineer', agent: 'prompt_engineer', role: 'Prompt Engineer', task: 'Convierte la petición en una especificación técnica JSON', output: (r) => r.optimized_prompt },
  { stage: 'executor', agent: 'executor', role: 'Executor', task: 'Resuelve la tarea según la especificación (y consolida workstreams si los hay)', output: (r) => r.executor_output },
  { stage: 'refiner', agent: 'refiner', role: 'Refiner', task: 'Revisa y depura la solución del Executor', output: (r) => r.refined_solution },
  { stage: 'final_judge', agent: 'final_judge', role: 'Final Judge', task: 'Emite el veredicto final con la política determinista R1–R4', output: (r) => r.final_result },
];

const NA = 'NOT AVAILABLE';
const cap = (v, n = 6000) => { if (v == null) return null; const t = typeof v === 'string' ? v : JSON.stringify(v, null, 2); return t.length > n ? { text: t.slice(0, n), truncated: true, total_chars: t.length } : { text: t, truncated: false, total_chars: t.length }; };

function attemptView(t) {
  return { attempt: t.attempt, provider: t.provider, model: t.model, is_retry: Boolean(t.is_retry), chain_index: t.chain_index, success: Boolean(t.success), outcome: t.outcome, http_status: t.http_status, latency_ms: t.latency_ms,
    prompt_tokens: t.prompt_tokens, completion_tokens: t.completion_tokens, total_tokens: t.total_tokens, usage_available: Boolean(t.usage_available), error_message: t.error_message, retry_after_ms: t.retry_after_ms, at: t.created_at };
}

/** Resume la telemetría de una etapa: intento exitoso + totales de todos los intentos + información de fallback. */
function stageTelemetry(rows) {
  const attempts = rows.map(attemptView);
  const ok = rows.filter((t) => t.success).slice(-1)[0] || null;
  const providers = [...new Set(rows.map((t) => t.provider))];
  const usageAll = aggregateUsage(rows.map((t) => ({ available: Boolean(t.usage_available), prompt_tokens: t.prompt_tokens, completion_tokens: t.completion_tokens, total_tokens: t.total_tokens })));
  return {
    attempts, attempts_count: attempts.length, retries: attempts.filter((a) => a.is_retry).length,
    provider_used: ok ? ok.provider : null, model_used: ok ? ok.model : null,
    fallback: { used: Boolean(ok && ok.chain_index > 0), providers_tried: providers, failed_attempts: attempts.filter((a) => !a.success).length },
    latency_ms: ok ? ok.latency_ms : null,
    usage: ok && ok.usage_available ? { prompt_tokens: ok.prompt_tokens, completion_tokens: ok.completion_tokens, total_tokens: ok.total_tokens } : { prompt_tokens: NA, completion_tokens: NA, total_tokens: NA },
    usage_all_attempts: usageAll,
  };
}

function buildJobDetail({ row, runs = [], events = [], telemetry = [], workstreams = [] }) {
  const byStage = new Map(); for (const t of telemetry) { if (!byStage.has(t.stage)) byStage.set(t.stage, []); byStage.get(t.stage).push(t); }
  const fr = row.final_result || null;
  const plan = row.workstream_plan || null;
  const multi = Boolean(plan && plan.multidisciplinary);
  const totalRetriesTelemetry = telemetry.filter((t) => t.is_retry).length;

  const overview = {
    execution_id: row.execution_id, original_request: row.original_request, current_stage: row.current_stage, execution_status: row.execution_status,
    final_verdict: row.final_verdict || null, final_score: fr ? fr.final_score ?? null : null, audit_completeness: row.audit_completeness,
    started_at: row.created_at, updated_at: row.updated_at, finished_at: row.execution_status === 'completed' || row.execution_status === 'failed' ? row.updated_at : null,
    total_retries: row.retry_count ?? 0, retries_in_telemetry: totalRetriesTelemetry, refinement_skipped: Boolean(row.refinement_skipped), multidisciplinary: multi,
    verdict_note: 'El estado "completed" indica que el proceso terminó; NO implica aprobación. Revise el veredicto final.',
    last_error: (row.error_logs || []).slice(-1)[0] || null,
  };

  const decomposition = {
    multidisciplinary: multi, plan: plan ? { planner: plan.planner || null, domains_detected: plan.domains_detected || [], reason: plan.reason || null, peak_concurrency: plan.peak_concurrency ?? null, concurrency_limit: plan.concurrency_limit ?? null, workstreams_done: Boolean(plan.workstreams_done) } : null,
    workstreams: workstreams.map((w) => {
      const tel = stageTelemetry(byStage.get(`workstream:${w.workstream_id}`) || []);
      const out = w.result && w.result.output ? w.result.output : null;
      return {
        id: w.workstream_id, objective: w.objective, specialist: w.specialist, category: w.category, required_inputs: w.required_inputs || [], dependencies: w.dependencies || [], acceptance_criteria: w.acceptance_criteria || [],
        planned_provider: w.provider, status: w.status, provider_used: tel.provider_used, model_used: tel.model_used, fallback: tel.fallback, latency_ms: tel.latency_ms, usage: tel.usage, usage_all_attempts: tel.usage_all_attempts, retries: tel.retries,
        summary: out ? out.summary : null, deliverable_type: out ? out.deliverable_type : null, deliverables: out ? (out.deliverables || []).map((d) => ({ name: d.name, content: cap(d.content, 4000) })) : [],
        errors: w.errors || [], unresolved_issues: w.unresolved_issues || [], external_tools_required: w.external_tools_required || [], human_validation_required: Boolean(w.human_validation_required),
        started_at: w.started_at || null, finished_at: w.finished_at || null,
      };
    }),
  };

  const agents = AGENT_STAGES.map((a) => {
    const tel = stageTelemetry(byStage.get(a.stage) || []);
    const used = (row.provider_used || {})[a.agent] || null;
    const errs = (row.error_logs || []).filter((e) => e.stage === a.stage);
    return { stage: a.stage, agent: a.agent, role: a.role, task: a.task, input_summary: a.stage === 'prompt_engineer' ? cap(row.original_request, 300) : null,
      provider_model_recorded: used, ...tel, output: cap(a.output(row)), errors: errs, skipped: a.stage === 'refiner' ? Boolean(row.refinement_skipped) : false };
  });
  for (const w of workstreams) {
    const tel = stageTelemetry(byStage.get(`workstream:${w.workstream_id}`) || []);
    agents.splice(agents.findIndex((x) => x.stage === 'executor'), 0, { stage: `workstream:${w.workstream_id}`, agent: w.specialist, role: `Especialista: ${w.specialist}`, task: w.objective, input_summary: cap(w.required_inputs.join(', '), 200), provider_model_recorded: (row.provider_used || {})[`workstream:${w.workstream_id}`] || null, ...tel, output: cap(w.result && w.result.output), errors: w.errors || [], skipped: false });
  }

  const evaluators = runs.map((r) => {
    const p = r.parsed_json || null; const tel = stageTelemetry(byStage.get(`council_${String(r.evaluator_role).toLowerCase()}`) || []);
    return {
      role: r.evaluator_role, status: r.status, score: r.overall_score ?? null, verdict: r.verdict || null, provider: r.provider, model: r.model, latency_ms: r.latency_ms ?? tel.latency_ms,
      critical_errors: p ? p.critical_errors || [] : [], warnings: p ? [...(p.major_issues || []), ...(p.minor_issues || [])] : [],
      evidence: p ? { strengths: p.strengths || [], missing_requirements: p.missing_requirements || [], unsupported_claims: p.unsupported_claims || [], recommendations: p.recommendations || [], confidence: p.confidence ?? null } : null,
      error: r.error_message || null, fallback: tel.fallback, retries: tel.retries, usage: tel.usage, usage_all_attempts: tel.usage_all_attempts,
    };
  });

  const findings = fr ? fr.critical_findings || [] : [];
  const judge = fr ? {
    final_verdict: fr.final_verdict, final_score: fr.final_score ?? null, confirmed_errors: fr.confirmed_errors || [], disputed_findings: fr.disputed_findings || [],
    unresolved_critical_findings: findings.filter((f) => f.status === 'unresolved').map((f) => f.text), critical_findings: findings, gate_notes: fr.gate_notes || [],
    evaluator_contradiction: Boolean(fr.evaluator_contradiction), reasoning_summary: fr.reasoning_summary || null, executive_summary: fr.executive_summary || null,
    recommended_actions: fr.recommended_actions || [], audit_policy_status: fr.audit_policy_status || row.audit_completeness, evaluations_received: fr.evaluations_received ?? null,
  } : null;

  // Solución consolidada: lo verificado por el sistema vs. lo afirmado sin verificar.
  const wsCons = multi ? consolidate(workstreams) : null;
  const consolidated = {
    mode: multi ? 'workstreams' : 'single_pipeline',
    final_solution: fr ? fr.final_solution || null : null,
    verified_results: [
      ...(row.execution_status === 'completed' ? ['Todas las salidas de agente se validaron contra su esquema JSON estricto.'] : []),
      ...(fr ? [`Auditoría del Council: ${row.audit_completeness} (${fr.evaluations_received ?? 0}/3 evaluaciones válidas).`, 'La política determinista R1–R4 se aplicó sobre el veredicto del juez.'] : []),
    ],
    unverified_claims: [
      ...(fr && fr.requirements_compliance ? fr.requirements_compliance.map((c) => `Afirmación del juez (no verificada por herramientas): ${c}`) : []),
      ...evaluators.flatMap((e) => (e.evidence ? e.evidence.unsupported_claims.map((c) => `${e.role}: afirmación sin respaldo — ${c}`) : [])),
    ],
    incomplete_tasks: [
      ...(fr ? (fr.unresolved_issues || []) : []), ...(row.refinement_skipped ? ['El Refiner no pudo ejecutarse: se conservó la salida del Executor sin refinar.'] : []),
      ...(wsCons ? [...wsCons.partial.map((w) => `Workstream parcial: ${w.id}`), ...wsCons.failed.map((w) => `Workstream fallido/bloqueado: ${w.id}`)] : []),
    ],
    external_tool_limitations: wsCons ? wsCons.requires_external_tools.map((x) => ({ workstream: x.id, tools: x.tools.map((t) => `${t.id}: ${t.reason}`) })) : [],
    human_validation_requirements: [
      ...(row.refined_solution && row.refined_solution.verification_required ? row.refined_solution.verification_required : []),
      ...(wsCons ? wsCons.requires_human_validation.flatMap((w) => [`${w.id}: validación humana requerida`, ...w.items.map((i) => `${w.id}: ${i}`)]) : []),
    ],
    workstreams: wsCons,
    final_verdict: row.final_verdict || null,
  };

  const total = aggregateUsage(telemetry.map((t) => ({ available: Boolean(t.usage_available), prompt_tokens: t.prompt_tokens, completion_tokens: t.completion_tokens, total_tokens: t.total_tokens })));
  const telemetrySummary = {
    attempts_total: telemetry.length, usage_total: total,
    by_provider: Object.values(telemetry.reduce((acc, t) => { const k = `${t.provider}:${t.model}`; const o = (acc[k] = acc[k] || { provider: t.provider, model: t.model, attempts: 0, failures: 0, prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, attempts_without_usage: 0 }); o.attempts++; if (!t.success) o.failures++; if (t.usage_available) { o.prompt_tokens += t.prompt_tokens ?? 0; o.completion_tokens += t.completion_tokens ?? 0; o.total_tokens += t.total_tokens ?? 0; } else o.attempts_without_usage++; return acc; }, {})),
    note: 'Tokens medidos por el proveedor. Si un intento no devolvió uso, cuenta en attempts_without_usage y nunca se estima.',
  };

  return { overview, decomposition, agents, evaluators, judge, consolidated, telemetry: telemetrySummary, events: events.slice(-200).map((e) => ({ at: e.created_at, stage: e.stage, type: e.event_type, provider: e.provider || null, http_status: e.http_status ?? null, message: String(e.message || '').slice(0, 300) })) };
}

module.exports = { buildJobDetail, stageTelemetry };
