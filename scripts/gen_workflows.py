#!/usr/bin/env python3
"""Genera los 9 workflows de n8n (IDs fijos). n8n solo ORQUESTA: toda la lógica (proveedores, fallback, circuit breaker,
cuotas, validación JSON, persistencia, council, juez) vive en src/ y se invoca por HTTP interno en el gateway.
Variables opcionales: MC_GATEWAY_INTERNAL_URL (def. http://gateway:8081), MC_N8N_SELF_URL (def. http://127.0.0.1:5678)."""
import json, os
ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..'))
GW = os.environ.get('MC_GATEWAY_INTERNAL_URL', 'http://gateway:8081').rstrip('/')
SELF = os.environ.get('MC_N8N_SELF_URL', 'http://127.0.0.1:5678').rstrip('/')
STAGE_TIMEOUT = 30 * 60 * 1000
IDS = dict(main='mcMainOrch0001', pe='mcPromptEng0001', ex='mcExecutor00001', rf='mcRefiner000001', co='mcCouncil000001',
           ju='mcJudge00000001', pv='mcProviderHlth01', eh='mcErrorHandler1', rc='mcRecovery00001')
FILES = dict(main='00-main-orchestrator', pe='01-prompt-engineer', ex='02-executor', rf='03-refiner', co='04-council-evaluators',
             ju='05-final-judge', pv='06-provider-fallback-manager', eh='07-error-handler', rc='08-execution-recovery')
NAMES = dict(main='MC - Main Orchestrator', pe='MC - Prompt Engineer', ex='MC - Executor', rf='MC - Refiner', co='MC - Council Evaluators',
             ju='MC - Final Judge', pv='MC - Provider Fallback Manager (health)', eh='MC - Error Handler', rc='MC - Execution Recovery')

class WF:
    def __init__(s, key, active=False):
        s.key, s.nodes, s.conn, s.active = key, [], {}, active
    def add(s, name, typ, tv, params, x=None, y=0, **extra):
        n = len(s.nodes) + 1
        node = {'id': f'{s.key}-{n:02d}', 'name': name, 'type': typ, 'typeVersion': tv, 'position': [x if x is not None else 260 * n, y], 'parameters': params}
        node.update(extra); s.nodes.append(node); return name
    def link(s, a, b, out=0, inp=0):
        m = s.conn.setdefault(a, {'main': []})['main']
        while len(m) <= out: m.append([])
        m[out].append({'node': b, 'type': 'main', 'index': inp})
    def chain(s, *ns):
        for a, b in zip(ns, ns[1:]): s.link(a, b)
    def http(s, name, method, url, body=None, y=0, timeout=60000, **extra):
        p = {'method': method, 'url': url, 'options': {'timeout': timeout}}
        if body is not None: p.update({'sendBody': True, 'specifyBody': 'json', 'jsonBody': body})
        return s.add(name, 'n8n-nodes-base.httpRequest', 4.2, p, y=y, **extra)
    def trigger(s):
        return s.add('When called', 'n8n-nodes-base.executeWorkflowTrigger', 1.1, {'inputSource': 'passthrough'})
    def sub(s, name, key, y=0, **extra):
        return s.add(name, 'n8n-nodes-base.executeWorkflow', 1.1, {'source': 'database', 'workflowId': {'__rl': True, 'value': IDS[key], 'mode': 'id'}, 'options': {'waitForSubWorkflow': True}}, y=y, **extra)
    def out(s):
        st = {'executionOrder': 'v1', 'timezone': 'UTC'}
        if s.key != 'eh': st['errorWorkflow'] = IDS['eh']
        return {'id': IDS[s.key], 'name': NAMES[s.key], 'active': s.active, 'nodes': s.nodes, 'connections': s.conn, 'settings': st, 'pinData': {}, 'tags': []}

def stage_wf(key, stage):
    w = WF(key); t = w.trigger()
    h = w.http(f'Run stage {stage} (src/ engine)', 'POST', f'{GW}/internal/stages/{stage}',
               "={{ JSON.stringify({ execution_id: $json.execution_id, owner: $json.owner }) }}", timeout=STAGE_TIMEOUT)
    w.link(t, h); return w

wfs = {k: stage_wf(k, s) for k, s in [('pe', 'prompt_engineer'), ('ex', 'executor'), ('rf', 'refiner'), ('co', 'council'), ('ju', 'final_judge')]}

# ---- 00 Main Orchestrator ----
mo = WF('main', active=True)
wh = mo.add('Webhook mc-run', 'n8n-nodes-base.webhook', 2, {'httpMethod': 'POST', 'path': 'mc-run', 'responseMode': 'onReceived', 'options': {}}, webhookId='mc-run-0001-0000-0000-000000000001')
init = mo.add('Init', 'n8n-nodes-base.code', 2, {'mode': 'runOnceForAllItems', 'language': 'javaScript', 'jsCode':
  "const b = $input.first().json.body || {};\nconst id = String(b.execution_id || '');\nif (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) throw new Error('execution_id inválido');\n"
  "return [{ json: { execution_id: id, owner: 'n8n-' + $execution.id } }];"})
