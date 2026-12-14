# HANDOFF
Lee primero `CURRENT_STATUS.md`, `KNOWN_ISSUES.md` y `TEST_RESULTS.md`.
- Arquitectura (opción A): gateway + motor ejecutan el pipeline; n8n solo inicia/consulta/recupera (docs/N8N_WORKFLOWS.md).
- Motor: `src/` (única implementación). Gateway: `frontend/server.js`. PostgreSQL: `db/init/`. Pruebas: `node tests/run_all.js` (simuladas, sin PostgreSQL).
- Windows: `scripts/setup_env.ps1` (crea `.env` con secretos) → `docker compose up -d` (**no probado**) → `scripts/pg_test.ps1` para las pruebas de PostgreSQL.
- Verificar un clon antes de publicar: `scripts/verify_repo.ps1` (solo lectura).
- Reglas: no subir `.env`; no declarar PASS lo no ejecutado; no cambiar la arquitectura A sin aprobación.
