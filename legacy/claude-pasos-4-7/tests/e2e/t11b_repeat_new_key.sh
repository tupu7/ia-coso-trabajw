#!/usr/bin/env bash
# Repetir deliberadamente la misma petición con una Idempotency-Key NUEVA debe crear otro trabajo.
. "$(dirname "$0")/common.sh"
a=$(post "Lista 3 ventajas de PostgreSQL" "t11b-a-$(date +%s)-$RANDOM"); b=$(post "Lista 3 ventajas de PostgreSQL" "t11b-b-$(date +%s)-$RANDOM")
ia=$(echo "$a" | jget execution_id); ib=$(echo "$b" | jget execution_id); dup=$(echo "$b" | jget duplicate)
if [ -n "$ia" ] && [ -n "$ib" ] && [ "$ia" != "$ib" ] && [ "$dup" != True ]; then report T11b PASS "{\"first\":\"$ia\",\"second\":\"$ib\"}"; else report T11b FAIL "{\"first\":\"$ia\",\"second\":\"$ib\"}"; fi
