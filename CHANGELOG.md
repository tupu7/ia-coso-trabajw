# CHANGELOG
## 2026-12-10 — integración sobre el proyecto Antigravity
- Cuota diaria y circuit breaker atómicos (store de archivo y PostgreSQL); `provider_client.js` reserva antes de llamar.
- Tests `tests/atomic.test.js` (baseline original 2/5 → 5/5).
- Paquete anterior de Claude movido a `legacy/claude-pasos-4-7/`.
- `.gitignore` en UTF-8 sin BOM.
- Auditoría en `docs/COMPATIBILIDAD_AUDIT.md` → ver `docs/COMPATIBILITY_AUDIT.md`.
- Gateway `frontend/server.js`: API (`/jobs`, `/jobs/status`, `/jobs/result`, `/health`, `/recover`), idempotencia, validación, lease + heartbeat, recuperación periódica; tests G1–G8 (9/9, simulados).
- `store.js`: `acquireLease`, `releaseLease`, `findRecoverable`, `reopenFailed` (archivo y PostgreSQL); `db/init/02_lease.sql`.
- `docker-compose.yml`: n8n sin API keys; gateway instala `pg`.
- `.gitignore`: `.env`, `.env.*`, `!.env.example`, `*.zip`.
- `docs/INTEGRATION_REVIEW_V2.md`.
