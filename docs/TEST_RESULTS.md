# TEST_RESULTS

Generado: 2026-12-13T01:34:53.044Z · Node v22.23.5 · Sistema operativo de esta ejecución: Linux 6.18.44-fc-v1607 (linux/x64)

**PASS** = ejecutada y aprobada · **FAIL** = ejecutada y falló · **NOT TESTED** = no ejecutada · **BLOCKED** = no se pudo ejecutar en el entorno de desarrollo (sin PostgreSQL/Docker/red).
Las pruebas con proveedores simulados NO son pruebas con APIs reales.

## Comprobaciones mínimas exigidas

| # | Comprobación | Simulada / unitaria / local | PostgreSQL real | n8n real, Docker, APIs reales |
|---|---|---|---|---|
| 1 | 30 reservas concurrentes, límite 5 -> exactamente 5 | PASS | PASS | NOT TESTED |
| 2 | 30 trabajos con la misma Idempotency-Key -> un trabajo | PASS | — | NOT TESTED |
| 3 | Claves distintas -> trabajos independientes | PASS | — | NOT TESTED |
| 4 | Dos procesos piden el mismo lease -> solo uno | PASS | PASS | NOT TESTED |
| 5 | Pérdida de lease: el propietario antiguo no puede escribir | PASS | PASS | NOT TESTED |
| 6 | Reinicio del gateway: trabajos persistidos y recuperables | PASS | PASS | NOT TESTED |
| 7 | Reinicio durante una etapa: reanuda sin repetir etapas | PASS | PASS | NOT TESTED |
| 8 | Council: tres evaluadores en paralelo real | PASS | PASS | NOT TESTED |
| 9 | T6: el Judge dispone de fallback | PASS | — | NOT TESTED |
| 10 | Judge: rechazos y errores críticos no se ignoran | PASS | — | NOT TESTED |
| 11 | API key ausente: sin cuota, sin fallo, sin circuito | PASS | — | NOT TESTED |
| 12 | Gateway: solicitudes no autorizadas rechazadas | PASS | — | NOT TESTED |
| 13 | Pérdida de lease: cancela la llamada HTTP en curso, el backoff y las 3 ramas del Council | PASS | — | NOT TESTED |

## Todas las pruebas ejecutadas

