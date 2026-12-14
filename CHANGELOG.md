# Changelog — n8n Multi-Agent Council (Option A)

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
