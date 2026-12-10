-- Contrato de datos de la API asíncrona y los workflows (independiente de 01_schema.sql).
-- Si ya tienes tablas equivalentes en 01_schema.sql, mapea estas columnas o elimina este archivo.
CREATE TABLE IF NOT EXISTS mc_jobs (
  execution_id    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  idempotency_key text UNIQUE NOT NULL,
  original_request text NOT NULL,
  status          text NOT NULL DEFAULT 'processing',   -- processing | done | failed_stage | failed
  current_stage   text NOT NULL DEFAULT 'queued',
  state           jsonb NOT NULL DEFAULT '{}'::jsonb,   -- spec, executor, refined, council, judge, stages_done, provider_used, errors
  final_verdict   text,
  final_result    jsonb,
  retry_count     int  NOT NULL DEFAULT 0,
  last_error      text,
  lease_owner     text,
  lease_until     timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS mc_jobs_status_idx ON mc_jobs (status, updated_at);

CREATE TABLE IF NOT EXISTS mc_evaluations (
  execution_id   uuid NOT NULL REFERENCES mc_jobs(execution_id) ON DELETE CASCADE,
  evaluator_role text NOT NULL,
  status         text NOT NULL,                          -- success | failed
  provider       text,
  result         jsonb,
  error          jsonb,
  created_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (execution_id, evaluator_role)
);

CREATE TABLE IF NOT EXISTS mc_error_log (
  id           bigserial PRIMARY KEY,
  workflow     text,
  node         text,
  message      text,
  execution_ref text,
  created_at   timestamptz NOT NULL DEFAULT now()
);
