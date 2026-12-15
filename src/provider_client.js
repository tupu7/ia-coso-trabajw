'use strict';

const { parseAndValidateAgentOutput } = require('./json_validator');
const { extractUsage, aggregateUsage, NONE: NO_USAGE } = require('./usage');
const { apiKeyEnvName, providerRequiresKey } = require('./config_loader');

/** Motivo de cancelación de una señal (siempre un Error). */
function abortReason(signal) {
  const r = signal && signal.reason;
  if (r instanceof Error) return r;
  const e = new Error(r ? String(r) : 'Operation aborted');
  e.name = 'AbortError';
  return e;
}

/** Lanza el motivo de cancelación si la señal ya está abortada. */
function throwIfAborted(signal) {
  if (signal && signal.aborted) throw abortReason(signal);
}

/** Espera interrumpible: se rechaza de inmediato con el motivo de cancelación si la señal se aborta. */
function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(abortReason(signal));
    let onAbort;
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    if (signal) {
      onAbort = () => { clearTimeout(timer); reject(abortReason(signal)); };
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

function parseRetryAfterMs(headerVal) {
  if (!headerVal) return null;
  const seconds = Number(headerVal);
  if (!Number.isNaN(seconds) && seconds >= 0) {
    return Math.min(seconds * 1000, 60000);
  }
  const targetMs = Date.parse(headerVal);
  if (!Number.isNaN(targetMs)) {
    return Math.min(Math.max(0, targetMs - Date.now()), 60000);
  }
  return null;
}

/** Lee la clave desde la variable de entorno declarada por el proveedor (api_key_env o la integrada). */
function getApiKeyForProvider(providerName, providerCfg = null) {
  const envName = apiKeyEnvName(providerName, providerCfg);
  return envName ? (process.env[envName] || '') : '';
}

/**
 * Performs a single HTTP completion call to Google Gemini, Groq, OpenRouter, or Ollama.
 */
async function callSingleProvider({ providerName, providerCfg, systemPrompt, userPrompt, maxTokens, timeoutMs, signal = null }) {
  // Cancelación externa (pérdida del lease): se comprueba antes de abrir la conexión y se enlaza al controlador del fetch.
  throwIfAborted(signal);
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
  const onExternalAbort = () => controller.abort(abortReason(signal));
  if (signal) signal.addEventListener('abort', onExternalAbort, { once: true });
  const startedAt = Date.now();

  try {
    let url;
    const headers = { 'Content-Type': 'application/json' };
    let body;

    if (providerCfg.type === 'gemini') {
      const apiKey = getApiKeyForProvider(providerName, providerCfg);
      if (!apiKey) {
        return { ok: false, status: 401, retryable: false, error: `Missing ${apiKeyEnvName(providerName, providerCfg) || 'API key'}`, usage: NO_USAGE };
      }
      url = `${providerCfg.base_url}/models/${encodeURIComponent(providerCfg.model)}:generateContent`;
      headers['x-goog-api-key'] = apiKey;
      body = {
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
        generationConfig: {
          temperature: 0.2,
          maxOutputTokens: maxTokens || 2048,
          responseMimeType: 'application/json',
        },
      };
    } else if (providerCfg.type === 'openai_compatible') {
      const apiKey = getApiKeyForProvider(providerName, providerCfg);
      if (!apiKey) {
        return { ok: false, status: 401, retryable: false, error: `Missing API key for ${providerName}`, usage: NO_USAGE };
      }
      url = `${providerCfg.base_url}/chat/completions`;
      headers.Authorization = `Bearer ${apiKey}`;
      if (providerName === 'openrouter') {
        headers['HTTP-Referer'] = 'http://localhost:8080';
        headers['X-Title'] = 'n8n-multiagent-council';
      }
      body = {
        model: providerCfg.model,
        temperature: 0.2,
        max_tokens: maxTokens || 2048,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
      };
    } else if (providerCfg.type === 'ollama') {
      url = `${providerCfg.base_url}/api/chat`;
      body = {
        model: providerCfg.model,
        stream: false,
        format: 'json',
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
      };
    } else {
      throw new Error(`Unsupported provider type: ${providerCfg.type}`);
    }

    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    const retryAfterMs = parseRetryAfterMs(res.headers.get('retry-after'));
    const rawBody = await res.text();

    if (!res.ok) {
      const retryable = [429, 500, 502, 503, 504].includes(res.status);
      return {
        ok: false,
        status: res.status,
        retryable,
        retryAfterMs,
        error: `HTTP ${res.status} from ${providerName}: ${rawBody.slice(0, 200)}`,
        latencyMs: Date.now() - startedAt,
      };
    }

    let json;
    try {
      json = JSON.parse(rawBody);
    } catch {
      return {
        ok: false,
        status: res.status,
        retryable: true,
        error: `Non-JSON API envelope from ${providerName}`,
        latencyMs: Date.now() - startedAt,
      };
    }

    const usage = extractUsage(providerCfg.type, json);
    let text = '';
    if (providerCfg.type === 'gemini') {
      text = json?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '';
    } else if (providerCfg.type === 'openai_compatible') {
      text = json?.choices?.[0]?.message?.content || '';
    } else if (providerCfg.type === 'ollama') {
      text = json?.message?.content || '';
    }

    if (!text || text.trim().length === 0) {
      return {
        ok: false,
        status: res.status,
        retryable: true,
        error: `Empty completion text from ${providerName}`,
        latencyMs: Date.now() - startedAt,
        usage,
      };
    }

    return {
      ok: true,
      status: res.status,
      text,
      latencyMs: Date.now() - startedAt,
      usage,
    };
  } catch (err) {
    // Cancelación externa (lease perdido): NO es un fallo del proveedor; se propaga sin contar contra cuota/circuit breaker.
    if (signal && signal.aborted) throw abortReason(signal);
    const isTimeout = timedOut || err.name === 'TimeoutError' || err.name === 'AbortError';
    return {
      ok: false,
      status: isTimeout ? 408 : 503,
      retryable: true,
      error: isTimeout ? `Timeout after ${timeoutMs}ms calling ${providerName}` : err.message,
      latencyMs: Date.now() - startedAt,
    };
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onExternalAbort);
  }
}

