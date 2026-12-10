#!/usr/bin/env bash
# Requiere: stack levantado (docker compose up -d), workflows importados y activos, API keys reales en .env.
BASE="${BASE:-http://localhost:5678/webhook}"; RES="$(dirname "$0")/../results"; mkdir -p "$RES"
post() { curl -sS -X POST "$BASE/jobs" -H 'Content-Type: application/json' ${2:+-H "Idempotency-Key: $2"} -d "{\"request\":\"$1\"}"; }
status() { curl -sS "$BASE/jobs/status?id=$1"; }
jget() { python3 -c "import sys,json; print(json.load(sys.stdin).get('$1',''))"; }
wait_done() { for _ in $(seq 1 ${2:-90}); do s=$(status "$1" | jget status); [ "$s" = done ] && return 0; [ "$s" = failed ] && return 1; sleep 5; done; return 1; }
report() { printf '{"id":"%s","status":"%s","evidence":%s}\n' "$1" "$2" "$3" > "$RES/e2e-$1.json"; echo "$1 $2"; }
