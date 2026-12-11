# Informe de validación técnica

Generado: 2026-12-11T05:58:23.086Z · Node v24.22.3

## Qué significa cada columna
- **Simulada**: motor real (`src/`) contra proveedores falsos por HTTP y almacenamiento en archivo.
- **Integración local**: gateway HTTP real y/o **PostgreSQL 16 real** (esquema `01_schema.sql`), proveedores falsos. Sin Docker ni n8n.
- **n8n real**: n8n instalado con npm ejecutando los workflows importados (solo si existe `results/n8n-real.json`).
- **E2E con Docker y APIs reales**: scripts de `tests/e2e/`. Solo cuentan si existe su archivo de resultado.

| Prueba | Descripción | Simulada | Integración local / PostgreSQL real | n8n real | E2E Docker + APIs reales |
|---|---|---|---|---|---|
| T1 | Ejecución normal de los 7 agentes | PASS (T1) | PASS (T1g) | PASS (N1) | PENDIENTE |
| T2 | OpenRouter HTTP 429 | PASS (T2) | — | — | PENDIENTE |
| T3 | OpenRouter HTTP 503 | PASS (T3) | — | — | PENDIENTE |
| T4 | Error de Groq | PASS (T4) | — | — | PENDIENTE |
| T5 | JSON malformado | PASS (T5) | — | — | PENDIENTE |
| T6 | Evaluador que no responde | PASS (T6, T8b) | — | — | PENDIENTE |
| T7 | Evaluadores contradictorios | PASS (T7) | — | — | PENDIENTE |
| T8 | El juez detecta un error crítico | PASS (T8) | — | — | PENDIENTE |
| T9 | Interrupción y recuperación | PASS (T9) | PASS (T9g) | no ejecutada | PENDIENTE |
| T10 | Cierre del navegador | — | PASS (T10) | — | PENDIENTE |
| T11 | Solicitudes duplicadas / repetición deliberada | — | PASS (T11, T11b) | — | PENDIENTE |
| T12 | Reinicio y persistencia | — | PASS (T12) | — | PENDIENTE |

## Todas las pruebas ejecutadas

| Suite | ID | Descripción | Estado |
|---|---|---|---|
| engine-sim | T1 | Ejecución normal de los 7 agentes | PASS |
| engine-sim | T2 | OpenRouter 429 (Retry-After) -> reintentos y fallback a Gemini en el Refiner | PASS |
| engine-sim | T3 | OpenRouter 503 -> fallback; si todos los proveedores del Refiner fallan se conserva al Executor | PASS |
| engine-sim | T4 | Error de Groq en el Executor -> fallback a Gemini | PASS |
| engine-sim | T5 | JSON malformado: no se acepta (reintento/fallback); JSON en Markdown se normaliza | PASS |
| engine-sim | T6 | Un evaluador no responde -> auditoría PARTIAL y nunca APPROVED pleno | PASS |
| engine-sim | CB1 | Hallazgo: el circuit breaker es por proveedor y compartido entre agentes (un evaluador caído puede dejar sin proveedores al juez) | PASS |
| engine-sim | T7 | Evaluadores contradictorios: se registran y el juez no puede aprobar por mayoría | PASS |
| engine-sim | T8 | El juez confirma un error crítico -> REJECTED | PASS |
| engine-sim | T8b | 0 evaluaciones -> INSUFFICIENT_EVIDENCE sin llamar al juez | PASS |
| engine-sim | T9 | Interrupción tras el Executor y recuperación sin repetir etapas completadas | PASS |
| engine-sim | C1 | Council: las 3 ramas se solapan en el tiempo (paralelismo real del motor) | PASS |
| engine-sim | Q1 | Cuota diaria de OpenRouter: 30 reservas concurrentes con límite 5 -> exactamente 5 permitidas | PASS |
| engine-sim | Q2 | Cuota diaria: con límite agotado el proveedor se omite y se usa el fallback | PASS |
| engine-sim | L1 | Lease: un segundo proceso no puede tomar el job hasta que expire | PASS |
| engine-sim | L2 | Recuperación: solo se listan jobs sin lease vigente y con inactividad suficiente | PASS |
| engine-sim | N1 | nextStage deriva la etapa pendiente del estado persistido | PASS |
| gateway-sim | A1 | API: códigos HTTP y validación de entradas | PASS |
| gateway-sim | T1g | POST /jobs -> 202, se procesa en segundo plano y GET /jobs/result entrega el veredicto | PASS |
| gateway-sim | T11 | Solicitudes duplicadas: misma Idempotency-Key o mismo texto sin clave -> mismo trabajo, ejecutado una vez | PASS |
| gateway-sim | T11b | Repetir deliberadamente la misma petición con una Idempotency-Key nueva crea otro trabajo | PASS |
| gateway-sim | T10 | Cierre del navegador: el cliente envía y corta la conexión sin leer la respuesta; el trabajo termina igual | PASS |
| gateway-sim | T12 | Reinicio del servicio: un gateway nuevo sobre el mismo almacenamiento conserva trabajos y resultados | PASS |
| gateway-sim | T9g | Interrupción a mitad + POST /recover?id= reanuda sin repetir etapas ya completadas | PASS |
| gateway-sim | I1 | Protocolo interno que usan los workflows de n8n: next -> stage -> ... -> done, con lease | PASS |
| gateway-sim | I2 | stage-failed deja el job "interrupted" y libera el lease; /internal/interrupted lo lista tras la inactividad | PASS |
| gateway-sim | S1 | Seguridad: CORS solo para orígenes configurados; sin cabeceras abiertas por defecto | PASS |
| gateway-sim | M1 | Modo n8n: tras crear el job dispara el webhook mc-run; si n8n no responde el job queda "queued" (lo retoma la recuperación) | PASS |
| postgres-real | PG0 | PostgreSQL disponible | SKIPPED |

**Total:** 28 PASS, 0 FAIL, 1 omitidas.

## Evidencia destacada
- **C1** (engine-sim): Council: las 3 ramas se solapan en el tiempo (paralelismo real del motor). Evidencia: `{"council_wall_ms":507,"sequential_would_be_ms":1500,"starts_ms":[0,1,1]}`
- **T9** (engine-sim): Interrupción tras el Executor y recuperación sin repetir etapas completadas. Evidencia: `{"prompt_engineer_calls":1,"executor_calls":1,"resumed_from":"refiner"}`
- **T12** (gateway-sim): Reinicio del servicio: un gateway nuevo sobre el mismo almacenamiento conserva trabajos y resultados. Evidencia: `{"restored_execution":"89506887-e252-4d4f-be02-1ba6f9c537de","verdict":"APPROVED"}`
- **CB1** (engine-sim): Hallazgo: el circuit breaker es por proveedor y compartido entre agentes (un evaluador caído puede dejar sin proveedores al juez). Evidencia: `{"failed_with":"All providers in chain [google -> groq -> ollama] failed for stage final_judge","recovered_after_cooldown":true}`

## Limitaciones (leer)
- Ninguna API real (Gemini, Groq, OpenRouter) fue llamada: los nombres de modelo (p. ej. `gemini-3.8-flash`) siguen **sin verificar** contra tu cuenta.
- Docker Desktop y `docker-compose.yml` no se ejecutaron en este entorno; el YAML se validó solo sintácticamente.
- Las pruebas E2E T1, T9–T12 con Docker y APIs reales están **pendientes** hasta que ejecutes `tests/e2e/*.sh`.
