#!/usr/bin/env bash
. "$(dirname "$0")/common.sh"
id=$(post "Escribe una función Python que invierta una cadena, con pruebas." | jget execution_id)
if wait_done "$id"; then v=$(curl -sS "$BASE/jobs/result?id=$id" | jget final_verdict); report T1 PASS "{\"execution_id\":\"$id\",\"verdict\":\"$v\"}"; else report T1 FAIL "{\"execution_id\":\"$id\"}"; fi
