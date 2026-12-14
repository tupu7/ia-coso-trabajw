-- Integración: lease por ejecución (evita que dos procesos trabajen el mismo job tras un reinicio/recuperación).
-- Idempotente: el gateway también la aplica al arrancar, para volúmenes de PostgreSQL ya existentes.
ALTER TABLE agent_executions ADD COLUMN IF NOT EXISTS lease_owner TEXT;
ALTER TABLE agent_executions ADD COLUMN IF NOT EXISTS lease_until TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_agent_executions_recovery
    ON agent_executions (execution_status, updated_at) WHERE execution_status IN ('queued','processing','interrupted');

-- Fencing token: se incrementa en cada nueva propiedad del lease; las escrituras críticas lo comprueban.
ALTER TABLE agent_executions ADD COLUMN IF NOT EXISTS lease_epoch BIGINT NOT NULL DEFAULT 0;
