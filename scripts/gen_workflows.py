#!/usr/bin/env python3
"""Genera los workflows de n8n de la OPCIÓN A. n8n solo inicia trabajos, consulta estado/resultado y dispara la recuperación.
No contiene etapas, ni API keys de proveedores, ni credenciales de PostgreSQL. Las credenciales httpHeaderAuth se crean en la UI de n8n
(ver docs/N8N_WORKFLOWS.md) y sus IDs reales se pasan en MC_GW_CRED_ID / MC_WH_CRED_ID al importar.
NOTA: versiones de nodos (Webhook 2, HTTP Request 4.2, Wait 1.1, IF 2.2, Respond 1.1, Schedule 1.2, Error Trigger 1) SIN VERIFICAR contra tu n8n real."""
import json, os
OUT = os.environ.get('MC_OUT_DIR') or os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'workflows')
GW = os.environ.get('MC_GATEWAY_INTERNAL_URL', 'http://gateway:8081').rstrip('/')
GW_CRED = {'httpHeaderAuth': {'id': os.environ.get('MC_GW_CRED_ID', 'REEMPLAZAR_ID_GW'), 'name': 'MC Gateway Internal Token'}}
WH_CRED = {'httpHeaderAuth': {'id': os.environ.get('MC_WH_CRED_ID', 'REEMPLAZAR_ID_WH'), 'name': 'MC Webhook Auth'}}
ERR_ID = 'mcErrorHandler01'

def node(name, typ, ver, params, pos, cred=None, **extra):
    n = {'id': name.lower().replace(' ', '-'), 'name': name, 'type': typ, 'typeVersion': ver, 'position': pos, 'parameters': params}
    if cred: n['credentials'] = cred
    n.update(extra); return n
def http(name, method, path, pos, body=None, headers=None, query=None):
    p = {'method': method, 'url': f'={GW}{path}', 'authentication': 'genericCredentialType', 'genericAuthType': 'httpHeaderAuth', 'options': {'timeout': 15000}}
    if body is not None: p.update({'sendBody': True, 'specifyBody': 'json', 'jsonBody': body})
    if headers: p.update({'sendHeaders': True, 'headerParameters': {'parameters': [{'name': k, 'value': v} for k, v in headers.items()]}})
    if query: p.update({'sendQuery': True, 'queryParameters': {'parameters': [{'name': k, 'value': v} for k, v in query.items()]}})
    return node(name, 'n8n-nodes-base.httpRequest', 4.2, p, pos, GW_CRED)
def wf(wid, name, nodes, conns, error=True):
    c = {}
    for a, outs in conns.items(): c[a] = {'main': [[{'node': b, 'type': 'main', 'index': 0} for b in o] for o in outs]}
    return {'id': wid, 'name': name, 'active': False, 'nodes': nodes, 'connections': c, 'settings': {'executionOrder': 'v1', **({'errorWorkflow': ERR_ID} if error else {})}, 'pinData': {}}
def webhook(path, method, pos):
    return node('Webhook', 'n8n-nodes-base.webhook', 2, {'httpMethod': method, 'path': path, 'authentication': 'headerAuth', 'responseMode': 'responseNode', 'options': {}}, pos, WH_CRED, webhookId=f'mc-{path}-0001')
def respond(pos, expr): return node('Respond', 'n8n-nodes-base.respondToWebhook', 1.1, {'respondWith': 'json', 'responseBody': expr, 'options': {}}, pos)

WFS = {}
# 1) Enviar un trabajo y esperar el resultado (inicia -> espera/consulta -> recupera resultado). n8n NO ejecuta etapas.
WFS['01-submit-and-wait'] = wf('mcSubmitWait0001', 'MC - Submit Job and Wait', [
    webhook('mc-submit', 'POST', [0, 0]),
    http('Create job', 'POST', '/internal/jobs', [260, 0], body='={{ JSON.stringify({ request: $json.body.request }) }}', headers={'Idempotency-Key': "={{ $json.headers['idempotency-key'] || $execution.id }}"}),
    node('Wait', 'n8n-nodes-base.wait', 1.1, {'resume': 'timeInterval', 'amount': 5, 'unit': 'seconds'}, [520, 0], webhookId='mc-wait-0001'),
    http('Get status', 'GET', '/internal/jobs/status', [780, 0], query={'id': "={{ $('Create job').first().json.execution_id }}"}),
    node('Finished?', 'n8n-nodes-base.if', 2.2, {'conditions': {'options': {'caseSensitive': True, 'typeValidation': 'loose'}, 'combinator': 'or', 'conditions': [
        {'id': 'c1', 'leftValue': '={{ $json.status }}', 'rightValue': 'completed', 'operator': {'type': 'string', 'operation': 'equals'}},
        {'id': 'c2', 'leftValue': '={{ $json.status }}', 'rightValue': 'failed', 'operator': {'type': 'string', 'operation': 'equals'}},
        {'id': 'c3', 'leftValue': '={{ $runIndex }}', 'rightValue': 240, 'operator': {'type': 'number', 'operation': 'gt'}}]}}, [1040, 0]),
    http('Get result', 'GET', '/internal/jobs/result', [1300, -100], query={'id': "={{ $('Create job').first().json.execution_id }}"}),
    respond([1560, -100], '={{ JSON.stringify($json) }}'),
], {'Webhook': [['Create job']], 'Create job': [['Wait']], 'Wait': [['Get status']], 'Get status': [['Finished?']], 'Finished?': [['Get result'], ['Wait']], 'Get result': [['Respond']]})
# 2) Recuperación: solo dispara la del gateway (la lógica, el backoff y los límites viven en el motor)
WFS['02-recovery'] = wf('mcRecovery00001', 'MC - Execution Recovery', [
    node('Every 2 minutes', 'n8n-nodes-base.scheduleTrigger', 1.2, {'rule': {'interval': [{'field': 'minutes', 'minutesInterval': 2}]}}, [0, 0]),
    http('Trigger recovery', 'POST', '/internal/recover', [260, 0], body='{}'),
], {'Every 2 minutes': [['Trigger recovery']]})
# 3) Error handler: registra en el gateway (sin secretos)
WFS['03-error-handler'] = wf(ERR_ID, 'MC - Error Handler', [
    node('Error Trigger', 'n8n-nodes-base.errorTrigger', 1, {}, [0, 0]),
    http('Log error', 'POST', '/internal/error-log', [260, 0], body='={{ JSON.stringify({ workflow: $json.workflow.name, node: $json.execution.lastNodeExecuted, message: $json.execution.error.message }) }}'),
], {'Error Trigger': [['Log error']]}, error=False)
# 4) Salud de proveedores
WFS['04-provider-health'] = wf('mcProviderHlth01', 'MC - Provider Health', [
    webhook('mc-providers', 'GET', [0, 0]), http('Get providers', 'GET', '/internal/providers/health', [260, 0]), respond([520, 0], '={{ JSON.stringify($json) }}'),
], {'Webhook': [['Get providers']], 'Get providers': [['Respond']]})

os.makedirs(OUT, exist_ok=True)
for f in os.listdir(OUT):
    if f.endswith('.json') and f not in {k + '.json' for k in WFS}: os.remove(os.path.join(OUT, f))
for k, w in WFS.items():
    with open(os.path.join(OUT, k + '.json'), 'w', encoding='utf-8') as fh: json.dump(w, fh, ensure_ascii=False, indent=2)
print(f'{len(WFS)} workflows generados en {os.path.abspath(OUT)}')
