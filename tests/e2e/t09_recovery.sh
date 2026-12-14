#!/usr/bin/env bash
# Mata n8n a mitad de la ejecución; la recuperación (cada 2 min) debe terminarla sin repetir etapas.
. "$(dirname "$0")/common.sh"
id=$(post "Diseña un esquema SQL para una biblioteca con 5 tablas. T9 $(date +%s)" | jget execution_id); sleep 20
docker compose kill gateway && docker compose up -d gateway; sleep 40
if wait_done "$id" 120; then report T9 PASS "$(status "$id")"; else report T9 FAIL "$(status "$id")"; fi
