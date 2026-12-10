#!/usr/bin/env bash
# Interrumpe n8n a mitad de la ejecución y comprueba que el módulo de recuperación la termina.
. "$(dirname "$0")/common.sh"
id=$(post "Diseña un esquema SQL para una biblioteca con 5 tablas. T9 $(date +%s)" | jget execution_id); sleep 15
docker compose kill n8n && docker compose up -d n8n; sleep 30
if wait_done "$id" 200; then s=$(status "$id"); report T9 PASS "$s"; else report T9 FAIL "$(status "$id")"; fi
