-- Lease por ejecución (un solo procesador). Idempotente: el gateway lo aplica al arrancar.
ALTER TABLE agent_executions ADD COLUMN IF NOT EXISTS lease_owner TEXT;
ALTER TABLE agent_executions ADD COLUMN IF NOT EXISTS lease_until TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_agent_executions_lease ON agent_executions (execution_status, lease_until);
