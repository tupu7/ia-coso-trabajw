-- ==============================================================================
-- Migration 03: Persistent Job Recovery Policy
-- ==============================================================================

ALTER TABLE agent_executions ADD COLUMN IF NOT EXISTS recovery_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE agent_executions ADD COLUMN IF NOT EXISTS max_recovery_attempts INTEGER NOT NULL DEFAULT 3;
ALTER TABLE agent_executions ADD COLUMN IF NOT EXISTS next_attempt_at TIMESTAMPTZ;
ALTER TABLE agent_executions ADD COLUMN IF NOT EXISTS last_recovery_error TEXT;

CREATE INDEX IF NOT EXISTS idx_agent_executions_recovery_policy
    ON agent_executions (execution_status, next_attempt_at)
    WHERE execution_status IN ('queued', 'processing', 'interrupted', 'failed');
