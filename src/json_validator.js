'use strict';

/**
 * Safely extracts a JSON object from raw LLM output.
 * Handles markdown fences (```json ... ```) and surrounding prose,
 * and rejects empty or malformed payloads.
 */
function extractJsonSafely(rawText) {
  if (typeof rawText !== 'string' || rawText.trim().length === 0) {
    return { ok: false, error: 'Empty response from provider', value: null };
  }

  const trimmed = rawText.trim();

  // 1. Direct parse
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { ok: true, value: parsed, normalizedFromMarkdown: false };
    }
  } catch {
    // Fall through to fence/brace extraction
  }

  // 2. Markdown code fence extraction
  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  if (fenceMatch && fenceMatch[1]) {
    try {
      const parsed = JSON.parse(fenceMatch[1].trim());
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return { ok: true, value: parsed, normalizedFromMarkdown: true };
      }
    } catch {
      // Fall through to balanced-brace extraction
    }
  }

  // 3. Balanced top-level JSON object extraction
  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    const candidate = trimmed.slice(firstBrace, lastBrace + 1);
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return { ok: true, value: parsed, normalizedFromMarkdown: true };
      }
    } catch (err) {
      return { ok: false, error: `Malformed JSON: ${err.message}`, value: null };
    }
  }

  return { ok: false, error: 'No valid JSON object found in model output', value: null };
}

/**
 * Validates a parsed value recursively against a JSON Schema subset.
 */
function validateAgainstSchema(data, schema, pathPrefix = '$') {
  const errors = [];
  if (!schema || typeof schema !== 'object') {
    return errors;
  }

  if (schema.type === 'object') {
    if (typeof data !== 'object' || data === null || Array.isArray(data)) {
      errors.push(`${pathPrefix}: expected object`);
      return errors;
    }
    for (const reqField of schema.required || []) {
      if (!(reqField in data) || data[reqField] === undefined || data[reqField] === null) {
        errors.push(`${pathPrefix}.${reqField}: missing required field`);
      }
    }
    const props = schema.properties || {};
    for (const [key, propSchema] of Object.entries(props)) {
      if (key in data && data[key] !== undefined && data[key] !== null) {
        errors.push(...validateAgainstSchema(data[key], propSchema, `${pathPrefix}.${key}`));
      }
    }
  } else if (schema.type === 'array') {
    if (!Array.isArray(data)) {
      errors.push(`${pathPrefix}: expected array`);
      return errors;
    }
    if (schema.items) {
      data.forEach((item, idx) => {
        errors.push(...validateAgainstSchema(item, schema.items, `${pathPrefix}[${idx}]`));
      });
    }
  } else if (schema.type === 'string') {
    if (typeof data !== 'string') {
      errors.push(`${pathPrefix}: expected string`);
      return errors;
    }
    if (schema.minLength !== undefined && data.trim().length < schema.minLength) {
      errors.push(`${pathPrefix}: string shorter than minLength ${schema.minLength}`);
    }
    if (schema.enum && !schema.enum.includes(data)) {
      errors.push(`${pathPrefix}: value "${data}" not in enum [${schema.enum.join(', ')}]`);
    }
  } else if (schema.type === 'number') {
    if (typeof data !== 'number' || Number.isNaN(data)) {
      errors.push(`${pathPrefix}: expected number`);
      return errors;
    }
    if (schema.minimum !== undefined && data < schema.minimum) {
      errors.push(`${pathPrefix}: ${data} < minimum ${schema.minimum}`);
    }
    if (schema.maximum !== undefined && data > schema.maximum) {
      errors.push(`${pathPrefix}: ${data} > maximum ${schema.maximum}`);
    }
  }

  return errors;
}

function parseAndValidateAgentOutput(rawText, schema) {
  const extracted = extractJsonSafely(rawText);
  if (!extracted.ok) {
    return { valid: false, errors: [extracted.error], data: null, normalized: false };
  }

  let data = extracted.value;

  // Normalize string array properties if model returned objects or numbers instead of strings
  if (schema && schema.properties && typeof data === 'object' && data !== null) {
    for (const [propName, propSchema] of Object.entries(schema.properties)) {
      if (propSchema.type === 'array' && propSchema.items && propSchema.items.type === 'string' && Array.isArray(data[propName])) {
        data[propName] = data[propName].map(item => {
          if (typeof item === 'string') return item;
          if (item && typeof item === 'object') {
            return item.requirement || item.description || item.text || item.title || JSON.stringify(item);
          }
          return String(item);
        });
      }
    }
  }

  const schemaErrors = validateAgainstSchema(data, schema);
  if (schemaErrors.length > 0) {
    return { valid: false, errors: schemaErrors, data: null, normalized: extracted.normalizedFromMarkdown };
  }
  return { valid: true, errors: [], data, normalized: extracted.normalizedFromMarkdown };
}

module.exports = {
  extractJsonSafely,
  validateAgainstSchema,
  parseAndValidateAgentOutput,
};
