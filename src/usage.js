'use strict';

/**
 * Extracción y normalización del uso REAL de tokens devuelto por cada proveedor.
 * Regla: solo se reportan valores que el proveedor entregó. Nunca se estima.
 * Si el proveedor no devuelve uso, todos los campos son null y available=false.
 */
const NONE = Object.freeze({ prompt_tokens: null, completion_tokens: null, total_tokens: null, available: false, extra: null });

const asCount = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && Number.isInteger(v) ? v : null);

function finish(prompt, completion, total, extra = null) {
  if (prompt === null && completion === null && total === null) return { ...NONE };
  // El total solo se deriva por suma cuando el proveedor entregó ambos componentes y no entregó total (Ollama).
  const t = total !== null ? total : (prompt !== null && completion !== null ? prompt + completion : null);
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: t, available: true, extra };
}

/** @param {string} providerType gemini | openai_compatible | ollama @param {object} json respuesta JSON del proveedor */
function extractUsage(providerType, json) {
  if (!json || typeof json !== 'object') return { ...NONE };
  if (providerType === 'gemini') {
    const u = json.usageMetadata;
    if (!u || typeof u !== 'object') return { ...NONE };
    const thoughts = asCount(u.thoughtsTokenCount);
    return finish(asCount(u.promptTokenCount), asCount(u.candidatesTokenCount), asCount(u.totalTokenCount), thoughts !== null ? { thoughts_tokens: thoughts } : null);
  }
  if (providerType === 'openai_compatible') {
    const u = json.usage;
    if (!u || typeof u !== 'object') return { ...NONE };
    return finish(asCount(u.prompt_tokens), asCount(u.completion_tokens), asCount(u.total_tokens));
  }
  if (providerType === 'ollama') {
    return finish(asCount(json.prompt_eval_count), asCount(json.eval_count), null);
  }
  return { ...NONE };
}

/** Suma segura de varios intentos: solo cuenta los que tienen dato; informa cuántos faltan. */
function aggregateUsage(list) {
  const withUsage = list.filter((u) => u && u.available);
  const sum = (k) => withUsage.reduce((a, u) => a + (u[k] ?? 0), 0);
  return {
    prompt_tokens: withUsage.length ? sum('prompt_tokens') : null,
    completion_tokens: withUsage.length ? sum('completion_tokens') : null,
    total_tokens: withUsage.length ? sum('total_tokens') : null,
    attempts_with_usage: withUsage.length,
    attempts_total: list.length,
    complete: withUsage.length === list.length && list.length > 0,
  };
}

module.exports = { extractUsage, aggregateUsage, NONE };
