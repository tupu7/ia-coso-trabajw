-- ==============================================================================
-- Migration 04: telemetría real por intento, workstreams persistentes y nuevas etapas.
-- Idempotente. No modifica migraciones ya aplicadas (el runner valida checksums).
-- ==============================================================================

ALTER TABLE provider_health ADD COLUMN IF NOT EXISTS last_success_at TIMESTAMPTZ;
ALTER TABLE provider_health ADD COLUMN IF NOT EXISTS last_error_at   TIMESTAMPTZ;

-- Plan de workstreams de la ejecución (NULL = aún no decidido; {"multidisciplinary":false} = ejecución clásica).
ALTER TABLE agent_executions ADD COLUMN IF NOT EXISTS workstream_plan JSONB;

-- Nuevas etapas del pipeline: decomposition y workstreams.
ALTER TABLE agent_executions DROP CONSTRAINT IF EXISTS agent_executions_current_stage_check;
ALTER TABLE agent_executions ADD CONSTRAINT agent_executions_current_stage_check CHECK (
    current_stage IN ('initialized','prompt_engineer','decomposition','workstreams','executor','refiner','council','final_judge','completed','failed')
);

-- Un registro por intento de llamada a proveedor. Uso de tokens: NULL cuando el proveedor no lo informa (nunca estimado).
CREATE TABLE IF NOT EXISTS provider_telemetry (
    telemetry_id      BIGSERIAL PRIMARY KEY,
    execution_id      UUID REFERENCES agent_executions(execution_id) ON DELETE CASCADE,
    stage             TEXT NOT NULL,
    agent             TEXT NOT NULL,
    provider          TEXT NOT NULL,
    model             TEXT,
    attempt           INTEGER NOT NULL,
    chain_index       INTEGER,
    is_retry          BOOLEAN NOT NULL DEFAULT FALSE,
    latency_ms        INTEGER,
    http_status       INTEGER,
    success           BOOLEAN NOT NULL,
    outcome           TEXT,
    error_message     TEXT,
    retry_after_ms    INTEGER,
    prompt_tokens     INTEGER,
    completion_tokens INTEGER,
    total_tokens      INTEGER,
    usage_available   BOOLEAN NOT NULL DEFAULT FALSE,
    metadata          JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_provider_telemetry_execution ON provider_telemetry (execution_id, created_at);
CREATE INDEX IF NOT EXISTS idx_provider_telemetry_provider ON provider_telemetry (provider, created_at DESC);

-- Workstreams persistidos (sobreviven a refrescos del navegador y reinicios del servidor).
CREATE TABLE IF NOT EXISTS workstreams (
    execution_id        UUID NOT NULL REFERENCES agent_executions(execution_id) ON DELETE CASCADE,
    workstream_id       TEXT NOT NULL,
    seq                 INTEGER NOT NULL DEFAULT 0,
    objective           TEXT NOT NULL,
    specialist          TEXT NOT NULL,
    category            TEXT,
    provider            TEXT,
    model               TEXT,
    required_inputs     JSONB NOT NULL DEFAULT '[]'::jsonb,
    dependencies        JSONB NOT NULL DEFAULT '[]'::jsonb,
    acceptance_criteria JSONB NOT NULL DEFAULT '[]'::jsonb,
    status              TEXT NOT NULL DEFAULT 'pending' CHECK (
        status IN ('pending','running','completed','partial','failed','blocked_dependency_failed','cancelled')
    ),
    result              JSONB,
    errors              JSONB NOT NULL DEFAULT '[]'::jsonb,
    unresolved_issues   JSONB NOT NULL DEFAULT '[]'::jsonb,
    external_tools_required JSONB NOT NULL DEFAULT '[]'::jsonb,
    human_validation_required BOOLEAN NOT NULL DEFAULT FALSE,
    latency_ms          INTEGER,
    started_at          TIMESTAMPTZ,
    finished_at         TIMESTAMPTZ,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (execution_id, workstream_id)
);
