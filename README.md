# n8n Multi-Agent Council

Sistema multiagente: **Prompt Engineer → Executor → Refiner → Council (3 evaluadores en paralelo) → Judge**. El motor Node (`src/`) y el gateway (`frontend/server.js`) ejecutan el pipeline completo con PostgreSQL, leases con *fencing token*, cuota/circuit breaker atómicos y recuperación. **n8n solo inicia trabajos, consulta estado/resultado y dispara la recuperación** (`docs/N8N_WORKFLOWS.md`).

> **Estado: NO validado en Docker, PostgreSQL real, n8n real ni con proveedores reales.** Resultados de pruebas obtenidos en un entorno Linux con proveedores simulados y un PostgreSQL temporal; ver `docs/CURRENT_STATUS.md`. Lee `docs/CURRENT_STATUS.md`, `docs/KNOWN_ISSUES.md` y `docs/TEST_RESULTS.md` antes de ejecutar.

## Windows + Docker Desktop (sin probar)
```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\setup_env.ps1   # crea .env con secretos aleatorios (no lo subas a Git)
# edita .env y añade GEMINI_API_KEY / GROQ_API_KEY / OPENROUTER_API_KEY
docker compose up -d                                              # falla si faltan secretos (por diseño)
powershell -ExecutionPolicy Bypass -File .\scripts\pg_test.ps1     # pruebas contra PostgreSQL real (contenedor desechable)
```
Importar workflows: crea en n8n las credenciales Header Auth descritas en `scripts\import_workflows.ps1` y ejecútalo. Parar: `docker compose down` (sin `-v` conserva los datos).

## Pruebas locales (simuladas, sin Docker)
```
npm install
node tests/run_all.js        # genera docs/TEST_RESULTS.md (PASS / FAIL / NOT TESTED / BLOCKED)
```
## API
Pública (`:8080`, token `GATEWAY_API_TOKEN`): `POST /jobs` (+`Idempotency-Key`), `GET /jobs/status?id=`, `GET /jobs/result?id=`, `GET /jobs`, `POST /recover[?id=]`, `GET /health` (mínimo, sin token).
Interna (`:8081`, solo red Docker, token `INTERNAL_API_TOKEN`): `/internal/jobs*`, `/internal/recover`, `/internal/providers/health`, `/internal/error-log`.
Seguridad: tokens distintos, validación de Host (DNS rebinding) y de Origin, sin tokens válidos el gateway no arranca. **Pendiente**: backend del dashboard con sesiones (el navegador nunca debe recibir `GATEWAY_API_TOKEN`).
