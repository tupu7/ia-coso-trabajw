#!/usr/bin/env bash
. "$(dirname "$0")/common.sh"
k="t11-$(date +%s)"; a=$(post "Lista 3 ventajas de PostgreSQL" "$k"); b=$(post "Lista 3 ventajas de PostgreSQL" "$k"); c=$(post "Lista 3 ventajas de PostgreSQL" "$k-nueva")
ia=$(echo "$a" | jget execution_id); ib=$(echo "$b" | jget execution_id); ic=$(echo "$c" | jget execution_id); dup=$(echo "$b" | jget duplicate)
if [ -n "$ia" ] && [ "$ia" = "$ib" ] && [ "$dup" = True ] && [ "$ic" != "$ia" ]; then report T11 PASS "{\"first\":\"$ia\",\"second\":\"$ib\",\"new_key\":\"$ic\"}"; else report T11 FAIL "{\"first\":\"$ia\",\"second\":\"$ib\",\"new_key\":\"$ic\"}"; fi
