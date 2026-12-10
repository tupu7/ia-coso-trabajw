#!/usr/bin/env python3
"""Genera los 10 workflows de n8n (9 modulares + API Gateway) en ../workflows/*.json.
Fuente única: code/*.js y prompts (./prompts/*.md del proyecto si existen; si no, prompts_default/)."""
import json, os, sys
ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..'))
rd = lambda p: open(os.path.join(ROOT, p), encoding='utf-8').read()
def prompt(name):
    for d in ('prompts', 'prompts_default'):
        for ext in ('.md', '.txt'):
            f = os.path.join(ROOT, d, name + ext)
            if os.path.exists(f): return open(f, encoding='utf-8').read().strip()
    raise SystemExit('falta prompt ' + name)

IDS = dict(main='mcMainOrch0001', pe='mcPromptEng0001', ex='mcExecutor00001', rf='mcRefiner000001', co='mcCouncil000001',
           ju='mcJudge00000001', pm='mcProviderMgr01', eh='mcErrorHandler1', rc='mcRecovery00001', api='mcApiGateway001')
# El ID real de la credencial lo asigna n8n; import_workflows.sh lo resuelve y lo pasa en MC_PG_CRED_ID.
PG = {'postgres': {'id': os.environ.get('MC_PG_CRED_ID', 'mcPostgres'), 'name': 'Postgres (multiagent)'}}
ALLOWED_ORIGINS = os.environ.get('MC_ALLOWED_ORIGINS', 'http://localhost:8080,http://127.0.0.1:8080')

class WF:
    def __init__(s, key, name, active=False):
        s.key, s.name, s.nodes, s.conn, s.n, s.active = key, name, [], {}, 0, active
    def add(s, name, typ, tv, params, x=None, y=0, **extra):
        s.n += 1
        node = {'id': f'{s.key}-{s.n:02d}', 'name': name, 'type': typ, 'typeVersion': tv, 'position': [x if x is not None else 240 * s.n, y], 'parameters': params}
        node.update(extra); s.nodes.append(node); return name
    def link(s, a, b, out=0, inp=0):
        s.conn.setdefault(a, {'main': []})['main']
        m = s.conn[a]['main']
        while len(m) <= out: m.append([])
        m[out].append({'node': b, 'type': 'main', 'index': inp})
    def chain(s, *names):
        for a, b in zip(names, names[1:]): s.link(a, b)
    def pg(s, name, query, repl, y=0, **extra):
        return s.add(name, 'n8n-nodes-base.postgres', 2.5, {'operation': 'executeQuery', 'query': query, 'options': {'queryReplacement': repl}}, y=y, credentials=PG, **extra)
    def code(s, name, js, y=0, **extra):
        return s.add(name, 'n8n-nodes-base.code', 2, {'mode': 'runOnceForAllItems', 'language': 'javaScript', 'jsCode': js}, y=y, **extra)
    def sub(s, name, key, wait=True, y=0, **extra):
        return s.add(name, 'n8n-nodes-base.executeWorkflow', 1.1, {'source': 'database', 'workflowId': {'__rl': True, 'value': IDS[key], 'mode': 'id'}, 'options': {'waitForSubWorkflow': wait}}, y=y, **extra)
    def trigger(s):
        return s.add('When called', 'n8n-nodes-base.executeWorkflowTrigger', 1.1, {'inputSource': 'passthrough'})
    def out(s):
        d = {'id': IDS[s.key], 'name': s.name, 'active': s.active, 'nodes': s.nodes, 'connections': s.conn,
             'settings': {'executionOrder': 'v1', 'timezone': 'UTC', 'errorWorkflow': IDS['eh'] if s.key not in ('eh',) else ''},
             'tags': [], 'pinData': {}}
        if not d['settings']['errorWorkflow']: del d['settings']['errorWorkflow']
        return d

LOAD = "SELECT execution_id, state FROM mc_jobs WHERE execution_id::text = $1"
UPDATE_STAGE = ("UPDATE mc_jobs SET state = jsonb_set(state || $2::jsonb, '{provider_used}', COALESCE(state->'provider_used','{}'::jsonb) || $4::jsonb), "
  "current_stage = $3::text, updated_at = now() WHERE execution_id::text = $1 RETURNING execution_id")