| Suite | Categoría | ID | Descripción | Estado |
|---|---|---|---|---|
| Motor (proveedores simulados, store en archivo) | simulada | T1 | Ejecución normal de los 7 agentes | PASS |
| Motor (proveedores simulados, store en archivo) | simulada | T2 | OpenRouter 429 (Retry-After) -> reintentos y fallback a Gemini en el Refiner | PASS |
| Motor (proveedores simulados, store en archivo) | simulada | T3 | OpenRouter 503 -> fallback; si todos los proveedores del Refiner fallan se conserva al Executor | PASS |
| Motor (proveedores simulados, store en archivo) | simulada | T4 | Error de Groq en el Executor -> fallback a Gemini | PASS |
| Motor (proveedores simulados, store en archivo) | simulada | T5 | JSON malformado: no se acepta (reintento/fallback); JSON en Markdown se normaliza | PASS |
| Motor (proveedores simulados, store en archivo) | simulada | T6 | Un evaluador no responde -> auditoría PARTIAL y nunca APPROVED pleno | PASS |
| Motor (proveedores simulados, store en archivo) | simulada | T6b | T6 corregido: un evaluador caído abre Google y Groq, pero el Juez usa OpenRouter y la ejecución completa | PASS |
| Motor (proveedores simulados, store en archivo) | simulada | T7 | Evaluadores contradictorios: se registran y el juez no puede aprobar por mayoría | PASS |
| Motor (proveedores simulados, store en archivo) | simulada | T8 | El juez confirma un error crítico -> REJECTED | PASS |
| Motor (proveedores simulados, store en archivo) | simulada | T8b | 0 evaluaciones -> INSUFFICIENT_EVIDENCE sin llamar al juez | PASS |
| Motor (proveedores simulados, store en archivo) | simulada | T9 | Interrupción tras el Executor y recuperación sin repetir etapas completadas | PASS |
| Motor (proveedores simulados, store en archivo) | simulada | C1 | Council: las 3 ramas se solapan en el tiempo (paralelismo real del motor) | PASS |
| Motor (proveedores simulados, store en archivo) | simulada | Q1 | Cuota diaria de OpenRouter: 30 reservas concurrentes con límite 5 -> exactamente 5 permitidas | PASS |
| Motor (proveedores simulados, store en archivo) | simulada | Q2 | Cuota diaria: con límite agotado el proveedor se omite y se usa el fallback | PASS |
| Motor (proveedores simulados, store en archivo) | simulada | L1 | Lease: un segundo proceso no puede tomar el job hasta que expire | PASS |
| Motor (proveedores simulados, store en archivo) | simulada | L2 | Recuperación: solo se listan jobs sin lease vigente y con inactividad suficiente | PASS |
| Motor (proveedores simulados, store en archivo) | simulada | N1 | nextStage deriva la etapa pendiente del estado persistido | PASS |
| Gateway (HTTP real, proveedores simulados, store en archivo) | simulada | A1 | API: códigos HTTP y validación de entradas | PASS |
| Gateway (HTTP real, proveedores simulados, store en archivo) | simulada | T1g | POST /jobs -> 202, se procesa en segundo plano y GET /jobs/result entrega el veredicto | PASS |
| Gateway (HTTP real, proveedores simulados, store en archivo) | simulada | T11 | Solicitudes duplicadas: misma Idempotency-Key o mismo texto sin clave -> mismo trabajo, ejecutado una vez | PASS |
| Gateway (HTTP real, proveedores simulados, store en archivo) | simulada | T11b | Repetir deliberadamente la misma petición con una Idempotency-Key nueva crea otro trabajo | PASS |
| Gateway (HTTP real, proveedores simulados, store en archivo) | simulada | T10 | Cierre del navegador: el cliente envía y corta la conexión sin leer la respuesta; el trabajo termina igual | PASS |
| Gateway (HTTP real, proveedores simulados, store en archivo) | simulada | T12 | Reinicio del servicio: un gateway nuevo sobre el mismo almacenamiento conserva trabajos y resultados | PASS |
| Gateway (HTTP real, proveedores simulados, store en archivo) | simulada | T9g | Interrupción a mitad + POST /recover?id= reanuda sin repetir etapas ya completadas | PASS |
| Gateway (HTTP real, proveedores simulados, store en archivo) | simulada | S1 | Seguridad: CORS solo para orígenes configurados; sin cabeceras abiertas por defecto | PASS |
| Gateway (HTTP real, proveedores simulados, store en archivo) | simulada | I3 | API interna para n8n (opción A): /internal/jobs, /status y /result ejecutan el pipeline completo en el gateway; no existen endpoints de etapas | PASS |
| Fencing / pérdida de lease (store en archivo) | simulada | F1 | Fencing token: sube en cada nueva propiedad y se conserva en la renovación del mismo propietario | PASS |
| Fencing / pérdida de lease (store en archivo) | simulada | F2 | Un propietario antiguo no puede escribir tras perder el lease (updateExecution y saveEvaluatorRun) | PASS |
| Fencing / pérdida de lease (store en archivo) | simulada | F3 | Pérdida real de lease en mitad de una ejecución: el propietario antiguo se detiene y no pisa los resultados del nuevo | PASS |
| Fencing / pérdida de lease (store en archivo) | simulada | F4 | Fence marcada como perdida (heartbeat fallido): la ejecución se detiene antes de la siguiente escritura | PASS |
| Fencing / pérdida de lease (store en archivo) | simulada | F5 | FilePersistenceStore appendEvent rechaza escrituras con lease expirado (LeaseLostError) | PASS |
| Fencing / pérdida de lease (store en archivo) | simulada | F6 | releaseLease valida el fencing epoch y propietario: un intento de liberar con lease ya tomado por otro es rechazado con LeaseLostError | PASS |
| Política del Judge (función pura) | unitaria | J1 | Crítico sin resolver + juez APPROVED -> como mucho APPROVED_WITH_RESERVATIONS | PASS |
| Política del Judge (función pura) | unitaria | J2 | Crítico disputado con justificación verificable y sin votos REJECT -> puede mantenerse APPROVED | PASS |
| Política del Judge (función pura) | unitaria | J3 | Disputa corta o genérica NO resuelve el hallazgo | PASS |
| Política del Judge (función pura) | unitaria | J4 | Tres REJECT + juez APPROVED con disputas genéricas -> REJECTED | PASS |
| Política del Judge (función pura) | unitaria | J5 | Todos rechazan pero el juez dice APPROVED_WITH_RESERVATIONS con disputas justificadas -> sigue REJECTED (no hay contradicción: R2 prevalece) | PASS |
| Política del Judge (función pura) | unitaria | J6 | Dos REJECT y un APPROVE + juez APPROVED -> nunca APPROVED pleno | PASS |
| Política del Judge (función pura) | unitaria | J7 | Crítico confirmado por el juez -> REJECTED | PASS |
| Política del Judge (función pura) | unitaria | J8 | Caso positivo: sin críticos ni rechazos, el juez puede aprobar | PASS |
| Política del Judge (función pura) | unitaria | J9 | El juez nunca mejora un REJECTED y las reglas nunca lo suben | PASS |
| API keys ausentes (store en archivo) | simulada | K1 | Sin GROQ_API_KEY: Groq se omite sin llamadas, sin cuota, sin fallos y sin abrir el circuito; el resto de proveedores completa la ejecución | PASS |
| API keys ausentes (store en archivo) | simulada | K2 | Sin ninguna clave: la etapa falla con error claro y no toca cuotas ni circuitos de ningún proveedor | PASS |
| Seguridad del gateway (HTTP real) | integración local | S1 | Sin token: 401 en todos los endpoints protegidos (públicos e internos) | PASS |
| Seguridad del gateway (HTTP real) | integración local | S2 | Token incorrecto y tokens intercambiados: 401 (el token público no sirve en la API interna ni al revés) | PASS |
| Seguridad del gateway (HTTP real) | integración local | S3 | Token válido: 200 en público e interno | PASS |
| Seguridad del gateway (HTTP real) | integración local | S4 | DNS rebinding: Host no permitido -> 403 incluso con token válido | PASS |
| Seguridad del gateway (HTTP real) | integración local | S5 | Origin: no permitido -> 403 con token válido; permitido -> 200; la API interna rechaza cualquier Origin | PASS |
| Seguridad del gateway (HTTP real) | integración local | S6 | Las tres comprobaciones son independientes: Origin permitido NO sustituye al token, Host correcto NO sustituye al token | PASS |
| Seguridad del gateway (HTTP real) | integración local | S7 | /health sin token devuelve solo {status} (sin modo, versiones ni estado interno) | PASS |
| Seguridad del gateway (HTTP real) | integración local | S8 | Respuestas de error sin secretos ni detalles internos (stage_failed genérico; tokens y claves ausentes de todas las respuestas) | PASS |
| Seguridad del gateway (HTTP real) | integración local | S9 | Fail-fast: sin tokens, tokens cortos, de ejemplo, iguales o con contraseña de BD débil el gateway NO arranca; el mensaje no contiene valores | PASS |
| Seguridad del gateway (HTTP real) | integración local | S10 | Autenticación del Dashboard: login, sesión HttpOnly, CSRF, logout y rate limiting | PASS |
| Idempotencia concurrente (gateway real, store en archivo) | simulada | C2 | 30 solicitudes simultáneas con la MISMA Idempotency-Key -> un solo trabajo (un 202, 29 duplicados) y una sola ejecución del pipeline | PASS |
| Idempotencia concurrente (gateway real, store en archivo) | simulada | C3 | 30 solicitudes con claves DISTINTAS (mismo texto) -> 30 trabajos independientes | PASS |
| Cancelación al perder el lease (gateway/motor reales, proveedores simulados) | simulada | AB1 | callSingleProvider: abortar la señal cierra la conexión HTTP en curso (no espera al timeout) y propaga el motivo | PASS |
| Cancelación al perder el lease (gateway/motor reales, proveedores simulados) | simulada | AB2 | Señal ya abortada: no se abre ninguna conexión | PASS |
| Cancelación al perder el lease (gateway/motor reales, proveedores simulados) | simulada | AB3 | Sin señal el comportamiento anterior se conserva: el timeout propio sigue devolviendo fallo reintentable 408 | PASS |
| Cancelación al perder el lease (gateway/motor reales, proveedores simulados) | simulada | AB4 | Espera entre reintentos interrumpible: al abortar durante el backoff no hay más llamadas ni más reintentos | PASS |
| Cancelación al perder el lease (gateway/motor reales, proveedores simulados) | simulada | AB5 | Gateway: el heartbeat detecta el lease perdido y la llamada HTTP en curso se cancela de inmediato (sin esperar al timeout de 30 s) | PASS |
| Cancelación al perder el lease (gateway/motor reales, proveedores simulados) | simulada | AB6 | Gateway + Council: al perder el lease se cancelan las TRES ramas paralelas y no se llega al Final Judge | PASS |
| Cancelación al perder el lease (gateway/motor reales, proveedores simulados) | simulada | AB7 | runOrResumeExecution con señal abortada entre etapas: se detiene antes de la siguiente etapa y no marca failed | PASS |
| Cancelación al perder el lease (gateway/motor reales, proveedores simulados) | simulada | AB8 | Apagado del Gateway: close() aborta las ejecuciones en curso (conexión HTTP cerrada) | PASS |
| Cancelación al perder el lease (gateway/motor reales, proveedores simulados) | simulada | AB9 | PostgreSQL REAL + Gateway: lease perdido -> llamada HTTP en curso cancelada, sin nuevas llamadas, ejecución no marcada failed | PASS |
| PostgreSQL real (suite original) | integración PostgreSQL | PG1 | Migración idempotente: ensureSchema + 01_schema.sql + 02_lease_and_recovery.sql ejecutados múltiples veces sin error | PASS |
| PostgreSQL real (suite original) | integración PostgreSQL | PG2 | T1 real: ejecución completa de los 7 agentes persistida en tablas reales (respeta los CHECK del esquema) | PASS |
| PostgreSQL real (suite original) | integración PostgreSQL | PG3 | Cuota atómica: 30 reservas concurrentes de OpenRouter con límite 5 -> exactamente 5 (SQL real) | PASS |
| PostgreSQL real (suite original) | integración PostgreSQL | PG4 | Reinicio de día: la cuota se reinicia atómicamente cuando quota_date es anterior | PASS |
| PostgreSQL real (suite original) | integración PostgreSQL | PG5 | Circuit breaker atómico: 20 fallos concurrentes con umbral 5 -> contador exacto 20 y circuito OPEN con cooldown | PASS |
| PostgreSQL real (suite original) | integración PostgreSQL | PG6 | Lease con carrera: 10 procesos intentan tomar el mismo job -> solo uno gana | PASS |
| PostgreSQL real (suite original) | integración PostgreSQL | PG7 | T9 real: interrupción + reinicio simulado (nuevo Pool y nuevo store) reanuda sin repetir etapas | PASS |
| PostgreSQL real (suite original) | integración PostgreSQL | PG8 | Council paralelo con BD real: las 3 ramas se solapan y la cuota/circuitos no pierden incrementos | PASS |
| PostgreSQL real (suite original) | integración PostgreSQL | PG9 | Gateway + PostgreSQL: POST /jobs, polling, cierre del gateway y nuevo gateway con otro pool conserva el resultado | PASS |
| PostgreSQL real (suite original) | integración PostgreSQL | PG10 | Recuperación en PostgreSQL: un job "processing" con lease vencido se detecta y se reanuda vía /recover | PASS |
| PostgreSQL real: fencing y leases | integración PostgreSQL | PF1 | 20 procesos piden el lease a la vez: gana uno solo y su fencing token es 1 | PASS |
| PostgreSQL real: fencing y leases | integración PostgreSQL | PF2 | Propietario antiguo rechazado en updateExecution y saveEvaluatorRun; el nuevo escribe; token 2 | PASS |
| PostgreSQL real: fencing y leases | integración PostgreSQL | PF3 | 25 carreras reales (A escribe mientras B toma el lease expirado): A nunca escribe tras expirar | PASS |
| PostgreSQL real: fencing y leases | integración PostgreSQL | PF4 | Propietario antiguo rechazado en appendEvent con lease expirado; el nuevo propietario escribe con éxito | PASS |

**Totales:** 78 PASS, 0 FAIL, 0 NOT TESTED (omitidas).

## Qué NO está demostrado
- **PostgreSQL real**: el SQL de fencing, cuota, circuito y leases solo se ha probado mediante el store de archivo. Los scripts `tests/postgres_fencing.test.js` y `tests/postgres.test.js` existen y se ejecutan con `scripts/pg_test.ps1`.
- **n8n real, Docker Desktop, Windows**: no ejecutados. Solo se ha validado la estructura de los workflows, no su ejecución.
- **Proveedores reales**: ninguna llamada a Gemini, Groq u OpenRouter; los nombres de modelo no están verificados.
- **Sistema operativo**: estos resultados corresponden SOLO al sistema indicado en la cabecera (`Linux 6.18.44-fc-v1607`). Un resultado de otro sistema (por ejemplo Windows PowerShell) no queda demostrado por este informe.
