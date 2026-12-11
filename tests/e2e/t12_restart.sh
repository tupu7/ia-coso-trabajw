#!/usr/bin/env bash
. "$(dirname "$0")/common.sh"
id=$(post "Resume qué es una PCB en 3 frases. T12 $(date +%s)" | jget execution_id); wait_done "$id" || true
before=$(curl -sS "$BASE/jobs/result?id=$id" | jget final_verdict)
docker compose down && docker compose up -d; sleep 45
after=$(curl -sS "$BASE/jobs/result?id=$id" | jget final_verdict)
if [ -n "$before" ] && [ "$before" = "$after" ]; then report T12 PASS "{\"execution_id\":\"$id\",\"verdict\":\"$after\"}"; else report T12 FAIL "{\"before\":\"$before\",\"after\":\"$after\"}"; fi
