#!/usr/bin/env bash
# El cliente envía y se desconecta de inmediato (no hace polling); el trabajo debe terminar igualmente.
. "$(dirname "$0")/common.sh"
id=$(post "Explica el teorema de Bayes con un ejemplo. T10 $(date +%s)" | jget execution_id); sleep 120
if [ "$(status "$id" | jget status)" = done ]; then report T10 PASS "{\"execution_id\":\"$id\"}"; else report T10 FAIL "$(status "$id")"; fi
