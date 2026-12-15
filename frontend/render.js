/* Renderizado puro (sin DOM) del dashboard: funciones que devuelven HTML escapado. Usado en el navegador y en pruebas Node. */
(function (root) {
  'use strict';
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const tag = (txt, cls) => `<span class="tag ${esc(cls || txt)}">${esc(txt)}</span>`;
  const na = (v) => (v === null || v === undefined || v === '' ? 'NOT AVAILABLE' : v);
  const list = (arr, empty = '—') => (arr && arr.length ? `<ul>${arr.map((x) => `<li>${esc(typeof x === 'string' ? x : JSON.stringify(x))}</li>`).join('')}</ul>` : `<span class="mut">${esc(empty)}</span>`);
  const tok = (u) => (u && u.total_tokens !== undefined && u.total_tokens !== 'NOT AVAILABLE' ? `${esc(u.prompt_tokens)} / ${esc(u.completion_tokens)} / ${esc(u.total_tokens)}` : 'NOT AVAILABLE');
  const pre = (o) => (o ? `<pre>${esc(o.text)}${o.truncated ? `\n… [truncado, ${o.total_chars} caracteres]` : ''}</pre>` : '<span class="mut">—</span>');
  const det = (title, body, open) => `<details${open ? ' open' : ''}><summary>${title}</summary>${body}</details>`;

  function renderJobDetail(d) {
    const o = d.overview; const j = d.judge; const c = d.consolidated;
    let h = `<div class="card"><h2>Resumen</h2><div class="row"><b>${esc(o.execution_id)}</b>${tag(o.execution_status)}${tag(o.final_verdict || 'SIN VEREDICTO', o.final_verdict || 'mut')}<span class="mut">etapa: ${esc(o.current_stage)}</span></div>`
      + `<p class="mut">${esc(o.verdict_note)}</p><p><b>Petición:</b> ${esc(o.original_request)}</p>`
      + `<p>Puntuación final: ${esc(na(o.final_score))} · Auditoría: ${esc(o.audit_completeness)} · Reintentos: ${esc(o.total_retries)} · Inicio: ${esc(o.started_at)} · Fin: ${esc(na(o.finished_at))}</p>`
      + (o.last_error ? `<p class="failed">Último error: ${esc(o.last_error.message)}</p>` : '') + '</div>';
    h += `<div class="card"><h2>Descomposición de tareas</h2>${d.decomposition.multidisciplinary ? '' : `<p class="mut">Petición no multidisciplinar: pipeline clásico. ${esc((d.decomposition.plan || {}).reason || '')}</p>`}`;
    if (d.decomposition.plan && d.decomposition.multidisciplinary) h += `<p class="mut">Concurrencia máx. ${esc(na(d.decomposition.plan.concurrency_limit))} · pico observado ${esc(na(d.decomposition.plan.peak_concurrency))}</p>`;
    for (const w of d.decomposition.workstreams) {
      h += det(`${esc(w.id)} ${tag(w.status)} <span class="mut">${esc(w.specialist)} → ${esc(na(w.provider_used || w.planned_provider))}/${esc(na(w.model_used))}</span>`,
        `<p>${esc(w.objective)}</p><p>Dependencias: ${esc((w.dependencies || []).join(', ') || 'ninguna')} · Latencia: ${esc(na(w.latency_ms))} ms · Tokens (prompt/completion/total): ${tok(w.usage)} · Fallback: ${w.fallback.used ? 'sí' : 'no'}</p>`
        + `<p><b>Criterios de aceptación</b></p>${list(w.acceptance_criteria)}<p><b>Resumen</b></p><p>${esc(na(w.summary))}</p>`
        + (w.deliverables || []).map((x) => `<p><b>${esc(x.name)}</b></p>${pre(x.content)}`).join('')
        + `<p><b>Incidencias sin resolver</b></p>${list(w.unresolved_issues)}<p><b>Herramientas externas requeridas</b></p>${list(w.external_tools_required, 'ninguna')}<p>Validación humana: ${w.human_validation_required ? 'REQUERIDA' : 'no'}</p>`
        + ((w.errors || []).length ? `<p class="failed">Errores: ${esc(JSON.stringify(w.errors))}</p>` : ''));
    }
    h += '</div><div class="card"><h2>Ejecución de agentes</h2>';
    for (const a of d.agents) {
      h += det(`${esc(a.role)} <span class="mut">${esc(a.stage)}</span> ${a.skipped ? tag('OMITIDO', 'interrupted') : ''}`,
        `<p>${esc(a.task)}</p><p>Proveedor/modelo usado: <b>${esc(na(a.provider_used))}/${esc(na(a.model_used))}</b> · Fallback: ${a.fallback.used ? 'SÍ' : 'no'} (probados: ${esc(a.fallback.providers_tried.join(', ') || '—')}) · Reintentos: ${esc(a.retries)} · Latencia: ${esc(na(a.latency_ms))} ms</p>`
        + `<p>Tokens prompt/completion/total (intento exitoso): ${tok(a.usage)} · Todos los intentos: ${esc(na(a.usage_all_attempts.total_tokens))} (${esc(a.usage_all_attempts.attempts_with_usage)}/${esc(a.usage_all_attempts.attempts_total)} con dato)</p>`
        + (a.attempts.length ? `<table><tr><th>#</th><th>proveedor</th><th>resultado</th><th>HTTP</th><th>ms</th><th>tokens</th></tr>${a.attempts.map((t) => `<tr><td>${esc(t.attempt)}${t.is_retry ? ' (reintento)' : ''}</td><td>${esc(t.provider)}/${esc(na(t.model))}</td><td>${esc(t.outcome)}</td><td>${esc(na(t.http_status))}</td><td>${esc(na(t.latency_ms))}</td><td>${t.usage_available ? esc(t.total_tokens) : 'NOT AVAILABLE'}</td></tr>`).join('')}</table>` : '')
        + `${(a.errors || []).length ? `<p class="failed">${esc(JSON.stringify(a.errors))}</p>` : ''}<p><b>Salida</b></p>${pre(a.output)}`);
    }
    h += '</div><div class="card"><h2>Evaluaciones del Council</h2>';
    if (!d.evaluators.length) h += '<p class="mut">Sin evaluaciones registradas.</p>';
    for (const e of d.evaluators) {
      h += det(`${esc(e.role)} ${tag(e.verdict || e.status, e.verdict || e.status)} <span class="mut">puntuación ${esc(na(e.score))} · ${esc(e.provider)}/${esc(e.model)}</span>`,
        `<p>Latencia: ${esc(na(e.latency_ms))} ms · Tokens: ${tok(e.usage)} · Fallback: ${e.fallback.used ? 'sí' : 'no'}</p><p><b>Errores críticos</b></p>${list(e.critical_errors, 'ninguno')}<p><b>Advertencias</b></p>${list(e.warnings, 'ninguna')}`
        + (e.evidence ? `<p><b>Evidencia</b></p><p>Fortalezas</p>${list(e.evidence.strengths)}<p>Requisitos faltantes</p>${list(e.evidence.missing_requirements)}<p>Afirmaciones sin respaldo</p>${list(e.evidence.unsupported_claims)}` : '') + (e.error ? `<p class="failed">${esc(e.error)}</p>` : ''));
    }
    h += '</div><div class="card"><h2>Juez final</h2>';
    if (!j) h += '<p class="mut">El juez aún no ha emitido veredicto.</p>';
    else h += `<p>${tag(j.final_verdict)} puntuación ${esc(na(j.final_score))} · contradicción entre evaluadores: ${j.evaluator_contradiction ? 'SÍ' : 'no'}</p><p>${esc(j.executive_summary)}</p><p><b>Errores confirmados</b></p>${list(j.confirmed_errors, 'ninguno')}<p><b>Hallazgos disputados</b></p>${list(j.disputed_findings, 'ninguno')}<p><b>Hallazgos críticos sin resolver</b></p>${list(j.unresolved_critical_findings, 'ninguno')}<p><b>Notas de compuertas (R1–R4, WS1)</b></p>${list(j.gate_notes, 'ninguna')}<p><b>Razonamiento</b></p><p>${esc(j.reasoning_summary)}</p><p><b>Acciones recomendadas</b></p>${list(j.recommended_actions)}`;
    h += `</div><div class="card"><h2>Solución consolidada</h2><p class="mut">Veredicto: ${esc(na(c.final_verdict))} — completado no significa aprobado.</p>`
      + `<h3>Verificado por el sistema</h3>${list(c.verified_results)}<h3>Afirmaciones sin verificar</h3>${list(c.unverified_claims, 'ninguna')}<h3>Tareas incompletas</h3>${list(c.incomplete_tasks, 'ninguna')}`
      + `<h3>Limitaciones de herramientas externas</h3>${list((c.external_tool_limitations || []).map((x) => `${x.workstream}: ${x.tools.join('; ')}`), 'ninguna')}<h3>Validación humana requerida</h3>${list(c.human_validation_requirements, 'ninguna')}`
      + `<h3>Solución</h3>${c.final_solution ? `<pre>${esc(c.final_solution)}</pre>` : '<span class="mut">—</span>'}</div>`;
    h += `<div class="card"><h2>Telemetría</h2><p>Intentos: ${esc(d.telemetry.attempts_total)} · Tokens medidos (total): ${esc(na(d.telemetry.usage_total.total_tokens))} (${esc(d.telemetry.usage_total.attempts_with_usage)}/${esc(d.telemetry.usage_total.attempts_total)} intentos con dato)</p><p class="mut">${esc(d.telemetry.note)}</p></div>`;
    return h;
  }

  function renderProviders(data) {
    return `<p class="mut">ENABLED no significa AVAILABLE. La disponibilidad solo se conoce con una prueba explícita (consume 1 solicitud externa). config_version: ${esc(data.config_version)}</p>`
      + data.providers.map((p) => `<div class="card"><div class="row"><b>${esc(p.label)}</b> <span class="mut">(${esc(p.id)})</span>${tag(p.enabled ? 'ENABLED' : 'DISABLED', p.enabled ? 'completed' : 'interrupted')}${tag(p.credential_status, p.credential_status === 'MISSING' ? 'failed' : 'completed')}${tag('circuito ' + p.circuit_state, p.circuit_state === 'OPEN' ? 'failed' : 'completed')}${tag(p.availability, 'mut')}</div>`
        + `<p>Tipo: ${esc(p.type)} · Modelo: ${esc(p.model)} ${p.model_source === 'env_override' ? '(override de entorno)' : ''} · URL: ${esc(p.base_url)} · Variable de clave: ${esc(na(p.api_key_env))}</p>`
        + `<p>Fallos consecutivos: ${esc(p.consecutive_failures)} · Uso diario: ${esc(p.daily_requests)} / ${esc(p.daily_limit)} (${esc(p.limits_source)}) · Último éxito: ${esc(na(p.last_success_at))} · Último error: ${esc(p.last_error ? `${p.last_error_at || ''} ${p.last_error}` : 'ninguno registrado')}</p>`
        + `<p class="mut">Usado por: ${esc(p.used_by_agents.join(', ') || '—')}</p><div class="row"><button class="sec" data-act="toggle" data-id="${esc(p.id)}" data-enabled="${p.enabled}">${p.enabled ? 'Deshabilitar' : 'Habilitar'}</button><button class="sec" data-act="model" data-id="${esc(p.id)}">Cambiar modelo</button><button class="sec" data-act="test" data-id="${esc(p.id)}">Probar conexión (consume 1 solicitud externa)</button></div></div>`).join('');
  }

  function renderAgents(data) {
    return data.agents.map((a) => `<div class="card"><div class="row"><b>${esc(a.name)}</b> <span class="mut">(${esc(a.id)})</span>${tag(a.kind)}${tag(a.enabled ? 'ENABLED' : 'DISABLED', a.enabled ? 'completed' : 'interrupted')}${a.kind === 'specialist' ? tag(a.executable ? 'EJECUTABLE' : 'NO EJECUTABLE', a.executable ? 'completed' : 'failed') : ''}</div>`
      + `<p>${esc(na(a.purpose))}</p><p>Categoría: ${esc(a.category)} · Ruta: ${esc(a.primary)} → ${esc((a.fallback || []).join(', ') || '—')} · max_tokens ${esc(a.max_tokens)} · Mecanismo: ${esc(a.execution_mechanism)}</p>`
      + (a.required_external_tools.length ? `<p>Herramientas externas: ${esc(a.required_external_tools.join(', '))} (sin adaptador instalado)</p>` : '')
      + (a.registry_issues.length ? `<p class="failed">Problemas: ${esc(a.registry_issues.join('; '))}</p>` : '')
      + det('Responsabilidades e instrucciones', `${list(a.responsibilities)}<p class="mut">Fuente: ${esc(a.system_instructions_source)}</p><pre>${esc(a.system_instructions)}</pre>`)
      + `<div class="row"><button class="sec" data-act="route" data-id="${esc(a.id)}">Editar ruta</button>${a.kind === 'specialist' ? `<button class="sec" data-act="toggle" data-id="${esc(a.id)}" data-enabled="${a.enabled}">${a.enabled ? 'Deshabilitar' : 'Habilitar'}</button>` : ''}</div></div>`).join('');
  }

  function renderDiagnostics(d) {
    const names = { local_config: '1. Configuración local', internal_health: '2. Salud interna', recorded_provider_health: '3. Historial registrado de proveedores (no es conectividad actual)', live_tests: '4. Pruebas en vivo (solo bajo acción explícita)' };
    let h = `<div class="card"><div class="row">${tag(d.overall)}<span>PASS ${d.summary.PASS} · FAIL ${d.summary.FAIL} · WARNING ${d.summary.WARNING} · NOT_TESTED ${d.summary.NOT_TESTED}</span></div><p class="mut">Generado ${esc(d.generated_at)} · proveedores externos contactados: ${d.contacted_external_providers ? 'SÍ' : 'no'}</p>`
      + (d.failed_checks.length ? `<p class="failed">Pruebas fallidas:</p>${list(d.failed_checks.map((f) => `${f.id}: ${f.reason}`))}` : '') + '</div>';
    for (const [k, items] of Object.entries(d.sections)) h += `<div class="card"><h3>${esc(names[k])}</h3>${items.map((c) => `<div class="row">${tag(c.status)}<b>${esc(c.title)}</b></div><p class="mut">${esc(c.detail)}</p>`).join('')}</div>`;
    return h;
  }

  const api = { esc, renderJobDetail, renderProviders, renderAgents, renderDiagnostics };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.CouncilRender = api;
})(typeof window !== 'undefined' ? window : globalThis);
