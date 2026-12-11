# Informe de integración

## 0. Alcance
Se integró el trabajo de Claude (pasos 4–7, ZIP `n8n-council-pasos-4-7`) con el proyecto de Antigravity (`scratch.zip`: `src/`, `schemas/`, `config/`, `prompts/`, `db/init/01_schema.sql`, `docker-compose.yml`). Se comparó el contenido real de ambos. El repositorio de GitHub revisado **no** contenía el proyecto de Antigravity, solo la versión previa del paquete de Claude.

## 1. Hallazgos de compatibilidad
| Tema | Paquete Claude (previo) | Proyecto Antigravity | Resolución |
|---|---|---|---|
| Tablas | `mc_jobs`, `mc_evaluations`, `mc_error_log` | `agent_executions`, `evaluator_runs`, `provider_health`, `execution_events` | Se **adopta el esquema de Antigravity**; las tablas `mc_*` se eliminan |
| Motor de proveedores | Code node de n8n (`provider_manager.js`) | `src/provider_client.js` (+ circuit breaker y cuota en PostgreSQL) | Se **conserva `src/`**; el Code node se elimina |
| Prompts | `prompts_default/` (condensados) | `prompts/0X_*.md` (más completos, con aislamiento `<untrusted_data>`) | Se usan los de Antigravity |
| Variables de entorno | `GOOGLE_API_KEY`, `GEMINI_MODEL` | `GEMINI_API_KEY`, `GOOGLE_MODEL` | Se usan las de Antigravity |
| Gateway | no existía | `docker-compose.yml` define el servicio `gateway` que ejecuta `frontend/server.js`, **archivo inexistente** | Se **creó** `frontend/server.js` |
| Dependencias del gateway | — | imagen `node:22-alpine`, `/app` solo lectura, sin `package.json` (el store PostgreSQL requiere `pg`) | `package.json` + `npm install` en `/srv/app` al arrancar |
| Cuotas | Static data de n8n | Lectura→suma→escritura (pierde incrementos con evaluadores concurrentes) | Reemplazado por **operaciones atómicas** (`reserveProviderCall`, `recordProviderFailure`) |
| Credencial `mcPostgres` | dependía de ella | — | **Eliminada la causa**: n8n ya no usa PostgreSQL |
| `$env` / `N8N_BLOCK_ENV_ACCESS_IN_NODE=false` | necesario | las API keys se pasaban también a n8n | Claves solo en `gateway`; n8n con bloqueo `true` |

## 2. Archivos
**Conservados sin cambios:** `schemas/*`, `prompts/*`, `config/models.json`, `src/config_loader.js`, `src/json_validator.js`, `src/prompt_builder.js`, `db/init/01_schema.sql`.
**Modificados:** `src/store.js` (operaciones atómicas, leases, `ensureSchema`, `resetFailed`, `findInterruptedExecutions` con inactividad), `src/provider_client.js` (usa las operaciones atómicas; se corrigió `var lastRetryAfterMs`), `src/orchestrator.js` (dividido en etapas `runStage`; mismo contrato en `runOrResumeExecution`; compuertas 5 y 6 del juez), `docker-compose.yml`, `.env.example`.
**Añadidos:** `frontend/server.js`, `frontend/index.html`, `package.json`, `db/init/02_lease_and_recovery.sql`, `workflows/*.json` (9), `scripts/*`, `tests/*`, `docs/*`.
**Eliminados respecto al paquete previo:** `code/*`, `prompts_default/`, `db/init/02_mc_api.sql`, `03_mc_provider_state.sql`, workflow `09-api-gateway`.

## 3. Cambios de comportamiento en el motor (para revisión)
1. Cuota diaria: antes se comprobaba y se sumaba después de la llamada; ahora se **reserva antes** (check + incremento atómico). Las llamadas fallidas siguen contando.
2. Circuit breaker: la apertura se decide dentro de la misma sentencia SQL que incrementa el contador.
3. Council: se considera terminado cuando `evaluator_results` tiene filas; `current_stage` pasa a `final_judge` en la misma actualización.
4. Juez, compuerta añadida: un error crítico de un evaluador que el juez ni confirma ni disputa limita el veredicto a `APPROVED_WITH_RESERVATIONS`. También se registra `evaluator_contradiction`.
5. Heartbeat del lease cada 60 s mientras corre una etapa.

## 4. Problemas conocidos / decisiones pendientes
Ver `docs/ARCHITECTURE.md` (circuito compartido, estado `failed`) y `docs/VALIDATION_REPORT.md` (límites de la evidencia). Además:
- Los webhooks de n8n y la API interna no tienen autenticación; la interna no se publica fuera de la red Docker y n8n/gateway escuchan en `127.0.0.1` hacia el host.
- `docker.n8n.io/n8nio/n8n:latest` no está fijado a una versión; conviene fijarlo tras la primera importación exitosa.
- Nombres de modelo sin verificar contra tu cuenta.
