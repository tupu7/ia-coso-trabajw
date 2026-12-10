#!/usr/bin/env bash
# Importa los 10 workflows en el contenedor n8n. No toca el .env ni exporta secretos.
# Resuelve el ID REAL de la credencial Postgres (n8n asigna los IDs; no se pueden fijar desde la UI).
set -euo pipefail; cd "$(dirname "$0")/.."
CRED_NAME="${MC_PG_CRED_NAME:-Postgres (multiagent)}"
# export:credentials sin --decrypted: devuelve id/name/type con los datos cifrados; solo se leen id y name.
CRED_ID="$(docker compose exec -T n8n n8n export:credentials --all 2>/dev/null | python3 -c "
import sys, json
raw = sys.stdin.read(); raw = raw[raw.index('['):]
for c in json.loads(raw):
    if c.get('type') == 'postgres' and c.get('name') == '$CRED_NAME': print(c['id']); break
")"
[ -n "$CRED_ID" ] || { echo "No existe la credencial Postgres '$CRED_NAME' en n8n. Créala en la UI (Credentials > New > Postgres) y repite."; exit 1; }
echo "Credencial Postgres resuelta (id=$CRED_ID)"
MC_PG_CRED_ID="$CRED_ID" python3 scripts/gen_workflows.py && python3 scripts/validate_workflows.py
docker compose exec -T n8n rm -rf /tmp/mc-workflows
docker compose cp workflows n8n:/tmp/mc-workflows
docker compose exec -T n8n n8n import:workflow --separate --input=/tmp/mc-workflows
for id in mcApiGateway001 mcRecovery00001; do docker compose exec -T n8n n8n update:workflow --id="$id" --active=true || true; done
echo "Listo. Reinicia n8n para registrar los webhooks: docker compose restart n8n"
