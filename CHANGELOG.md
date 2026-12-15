# Changelog — n8n Multi-Agent Council (Option A)

## [Unreleased] - Plataforma: observabilidad, gestión y workstreams (rama feature/council-v5.3-platform-upgrade)
### Añadido
- **Telemetría real por intento** (`src/usage.js`, `provider_telemetry`): tokens normalizados (Gemini, OpenAI-compatible/Groq/OpenRouter, Ollama); `null` si el proveedor no informa uso (nunca se estima). Latencia, HTTP, reintento, fallback, proveedor/modelo por intento.
- **Detalle de job** `GET /jobs/detail` y vista «Abrir»: resumen, descomposición, agentes, Council, juez final y solución consolidada (verificado / sin verificar / incompleto / herramientas externas / validación humana). `completed` ≠ `APPROVED`.
- **Gestión de proveedores** `/admin/providers` (GET/POST/PUT, prueba explícita con `confirm_external_request`): solo `api_key_env`, anti-SSRF, escritura atómica con respaldo, rutas validadas contra proveedores habilitados.
- **Gestión de agentes y especialistas** `/admin/agents` + registro con contrato de ejecución (`src/specialists.js`, `schemas/specialist.schema.json`). 5 especialistas integrados.
- **Orquestación multidisciplinar** (`src/workstreams.js`): etapas `decomposition` y `workstreams`, dependencias, concurrencia acotada por `max_parallel_evaluators` (ahora también respetada por el Council), persistencia y recuperación, compuerta WS1 (solo restringe; R1–R4 intactas).
- **Diagnóstico** `GET /admin/diagnostics` en 4 secciones sin contactar proveedores externos.
- Migración `db/init/04_observability_workstreams.sql`.
### Cambiado
- `config/models.json`: `agents` incluye especialistas (`kind: specialist`) y `execution.workstream_planning`. `COUNCIL_CONFIG_PATH` permite aislar la configuración.
### Corregido
- `max_parallel_evaluators` se declaraba pero el Council siempre ejecutaba las tres ramas a la vez.

## [v5.3.0] - 2026-12-13
### Corregido
- Cancelación real al perder el lease: Gateway → heartbeat → `AbortController` → `runOrResumeExecution` → `runStage` → etapas → `executeWithResilience` → `callSingleProvider` → `fetch`.
- El backoff entre reintentos es interrumpible; la cancelación no cuenta como fallo del proveedor (cuota y circuit breaker intactos).
- Council: las tres ramas comparten un controlador hijo; si una rama falla o se pierde el lease, las demás se cancelan y se espera a que terminen antes de propagar el error.
- `gateway.close()` aborta las ejecuciones en curso.
- `docs/CURRENT_STATUS.md`, `docs/NEXT_STEPS.md` y `tests/make_report.js` ya no afirman cosas sin evidencia (sistema operativo fijo, V4, «PostgreSQL real: probado»).
### Añadido
- `tests/abort.test.js` (AB1–AB9).
- Se retira `data/test.json` (base de ejecución) del paquete.

## [v5.2.0] - 2026-12-12
### Añadido / Corregido
- Fencing en FilePersistenceStore.appendEvent.
- Validación de Epoch en releaseLease.
- Cancelación Coordinada por Lease Loss (**corrección V5.3**: en V5.2 el heartbeat admitía un `AbortController` pero el Gateway no lo pasaba y la señal no llegaba a las etapas ni a `fetch`).
- Política de Recuperación Persistente (03_job_recovery_policy.sql).
- Compatibilidad PowerShell 5.1 en setup_env.ps1.
- Aislamiento Docker Compose V5.2 (18085, 15679, 5433).
