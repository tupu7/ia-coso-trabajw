# Next Steps — n8n Multi-Agent Council (Option A, V5.3)

Pendiente de demostrar (todo sigue NOT TESTED hasta que exista evidencia):

1. **Windows PowerShell**: `npm ci`, `npm test` y `scripts/pg_test.ps1` con una base `*_test` aislada.
2. **Docker Desktop**: `docker compose up -d` con `.env` generado por `scripts/setup_env.ps1` (puertos 5433, 18085 y 15679; ojo: los volúmenes y la base de V5.2 usan los mismos nombres `*_v52`).
3. **n8n real**: importar los 4 workflows (`scripts/import_workflows.ps1`) y ejecutar un trabajo de extremo a extremo (Dashboard → n8n → Gateway → PostgreSQL → resultado).
4. **Proveedores reales**: claves de Gemini, Groq y OpenRouter, y verificación de que los modelos de `config/models.json` existen.
5. **Cancelación con proveedores reales**: confirmar con una llamada real que abortar el `fetch` libera la conexión.
