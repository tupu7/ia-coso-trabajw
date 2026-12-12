# Informe de validación técnica

Generado: 2026-12-11T23:59:22.025Z

**Alcance real de la evidencia.** Las pruebas "lógica simulada" ejecutan el código de los Code nodes (`code/*.js`, el mismo que se incrusta en los workflows) con proveedores simulados en Node v22.23.5. No prueban n8n, PostgreSQL ni APIs reales. Las pruebas E2E requieren Docker, n8n y API keys reales; si no hay archivo de resultado figuran como PENDIENTE.

| Prueba | Descripción | Estado | Evidencia |
|---|---|---|---|
| T1 | Ejecución normal de los 7 agentes | PENDIENTE (requiere stack real) | `tests/e2e/t01_normal.sh` |
| T2 | OpenRouter HTTP 429 | PASS (lógica simulada; E2E pendiente) | T2:PASS |
| T3 | OpenRouter HTTP 503 | PASS (lógica simulada; E2E pendiente) | T3:PASS T3b:PASS |
| T4 | Groq devuelve un error | PASS (lógica simulada; E2E pendiente) | T4:PASS T4b:PASS |
| T5 | JSON malformado | PASS (lógica simulada; E2E pendiente) | T5a:PASS T5b:PASS T5c:PASS |
| T6 | Un evaluador no responde | PASS (lógica simulada; E2E pendiente) | T6:PASS T6b:PASS T6c:PASS |
| T7 | Evaluadores contradictorios | PASS (lógica simulada; E2E pendiente) | T7:PASS |
| T8 | El juez detecta un error crítico | PASS (lógica simulada; E2E pendiente) | T8:PASS |
| T9 | Interrupción y recuperación | PENDIENTE (requiere stack real) | `tests/e2e/t09_recovery.sh` |
| T10 | Cierre del navegador | PENDIENTE (requiere stack real) | `tests/e2e/t10_browser_closed.sh` |
| T11 | Solicitud duplicada | PENDIENTE (requiere stack real) | `tests/e2e/t11_duplicate.sh` |
| T12 | Reinicio de servicios y persistencia | PENDIENTE (requiere stack real) | `tests/e2e/t12_restart.sh` |

## Pruebas adicionales (lógica simulada)

- CB — Circuit breaker abierto evita nuevas llamadas: **PASS**
- OR — Contador diario de OpenRouter bloquea al llegar al límite: **PASS**
- DB1 — Dos ejecuciones concurrentes suman sus fallos (deltas aditivos, sin last-write-wins): **PASS**
- BUD — Presupuesto de tiempo agotado -> corta con budget_exhausted (no agota el lease): **PASS**
- DAY — El contador de OpenRouter se reinicia al cambiar el día (UTC): **PASS**
- DB0 — BD de estado no disponible -> el Provider Manager sigue operando (fail-open documentado): **PASS**
- SEC — Contenido no confiable va en <untrusted>, fuera del system prompt, sin romper la etiqueta: **PASS**

## Limitaciones conocidas

- Los workflows se generan y validan estructuralmente (JSON, conexiones, sintaxis JS) pero **no se han importado en una instancia real de n8n** (sin red/Docker en el entorno de desarrollo).
- El SQL de `mc_provider_state` y el de los workflows **no se ha ejecutado contra PostgreSQL**; `fakeDb` en los tests es un modelo de su semántica, no evidencia del SQL.
- Los parámetros exactos de nodos (Postgres 2.5, Execute Workflow 1.1, Merge 3, Switch 3) deben confirmarse al importar en tu versión de n8n.
- No hay evidencia de que las ramas del Council se ejecuten en paralelo (el modelo de ejecución v1 de n8n recorre las ramas una tras otra; no verificado aquí); ver docs/INTEGRATION_REPORT.md.
- T2–T8 solo tienen evidencia de lógica simulada; la prueba real requiere API keys y forzar fallos en proveedores.
