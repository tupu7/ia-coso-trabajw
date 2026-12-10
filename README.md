# n8n Multi-Agent Council — paquete integrado (pasos 4–7 + correcciones)

> **Estado: NO probado en n8n real.** No incluye la integración con el proyecto de Antigravity. Lee `docs/INTEGRATION_REPORT.md`.

Complemento para `n8n-multiagent-council`. Cópialo sobre la raíz del proyecto (no pisa `src/`, `schemas/` ni `config/`).

## Contenido
| Ruta | Qué es |
|---|---|
| `workflows/*.json` | 9 workflows modulares + API Gateway (IDs fijos), generados por `scripts/gen_workflows.py` |
| `code/*.js` | Fuente única del código de los Code nodes (Provider Manager, agregación del Council, compuerta del juez) |
| `db/init/02_mc_api.sql` | Tablas `mc_jobs`, `mc_evaluations`, `mc_error_log` |
| `prompts_default/` | Prompts de respaldo; si existe `prompts/<nombre>.md` en tu proyecto, el generador lo usa |
| `frontend/index.html` | Interfaz local (abrir en el navegador) |
| `tests/` | Pruebas de lógica ejecutables + scripts E2E + generador del informe |
| `docs/` | `ARCHITECTURE.md`, `VALIDATION_REPORT.md` |

## Puesta en marcha (Windows + Docker Desktop) — SIN VERIFICAR en una instancia real
1. Copia `.env.example` a `.env` y rellena tus claves (nunca subas `.env`). Pasa esas variables al servicio `n8n` en `docker-compose.yml` y liga el puerto como `127.0.0.1:5678:5678`.
2. `docker compose up -d`. Si la BD ya existía, ejecuta `db/init/02_mc_api.sql` y `db/init/03_mc_provider_state.sql` con `psql`.
3. En n8n crea una credencial Postgres llamada exactamente **Postgres (multiagent)** (el ID lo asigna n8n; el script lo resuelve).
4. Desde Git Bash/WSL: `./scripts/import_workflows.sh`, luego `docker compose restart n8n`.
5. Sirve el frontend: `python -m http.server 8080 -d frontend` y abre `http://localhost:8080`.

**Recuperación**: `POST /webhook/recover` fuerza la búsqueda de trabajos interrumpidos; el reanudado automático corre cada 2 min y respeta el lease de 10 min.

## API (base `http://localhost:5678/webhook`)
| Método y ruta | Respuesta |
|---|---|
| `POST /jobs` `{"request":"..."}` (cabecera opcional `Idempotency-Key`) | `202 {execution_id, status_url}`; `200 duplicate:true` si ya existe |
| `GET /jobs/status?id=<uuid>` | estado, etapa, proveedores usados, completitud de la auditoría (404 si no existe) |
| `GET /jobs/result?id=<uuid>` | `200` con veredicto y solución; `202` si aún no termina |
| `GET /jobs` | últimos 50 trabajos |
| `GET /health` | `{status, db, pending_jobs}` |
| `POST /recover` | fuerza la búsqueda de trabajos interrumpidos |

Se usa `?id=` en lugar de `/jobs/{id}` porque n8n antepone el `webhookId` a las rutas con parámetros; si necesitas la forma `/jobs/{id}` exacta, ponla con un proxy inverso.

## Pruebas
```
node tests/logic.test.js      # 16 pruebas de lógica con proveedores simulados
python3 scripts/validate_workflows.py
tests/e2e/t01_normal.sh ...   # requieren stack real y API keys
node tests/make_report.js     # regenera docs/VALIDATION_REPORT.md
```
Consulta `docs/VALIDATION_REPORT.md` para ver qué está probado y qué sigue pendiente.
