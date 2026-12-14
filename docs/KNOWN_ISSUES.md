# Known Issues & Limitations — n8n Multi-Agent Council (Option A, V5.3)

1. **PostgreSQL Real Integration**:
   - The PostgreSQL migration runner and real DB test suite (`postgres.test.js`, `postgres_fencing.test.js`) are fully implemented and secure. When executed against a disposable PostgreSQL instance (via `TEST_DATABASE_URL`), all 10 general tests and 4 fencing tests (`PF1`-`PF4`) validate atomicity, circuit breakers, daily OpenRouter quotas, and strict fencing.
2. **Docker & n8n Real Environment**:
   - Docker Compose configuration is fully isolated with dedicated ports (5679 for n8n, 8081 for Gateway, 5433 for Postgres) and dynamic `.env` generation via `setup_env.ps1`.

3. **Cancelación al perder el lease (V5.3)**:
   - La señal de cancelación llega hasta `fetch`, el backoff y las ramas del Council, y está probada con proveedores simulados (el mock verifica el cierre de la conexión). No se ha probado con proveedores reales.
   - Una escritura en PostgreSQL ya enviada cuando se pierde el lease no se cancela; el fencing (`lease_epoch`) la rechaza si el lease ya cambió de propietario.
   - Si el heartbeat no puede contactar con la base de datos, el lease se declara perdido (y se cancela la ejecución) solo cuando ha pasado `LEASE_SEC` desde la última renovación correcta.
