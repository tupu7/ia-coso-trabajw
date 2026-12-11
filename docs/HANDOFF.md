# Traspaso (para continuar en otra sesión o con Antigravity)

## Qué está hecho y verificado
Sobre el proyecto real de Antigravity (`scratch.zip`), sin duplicar su motor:
- `src/store.js`: operaciones **atómicas** de cuota/circuit breaker (`reserveProviderCall`, `recordProviderFailure/Success`), leases (`acquireLease/releaseLease`), `resetFailed`, recuperación con inactividad, `ensureSchema` (migración `db/init/02_lease_and_recovery.sql`).
- `src/provider_client.js`: usa esas operaciones (antes leer→sumar→escribir, con pérdida de incrementos en el Council paralelo).
- `src/orchestrator.js`: dividido en etapas reanudables (`runStage`, `nextStage`); `runOrResumeExecution` conserva su contrato. Compuertas nuevas del juez (crítico sin resolver ⇒ máx. `APPROVED_WITH_RESERVATIONS`; contradicción registrada).
- `frontend/server.js` (**faltaba en tu proyecto**, el compose lo ejecutaba): API pública :8080 + API interna :8081 (no publicada), idempotencia, CORS restringido, límites de cuerpo, heartbeat de lease. `frontend/index.html` con `Idempotency-Key` nueva por envío intencional.
- `package.json` (dependencia `pg`), `docker-compose.yml` (claves solo en `gateway`, n8n con `N8N_BLOCK_ENV_ACCESS_IN_NODE=true`, instala `pg` al arrancar), `.env.example`, `.gitignore` sin BOM.
- 9 workflows n8n finos (`workflows/`, generados por `scripts/gen_workflows.py`): n8n solo orquesta por HTTP interno; sin credenciales ni `$env`.
- Pruebas: `node tests/run_all.js` → 38 pruebas pasan (motor simulado 17, gateway 11, **PostgreSQL 16 real** 10) + validación estructural de workflows.

## Qué NO está verificado (honestidad)
1. **Importación real en n8n**: no se logró (n8n 2.x no se pudo instalar limpio en este entorno). Los parámetros de nodos (HTTP Request 4.2, Execute Workflow 1.1, Switch 3, If 2, Webhook 2, Schedule 1.2, Code 2) están sin confirmar. `tests/n8n_real.test.js` está escrito pero **nunca se ejecutó**.
2. **Docker Compose**: solo validado como YAML.
3. **APIs reales**: ninguna llamada real; los nombres de modelo de `config/models.json` (p. ej. `gemini-3.8-flash`) siguen sin verificar.
4. E2E T1 y T9–T12 con Docker y APIs reales: pendientes (`tests/e2e/*.sh`).

## Pendiente, en orden
1. Comparar este código con `integration/v3-gateway` (commit `e6a8bfb`, base `fe609963`) de Antigravity: son dos implementaciones posibles del mismo bloque; elegir una y portar lo que falte.
2. `docker compose up -d --build`, comprobar `http://127.0.0.1:8080/health`.
3. `scripts/import_workflows.ps1`; si algún nodo da error de versión, ajustar `scripts/gen_workflows.py` y regenerar (`python scripts/gen_workflows.py`).
4. Ejecutar `tests/n8n_real.test.js` (o su equivalente manual) y luego `tests/e2e/*.sh` con claves reales.
5. Verificar nombres de modelos gratuitos en cada proveedor y fijar la imagen de n8n a una versión concreta.
6. `node tests/run_all.js` para regenerar `docs/VALIDATION_REPORT.md` con los nuevos resultados.

## Decisiones abiertas
- Circuit breaker compartido entre agentes (prueba `CB1`): ¿circuito por (proveedor, agente) o más reintentos del estado `failed`?
- Autenticación de los webhooks de n8n y de la API interna (hoy solo aislamiento de red).
