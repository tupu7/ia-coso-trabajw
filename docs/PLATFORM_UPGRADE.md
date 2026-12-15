# Council V5.3 — Platform upgrade (observabilidad, gestión, workstreams, diagnóstico)

Este documento describe lo implementado en la rama `feature/council-v5.3-platform-upgrade` y sus límites reales.

## Qué hay
| Área | Implementación | Verificado con |
|---|---|---|
| Telemetría | `src/usage.js`, `provider_client.js`, tabla `provider_telemetry` (archivo y PostgreSQL) | `tests/telemetry.test.js`, `tests/postgres_platform.test.js` |
| Detalle de job | `src/job_detail.js`, `GET /jobs/detail`, `frontend/render.js` | `telemetry` U7–U8, `diagnostics` D5–D7 |
| Proveedores | `src/config_manager.js`, `/admin/providers` | `tests/providers_admin.test.js` |
| Agentes/especialistas | `src/specialists.js`, `/admin/agents` | `tests/agents_specialists.test.js` |
| Workstreams | `src/workstreams.js`, etapas `decomposition`/`workstreams` | `tests/workstreams.test.js`, `postgres_platform` |
| Diagnóstico | `src/diagnostics.js`, `/admin/diagnostics` | `tests/diagnostics.test.js` |

## Límites conocidos (léase antes de confiar en los resultados)
- **Ninguna herramienta externa está integrada** (EDA/KiCad, CAD, toolchain de firmware, banco de pruebas). Los especialistas producen **especificaciones de texto**. Los workstreams que requerirían un artefacto real (PCB, 3D, firmware) quedan `partial`, con la herramienta faltante y la validación humana explícitas. Nada se marca como verificado automáticamente.
- La descomposición es **determinista por palabras clave** (`deterministic_keyword_v1`), no una planificación con LLM; puede no detectar dominios expresados de forma inusual. Se activa con ≥2 familias de ingeniería (electrónica/PCB, mecánica, firmware/control).
- Si un workstream falla, sus dependientes quedan `blocked_dependency_failed` (incluida la integración); es deliberado.
- Anti-SSRF: validación sintáctica + resolución DNS en el momento de configurar. No protege contra un cambio posterior de DNS (rebinding tras el registro); los proveedores integrados siguen usando sus URLs oficiales.
- La prueba de conexión a un proveedor es una acción explícita que consume 1 solicitud real y su cuota diaria.
- Los editores de instrucciones de agentes centrales son de solo lectura (viven en `prompts/*.md`).
- `scripts/validate_workflows.py` ya fallaba en `main` antes de estos cambios (esperaba 4 workflows y el repositorio contiene 14); no se modificó.
