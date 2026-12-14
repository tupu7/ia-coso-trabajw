#!/usr/bin/env bash
# Pruebas E2E REALES: requieren `docker compose up -d`, workflows importados/activos y API keys reales en .env.
BASE="${BASE:-http://127.0.0.1:8080}"; : "${GATEWAY_API_TOKEN:?Exporta GATEWAY_API_TOKEN (valor de tu .env) antes de ejecutar las E2E}"; RES="$(dirname "$0")/../results"; mkdir -p "$RES"
post() { curl -sS -H "Authorization: Bearer $GATEWAY_API_TOKEN" -X POST "$BASE/jobs" -H 'Content-Type: application/json' -H "Idempotency-Key: ${2:-$(cat /proc/sys/kernel/random/uuid)}" -d "{\"request\":\"$1\"}"; }
status() { curl -sS -H "Authorization: Bearer $GATEWAY_API_TOKEN" "$BASE/jobs/status?id=$1"; }
jget() { python3 -c "import sys,json; print(json.load(sys.stdin).get('$1',''))"; }
wait_done() { for _ in $(seq 1 ${2:-120}); do s=$(status "$1" | jget status); [ "$s" = completed ] && return 0; [ "$s" = failed ] && return 1; sleep 5; done; return 1; }
report() { printf '{"id":"%s","status":"%s","evidence":%s}\n' "$1" "$2" "$3" > "$RES/e2e-$1.json"; echo "$1 $2"; }
