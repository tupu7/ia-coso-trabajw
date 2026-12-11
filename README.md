# n8n Multi-Agent Council (integrado)

Sistema multiagente local: **Prompt Engineer → Executor → Refiner → Council (3 auditores independientes) → Juez**, con n8n como orquestador, motor de resiliencia en Node (`src/`), PostgreSQL y API/frontend asíncronos. Coste de inferencia $0 con los niveles gratuitos de Gemini, Groq y OpenRouter (sin garantía de disponibilidad); Ollama opcional.

> Estado de la validación: ver `docs/VALIDATION_REPORT.md`. Las pruebas con **Docker + APIs reales** (T1, T9–T12 E2E) están pendientes hasta que las ejecutes tú.

## Requisitos (Windows)
Docker Desktop (WSL2), Git. Opcional: Node 20+ y Python 3 para las pruebas y para regenerar los workflows.

## Instalación
1. `copy .env.example .env` y edita `.env`: pon tus claves (`GEMINI_API_KEY`, `GROQ_API_KEY`, `OPENROUTER_API_KEY`) y cambia las contraseñas/`N8N_ENCRYPTION_KEY` (por ejemplo con `openssl rand -hex 32`). **Nunca subas `.env` a Git** (ya está en `.gitignore`).
2. `docker compose up -d --build` (el primer arranque del gateway ejecuta `npm install`; espera ~1–2 min). Comprueba `http://127.0.0.1:8080/health`.
3. Importa los workflows: PowerShell `./scripts/import_workflows.ps1` (o Git Bash `./scripts/import_workflows.sh`). Si no se pudieran activar solos, abre `http://127.0.0.1:5678` y activa **MC - Main Orchestrator**, **MC - Provider Fallback Manager (health)** y **MC - Execution Recovery**; en cada workflow, *Settings → Error workflow* = **MC - Error Handler** (ya viene configurado en el JSON).
4. Abre `http://127.0.0.1:8080`.

Volumen de PostgreSQL ya existente: el gateway aplica solo la migración `02_lease_and_recovery.sql` al arrancar; no hace falta recrearlo.

## API (puerto 8080)
| Ruta | Respuesta |
|---|---|
| `POST /jobs` `{"request":"…"}` + cabecera opcional `Idempotency-Key` | `202` con `execution_id`; `200 duplicate:true` si la clave (o el texto, sin clave) ya existe; `400` entrada inválida; `413` cuerpo grande |
| `GET /jobs/status?id=` | estado, etapa, proveedores usados, completitud de auditoría; `400` id inválido, `404` no existe |
| `GET /jobs/result?id=` | `200` veredicto y solución; `202` si aún no termina |
| `GET /jobs?limit=` | historial |
| `GET /health` | `{status, mode, db, n8n}` (503 si la BD falla) |
| `POST /recover[?id=]` | reanuda trabajos interrumpidos (con `id` también reabre uno `failed`) |

La API interna (`:8081`) **no se publica** al host: solo es alcanzable por n8n dentro de la red Docker.

## Recuperación
- Automática: el workflow *Execution Recovery* corre cada 2 min y retoma trabajos `queued/processing/interrupted` sin lease vigente y con `RECOVERY_STALE_SEC` de inactividad.
- Manual: `curl -X POST "http://127.0.0.1:8080/recover?id=<uuid>"`. Un trabajo `failed` (todos los proveedores fallaron) se retoma así, tras el enfriamiento del circuit breaker; no repite etapas ya completadas.
- Tras reiniciar Docker: nada que hacer; el estado está en PostgreSQL.

## Pruebas
```
npm install                       # solo la primera vez (instala pg)
node tests/run_all.js             # motor, gateway y (si hay PostgreSQL local) pruebas contra PostgreSQL real
tests/e2e/t01_normal.sh  …        # E2E reales con Docker y tus claves (Git Bash/WSL)
```
`TEST_DATABASE_URL` apunta las pruebas de PostgreSQL a otra base (por defecto `postgres://n8n:pw@127.0.0.1:5432/n8n`); se **truncan** las tablas del esquema: usa una base de pruebas.

## Estructura
`src/` motor · `frontend/` gateway y UI · `workflows/` 9 workflows n8n (generados por `scripts/gen_workflows.py`) · `db/init/` SQL · `schemas/` `prompts/` `config/` · `tests/` · `docs/`.
