# INTEGRATION_REPORT
Línea base: `n8n-council-integrado.zip` (motor `src/`, esquema `agent_executions`). El repositorio publicado en GitHub (`main`, 3 commits) mezclaba esa base con un paquete anterior (`code/`, tablas `mc_*`, 10 workflows con Code nodes, `prompts_default/`): **dos motores duplicados**. Esta versión elimina esa duplicación: no hay `code/`, ni `mc_*`, ni `prompts_default/`, ni workflow `09-api-gateway`.
Cambios: ver `CHANGELOG.md`. Estado: `docs/CURRENT_STATUS.md`. Pruebas: `docs/TEST_RESULTS.md`.