/**
 * Registra un intento en la telemetría. Es "best effort" (un fallo de telemetría no tumba la ejecución),
 * pero la pérdida de lease SIEMPRE se propaga para respetar el fencing.
 */
async function recordAttempt(store, entry) {
  if (!store || typeof store.recordTelemetry !== 'function') return;
  try { await store.recordTelemetry(entry); }
  catch (e) { if (e && (e.name === 'LeaseLostError' || e.code === 'LEASE_LOST')) throw e; }
}

/**
 * Executes an agent call with:
 * - Circuit breaker check (CLOSED / OPEN / HALF_OPEN)
 * - Daily quota enforcement (e.g. OpenRouter 50 RPD counting failures)
 * - Limited retries (max 3) with exponential backoff [2000, 5000, 15000] & Retry-After
 * - JSON schema validation (malformed JSON triggers retry/fallback)
 * - Automatic provider fallback chain
 * - Telemetría real por intento (tokens reportados por el proveedor, latencia, HTTP, reintento, proveedor/modelo)
 */
async function executeWithResilience({
  executionId,
  stage,
  agent = null,
  providerChain,
  config,
  store,
  systemPrompt,
  userPrompt,
  schema,
  maxTokens,
  signal = null,
}) {
  throwIfAborted(signal);
  const agentName = agent || stage;
  const backoff = config.execution.backoff_ms || [2000, 5000, 15000];
  const maxRetries = config.execution.max_retries ?? 3;
  const threshold = config.execution.circuit_breaker_threshold ?? 3;
  const cooldownSec = config.execution.circuit_breaker_cooldown_sec ?? 300;
  const timeoutMs = config.execution.request_timeout_ms ?? 120000;

  let totalRetriesUsed = 0;
  const attemptsLog = [];
  const usageList = [];
  let chainIndex = -1;

  for (const providerName of providerChain) {
    chainIndex++;
    throwIfAborted(signal);
    const providerCfg = config.providers[providerName];
    if (!providerCfg || !providerCfg.enabled) {
      attemptsLog.push({ provider: providerName, skipped: true, reason: 'provider_disabled' });
      continue;
    }

    // Clave ausente = error de CONFIGURACIÓN: no consume cuota, no cuenta como fallo y no abre el circuit breaker.
    if (providerRequiresKey(providerCfg) && !getApiKeyForProvider(providerName, providerCfg)) {
      await store.appendEvent({ execution_id: executionId, stage, provider: providerName, model: providerCfg.model, event_type: 'provider_misconfigured',
        message: `API key ausente para ${providerName}; proveedor omitido sin consumir cuota ni afectar el circuit breaker.` });
      attemptsLog.push({ provider: providerName, skipped: true, reason: 'missing_api_key' });
      continue;
    }

    const dailyLimit = providerCfg.free_tier_limits?.rpd ?? null;
    const health = await store.getProviderHealth(providerName, dailyLimit);

    // 1. Daily quota check (critical for OpenRouter 50 RPD)
    if (health.daily_limit !== null && health.daily_requests >= health.daily_limit) {
      await store.appendEvent({
        execution_id: executionId,
        stage,
        provider: providerName,
        model: providerCfg.model,
        event_type: 'quota_exhausted',
        message: `Daily quota reached (${health.daily_requests}/${health.daily_limit}) for ${providerName}; switching to fallback.`,
      });
      attemptsLog.push({ provider: providerName, skipped: true, reason: 'daily_quota_exhausted' });
      continue;
    }

    // 2. Circuit breaker check
    if (health.circuit_state === 'OPEN' && health.opened_until) {
      if (Date.now() < Date.parse(health.opened_until)) {
        await store.appendEvent({
          execution_id: executionId,
          stage,
          provider: providerName,
          model: providerCfg.model,
          event_type: 'circuit_open_skip',
          message: `Circuit breaker OPEN for ${providerName} until ${health.opened_until}; skipping.`,
        });
        attemptsLog.push({ provider: providerName, skipped: true, reason: 'circuit_open' });
        continue;
      }
      await store.updateProviderHealth(providerName, { circuit_state: 'HALF_OPEN' });
    }

    // 3. Attempt loop with bounded retries + backoff
    let lastRetryAfterMs = 0;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      throwIfAborted(signal);
      // INTEGRACIÓN: reserva atómica de cuota (check + incremento en una sola operación).
      // Las llamadas fallidas también cuentan (OpenRouter las descuenta del límite diario).
      const reservation = await store.reserveProviderCall(providerName, dailyLimit);
      if (!reservation.allowed) {
        attemptsLog.push({ provider: providerName, skipped: true, reason: 'daily_quota_exhausted_mid_retry' });
        break;
      }

      if (attempt > 0) {
        const waitMs = Math.max(backoff[Math.min(attempt - 1, backoff.length - 1)] || 2000, lastRetryAfterMs || 0);
        await store.appendEvent({
          execution_id: executionId,
          stage,
          provider: providerName,
          model: providerCfg.model,
          event_type: 'retry_wait',
          message: `Waiting ${waitMs}ms before retry ${attempt}/${maxRetries} on ${providerName}.`,
        });
        await sleep(waitMs, signal);
        totalRetriesUsed++;
      }

      const callRes = await callSingleProvider({
        providerName,
        providerCfg,
        systemPrompt,
        userPrompt,
        maxTokens,
        timeoutMs,
        signal,
      });
      throwIfAborted(signal);
      const usage = callRes.usage || NO_USAGE;
      if (callRes.usage) usageList.push(usage);
      const telemetryBase = {
        execution_id: executionId, stage, agent: agentName, provider: providerName, model: providerCfg.model,
        attempt: attempt + 1, chain_index: chainIndex, is_retry: attempt > 0, latency_ms: callRes.latencyMs ?? null,
        http_status: callRes.status ?? null, retry_after_ms: callRes.retryAfterMs ?? null,
        prompt_tokens: usage.prompt_tokens, completion_tokens: usage.completion_tokens, total_tokens: usage.total_tokens,
        usage_available: Boolean(usage.available), metadata: usage.extra ? { usage_extra: usage.extra } : {},
      };

      if (!callRes.ok) {
        lastRetryAfterMs = callRes.retryAfterMs || 0;
        // INTEGRACIÓN: contador de fallos y apertura del circuito en una sola sentencia atómica
        const rec = await store.recordProviderFailure(providerName, { threshold, cooldownSec, error: callRes.error });
        const shouldOpen = Boolean(rec && rec.opened);
        await store.appendEvent({
          execution_id: executionId,
          stage,
          provider: providerName,
          model: providerCfg.model,
          event_type: 'provider_error',
          http_status: callRes.status,
          message: callRes.error,
        });
        await recordAttempt(store, { ...telemetryBase, success: false, outcome: callRes.status === 408 ? 'timeout' : 'http_error', error_message: String(callRes.error || '').slice(0, 300) });
        attemptsLog.push({ provider: providerName, attempt, ok: false, status: callRes.status, error: callRes.error });

        if (!callRes.retryable || shouldOpen || attempt === maxRetries) {
          break;
        }
        continue;
      }

      // 4. Validate JSON against strict schema
      const validation = parseAndValidateAgentOutput(callRes.text, schema);
      if (!validation.valid) {
        const errMsg = `Invalid JSON schema output from ${providerName}: ${validation.errors.join('; ')}`;
        await store.appendEvent({
          execution_id: executionId,
          stage,
          provider: providerName,
          model: providerCfg.model,
          event_type: 'json_validation_error',
          http_status: callRes.status,
          message: errMsg,
        });
        // La llamada consumió tokens reales aunque la salida no sea válida: se registra con su uso.
        await recordAttempt(store, { ...telemetryBase, success: false, outcome: 'schema_invalid', error_message: errMsg.slice(0, 300) });
        attemptsLog.push({ provider: providerName, attempt, ok: false, status: callRes.status, error: errMsg });
        if (attempt === maxRetries) {
          break;
        }
        continue;
      }

      // Success! Reset circuit breaker
      await store.recordProviderSuccess(providerName);
      await recordAttempt(store, { ...telemetryBase, success: true, outcome: 'success', error_message: null });
      await store.appendEvent({
        execution_id: executionId,
        stage,
        provider: providerName,
        model: providerCfg.model,
        event_type: 'stage_provider_success',
        http_status: callRes.status,
        message: `${stage} completed by ${providerName}/${providerCfg.model} in ${callRes.latencyMs}ms`,
        metadata: { normalized_from_markdown: validation.normalized, latency_ms: callRes.latencyMs },
      });

      return {
        ok: true,
        provider: providerName,
        model: providerCfg.model,
        data: validation.data,
        retriesUsed: totalRetriesUsed,
        latencyMs: callRes.latencyMs,
        usage,
        usageTotals: aggregateUsage(usageList),
        fallbackUsed: chainIndex > 0,
        chainIndex,
        attemptsLog,
      };
    }
  }

  return {
    ok: false,
    provider: null,
    model: null,
    data: null,
    retriesUsed: totalRetriesUsed,
    usageTotals: aggregateUsage(usageList),
    error: `All providers in chain [${providerChain.join(' -> ')}] failed for stage ${stage}`,
    attemptsLog,
  };
}

module.exports = {
  executeWithResilience,
  callSingleProvider,
  sleep,
  throwIfAborted,
  parseRetryAfterMs,
  getApiKeyForProvider,
};
