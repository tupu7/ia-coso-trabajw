# Workflows de n8n (opción A) — SIN VERIFICAR en n8n real
n8n **no ejecuta etapas**. Solo: iniciar un trabajo → consultar estado → recuperar el resultado, disparar la recuperación y registrar errores.

| Workflow | Función |
|---|---|
| `01 MC - Submit Job and Wait` | `POST /webhook/mc-submit` (header `X-MC-Key`): crea el trabajo en el gateway (`/internal/jobs`), espera y consulta `/status` hasta `completed`/`failed` y devuelve `/result` |
| `02 MC - Execution Recovery` | Cada 2 min llama a `/internal/recover`; el motor decide qué recuperar |
| `03 MC - Error Handler` | Registra errores de n8n en el gateway (sin secretos) |
| `04 MC - Provider Health` | `GET /webhook/mc-providers` |

Reglas verificadas por `scripts/validate_workflows.py` (estructurales): sin claves de proveedores, sin `$env`, sin nodo PostgreSQL, sin control de etapas.
Autenticación: n8n usa **INTERNAL_API_TOKEN** (credencial Header Auth "MC Gateway Internal Token"); el dashboard usa su backend con **GATEWAY_API_TOKEN** (pendiente de implementar). Los webhooks de n8n exigen su propio secreto (`MC Webhook Auth`).
**No verificado**: versiones de nodos (Webhook 2, HTTP Request 4.2, Wait 1.1, IF 2.2, Respond 1.1, Schedule 1.2, Error Trigger 1) ni su comportamiento al importar y ejecutar. El nodo Wait en bucle consume una ejecución larga por trabajo (máx. ~20 min de consulta: 240 iteraciones × 5 s).
