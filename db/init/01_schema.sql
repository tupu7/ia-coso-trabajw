-- ==============================================================================
-- PostgreSQL Schema for Multi-Agent AI Council & Persistence Layer
-- Implements Section 6 (Data Structure), Section 3.3 (Parallel Council),
-- and Section 5.3 (Circuit Breaker & OpenRouter Daily Quota Tracking).
-- ==============================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 1. Primary execution state table (checkpointed after every completed stage)
CREATE TABLE IF NOT EXISTS agent_executions (
    execution_id        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    idempotency_key     TEXT UNIQUE,
    original_request    TEXT NOT NULL,
    optimized_prompt    JSONB,
    constraints         JSONB NOT NULL DEFAULT '[]'::jsonb,
    acceptance_criteria JSONB NOT NULL DEFAULT '[]'::jsonb,
    executor_output     JSONB,
    refined_solution    JSONB,
    evaluator_results   JSONB NOT NULL DEFAULT '[]'::jsonb,
    final_verdict       TEXT CHECK (
        final_verdict IS NULL OR final_verdict IN (
            'APPROVED',
            'APPROVED_WITH_RESERVATIONS',
            'REJECTED',
            'INSUFFICIENT_EVIDENCE'
        )
    ),
    final_result        JSONB,
    execution_status    TEXT NOT NULL DEFAULT 'queued' CHECK (
        execution_status IN ('queued', 'processing', 'completed', 'failed', 'interrupted')
    ),
    current_stage       TEXT NOT NULL DEFAULT 'initialized' CHECK (
        current_stage IN (
            'initialized',
            'prompt_engineer',
            'executor',
            'refiner',
            'council',
            'final_judge',
            'completed',
            'failed'
        )
    ),
    retry_count         INTEGER NOT NULL DEFAULT 0,
    provider_used       JSONB NOT NULL DEFAULT '{}'::jsonb,
    error_logs          JSONB NOT NULL DEFAULT '[]'::jsonb,
    refinement_skipped  BOOLEAN NOT NULL DEFAULT FALSE,
    audit_completeness  TEXT NOT NULL DEFAULT 'NONE' CHECK (
        audit_completeness IN ('COMPLETE', 'PARTIAL', 'PROVISIONAL', 'NONE')
    ),
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_agent_executions_status
    ON agent_executions (execution_status, updated_at DESC);

-- 2. Independent parallel Council evaluator results (one row per role per run)
CREATE TABLE IF NOT EXISTS evaluator_runs (
    id                  BIGSERIAL PRIMARY KEY,
    execution_id        UUID NOT NULL REFERENCES agent_executions(execution_id) ON DELETE CASCADE,
    evaluator_role      TEXT NOT NULL CHECK (
        evaluator_role IN ('TECHNICAL', 'ADVERSARIAL', 'COMPLETENESS')
    ),
    provider            TEXT NOT NULL,
    model               TEXT NOT NULL,
    status              TEXT NOT NULL CHECK (status IN ('success', 'failed')),
    overall_score       NUMERIC(4, 2),
    verdict             TEXT CHECK (
        verdict IS NULL OR verdict IN ('APPROVE', 'APPROVE_WITH_RESERVATIONS', 'REJECT')
    ),
    parsed_json         JSONB,
    error_message       TEXT,
    latency_ms          INTEGER,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_evaluator_execution_role UNIQUE (execution_id, evaluator_role)
);

CREATE INDEX IF NOT EXISTS idx_evaluator_runs_execution
    ON evaluator_runs (execution_id, status);

-- 3. Provider circuit breaker + daily quota counter (especially OpenRouter 50 RPD cap)
CREATE TABLE IF NOT EXISTS provider_health (
    provider            TEXT PRIMARY KEY,
    circuit_state       TEXT NOT NULL DEFAULT 'CLOSED' CHECK (
        circuit_state IN ('CLOSED', 'OPEN', 'HALF_OPEN')
    ),
    consecutive_failures INTEGER NOT NULL DEFAULT 0,
    opened_until        TIMESTAMPTZ,
    daily_requests      INTEGER NOT NULL DEFAULT 0,
    daily_limit         INTEGER,
    quota_date          DATE NOT NULL DEFAULT CURRENT_DATE,
    last_error          TEXT,
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO provider_health (provider, daily_limit)
VALUES
    ('google', NULL),
    ('groq', NULL),
    ('openrouter', 50),
    ('ollama', NULL)
ON CONFLICT (provider) DO NOTHING;

-- 4. Append-only execution audit trail (structured logs with execution_id, never secrets)
CREATE TABLE IF NOT EXISTS execution_events (
    event_id            BIGSERIAL PRIMARY KEY,
    execution_id        UUID NOT NULL REFERENCES agent_executions(execution_id) ON DELETE CASCADE,
    stage               TEXT NOT NULL,
    provider            TEXT,
    model               TEXT,
    event_type          TEXT NOT NULL,
    http_status         INTEGER,
    message             TEXT NOT NULL,
    metadata            JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_execution_events_execution
    ON execution_events (execution_id, created_at ASC);

-- Auto-update updated_at trigger
CREATE OR REPLACE FUNCTION set_updated_at()
RETURNS TRIGGER AS $$
BEGIN
    NEW.updated_at = NOW();
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_agent_executions_updated_at ON agent_executions;
CREATE TRIGGER trg_agent_executions_updated_at
    BEFORE UPDATE ON agent_executions
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

DROP TRIGGER IF EXISTS trg_evaluator_runs_updated_at ON evaluator_runs;
CREATE TRIGGER trg_evaluator_runs_updated_at
    BEFORE UPDATE ON evaluator_runs
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();
