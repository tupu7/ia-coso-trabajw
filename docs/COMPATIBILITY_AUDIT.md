# Auditoría de compatibilidad (Fase 1)
Fuente analizada: `scratch-sin-secretos.zip` (proyecto Antigravity: `src/`, `schemas/`, `config/`, `prompts/`, `db/init/01_schema.sql`, `docker-compose.yml`, `.env.example`; 20 archivos, sin `.env`) y el paquete previo de Claude (`legacy/claude-pasos-4-7`). Todo lo siguiente salió de **leer el código**; lo marcado "medido" se ejecutó.

## 1. Veredicto
Los dos conjuntos **no son compatibles tal cual** y hay duplicación completa del motor. Se adopta como única implementación el motor y el esquema de Antigravity; el paquete de Claude pasa a `legacy/`.

| Tema | Antigravity | Claude (previo) | Decisión |
|---|---|---|---|
| Tablas | `agent_executions`, `evaluator_runs`, `provider_health`, `execution_events` | `mc_jobs`, `mc_evaluations`, `mc_provider_state`, `mc_error_log` | Antigravity |
| Motor de proveedores/reintentos | `src/provider_client.js` | Code node `provider_manager.js` | `src/` |
| Council | `Promise.all` de 3 evaluadores en `orchestrator.js` (concurrencia real de E/S, por lectura de código) | 3 ramas + Merge en n8n (sin evidencia de paralelismo) | `src/` |
| Prompts | `prompts/0X_*.md` con `<untrusted_data>` | `prompts_default/` | Antigravity |
| Variables | `GEMINI_API_KEY`, `GOOGLE_MODEL` | `GOOGLE_API_KEY`, `GEMINI_MODEL` | Antigravity |
| API | prevista (`gateway` en compose) pero **sin código** | workflow 09 en n8n | Gateway Node (pendiente) |

## 2. Defectos encontrados en el proyecto de Antigravity
| # | Defecto | Evidencia | Estado |
|---|---|---|---|
| D1 | **Cuota diaria y circuit breaker no atómicos** (leer → sumar en la app → escribir) | Medido en el código original: límite 5 con 6 ejecuciones concurrentes ⇒ **24 llamadas HTTP**; 20 llamadas ⇒ contador en **1**; 12 fallos ⇒ contador de fallos **3** | **Corregido** (A1–A3) |
| D2 | `docker-compose.yml`: el servicio `gateway` ejecuta `frontend/server.js`, que **no existe** | Revisión de archivos | **Corregido** (`frontend/server.js`, 9 pruebas G1–G8 simuladas) |
| D3 | La imagen `node:22-alpine` del gateway no tiene `pg`; no hay `package.json` | Revisión | **Corregido en compose** (npm install al arrancar; **no ejecutado en Docker**) |
| D4 | n8n recibe `GEMINI_API_KEY`, `GROQ_API_KEY`, `OPENROUTER_API_KEY` | `docker-compose.yml` | **Corregido en compose** (n8n sin API keys y con `N8N_BLOCK_ENV_ACCESS_IN_NODE=true`; **no ejecutado**) |
| D5 | `runOrResumeExecution` **no tiene lease**: `findInterruptedExecutions` devuelve también `processing`, así que una ejecución viva puede lanzarse dos veces | Lectura de `store.js`/`orchestrator.js` | **Corregido** (lease + heartbeat; G3, G3b, G4, G5; store de archivo) |
| D6 | Una ejecución `failed` no se reanuda sola ni hay forma de reabrirla | `orchestrator.js` (catch) | **Corregido** (`POST /recover?id=`; G7, G8) |
| D7 | El circuito es por proveedor y compartido entre agentes: un evaluador caído puede dejar sin proveedores al juez | Lectura | Pendiente de decisión (T6) |
| D8 | `var lastRetryAfterMs` declarado después de usarse dentro del bucle | Lectura | **Corregido** (ahora `let` por proveedor) |
| D9 | Sin idempotencia ni validación de entrada en una API (no existe API) | — | **Corregido** (idempotencia y validación en el gateway; G1, G2) |
| D10 | `docker.n8n.io/n8nio/n8n:latest` sin fijar versión | compose | Pendiente |
| D11 | Nombres de modelo (`gemini-3.8-flash`, etc.) y la nota "verificados contra catálogos" | `models.json`, `.env.example` | **No verificado por mí** |

## 3. Qué se cambió hasta ahora
- `src/store.js`: nuevas operaciones atómicas `reserveProviderCall`, `recordProviderFailure`, `recordProviderSuccess` en el store de archivo y en el de PostgreSQL (una sola sentencia SQL cada una).
- `src/provider_client.js`: reserva la cuota **antes** de cada llamada, y registra fallo/éxito con esas operaciones.
- `tests/atomic.test.js`: 5 pruebas. Contra el código original: **2/5**. Con la corrección: **5/5**.

## 4. Límites de la evidencia
- Las pruebas usan el motor real, un proveedor HTTP simulado y almacenamiento en **archivo**. El SQL de PostgreSQL **no se ha ejecutado** (no había PostgreSQL en el entorno de desarrollo); su semántica sigue la del store de archivo, pero no está probada.
- No se ha probado n8n, Docker ni ninguna API real.
