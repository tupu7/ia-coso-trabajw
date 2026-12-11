# CHANGELOG
## Integración 2026-12-10 (sobre n8n-council-pasos-4-7)
- Circuit breaker y contador diario de OpenRouter movidos de static data a PostgreSQL (`mc_provider_state`, deltas atómicos).
- Presupuesto de tiempo por llamada al Provider Manager (`MC_STAGE_BUDGET_MS`); timeout por defecto 120 s → 60 s.
- Frontend: `Idempotency-Key` nueva por envío; E2E `t11b`.
- CORS restringido a `MC_ALLOWED_ORIGINS`.
- `import_workflows.sh` resuelve el ID real de la credencial Postgres.
- `.env.example` sin secretos; se elimina `.env.addon.example`.
- Tests: 16 → 20 (DB1, BUD, DAY, DB0). Harness con BD simulada.
- NO incluido: integración con el proyecto de Antigravity (no estaba disponible). Ver docs/INTEGRATION_REPORT.md.
## Original (Claude, pasos 4-7)
- 10 workflows, API asíncrona, frontend, pruebas de lógica y E2E. Ver `originals/`.