# marca la etapa como completada
UPDATE_STAGE = UPDATE_STAGE.replace("current_stage = $3::text", "state = jsonb_set(state, '{stages_done}', COALESCE(state->'stages_done','[]'::jsonb) || to_jsonb($3::text)), current_stage = $3::text") if False else UPDATE_STAGE
STAGE_SQL = ("UPDATE mc_jobs SET state = jsonb_set(jsonb_set(state || $2::jsonb, '{provider_used}', COALESCE(state->'provider_used','{}'::jsonb) || $4::jsonb), "
  "'{stages_done}', COALESCE(state->'stages_done','[]'::jsonb) || to_jsonb($3::text)), current_stage = $3::text, updated_at = now() "
  "WHERE execution_id::text = $1 RETURNING execution_id")
ID_REPL = "={{ [ $json.execution_id ] }}"

def agent(key, name, stage, chain, prompt_name, required, build_sections, patch_expr, degrade=False):
    w = WF(key, name)
    t = w.trigger()
    ld = w.pg('Load state', LOAD, "={{ [ String($json.execution_id) ] }}")
    bj = (f"const row = $input.first().json; const st = row.state || {{}};\n"
          f"const system = {json.dumps(prompt(prompt_name), ensure_ascii=False)};\n{build_sections}\n"
          f"return [{{ json: {{ chain: {json.dumps(chain)}, system, sections, required: {json.dumps(required)}, passthrough: {{ execution_id: String(row.execution_id), stage: '{stage}' }} }} }}];")
    b = w.code('Build request', bj)
    m = w.sub('Provider Fallback Manager', 'pm')
    vj = (f"const r = $input.first().json;\n"
          + ("if (!r.ok) {\n  return [{ json: { execution_id: r.execution_id, patch: { refined: null, refine_skipped: true, errors: [{ stage: '%s', detail: r.errors }] }, provider: {} } }];\n}\n" % stage if degrade else
             "if (!r.ok) throw new Error('Etapa %s falló en todos los proveedores: ' + JSON.stringify(r.errors).slice(0, 800));\n" % stage)
          + f"const o = r.parsed;\nreturn [{{ json: {{ execution_id: r.execution_id, patch: {patch_expr}, provider: {{ {stage}: r.provider }} }} }}];")
    v = w.code('Validate & patch', vj)
    u = w.pg('Persist stage', STAGE_SQL, "={{ [ $json.execution_id, JSON.stringify($json.patch), '%s', JSON.stringify($json.provider) ] }}" % stage)
    w.chain(t, ld, b, m, v, u)
    return w

SECS = {
 'pe': "const sections = { original_request: st.original_request };",
 'ex': "const sections = { original_request: st.original_request, specification: st.spec };",
 'rf': "const sections = { original_request: st.original_request, specification: st.spec, executor_solution: st.executor };",
}
pe = agent('pe', 'MC - Prompt Engineer', 'prompt_engineer', ['google', 'groq'], 'prompt_engineer',
  ['objective', 'optimized_prompt', 'constraints', 'acceptance_criteria', 'assumptions', 'missing_information'], SECS['pe'], '{ spec: o }')
ex = agent('ex', 'MC - Executor', 'executor', ['groq', 'ollama', 'google'], 'executor', ['solution', 'self_review'], SECS['ex'], '{ executor: o }')
rf = agent('rf', 'MC - Refiner', 'refiner', ['openrouter', 'google'], 'refiner', ['refined_solution'], SECS['rf'], '{ refined: o, refine_skipped: false }', degrade=True)

