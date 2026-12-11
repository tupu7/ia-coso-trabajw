# INTEGRATION_REPORT

## 0. Alcance real (leer primero)
Este paquete **integra el trabajo de Claude (pasos 4-7) y lo corrige**. **NO integra el proyecto de Antigravity**: durante la elaboración solo se tuvo acceso al ZIP `n8n-council-pasos-4-7.zip`. No se pudo leer `src/`, `schemas/`, `config/`, `prompts/`, `db/init/01_schema.sql` ni `docker-compose.yml` del proyecto principal, ni `claude_source`. Por tanto **no se han comparado contratos, tablas ni prompts entre ambas implementaciones**, y no se puede afirmar que sean compatibles. Ver §5 (siguiente paso).

## 1. Qué se hizo (verificado)
| # | Hallazgo en el ZIP original | Acción | Evidencia |
|---|---|---|---|
| A | Credencial `mcPostgres` fija: n8n asigna sus propios IDs, no se puede fijar desde la UI | `import_workflows.sh` lee id/name/type con `export:credentials` (sin `--decrypted`), busca la credencial "Postgres (multiagent)" y regenera los workflows con `MC_PG_CRED_ID` | Generador probado; **el script no se ha ejecutado contra un n8n real** |
| B | Circuit breaker y contador OpenRouter en `$getWorkflowStaticData('global')`: last-write-wins entre ejecuciones concurrentes y sin garantía de persistencia | Estado en `mc_provider_state` (`db/init/03_mc_provider_state.sql`); el Code node calcula **deltas** y un nodo Postgres los aplica con `UPDATE ... SET x = x + delta` | Tests DB1, DAY, DB0, CB, OR sobre una BD simulada. **El SQL no se ha ejecutado en PostgreSQL** |
| C | Reintentos de hasta 4 × 120 s × 3 proveedores podían superar el lease de 10 min (otro proceso reanudaría un trabajo aún activo) | Presupuesto `MC_STAGE_BUDGET_MS` (150 s) por llamada y timeout por defecto 60 s; 3 evaluadores secuenciales ≤ 7,5 min < 10 min | Test BUD |
| E | El frontend no enviaba `Idempotency-Key`; una petición idéntica siempre devolvía el trabajo anterior | El frontend genera `crypto.randomUUID()` por cada envío; nuevo E2E `t11b` | **Solo revisión de código**; E2E pendiente |
| G | CORS `*` y cabecera fija `Access-Control-Allow-Origin: *` | `allowedOrigins` = `MC_ALLOWED_ORIGINS` (por defecto `http://localhost:8080`); sin cabecera fija | Solo revisión de código |
| — | `.env.addon.example` | Sustituido por `.env.example` sin secretos | Escaneo de patrones de claves: sin coincidencias |

Rutas de la API **sin cambios** (`POST /jobs`, `GET /jobs/status?id=`, `GET /jobs/result?id=`, `GET /jobs`, `GET /health`, `POST /recover`).

## 2. Problemas encontrados y NO resueltos
- **S1 (seguridad)**: `N8N_BLOCK_ENV_ACCESS_IN_NODE=false` sigue siendo necesario, porque los Code nodes leen las API keys con `$env`; cualquier Code node de la instancia puede leerlas. La migración a nodos HTTP Request con credenciales de n8n requiere reestructurar el bucle de reintentos/fallback; no se hizo ni se verificó si los Code nodes pueden usar `httpRequestWithAuthentication`. Mitigación actual: instancia local de un solo usuario, puerto ligado a `127.0.0.1`.
- **D (Council)**: las tres ramas parten de `Load state` y confluyen en un Merge de 3 entradas. **No hay evidencia de ejecución paralela**: el modelo de ejecución v1 de n8n recorre las ramas una tras otra (no verificado aquí). La arquitectura no se cambió. Alternativa propuesta (no implementada): tres ejecuciones independientes (`waitForSubWorkflow=false`) que escriben en `mc_evaluations`, y el Council espera por sondeo hasta 3 filas o un plazo. Requiere tu autorización por cambiar el diseño.
- **D (rama que falla)**: `onError: continueRegularOutput` + nodos "Wrap" deberían evitar que un fallo bloquee el Merge; la lógica de agregación está probada (T6) pero **el comportamiento real del Merge con una rama fallida no se ha observado**.
- **F (recuperación)**: tras un corte, el lease (10 min) retrasa la reanudación hasta que expira; T9 espera hasta ~17 min. No hay renovación del lease dentro de una etapa.
- **Sin autenticación** en los webhooks (solo CORS). Aceptable únicamente en local.
- **Modelo `gemini-3.8-flash`** y los demás nombres de modelo: no verificados.
- **Versiones de nodos** (Postgres 2.5, Execute Workflow 1.1, Merge 3, Switch 3): no comprobadas contra tu n8n.

## 3. Archivos
- **Modificados**: `code/provider_manager.js`, `scripts/gen_workflues.py` → `scripts/gen_workflows.py`, `scripts/import_workflows.sh`, `frontend/index.html`, `tests/harness.js`, `tests/logic.test.js`, `tests/make_report.js`, `tests/e2e/t09_recovery.sh`, `README.md`, `docs/ARCHITECTURE.md`, `docs/VALIDATION_REPORT.md`, `workflows/06-provider-fallback-manager.json`, `workflows/08-execution-recovery.json`, `workflows/09-api-gateway.json`.
- **Añadidos**: `db/init/03_mc_provider_state.sql`, `tests/e2e/t11b_repeat_new_key.sh`, `.env.example`, `CHANGELOG.md`, `docs/INTEGRATION_REPORT.md`, `originals/n8n-council-pasos-4-7.zip`.
- **Eliminado**: `.env.addon.example` (reemplazado).
- **Conservados sin cambios**: `code/council_aggregate.js`, `code/judge_gate.js`, `prompts_default/*`, `db/init/02_mc_api.sql`, workflows 00-05 y 07 (salvo el ID de credencial que el generador inyecta al importar).

## 4. Resultados de pruebas
Ver `docs/VALIDATION_REPORT.md`. Resumen: 20/20 pruebas de lógica con proveedores y BD simulados (Node), validador estructural 10 workflows / 0 errores. **0 pruebas de integración real, 0 E2E ejecutadas.** T1, T9-T12 pendientes; T2-T8 solo lógica simulada.

## 5. Siguiente paso para una integración real con Antigravity
1. Aportar el proyecto principal (ZIP de `src/`, `schemas/`, `config/`, `prompts/`, `db/init/01_schema.sql`, `docker-compose.yml`, sin `.env`).
2. Comparar `01_schema.sql` con `mc_jobs` / `mc_evaluations` / `mc_provider_state` y decidir si se mapean o se sustituyen.
3. Comparar los system prompts de `prompts/` con `prompts_default/` (el generador usa `prompts/<nombre>.md` si existe).
4. Importar en un n8n real, ejecutar T1 y T9-T12, y recién entonces decidir sobre D (paralelismo) y S1.
