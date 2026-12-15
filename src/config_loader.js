'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT_DIR = path.resolve(__dirname, '..');
const DEFAULT_CONFIG_PATH = path.join(ROOT_DIR, 'config', 'models.json');

/** Variable de entorno por defecto con la clave de cada proveedor integrado. Los proveedores nuevos declaran api_key_env. */
const DEFAULT_KEY_ENV = { google: 'GEMINI_API_KEY', groq: 'GROQ_API_KEY', openrouter: 'OPENROUTER_API_KEY' };

/** Ruta efectiva de la configuración (permite aislar pruebas sin tocar config/models.json). */
function resolveConfigPath(overrides = {}) {
  return overrides.CONFIG_PATH || process.env.COUNCIL_CONFIG_PATH || DEFAULT_CONFIG_PATH;
}

function readRawConfig(configPath = resolveConfigPath()) {
  return JSON.parse(fs.readFileSync(configPath, 'utf8'));
}

/** Nombre de la variable de entorno con la clave del proveedor (null si no requiere clave). NUNCA devuelve el valor. */
function apiKeyEnvName(providerName, providerCfg) {
  if (providerCfg && providerCfg.api_key_env) return providerCfg.api_key_env;
  if (DEFAULT_KEY_ENV[providerName]) return DEFAULT_KEY_ENV[providerName];
  return null;
}

/** Los tipos gemini y openai_compatible requieren clave; ollama no. */
function providerRequiresKey(providerCfg) {
  return Boolean(providerCfg) && ['gemini', 'openai_compatible'].includes(providerCfg.type);
}

/**
 * Loads and merges config/models.json with environment overrides.
 * Blocks explicitly retired models from running.
 */
function loadConfig(overrides = {}) {
  const raw = readRawConfig(resolveConfigPath(overrides));

  const providers = structuredClone(raw.providers);
  const pick = (k) => overrides[k] || process.env[k];
  // Overrides de entorno de los proveedores integrados (solo si existen en la configuración).
  for (const [name, key] of [['google', 'GOOGLE_MODEL'], ['groq', 'GROQ_MODEL'], ['openrouter', 'OPENROUTER_MODEL'], ['ollama', 'OLLAMA_MODEL']]) {
    if (providers[name]) providers[name].model = pick(key) || providers[name].model;
  }
  if (providers.ollama) providers.ollama.base_url = pick('OLLAMA_BASE_URL') || providers.ollama.base_url;

  if (providers.ollama) {
    if (overrides.OLLAMA_ENABLED !== undefined) {
      providers.ollama.enabled = Boolean(overrides.OLLAMA_ENABLED);
    } else if (process.env.OLLAMA_ENABLED !== undefined) {
      providers.ollama.enabled = process.env.OLLAMA_ENABLED === 'true';
    }
  }
  for (const [name, key] of [['google', 'GOOGLE_BASE_URL'], ['groq', 'GROQ_BASE_URL'], ['openrouter', 'OPENROUTER_BASE_URL']]) {
    if (providers[name] && pick(key)) providers[name].base_url = pick(key);
  }

  const retired = new Set((providers.groq && providers.groq.retired_models_blocked) || []);
  if (providers.groq && retired.has(providers.groq.model)) {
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
  if ((overrides.OPENROUTER_DAILY_LIMIT || process.env.OPENROUTER_DAILY_LIMIT) && providers.openrouter) {
    providers.openrouter.free_tier_limits = providers.openrouter.free_tier_limits || {};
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
  DEFAULT_CONFIG_PATH,
  DEFAULT_KEY_ENV,
  resolveConfigPath,
  readRawConfig,
  apiKeyEnvName,
  providerRequiresKey,
  loadConfig,
  loadPrompt,
  loadSchema,
};
