'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT_DIR = path.resolve(__dirname, '..');

/**
 * Loads and merges config/models.json with environment overrides.
 * Blocks explicitly retired models from running.
 */
function loadConfig(overrides = {}) {
  const configPath = path.join(ROOT_DIR, 'config', 'models.json');
  const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));

  const providers = structuredClone(raw.providers);
  providers.google.model = overrides.GOOGLE_MODEL || process.env.GOOGLE_MODEL || providers.google.model;
  providers.groq.model = overrides.GROQ_MODEL || process.env.GROQ_MODEL || providers.groq.model;
  providers.openrouter.model = overrides.OPENROUTER_MODEL || process.env.OPENROUTER_MODEL || providers.openrouter.model;
  providers.ollama.model = overrides.OLLAMA_MODEL || process.env.OLLAMA_MODEL || providers.ollama.model;
  providers.ollama.base_url = overrides.OLLAMA_BASE_URL || process.env.OLLAMA_BASE_URL || providers.ollama.base_url;

  if (overrides.OLLAMA_ENABLED !== undefined) {
    providers.ollama.enabled = Boolean(overrides.OLLAMA_ENABLED);
  } else if (process.env.OLLAMA_ENABLED !== undefined) {
    providers.ollama.enabled = process.env.OLLAMA_ENABLED === 'true';
  }

  if (overrides.GOOGLE_BASE_URL || process.env.GOOGLE_BASE_URL) {
    providers.google.base_url = overrides.GOOGLE_BASE_URL || process.env.GOOGLE_BASE_URL;
  }
  if (overrides.GROQ_BASE_URL || process.env.GROQ_BASE_URL) {
    providers.groq.base_url = overrides.GROQ_BASE_URL || process.env.GROQ_BASE_URL;
  }
  if (overrides.OPENROUTER_BASE_URL || process.env.OPENROUTER_BASE_URL) {
    providers.openrouter.base_url = overrides.OPENROUTER_BASE_URL || process.env.OPENROUTER_BASE_URL;
  }

  const retired = new Set(providers.groq.retired_models_blocked || []);
  if (retired.has(providers.groq.model)) {
    throw new Error(`Retired Groq model configured: ${providers.groq.model}. Migrate to openai/gpt-oss-120b.`);
  }

  const execution = structuredClone(raw.execution);
  if (overrides.REQUEST_TIMEOUT_MS || process.env.REQUEST_TIMEOUT_MS) {
    execution.request_timeout_ms = Number(overrides.REQUEST_TIMEOUT_MS || process.env.REQUEST_TIMEOUT_MS);
  }
  if (overrides.MAX_RETRIES || process.env.MAX_RETRIES) {
    execution.max_retries = Number(overrides.MAX_RETRIES || process.env.MAX_RETRIES);
  }
  if (overrides.BACKOFF_MS) {
    execution.backoff_ms = overrides.BACKOFF_MS;
  }
  if (overrides.OPENROUTER_DAILY_LIMIT || process.env.OPENROUTER_DAILY_LIMIT) {
    providers.openrouter.free_tier_limits.rpd = Number(
      overrides.OPENROUTER_DAILY_LIMIT || process.env.OPENROUTER_DAILY_LIMIT
    );
  }
  if (overrides.CIRCUIT_BREAKER_THRESHOLD || process.env.CIRCUIT_BREAKER_THRESHOLD) {
    execution.circuit_breaker_threshold = Number(
      overrides.CIRCUIT_BREAKER_THRESHOLD || process.env.CIRCUIT_BREAKER_THRESHOLD
    );
  }
  if (overrides.CIRCUIT_BREAKER_COOLDOWN_SEC || process.env.CIRCUIT_BREAKER_COOLDOWN_SEC) {
    execution.circuit_breaker_cooldown_sec = Number(
      overrides.CIRCUIT_BREAKER_COOLDOWN_SEC || process.env.CIRCUIT_BREAKER_COOLDOWN_SEC
    );
  }

  return {
    providers,
    agents: structuredClone(raw.agents),
    execution,
  };
}

function loadPrompt(filename) {
  return fs.readFileSync(path.join(ROOT_DIR, 'prompts', filename), 'utf8').trim();
}

function loadSchema(filename) {
  return JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'schemas', filename), 'utf8'));
}

module.exports = {
  ROOT_DIR,
  loadConfig,
  loadPrompt,
  loadSchema,
};