# ---- Council ----
co = WF('co', 'MC - Council Evaluators')
t = co.trigger()
ld = co.pg('Load state', LOAD, "={{ [ String($json.execution_id) ] }}")
co.link(t, ld)
EVALS = [('TECHNICAL', ['google', 'groq']), ('ADVERSARIAL', ['groq', 'ollama', 'openrouter']), ('COMPLETENESS', ['openrouter', 'google'])]
merge = co.add('Merge evaluations', 'n8n-nodes-base.merge', 3, {'numberInputs': 3}, x=1500, y=150)
for i, (role, chain) in enumerate(EVALS):
    y = i * 200 - 100
    bj = (f"const row = $input.first().json; const st = row.state || {{}};\n"
          f"const base = {json.dumps(prompt('evaluator'), ensure_ascii=False)};\n"
          f"const system = base + '\\n\\nevaluator_role: {role}';\n"
          "const sections = { original_request: st.original_request, specification: st.spec, solution_under_review: (st.refined && st.refined.refined_solution) ? st.refined.refined_solution : st.executor };\n"
          f"return [{{ json: {{ chain: {json.dumps(chain)}, system, sections, required: ['overall_score','verdict','critical_errors'], enums: {{ verdict: ['APPROVE','APPROVE_WITH_RESERVATIONS','REJECT'] }}, passthrough: {{ execution_id: String(row.execution_id), role: '{role}' }} }} }}];")
    b = co.code(f'Build {role}', bj, x=480, y=y)
    m = co.sub(f'Evaluator {role}', 'pm', x=720, y=y, onError='continueRegularOutput') if False else None
    m = co.add(f'Evaluator {role}', 'n8n-nodes-base.executeWorkflow', 1.1, {'source': 'database', 'workflowId': {'__rl': True, 'value': IDS['pm'], 'mode': 'id'}, 'options': {'waitForSubWorkflow': True}}, x=720, y=y, onError='continueRegularOutput')
    wj = (f"const r = $input.first().json || {{}}; const ok = r.ok === true && r.parsed;\n"
          f"return [{{ json: {{ evaluator_role: '{role}', status: ok ? 'success' : 'failed', provider: r.provider || null, result: ok ? {{ ...r.parsed, evaluator_role: '{role}' }} : null, error: ok ? null : (r.errors || r.error || 'sin respuesta') }} }}];")
    wr = co.code(f'Wrap {role} (never throws)', wj, x=960, y=y)
    co.link(ld, b); co.link(b, m); co.link(m, wr); co.link(wr, merge, 0, i)
agg = co.code('Aggregate (audit policy)', rd('code/council_aggregate.js'), x=1740, y=150)
ev = co.pg('Persist evaluations',
  "INSERT INTO mc_evaluations (execution_id, evaluator_role, status, provider, result, error) SELECT $1::uuid, e->>'evaluator_role', e->>'status', e->>'provider', e->'result', e->'error' FROM jsonb_array_elements($2::jsonb) e "
  "ON CONFLICT (execution_id, evaluator_role) DO UPDATE SET status = EXCLUDED.status, provider = EXCLUDED.provider, result = EXCLUDED.result, error = EXCLUDED.error RETURNING execution_id",
  "={{ [ $('When called').first().json.execution_id, JSON.stringify($json.evaluation_rows) ] }}", x=1980, y=150)
keep = co.code('Keep council summary', "return [{ json: { execution_id: $('When called').first().json.execution_id, council: $('Aggregate (audit policy)').first().json.council } }];", x=2220, y=150)
up = co.pg('Persist stage', STAGE_SQL, "={{ [ $json.execution_id, JSON.stringify({ council: $json.council }), 'council', '{}' ] }}", x=2460, y=150)
co.chain(merge, agg, ev, keep, up)

# ---- Judge ----
ju = WF('ju', 'MC - Final Judge')
t = ju.trigger(); ld = ju.pg('Load state', LOAD, "={{ [ String($json.execution_id) ] }}")
bj = ("const row = $input.first().json; const st = row.state || {};\n"
      f"const system = {json.dumps(prompt('judge'), ensure_ascii=False)};\n"
      "const c = st.council || { received: 0, audit_completeness: 'NONE' };\n"
      "const sections = { original_request: st.original_request, specification: st.spec, solution: (st.refined && st.refined.refined_solution) ? st.refined.refined_solution : st.executor,\n"
      "  council_status: { received: c.received, expected: 3, audit_completeness: c.audit_completeness, failed: c.failed, contradiction: c.contradiction }, evaluations: c.evaluations || [] };\n"
      "return [{ json: { chain: ['google','groq'], system, sections, required: ['final_verdict','final_score','final_solution'], enums: { final_verdict: ['APPROVED','APPROVED_WITH_RESERVATIONS','REJECTED','INSUFFICIENT_EVIDENCE'] }, passthrough: { execution_id: String(row.execution_id), stage: 'judge', council: c } } }];")
b = ju.code('Build request', bj); m = ju.sub('Provider Fallback Manager', 'pm')
g = ju.code('Judge gate (deterministic)', rd('code/judge_gate.js'))
u = ju.pg('Persist final result',
  "UPDATE mc_jobs SET state = jsonb_set(state || jsonb_build_object('judge', $2::jsonb), '{stages_done}', COALESCE(state->'stages_done','[]'::jsonb) || '\"judge\"'::jsonb), "
  "status = 'done', current_stage = 'done', final_verdict = $2::jsonb->>'final_verdict', final_result = $2::jsonb, lease_until = NULL, updated_at = now() WHERE execution_id::text = $1 RETURNING execution_id",
  "={{ [ $json.execution_id, JSON.stringify($json.judge) ] }}")
ju.chain(t, ld, b, m, g, u)

