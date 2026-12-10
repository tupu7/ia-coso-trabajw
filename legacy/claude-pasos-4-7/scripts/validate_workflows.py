#!/usr/bin/env python3
import json, glob, subprocess, tempfile, os, sys
bad = 0
ids = {}
for f in sorted(glob.glob(os.path.join(os.path.dirname(__file__), '..', 'workflows', '*.json'))):
    w = json.load(open(f)); names = {n['name'] for n in w['nodes']}; ids[w['id']] = w['name']
    nid = [n['id'] for n in w['nodes']]
    if len(nid) != len(set(nid)): print('IDs duplicados', f); bad += 1
    for a, v in w['connections'].items():
        if a not in names: print('origen inexistente', f, a); bad += 1
        for outs in v['main']:
            for c in outs:
                if c['node'] not in names: print('destino inexistente', f, c['node']); bad += 1
    for n in w['nodes']:
        if n['type'] == 'n8n-nodes-base.code':
            src = "(async function(){\n" + n['parameters']['jsCode'] + "\n})"
            with tempfile.NamedTemporaryFile('w', suffix='.js', delete=False) as t: t.write(src)
            r = subprocess.run(['node', '--check', t.name], capture_output=True, text=True); os.unlink(t.name)
            if r.returncode: print('JS inválido', f, n['name'], r.stderr[:300]); bad += 1
for f in sorted(glob.glob(os.path.join(os.path.dirname(__file__), '..', 'workflows', '*.json'))):
    w = json.load(open(f))
    for n in w['nodes']:
        if n['type'] == 'n8n-nodes-base.executeWorkflow':
            t = n['parameters']['workflowId']['value']
            if t not in ids: print('sub-workflow desconocido', f, t); bad += 1
print('workflows:', len(ids), '| errores:', bad); sys.exit(1 if bad else 0)
