# Revisión de integración v2

## 1. Inventario respecto al proyecto original (`scratch-sin-secretos.zip`)
| Estado | Archivos |
|---|---|
| **Conservados sin cambios** | `schemas/*`, `prompts/*`, `config/models.json`, `db/init/01_schema.sql`, `.env.example`, `src/config_loader.js`, `src/json_validator.js`, `src/prompt_builder.js`, `src/orchestrator.js` |
| **Modificados** | `src/store.js` (solo se **añaden** métodos), `src/provider_client.js` (cuota/circuito atómicos), `docker-compose.yml` (gateway, sin API keys en n8n) |
| **Añadidos** | `frontend/server.js`, `frontend/index.html`, `package.json`, `db/init/02_lease.sql`, `tests/*`, `docs/*`, `CHANGELOG.md`, `.gitignore`, `legacy/` |
| **Movidos a `legacy/`** | El paquete anterior de Claude (`claude-pasos-4-7`), **sin borrar nada**. No usar junto con `src/`. |
| **Eliminados** | Ninguno del proyecto original |

## 2. Compatibilidad
| Elemento | Resultado |
|---|---|
| Métodos públicos de `store.js` (12 originales) | **Todos presentes** (comparación de nombres). Se añadieron 7. Firmas de los existentes sin cambios |
| `orchestrator.js` | Sin cambios; sigue siendo la única lógica de etapas. **El gateway lo invoca tal cual** |
| Esquema SQL | `01_schema.sql` intacto; `02_lease.sql` añade 2 columnas (`ADD COLUMN IF NOT EXISTS`), idempotente |
| `config/models.json`, schemas, prompts | Sin cambios |
| `provider_client.js` | Misma firma de `executeWithResilience`; cambia el orden interno (reserva de cuota **antes** de llamar) |
| Variables de entorno | Mismas; nuevas opcionales: `HOST`, `LEASE_SEC`, `RECOVERY_INTERVAL_SEC`, `RECOVERY_STALE_SEC`, `DATA_FILE` |
| Workflows n8n | **No existen aún** para esta arquitectura. Los de `legacy/` usan tablas `mc_*` y **son incompatibles** |

## 3. Qué prueban realmente los tests (leer)
| Suite | Motor de IA | Proveedores | Almacenamiento | HTTP |
|---|---|---|---|---|
| `atomic.test.js` (5) | **real** (`executeWithResilience`) | **simulados**: servidor HTTP local, no se contactó Gemini, Groq ni OpenRouter | **archivo** | peticiones reales a ese servidor local |
| `gateway.test.js` (9) | **no se ejecuta** (runner falso) | ninguno | **archivo** | **real**, gateway en localhost |

- Las "24 llamadas" del baseline eran peticiones al servidor simulado local, no a proveedores externos.
- **PostgreSQL: 0 pruebas.** El SQL atómico y los leases de PostgreSQL **no están validados**.
- Todavía no hay una prueba de la tubería completa (5 etapas) con el motor real a través del gateway.

## 4. Condiciones de carrera: análisis
| Tramo | Protección | Ventana restante |
|---|---|---|
| Reservar cuota | Una sentencia (`UPDATE … WHERE daily_requests < límite`); en archivo, cuerpo sin `await` | Ninguna dentro de un proceso. **El store de archivo no es seguro entre procesos distintos** (lectura-modificación-escritura sin bloqueo): usarlo solo en un proceso |
| Reserva → llamada → registro | La cuota se cuenta aunque la llamada falle o el proceso muera (conservador, coincide con la política de OpenRouter) | Si el proceso muere tras reservar, se pierde 1 unidad de cuota |
| Comprobar circuito → reservar | La lectura del estado OPEN y la reserva son pasos separados | Pueden pasar unas pocas llamadas tras abrirse el circuito (acotado por la concurrencia: ≤ 4) |
| Circuito semiabierto (HALF_OPEN) | Sin sonda única | Tras el enfriamiento, llamadas concurrentes pasan todas (no hay "una sola sonda") |
| Lease | Una sentencia `UPDATE … WHERE lease_until < NOW() OR lease_owner = $2`; en el proceso, reserva síncrona en `running` | El gateway corrigió un fallo real (G3) antes de pasar |

## 5. Defectos y riesgos (por severidad)
| Sev. | Defecto |
|---|---|
| **Alta** | SQL de PostgreSQL (cuota, circuito, leases) sin ejecutar en un PostgreSQL real |
| **Alta** | No hay workflows de n8n para esta arquitectura; el sistema completo n8n↔gateway no existe todavía |
| **Alta** | No hay prueba de la tubería completa con el motor real a través del gateway |
| Media | Sin autenticación en la API (solo enlazada a `127.0.0.1` por compose; el contenedor escucha en `0.0.0.0`) |
| Media | Circuito compartido entre agentes: un evaluador caído puede dejar al juez sin proveedores (T6/CB1); sin decisión tomada |
| Media | `npm install` al arrancar el gateway exige red en el contenedor; sin Docker no se probó |
| Media | Los nombres de modelo de `models.json` no están verificados contra las APIs |
| Baja | Si el proceso muere en medio de una llamada a un proveedor, la etapa se repite y consume cuota dos veces |
| Baja | `n8n:latest` sin fijar |

## 6. Pruebas pendientes
1. Operaciones atómicas y leases contra **PostgreSQL real** (concurrencia, p. ej. 30 reservas con límite 5).
2. Tubería de 5 etapas con proveedores simulados vía gateway (T1, T5, T6, T7, T8).
3. Interrupción y recuperación real (T9), cierre del navegador (T10), reinicio de servicios (T12).
4. Docker: arranque del gateway con `npm install`, `/health`, persistencia en volumen.
5. Workflows de n8n: importación real y ejecución.
6. Proveedores reales (Gemini, Groq, OpenRouter): modelos y límites.
