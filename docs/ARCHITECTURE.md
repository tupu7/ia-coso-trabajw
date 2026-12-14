# Arquitectura integrada

```mermaid
flowchart TD
  UI[Frontend local :8080] -->|POST /jobs + Idempotency-Key| GW[Gateway Node<br/>API pública :8080]
  GW -->|INSERT idempotente| DB[(PostgreSQL<br/>agent_executions, evaluator_runs,<br/>provider_health, execution_events)]
  GW -->|POST /webhook/mc-run| N8N[n8n: 00 Main Orchestrator]
  N8N -->|next stage + lease| GI[Gateway API interna :8081<br/>solo red Docker]
  N8N --> S1[01 Prompt Engineer] & S2[02 Executor] & S3[03 Refiner] & S4[04 Council] & S5[05 Final Judge]
  S1 & S2 & S3 & S4 & S5 -->|POST /internal/stages/x| GI
  GI --> ENG[src/orchestrator.js + provider_client.js]
  ENG --> DB
  ENG --> G[Gemini] & Q[Groq] & O[OpenRouter] & L[Ollama opcional]
  REC[08 Recovery cada 2 min] -->|GET /internal/interrupted| GI
  REC -->|POST mc-run| N8N
  ERR[07 Error Handler] --> GI
  PV[06 Provider health] --> GI
```

## Reparto de responsabilidades
| Capa | Responsabilidad |
|---|---|
| **n8n** (9 workflows) | Orquestación visible: bucle de etapas, reintento de etapas interrumpidas, recuperación periódica, registro de errores. **No** tiene API keys, ni credenciales, ni acceso a variables de entorno. |
| **Gateway** (`frontend/server.js`) | API pública y UI; API interna que ejecuta cada etapa con el motor de `src/`; leases y heartbeat. |
| **Motor** (`src/`) | Prompts, aislamiento de datos no confiables (`<untrusted_data>`), proveedores, reintentos con backoff y `Retry-After`, circuit breaker y cuota diaria **atómicos en PostgreSQL**, validación JSON por esquema, política del Council, compuertas del juez. |
| **PostgreSQL** | Estado, checkpoint tras cada etapa, evaluaciones, salud de proveedores, eventos de auditoría. |

## Decisiones (y por qué)
1. **Un solo motor.** La versión previa duplicaba la lógica en Code nodes de n8n con tablas `mc_*`. Se eliminó: la fuente única es `src/`.
2. **Sin credenciales en n8n.** n8n nunca toca PostgreSQL ni los proveedores → desaparece el problema del ID `mcPostgres` y el riesgo de `N8N_BLOCK_ENV_ACCESS_IN_NODE=false`.
3. **Council paralelo en el motor** (`Promise.all` de 3 evaluadores independientes). n8n ejecuta ramas una tras otra; hacerlo ahí no daría concurrencia. Medido: ver `C1`/`PG8` en `VALIDATION_REPORT.md`.
4. **Etapas reanudables.** `nextStage(state)` deriva la etapa pendiente de lo persistido; reanudar nunca repite etapas completadas (`T9`, `PG7`).
5. **Lease + heartbeat.** Un solo proceso por job; si muere, el lease vence y la recuperación lo retoma.
6. **Idempotencia.** `Idempotency-Key` explícita, o SHA-256 del texto si no hay cabecera. El frontend envía una clave nueva por envío intencional y solo la reutiliza para reintentar tras un fallo de red.
7. **API de n8n eliminada** (antiguo workflow `09-api-gateway`): el gateway ya la provee con las mismas rutas.

## Estados
`queued → processing → completed`; `interrupted` (reanudable automáticamente); `failed` (todos los proveedores de una etapa fallaron: requiere `POST /recover?id=` tras el enfriamiento del circuit breaker).

## Limitación conocida del circuit breaker
Es por proveedor y compartido entre agentes. Si un evaluador falla de forma repetida contra Gemini y Groq, ambos circuitos pueden abrirse y dejar al juez sin proveedores (prueba `CB1`). La ejecución queda `failed` y se retoma con `POST /recover?id=` tras `CIRCUIT_BREAKER_COOLDOWN_SEC`, sin repetir etapas previas. Añadir Ollama como respaldo local lo mitiga.

## Actualización (fencing y seguridad)
- **Fencing**: cada adquisición de lease incrementa `lease_epoch`; toda escritura de la ejecución exige `owner + token + lease vigente` (`updateExecution`, `saveEvaluatorRun`). En PostgreSQL la escritura de `evaluator_runs` usa `FOR SHARE` en la misma transacción. Al perder el lease el motor lanza `LeaseLostError` y no marca la ejecución como `failed`.
- **Seguridad**: dos tokens distintos (`GATEWAY_API_TOKEN`, `INTERNAL_API_TOKEN`), validación independiente de Host, Origin y token. Sin tokens válidos el gateway no arranca.
- **Opción A (implementada en el gateway y en los 4 workflows; workflows sin verificar en n8n real)**: n8n inicia trabajos y consulta resultados vía `/internal/jobs*`; el motor controla las etapas. Eliminados los endpoints de etapas.
