# Current Status — n8n Multi-Agent Council (Option A, V5.3)

Actualizado: 2026-12-13

Estado de validación (solo lo que tiene evidencia en `docs/TEST_RESULTS.md` y `tests/results/*.json`):

| Área | Estado | Evidencia |
|---|---|---|
| Motor, Gateway, fencing de archivo, políticas del Judge, claves, seguridad, concurrencia (proveedores simulados) | PASS | `npm test` |
| Cancelación al perder el lease (señal propagada hasta `fetch`, backoff, ramas del Council, apagado) | PASS (simulado, store de archivo) | `tests/abort.test.js` AB1–AB8 |
| PostgreSQL real (`postgres.test.js`, `postgres_fencing.test.js`, `abort.test.js` AB9) | PASS en un PostgreSQL 16 temporal sobre Linux (no Docker) | ejecutar con `TEST_DATABASE_URL` |
| Docker Desktop / `docker compose` | NOT TESTED | — |
| n8n real (importación y ejecución de workflows) | NOT TESTED | — |
| Flujo completo Dashboard → n8n → Gateway → PostgreSQL → resultado | NOT TESTED | — |
| Gemini / Groq / OpenRouter reales y nombres de modelo | NOT TESTED | — |
| Ejecución en Windows PowerShell de V5.3 | NOT TESTED | — |

Sin `TEST_DATABASE_URL`, las suites de PostgreSQL se omiten y aparecen como NOT TESTED.
