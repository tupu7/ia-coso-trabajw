# Respuesta a la revisión de `n8n-council-opcion-a-audited.zip`
Cada hallazgo se contrastó con los archivos reales. Estado en **v2**, todo en Linux con proveedores y almacenamiento simulados salvo que se indique.

| # | Hallazgo | Estado en v2 | Evidencia |
|---|---|---|---|
| 1 | `GATEWAY_MODE=${GATEWAY_MODE:-n8n}` por defecto | **Corregido**: el modo se eliminó; el gateway ejecuta SIEMPRE el pipeline (opción A). Se quitó también de `.env.example` (quedaba `GATEWAY_MODE=n8n`) y de `docker-compose.yml`. n8n ya no es dependencia de arranque del gateway | compose sin `depends_on: n8n`; prueba `gateway-sim:I3`, `T1g` |
| 2 | `lease_epoch` solo se incrementaba; `updateExecution()` no validaba | **Corregido**: toda escritura crítica exige propietario + `lease_epoch` + lease vigente (store de archivo) | `fencing-sim:F1–F4` (incluye pérdida real de lease a mitad de ejecución) |
| 3 | PostgreSQL no incrementaba `lease_epoch` ni había migración | **Implementado**: columna en `02_lease_and_recovery.sql` y `ensureSchema`; `acquireLease` incrementa en el mismo `UPDATE` | **SQL NO ejecutado en PostgreSQL real** (`postgres-fencing:PF1–PF3` = NOT TESTED/BLOCKED) |
| 4 | Escrituras PostgreSQL sin validar propietario/epoch | **Implementado**: `updateExecution` añade `AND lease_owner AND lease_epoch AND lease_until > NOW()` al `UPDATE`; `saveEvaluatorRun` usa transacción con `FOR SHARE` | igual que 3 |
| 5 | Sin `GATEWAY_API_TOKEN`, `INTERNAL_API_TOKEN` ni `timingSafeEqual` | **Implementado** en `frontend/server.js`: tokens distintos, comparación en tiempo constante, Host/Origin independientes, fail-fast de secretos. API interna: `INTERNAL_API_TOKEN` | `security:S1–S9` PASS |
| 6 | `reports/acceptance/04_security_audit.md` marca PASS sin respaldo | **Eliminados** `reports/acceptance/*` (informes con PASS no respaldados). La auditoría previa se conserva solo como referencia en `docs/historico_audit_previa/` | — |
| 7 | PostgreSQL SKIPPED, E2E NOT TESTED | **Se mantiene y ahora es explícito**: `docs/TEST_RESULTS.md` usa PASS/FAIL/NOT TESTED/BLOCKED | `docs/TEST_RESULTS.md` |

## Cambios adicionales respecto al ZIP auditado
- Eliminada la duplicación: sin `code/`, tablas `mc_*`, `prompts_default/`, `workflows/00–09` antiguos ni `node_modules` en el paquete.
- 4 workflows de la opción A (n8n solo inicia/consulta/recupera). **No importados en n8n real.**
- Secretos obligatorios (`${VAR:?}`) y `scripts/setup_env.ps1`; `.gitignore` sin BOM.
- API key ausente no consume cuota ni abre circuitos (`provider-keys:K1,K2`); T6 resuelto (`engine-sim:T6b`); política determinista del Judge (`judge-policy:J1–J9`); idempotencia concurrente (`concurrency:C2,C3`).

## Qué sigue SIN demostrarse (exigido en la revisión, no ejecutable en este entorno)
| Exigencia | Estado | Por qué |
|---|---|---|
| Prueba de fencing con dos workers contra PostgreSQL real | **BLOCKED** | sin PostgreSQL/Docker en el entorno de desarrollo; listo en `scripts/pg_test.ps1` |
| Docker Compose en modo standalone sin n8n | **NOT TESTED** | sin Docker; el compose ya no depende de n8n |
| Integración con n8n real | **NOT TESTED** | n8n no instalable (sin red); versiones/parámetros de nodos sin verificar |
| Recuperación tras reiniciar servicios (real) | **NOT TESTED** | solo simulada (`gateway-sim:T12`, `T9g`) |
| `git diff`, rama y commit verificables, capturas de Docker Desktop | **No disponible** | el ZIP no trae `.git` y este entorno no tiene Docker; hazlo en tu máquina |
| Evidencia original | `docs/logs/run_all_linux.log` y `tests/results/*.json` | generados en Linux, no en Windows |
