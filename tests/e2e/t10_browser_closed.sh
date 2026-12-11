#!/usr/bin/env bash
# El cliente envía y se desconecta; no hay polling durante 3 minutos. El trabajo debe estar completado después.
. "$(dirname "$0")/common.sh"
id=$(post "Explica el teorema de Bayes con un ejemplo. T10 $(date +%s)" | jget execution_id); sleep 180
if [ "$(status "$id" | jget status)" = completed ]; then report T10 PASS "{\"execution_id\":\"$id\"}"; else report T10 FAIL "$(status "$id")"; fi