# ---- Provider Fallback Manager ----
pm = WF('pm', 'MC - Provider Fallback Manager')
t = pm.trigger()
ls = pm.pg('Load provider state', "SELECT provider, fails, (extract(epoch FROM open_until)*1000)::bigint AS open_until_ms, day, day_count, (extract(epoch FROM now())*1000)::bigint AS now_ms, current_date::text AS today FROM mc_provider_state", "", alwaysOutputData=True, onError='continueRegularOutput')
c = pm.code('Call providers', rd('code/provider_manager.js'))
APPLY = ("WITH d AS (SELECT * FROM jsonb_to_recordset($1::jsonb) AS x(provider text, fail_delta int, reset boolean, open_ms bigint, or_calls int)) "
         "UPDATE mc_provider_state s SET fails = CASE WHEN d.reset THEN 0 ELSE s.fails + d.fail_delta END, "
         "open_until = CASE WHEN d.open_ms > 0 THEN now() + d.open_ms * interval '1 millisecond' ELSE s.open_until END, "
         "day_count = CASE WHEN s.day <> current_date::text THEN d.or_calls ELSE s.day_count + d.or_calls END, day = current_date::text, updated_at = now() "
         "FROM d WHERE s.provider = d.provider RETURNING s.provider")
ap_ = pm.pg('Apply provider deltas (atomic)', APPLY, "={{ [ JSON.stringify($json.deltas || []) ] }}", alwaysOutputData=True, onError='continueRegularOutput')
em = pm.code('Emit result', "return [{ json: $('Call providers').first().json.result }];")
pm.chain(t, ls, c, ap_, em)

# ---- Error Handler ----
eh = WF('eh', 'MC - Error Handler')
t = eh.add('Error Trigger', 'n8n-nodes-base.errorTrigger', 1, {})
l = eh.pg('Log error', "INSERT INTO mc_error_log (workflow, node, message, execution_ref) VALUES ($1, $2, $3, $4)",
  "={{ [ $json.workflow?.name || '', $json.execution?.lastNodeExecuted || '', ($json.execution?.error?.message || '').slice(0, 2000), String($json.execution?.id || '') ] }}")
eh.link(t, l)

# ---- Main Orchestrator ----
mo = WF('main', 'MC - Main Orchestrator')
t = mo.trigger()
lease = mo.pg('Acquire lease + load state',
  "UPDATE mc_jobs SET lease_owner = $2, lease_until = now() + interval '10 minutes', status = 'processing', updated_at = now() "
  "WHERE execution_id::text = $1 AND status <> 'done' AND status <> 'failed' AND (lease_until IS NULL OR lease_until < now() OR lease_owner = $2) RETURNING execution_id, state, retry_count",
  "={{ [ String($('When called').first().json.execution_id), String($execution.id) ] }}")
rt = mo.code('Router (next pending stage)',
  "const row = $input.first().json; const done = (row.state && row.state.stages_done) || [];\n"
  "const order = ['prompt_engineer','executor','refiner','council','judge'];\n"
  "const next = order.find((s) => !done.includes(s)) || 'done';\n"
  "return [{ json: { execution_id: String(row.execution_id), next_stage: next } }];")
sw = mo.add('Switch stage', 'n8n-nodes-base.switch', 3, {'rules': {'values': [
  {'conditions': {'options': {'caseSensitive': True, 'typeValidation': 'strict', 'version': 2}, 'combinator': 'and',
    'conditions': [{'leftValue': '={{ $json.next_stage }}', 'rightValue': s, 'operator': {'type': 'string', 'operation': 'equals'}}]}, 'renameOutput': True, 'outputKey': s}
  for s in ['prompt_engineer', 'executor', 'refiner', 'council', 'judge']]}, 'options': {}})
mo.link(t, lease); mo.link(lease, rt); mo.link(rt, sw)
FAIL_SQL = ("UPDATE mc_jobs SET status = CASE WHEN retry_count + 1 >= 5 THEN 'failed' ELSE 'failed_stage' END, retry_count = retry_count + 1, "
            "last_error = left($2, 2000), lease_until = NULL, updated_at = now() WHERE execution_id::text = $1")
