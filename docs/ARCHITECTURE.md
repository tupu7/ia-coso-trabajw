# Arquitectura

```mermaid
flowchart TD
  C[Frontend local / cliente] -->|POST /webhook/jobs| API[09 API Gateway]
  API -->|INSERT idempotente + 202| DB[(PostgreSQL mc_jobs)]
  API -->|async| MO[00 Main Orchestrator]
  MO -->|lease + estado| DB
  MO --> PE[01 Prompt Engineer] --> MO
  MO --> EX[02 Executor] --> MO
  MO --> RF[03 Refiner] --> MO
  MO --> CO[04 Council: TECHNICAL / ADVERSARIAL / COMPLETENESS] --> MO
  MO --> JU[05 Final Judge + compuerta determinista] --> DB
  PE & EX & RF & CO & JU --> PM[06 Provider Fallback Manager]
  PM --> G[Gemini] & Q[Groq] & O[OpenRouter] & L[Ollama opcional]
  RC[08 Recovery cada 2 min] -->|reanuda con lease| MO
  EH[07 Error Handler] --> DB
```

- **Bucle de etapas**: el orquestador consulta `state.stages_done`, ejecuta la siguiente etapa pendiente y vuelve a cargar el estado. Reanudar = volver a lanzarlo; las etapas ya guardadas no se repiten.
- **Lease** (`lease_owner/lease_until`): impide que dos ejecuciones procesen el mismo trabajo.
- **Idempotencia**: `idempotency_key` = cabecera `Idempotency-Key` o `md5(request)`. Una petición idéntica devuelve el mismo `execution_id` (HTTP 200, `duplicate:true`). El frontend envía una `Idempotency-Key` nueva en cada envío, así que repetir a propósito crea un trabajo nuevo; un reintento de red con la misma clave reutiliza el trabajo.
- **Refiner degradable**: si falla, se conserva la solución del Executor (`refine_skipped:true`).
- **Provider Manager con estado durable**: lee `mc_provider_state` (Postgres), ejecuta reintentos/backoff/fallback en un Code node y aplica deltas atómicos en un nodo Postgres posterior. Si la BD de estado no responde, opera sin breaker (fail-open). Tope de tiempo por llamada: `MC_STAGE_BUDGET_MS`.
- **Council (ejecución secuencial no descartada)**: tres ramas hacia un Merge de 3 entradas; sin evidencia de paralelismo real (ver INTEGRATION_REPORT §2-D).
- **Council tolerante**: cada rama nunca lanza error; la política (3/2/1/0 evaluaciones) la aplica `council_aggregate.js` y el juez no puede subirla (`judge_gate.js`).
- **Datos no confiables**: todo contenido de usuario o de otros agentes va en `<untrusted>` dentro del mensaje de usuario; los system prompts nunca lo contienen.
