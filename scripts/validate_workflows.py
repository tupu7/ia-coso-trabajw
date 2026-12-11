#!/usr/bin/env python3
"""Validación estructural: JSON, IDs únicos, conexiones, sub-workflows existentes, sin credenciales ni secretos embebidos."""
import json, glob, os, re, subprocess, tempfile, sys
d = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'workflows'); bad = 0; ids = {}
files = sorted(glob.glob(os.path.join(d, '*.json'))); wfs = {f: json.load(open(f, encoding='utf-8')) for f in files}
for f, w in wfs.items(): ids[w['id']] = w['name']
for f, w in wfs.items():
    names = {n['name'] for n in w['nodes']}; nid = [n['id'] for n in w['nodes']]
    if len(nid) != len(set(nid)): print('IDs duplicados', f); bad += 1
    for a, v in w['connections'].items():
        if a not in names: print('origen inexistente', f, a); bad += 1
        for outs in v['main']:
            for c in outs:
                if c['node'] not in names: print('destino inexistente', f, c['node']); bad += 1
    raw = json.dumps(w)
    if 'credentials' in raw: print('credenciales embebidas', f); bad += 1
    if re.search(r'(AIza[0-9A-Za-z_\-]{20,}|gsk_[0-9A-Za-z]{20,}|sk-or-[0-9A-Za-z\-]{10,})', raw): print('posible API key', f); bad += 1
    if '$env' in raw: print('uso de $env (acceso a variables de entorno)', f); bad += 1
    for n in w['nodes']:
        if n['type'] == 'n8n-nodes-base.executeWorkflow' and n['parameters']['workflowId']['value'] not in ids: print('sub-workflow desconocido', f); bad += 1
        if n['type'] == 'n8n-nodes-base.code':
            with tempfile.NamedTemporaryFile('w', suffix='.js', delete=False) as t: t.write('(async function(){\n' + n['parameters']['jsCode'] + '\n})')
            r = subprocess.run(['node', '--check', t.name], capture_output=True, text=True); os.unlink(t.name)
            if r.returncode: print('JS inválido', f, n['name'], r.stderr[:200]); bad += 1
print('workflows:', len(wfs), '| errores:', bad); sys.exit(1 if bad else 0)
