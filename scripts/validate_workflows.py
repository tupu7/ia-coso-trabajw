#!/usr/bin/env python3
"""Validador ESTRUCTURAL (no sustituye a importar en n8n real): JSON válido, IDs únicos, conexiones a nodos existentes y reglas de la opción A."""
import json, glob, os, re, sys
root = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'workflows'); errs = []; ids = set()
files = sorted(glob.glob(os.path.join(root, '*.json')))
for f in files:
    w = json.load(open(f, encoding='utf-8')); n = os.path.basename(f); raw = open(f, encoding='utf-8').read()
    if w['id'] in ids: errs.append(f'{n}: id duplicado')
    ids.add(w['id']); names = [x['name'] for x in w['nodes']]
    if len(set(names)) != len(names): errs.append(f'{n}: nombres de nodo duplicados')
    for a, c in w['connections'].items():
        if a not in names: errs.append(f'{n}: conexión desde nodo inexistente {a}')
        for outs in c['main']:
            for t in outs:
                if t['node'] not in names: errs.append(f'{n}: conexión a nodo inexistente {t["node"]}')
    for pat, why in [(r'GEMINI_API_KEY|GROQ_API_KEY|OPENROUTER_API_KEY|AIza|gsk_|sk-or-', 'clave de proveedor'), (r'\$env\.', 'acceso a variables de entorno'), (r'n8n-nodes-base\.postgres', 'nodo PostgreSQL'), (r'/internal/stages|/next', 'control de etapas por n8n')]:
        if re.search(pat, raw): errs.append(f'{n}: contiene {why} (prohibido en la opción A)')
if len(files) != 4: errs.append(f'se esperaban 4 workflows y hay {len(files)}')
print(f'workflows: {len(files)} | errores: {len(errs)}'); [print(' -', e) for e in errs]; sys.exit(1 if errs else 0)
