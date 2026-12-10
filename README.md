# n8n Multi-Agent Council (integración v2) — NO validado contra PostgreSQL, Docker ni n8n

Estado y límites: `docs/INTEGRATION_REVIEW_V2.md`. Auditoría: `docs/COMPATIBILITY_AUDIT.md`.

## Pruebas locales (sin Docker; simuladas)
```
node tests/run_all.js
```
## Ejecutar sin Docker (modo archivo, un solo proceso)
```
npm install
node frontend/server.js        # http://127.0.0.1:8080 (necesita claves en variables de entorno para llamar a proveedores)
```
## Docker (sin probar)
`copy .env.example .env` (rellena claves y contraseñas) → `docker compose up -d` → `http://127.0.0.1:8080/health`.

API: `POST /jobs` (+`Idempotency-Key`), `GET /jobs/status?id=`, `GET /jobs/result?id=`, `GET /jobs`, `GET /health`, `POST /recover[?id=]`.
Los workflows de n8n para esta arquitectura **aún no existen**; `legacy/` contiene los anteriores (incompatibles).
