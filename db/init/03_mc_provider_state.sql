-- Estado durable del circuit breaker y del contador diario de OpenRouter (reemplaza $getWorkflowStaticData).
CREATE TABLE IF NOT EXISTS mc_provider_state (
  provider    text PRIMARY KEY,
  fails       int  NOT NULL DEFAULT 0,
  open_until  timestamptz NOT NULL DEFAULT 'epoch',
  day         text NOT NULL DEFAULT '',
  day_count   int  NOT NULL DEFAULT 0,
  updated_at  timestamptz NOT NULL DEFAULT now()
);
INSERT INTO mc_provider_state (provider) VALUES ('google'), ('groq'), ('openrouter'), ('ollama') ON CONFLICT DO NOTHING;