fail = mo.pg('Mark stage failed', FAIL_SQL, "={{ [ $('Router (next pending stage)').first().json.execution_id, JSON.stringify($json.error || $json).slice(0, 2000) ] }}", y=420)
for i, (s, k) in enumerate([('prompt_engineer', 'pe'), ('executor', 'ex'), ('refiner', 'rf'), ('council', 'co'), ('judge', 'ju')]):
    n = mo.add(f'Run {s}', 'n8n-nodes-base.executeWorkflow', 1.1, {'source': 'database', 'workflowId': {'__rl': True, 'value': IDS[k], 'mode': 'id'}, 'options': {'waitForSubWorkflow': True}}, x=720, y=i * 110 - 220, onError='continueErrorOutput')
    mo.link(sw, n, i)
    if s == 'judge':
        mo.link(n, fail, 1)   # judge termina el flujo: solo la salida de error continúa
    else:
        mo.link(n, lease, 0); mo.link(n, fail, 1)

# ---- Execution Recovery ----
rc = WF('rc', 'MC - Execution Recovery', active=True)
sch = rc.add('Every 2 minutes', 'n8n-nodes-base.scheduleTrigger', 1.2, {'rule': {'interval': [{'field': 'minutes', 'minutesInterval': 2}]}})
man = rc.add('Manual / webhook trigger', 'n8n-nodes-base.webhook', 2, {'httpMethod': 'POST', 'path': 'recover', 'responseMode': 'lastNode', 'options': {'allowedOrigins': ALLOWED_ORIGINS}}, y=200, webhookId='mc-recover-0001')
sel = rc.pg('Find interrupted jobs',
  "SELECT execution_id FROM mc_jobs WHERE status IN ('processing','failed_stage') AND (lease_until IS NULL OR lease_until < now()) AND updated_at < now() - interval '2 minutes' AND retry_count < 5 ORDER BY created_at LIMIT 5",
  "", alwaysOutputData=False)
run = rc.sub('Resume orchestrator', 'main', wait=False)
rc.link(sch, sel); rc.link(man, sel); rc.link(sel, run)

# ---- API Gateway ----
ap = WF('api', 'MC - API Gateway', active=True)
CORS = {'allowedOrigins': ALLOWED_ORIGINS}
hook = lambda name, method, path, y, wid: ap.add(name, 'n8n-nodes-base.webhook', 2, {'httpMethod': method, 'path': path, 'responseMode': 'responseNode', 'options': CORS}, y=y, webhookId=wid)
resp = lambda name, code_expr, body_expr, y: ap.add(name, 'n8n-nodes-base.respondToWebhook', 1.1, {'respondWith': 'json', 'responseBody': body_expr, 'options': {'responseCode': code_expr}}, y=y)
# POST /jobs
h1 = hook('POST /jobs', 'POST', 'jobs', -300, 'mc-api-post-jobs')
v = ap.code('Validate request', "const j = $input.first().json; const b = j.body || {};\nconst text = typeof b.request === 'string' ? b.request.trim() : '';\nif (!text || text.length > 50000) return [{ json: { valid: false, error: 'Campo \"request\" obligatorio (1-50000 caracteres).' } }];\nconst key = (j.headers && (j.headers['idempotency-key'] || j.headers['Idempotency-Key'])) || null;\nreturn [{ json: { valid: true, request: text, idem: key } }];", y=-300)
iv = ap.add('Valid?', 'n8n-nodes-base.if', 2, {'conditions': {'options': {'caseSensitive': True, 'typeValidation': 'strict', 'version': 2}, 'combinator': 'and', 'conditions': [{'leftValue': '={{ $json.valid }}', 'rightValue': True, 'operator': {'type': 'boolean', 'operation': 'true', 'singleValue': True}}]}}, y=-300)
bad = resp('400 Bad request', '400', '={{ { error: $json.error } }}', -180)
ins = ap.pg('Create job (idempotent)',
  "INSERT INTO mc_jobs (idempotency_key, original_request, state) VALUES (COALESCE($1::text, md5($2::text)), $2::text, jsonb_build_object('original_request', $2::text, 'stages_done', '[]'::jsonb)) "
  "ON CONFLICT (idempotency_key) DO UPDATE SET updated_at = mc_jobs.updated_at RETURNING execution_id, status, (xmax = 0) AS created",
  "={{ [ $json.idem, $json.request ] }}", y=-300)
