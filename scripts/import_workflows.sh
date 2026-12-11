#!/usr/bin/env bash
# Importa los 9 workflows en el contenedor n8n (carpeta ./workflows montada en /workflows). IDs fijos; sin credenciales.
set -euo pipefail; cd "$(dirname "$0")/.."
python3 scripts/gen_workflows.py && python3 scripts/validate_workflows.py
docker compose exec -T n8n n8n import:workflow --separate --input=/workflows
for id in mcMainOrch0001 mcProviderHlth01 mcRecovery00001; do
  docker compose exec -T n8n n8n update:workflow --id="$id" --active=true 2>/dev/null \
   || docker compose exec -T n8n n8n publish:workflow --id="$id" || echo "AVISO: activa $id manualmente en la UI de n8n"
done
docker compose restart n8n
echo "Importados. Verifica: curl http://127.0.0.1:5678/webhook/mc-providers (tras ~20 s)"