nxt = mo.http('Lease + next stage', 'POST', f"={GW}/internal/executions/{{{{ $('Init').first().json.execution_id }}}}/next",
              "={{ JSON.stringify({ owner: $('Init').first().json.owner }) }}", timeout=30000)
has = mo.add('Has lease?', 'n8n-nodes-base.if', 2, {'conditions': {'options': {'caseSensitive': True, 'typeValidation': 'loose', 'version': 2}, 'combinator': 'and',
  'conditions': [{'id': 'c1', 'leftValue': '={{ $json.lease }}', 'rightValue': True, 'operator': {'type': 'boolean', 'operation': 'true', 'singleValue': True}}]}, 'options': {}})
sin = mo.add('Stage input', 'n8n-nodes-base.code', 2, {'mode': 'runOnceForAllItems', 'language': 'javaScript', 'jsCode':
  "const i = $('Init').first().json;\nreturn [{ json: { execution_id: i.execution_id, owner: i.owner, next_stage: $input.first().json.next_stage } }];"})
STAGES = [('prompt_engineer', 'pe'), ('executor', 'ex'), ('refiner', 'rf'), ('council', 'co'), ('final_judge', 'ju')]
sw = mo.add('Switch stage', 'n8n-nodes-base.switch', 3, {'rules': {'values': [
  {'conditions': {'options': {'caseSensitive': True, 'typeValidation': 'strict', 'version': 2}, 'combinator': 'and',
   'conditions': [{'id': f's{i}', 'leftValue': '={{ $json.next_stage }}', 'rightValue': s, 'operator': {'type': 'string', 'operation': 'equals'}}]}, 'renameOutput': True, 'outputKey': s}
  for i, (s, _) in enumerate(STAGES)]}, 'options': {}})
fail = mo.http('Report stage failure', 'POST', f"={GW}/internal/executions/{{{{ $('Init').first().json.execution_id }}}}/stage-failed",
               "={{ JSON.stringify({ owner: $('Init').first().json.owner, error: JSON.stringify($json.error || $json).slice(0, 500) }) }}", y=420, timeout=30000)
mo.chain(wh, init, nxt, has); mo.link(has, sin, 0); mo.link(sin, sw)
for i, (s, k) in enumerate(STAGES):
    n = mo.sub(f'Run {s}', k, y=i * 120 - 240, onError='continueErrorOutput')
    mo.link(sw, n, i); mo.link(n, nxt, 0); mo.link(n, fail, 1)
wfs['main'] = mo

# ---- 06 Provider health (observabilidad del Provider Fallback Manager = src/provider_client.js) ----
pv = WF('pv', active=True)
w1 = pv.add('Webhook mc-providers', 'n8n-nodes-base.webhook', 2, {'httpMethod': 'GET', 'path': 'mc-providers', 'responseMode': 'responseNode', 'options': {}}, webhookId='mc-providers-0001-0000-000000000006')
h1 = pv.http('Provider health (circuit breaker + cuotas)', 'GET', f'{GW}/internal/providers/health', timeout=15000)
r1 = pv.add('Respond', 'n8n-nodes-base.respondToWebhook', 1.1, {'respondWith': 'json', 'responseBody': '={{ $json }}', 'options': {}})
pv.chain(w1, h1, r1); wfs['pv'] = pv

# ---- 07 Error Handler ----
eh = WF('eh'); et = eh.add('Error Trigger', 'n8n-nodes-base.errorTrigger', 1, {})
el = eh.http('Log error in gateway', 'POST', f'{GW}/internal/error-log',
             "={{ JSON.stringify({ workflow: $json.workflow && $json.workflow.name, node: $json.execution && $json.execution.lastNodeExecuted, message: $json.execution && $json.execution.error && $json.execution.error.message }) }}", timeout=15000)
eh.link(et, el); wfs['eh'] = eh

# ---- 08 Execution Recovery ----
rc = WF('rc', active=True)
sc = rc.add('Every 2 minutes', 'n8n-nodes-base.scheduleTrigger', 1.2, {'rule': {'interval': [{'field': 'minutes', 'minutesInterval': 2}]}})
gi = rc.http('Find interrupted executions', 'GET', f'{GW}/internal/interrupted', timeout=15000)
sp = rc.add('One item per execution', 'n8n-nodes-base.code', 2, {'mode': 'runOnceForAllItems', 'language': 'javaScript', 'jsCode':
  "return ($input.first().json.executions || []).map((e) => ({ json: { execution_id: e.execution_id } }));"})
rs = rc.http('Resume via Main Orchestrator', 'POST', f'{SELF}/webhook/mc-run', "={{ JSON.stringify({ execution_id: $json.execution_id }) }}", timeout=15000, onError='continueRegularOutput')
rc.chain(sc, gi, sp, rs); wfs['rc'] = rc

OUT = os.environ.get('MC_OUT_DIR') or os.path.join(ROOT, 'workflows')
os.makedirs(OUT, exist_ok=True)
for k, w in wfs.items():
    with open(os.path.join(OUT, FILES[k] + '.json'), 'w', encoding='utf-8') as f: json.dump(w.out(), f, ensure_ascii=False, indent=2)
print('OK', len(wfs), 'workflows')