cr = ap.add('Newly created?', 'n8n-nodes-base.if', 2, {'conditions': {'options': {'caseSensitive': True, 'typeValidation': 'strict', 'version': 2}, 'combinator': 'and', 'conditions': [{'leftValue': '={{ $json.created }}', 'rightValue': True, 'operator': {'type': 'boolean', 'operation': 'true', 'singleValue': True}}]}}, y=-300)
r202 = resp('202 Accepted', '202', "={{ { execution_id: $json.execution_id, status: 'processing', status_url: '/webhook/jobs/status?id=' + $json.execution_id } }}", -400)
dup = resp('200 Duplicate', '200', "={{ { execution_id: $json.execution_id, status: $json.status, duplicate: true, status_url: '/webhook/jobs/status?id=' + $json.execution_id } }}", -200)
go = ap.sub('Start orchestrator (async)', 'main', wait=False, y=-400)
ap.link(h1, v); ap.link(v, iv); ap.link(iv, ins, 0); ap.link(iv, bad, 1); ap.link(ins, cr); ap.link(cr, r202, 0); ap.link(cr, dup, 1); ap.link(r202, go)
# GET /jobs/:id
h2 = hook('GET /jobs/status', 'GET', 'jobs/status', 100, 'mc-api-get-job')
q2 = ap.pg('Job status', "SELECT execution_id, status, current_stage, final_verdict, retry_count, last_error, created_at, updated_at, state->'stages_done' AS stages_done, state->'provider_used' AS provider_used, state->'council'->>'audit_completeness' AS audit_completeness FROM mc_jobs WHERE execution_id::text = $1",
  "={{ [ String($('GET /jobs/status').first().json.query.id || '') ] }}", y=100, alwaysOutputData=True)
r2 = resp('Respond status', "={{ $json.execution_id ? 200 : 404 }}", "={{ $json.execution_id ? $json : { error: 'not_found' } }}", 100)
ap.chain(h2, q2, r2)
# GET /jobs/:id/result
h3 = hook('GET /jobs/result', 'GET', 'jobs/result', 300, 'mc-api-get-result')
q3 = ap.pg('Job result', "SELECT execution_id, status, final_verdict, final_result, state->'council' AS council, state->'errors' AS errors FROM mc_jobs WHERE execution_id::text = $1",
  "={{ [ String($('GET /jobs/result').first().json.query.id || '') ] }}", y=300, alwaysOutputData=True)
r3 = resp('Respond result', "={{ !$json.execution_id ? 404 : ($json.status === 'done' ? 200 : 202) }}", "={{ !$json.execution_id ? { error: 'not_found' } : ($json.status === 'done' ? $json : { execution_id: $json.execution_id, status: $json.status, message: 'Resultado aún no disponible' }) }}", 300)
ap.chain(h3, q3, r3)
# GET /jobs (history)
h4 = hook('GET /jobs', 'GET', 'jobs', 500, 'mc-api-list-jobs')
q4 = ap.pg('List jobs', "SELECT execution_id, status, current_stage, final_verdict, left(original_request, 120) AS request, created_at FROM mc_jobs ORDER BY created_at DESC LIMIT 50", "", y=500, alwaysOutputData=True)
agg4 = ap.code('Collect', "return [{ json: { jobs: $input.all().map((i) => i.json).filter((j) => j.execution_id) } }];", y=500)
r4 = resp('Respond list', '200', '={{ $json }}', 500)
ap.chain(h4, q4, agg4, r4)
# GET /health
h5 = hook('GET /health', 'GET', 'health', 700, 'mc-api-health')
q5 = ap.pg('DB ping', "SELECT count(*) FILTER (WHERE status IN ('processing','failed_stage')) AS pending, now() AS db_time FROM mc_jobs", "", y=700, onError='continueRegularOutput', alwaysOutputData=True)
r5 = resp('Respond health', "={{ $json.db_time ? 200 : 503 }}", "={{ { status: $json.db_time ? 'ok' : 'degraded', db: !!$json.db_time, pending_jobs: Number($json.pending || 0) } }}", 700)
ap.chain(h5, q5, r5)

os.makedirs(os.path.join(ROOT, 'workflows'), exist_ok=True)
names = {'main': '00-main-orchestrator', 'pe': '01-prompt-engineer', 'ex': '02-executor', 'rf': '03-refiner', 'co': '04-council-evaluators', 'ju': '05-final-judge',
         'pm': '06-provider-fallback-manager', 'eh': '07-error-handler', 'rc': '08-execution-recovery', 'api': '09-api-gateway'}
for w in (mo, pe, ex, rf, co, ju, pm, eh, rc, ap):
    with open(os.path.join(ROOT, 'workflows', names[w.key] + '.json'), 'w', encoding='utf-8') as f:
        json.dump(w.out(), f, ensure_ascii=False, indent=2)
print('OK', len([w for w in (mo, pe, ex, rf, co, ju, pm, eh, rc, ap)]), 'workflows')
