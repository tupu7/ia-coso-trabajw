'use strict';

/**
 * Gestión segura de proveedores y agentes sobre config/models.json.
 * - Nunca recibe, almacena ni devuelve valores de claves API: solo el NOMBRE de la variable de entorno (api_key_env).
 * - Escritura atómica (tmp + fsync + rename) con respaldo con marca de tiempo antes de cada modificación.
 * - Validación de tipos, identificadores, URLs (anti-SSRF) y rutas de fallback contra proveedores habilitados.
 */
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const dns = require('node:dns').promises;
const crypto = require('node:crypto');
const { resolveConfigPath, readRawConfig, loadConfig, apiKeyEnvName, providerRequiresKey, loadPrompt } = require('./config_loader');
const { CORE_AGENT_IDS, CORE_PROMPT_FILES, CATEGORIES, TOOL_CATALOG, effectiveSpecialist, validateSpecialist } = require('./specialists');

const PROVIDER_TYPES = ['gemini', 'openai_compatible', 'ollama'];
const ID_RE = /^[a-z][a-z0-9_]{1,31}$/;
const AGENT_ID_RE = /^[a-z][a-z0-9_]{2,47}$/;
const ENV_RE = /^[A-Z][A-Z0-9_]{2,63}$/;
const RESERVED_PROVIDER_IDS = new Set(['__proto__', 'constructor', 'prototype', 'test', 'all', 'none']);
// Variables de entorno que NUNCA pueden usarse como api_key_env: enviarían secretos del gateway a una URL arbitraria.
const FORBIDDEN_ENV = /^(GATEWAY_API_TOKEN|INTERNAL_API_TOKEN|DASHBOARD_PASSWORD(_HASH)?|DATABASE_URL|PG.*|POSTGRES.*|PATH|HOME|USER|SHELL|NODE_.*|NPM_.*|AWS_.*|AZURE_.*|GCP_.*|GOOGLE_APPLICATION_CREDENTIALS|SSH_.*|GITHUB_.*|GH_.*|N8N_.*|.*(PASSWORD|PASSPHRASE|PRIVATE_KEY).*)$/;
const SECRET_FIELD = /(api[_-]?key$|secret|password|bearer|authorization)/i;

class ConfigError extends Error {
  constructor(message, status = 400, details = null) { super(message); this.name = 'ConfigError'; this.status = status; this.details = details; }
}

// ---------------- URL / SSRF ----------------
function ipv4ToInt(ip) { return ip.split('.').reduce((a, o) => (a << 8) + Number(o), 0) >>> 0; }
function inCidr4(ip, base, bits) { const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0; return (ipv4ToInt(ip) & mask) === (ipv4ToInt(base) & mask); }
const PRIVATE_V4 = [['10.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16], ['127.0.0.0', 8], ['100.64.0.0', 10]];
const ALWAYS_BLOCKED_V4 = [['0.0.0.0', 8], ['169.254.0.0', 16], ['224.0.0.0', 4], ['240.0.0.0', 4]]; // incluye metadatos cloud 169.254.169.254
function expandV6(ip) {
  let h = ip.toLowerCase().replace(/^\[|\]$/g, ''); if (h.includes('%')) h = h.split('%')[0];
  const v4 = h.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (v4) { const n = ipv4ToInt(v4[1]); h = h.replace(v4[1], `${((n >>> 16) & 0xffff).toString(16)}:${(n & 0xffff).toString(16)}`); }
  const [l, r] = h.split('::'); const L = l ? l.split(':') : []; const R = r !== undefined && r ? r.split(':') : [];
  const fill = h.includes('::') ? Array(8 - L.length - R.length).fill('0') : [];
  return [...L, ...fill, ...R].map((g) => parseInt(g || '0', 16));
}
/** Clasifica una IP literal: 'blocked' (siempre), 'private' (loopback/red privada) o 'public'. */
function classifyIp(ip) {
  const clean = ip.replace(/^\[|\]$/g, '');
  if (net.isIPv4(clean)) {
    if (ALWAYS_BLOCKED_V4.some(([b, n]) => inCidr4(clean, b, n))) return 'blocked';
    if (PRIVATE_V4.some(([b, n]) => inCidr4(clean, b, n))) return 'private';
    return 'public';
  }
  if (net.isIPv6(clean)) {
    const g = expandV6(clean);
    if (g.every((x) => x === 0)) return 'blocked';
    if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) return classifyIp(`${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`); // IPv4 mapeada
    if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return 'private';
    if ((g[0] & 0xffc0) === 0xfe80) return 'blocked'; // link-local
    if ((g[0] & 0xfe00) === 0xfc00) return 'private'; // ULA
    if ((g[0] & 0xff00) === 0xff00) return 'blocked'; // multicast
    return 'public';
  }
  return 'public';
}
const BLOCKED_HOSTS = /^(metadata\.google\.internal|metadata|instance-data)$/i;

/**
 * Valida una base_url de proveedor. Devuelve { url, warnings }. Lanza ConfigError si es insegura.
 * - https obligatorio (http solo para ollama o allowPrivate de pruebas).
 * - Sin credenciales embebidas, sin query ni fragmento.
 * - Sin hosts internos/loopback/metadatos salvo ollama (local) o allowPrivate (pruebas aisladas).
 */
function validateProviderUrl(raw, type, { allowPrivate = false } = {}) {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 300) throw new ConfigError('base_url es obligatoria (máx. 300 caracteres)');
  let u; try { u = new URL(raw.trim()); } catch { throw new ConfigError('base_url no es una URL válida'); }
  const local = type === 'ollama' || allowPrivate;
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) throw new ConfigError('base_url debe usar https:// (http:// solo para ollama local)');
  if (u.username || u.password) throw new ConfigError('base_url no puede contener credenciales');
  if (u.search || u.hash) throw new ConfigError('base_url no puede contener query string ni fragmento');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (BLOCKED_HOSTS.test(host)) throw new ConfigError('Host no permitido (metadatos de nube)');
  if (net.isIP(host)) {
    const c = classifyIp(host);
    if (c === 'blocked') throw new ConfigError('Dirección IP no permitida (link-local, metadatos, multicast o no especificada)');
    if (c === 'private' && !local) throw new ConfigError('Dirección IP privada/loopback no permitida para este tipo de proveedor');
  } else {
    if (/(^|\.)localhost$/i.test(host) && !local) throw new ConfigError('localhost no permitido para este tipo de proveedor');
    if (/\.(internal|local|lan|home|corp)$/i.test(host) && !local) throw new ConfigError('Host interno no permitido para este tipo de proveedor');
    if (!host.includes('.') && !local) throw new ConfigError('Hostname de una sola etiqueta no permitido para este tipo de proveedor');
  }
  const pathname = u.pathname.replace(/\/+$/, '');
  return { url: `${u.protocol}//${u.host}${pathname}`, hostname: host, warnings: [] };
}

/** Resolución DNS best-effort: rechaza hostnames que resuelven a IP interna/bloqueada (anti rebinding en configuración). */
async function checkDnsResolution(hostname, type, { allowPrivate = false, lookup = null } = {}) {
  if (net.isIP(hostname)) return { warnings: [] };
  const local = type === 'ollama' || allowPrivate;
  try {
    const addrs = await (lookup ? lookup(hostname) : dns.lookup(hostname, { all: true }));
    for (const a of addrs) {
      const c = classifyIp(a.address);
      if (c === 'blocked' || (c === 'private' && !local)) throw new ConfigError(`El host resuelve a una dirección no permitida (${c})`);
    }
    return { warnings: [] };
  } catch (e) {
    if (e instanceof ConfigError) throw e;
    return { warnings: [`DNS no verificable en este momento (${e.code || 'error'}); la URL se validó solo por sintaxis`] };
  }
}

function redactUrl(raw) {
  try { const u = new URL(raw); return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, '')}`; } catch { return 'INVALID_URL'; }
}

// ---------------- Escritura atómica con respaldo ----------------
let writeChain = Promise.resolve();
const versionOf = (text) => crypto.createHash('sha256').update(text).digest('hex').slice(0, 16);

function writeConfigAtomic(configPath, raw) {
  const task = writeChain.then(() => {
    const dir = path.dirname(configPath);
    let backup = null;
    if (fs.existsSync(configPath)) {
      const bdir = path.join(dir, 'backups'); fs.mkdirSync(bdir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      backup = path.join(bdir, `${path.basename(configPath, '.json')}.${stamp}.${crypto.randomBytes(3).toString('hex')}.json`);
      fs.copyFileSync(configPath, backup);
    }
    const text = `${JSON.stringify(raw, null, 2)}\n`;
    const tmp = `${configPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    const fd = fs.openSync(tmp, 'w'); try { fs.writeSync(fd, text); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, configPath);
    return { backup: backup ? path.basename(backup) : null, version: versionOf(text) };
  });
  writeChain = task.catch(() => {});
  return task;
}

// ---------------- Validación global ----------------
function validateWholeConfig(raw) {
  const errors = [];
  if (!raw || typeof raw !== 'object' || !raw.providers || !raw.agents || !raw.execution) return ['Estructura inválida: se requieren providers, agents y execution'];
  for (const [id, p] of Object.entries(raw.providers)) {
    if (!PROVIDER_TYPES.includes(p.type)) errors.push(`Proveedor ${id}: tipo inválido ${p.type}`);
    if (!p.base_url) errors.push(`Proveedor ${id}: falta base_url`);
    if (!p.model) errors.push(`Proveedor ${id}: falta model`);
    if (providerRequiresKey(p) && !apiKeyEnvName(id, p)) errors.push(`Proveedor ${id}: falta api_key_env`);
  }
  for (const id of CORE_AGENT_IDS) if (!raw.agents[id]) errors.push(`Falta el agente central ${id}`);
  for (const [id, a] of Object.entries(raw.agents)) {
    if (!a.primary || !raw.providers[a.primary]) errors.push(`Agente ${id}: primary inexistente (${a.primary})`);
    for (const f of a.fallback || []) if (!raw.providers[f]) errors.push(`Agente ${id}: fallback inexistente (${f})`);
    if (a.enabled !== false && a.primary && raw.providers[a.primary] && raw.providers[a.primary].enabled === false) errors.push(`Agente ${id}: su proveedor primario ${a.primary} está deshabilitado`);
  }
  return errors;
}

const ctxOf = (opts) => ({ configPath: resolveConfigPath(opts.configOverrides || {}), allowPrivate: Boolean(opts.allowPrivateProviderUrls), lookup: opts.dnsLookup || null });

function rejectSecrets(body) {
  for (const k of Object.keys(body || {})) {
    if (k !== 'api_key_env' && SECRET_FIELD.test(k)) throw new ConfigError(`El campo "${k}" no está permitido: las claves API nunca se envían ni se guardan; use api_key_env con el nombre de la variable de entorno.`);
  }
}
function pickAllowed(body, allowed) {
  for (const k of Object.keys(body || {})) if (!allowed.includes(k)) throw new ConfigError(`Campo no permitido: ${k}`);
}
function validateLimits(v) {
  if (v === undefined) return undefined;
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new ConfigError('free_tier_limits debe ser un objeto');
  const out = {};
  for (const [k, val] of Object.entries(v)) {
    if (!['rpm', 'rpd', 'daily_tokens'].includes(k)) throw new ConfigError(`free_tier_limits.${k} no permitido (rpm, rpd, daily_tokens)`);
    if (!Number.isInteger(val) || val < 1 || val > 1e9) throw new ConfigError(`free_tier_limits.${k} debe ser un entero positivo`);
    out[k] = val;
  }
  return out;
}
function validateEnvName(name, type) {
  if (name === undefined || name === null || name === '') { if (type !== 'ollama') throw new ConfigError('api_key_env es obligatorio para este tipo de proveedor'); return null; }
  if (typeof name !== 'string' || !ENV_RE.test(name)) throw new ConfigError('api_key_env debe ser un nombre de variable en MAYÚSCULAS (A-Z, 0-9, _; 3-64)');
  if (FORBIDDEN_ENV.test(name)) throw new ConfigError('api_key_env no puede referenciar variables sensibles del sistema');
  return name;
}
function validateModel(m) {
  if (typeof m !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:/\-@]{0,127}$/.test(m)) throw new ConfigError('model inválido (1-128 caracteres alfanuméricos y . _ : / - @)');
  return m;
}

// ---------------- Proveedores ----------------
function envStatus(id, p, env) {
  if (!providerRequiresKey(p)) return 'NOT_REQUIRED';
  const name = apiKeyEnvName(id, p);
  return name && env[name] ? 'CONFIGURED' : 'MISSING';
}

/** Vista segura de proveedores: nunca incluye claves. Los datos desconocidos se muestran como UNKNOWN. */
async function listProviders({ store, opts = {}, env = process.env }) {
  const { configPath } = ctxOf(opts);
  const raw = readRawConfig(configPath); const effective = loadConfig(opts.configOverrides || {});
  const items = [];
  for (const [id, p] of Object.entries(raw.providers)) {
    const eff = effective.providers[id] || p;
    let h = null; try { h = await store.getProviderHealth(id, p.free_tier_limits?.rpd ?? null); } catch { h = null; }
    const stored = (v) => (v === undefined || v === null ? null : v);
    items.push({
      id, label: p.label || id, enabled: p.enabled !== false, type: p.type,
      model: eff.model, model_source: eff.model !== p.model ? 'env_override' : 'config', base_url: redactUrl(eff.base_url), base_url_source: eff.base_url !== p.base_url ? 'env_override' : 'config',
      api_key_env: apiKeyEnvName(id, p), credential_status: envStatus(id, p, env),
      circuit_state: h ? h.circuit_state : 'UNKNOWN', consecutive_failures: h ? h.consecutive_failures : 'UNKNOWN',
      circuit_opened_until: h ? stored(h.opened_until) : null,
      daily_requests: h ? h.daily_requests : 'UNKNOWN', daily_limit: p.free_tier_limits?.rpd ?? 'UNKNOWN', limits_source: p.free_tier_limits ? 'user_configured' : 'NOT AVAILABLE', limits: p.free_tier_limits || null,
      last_error: h ? stored(h.last_error) : null, last_error_at: h ? stored(h.last_error_at) : null, last_success_at: h ? stored(h.last_success_at) : null,
      availability: 'NOT_CHECKED', // ENABLED != AVAILABLE; la disponibilidad solo se conoce con una prueba explícita
      used_by_agents: Object.entries(raw.agents).filter(([, a]) => a.primary === id || (a.fallback || []).includes(id)).map(([a]) => a),
    });
  }
  return { providers: items, config_version: versionOf(fs.readFileSync(configPath, 'utf8')) };
}

async function mutate(opts, fn, ifVersion) {
  const { configPath } = ctxOf(opts);
  const text = fs.readFileSync(configPath, 'utf8');
  if (ifVersion && ifVersion !== versionOf(text)) throw new ConfigError('La configuración cambió desde que la leyó (config_version); recargue e intente de nuevo', 409);
  const raw = JSON.parse(text);
  const result = await fn(raw);
  const errs = validateWholeConfig(raw);
  if (errs.length) throw new ConfigError('La configuración resultante es inválida', 422, errs);
  const w = await writeConfigAtomic(configPath, raw);
  return { ...result, backup: w.backup, config_version: w.version };
}

async function createProvider({ body, opts = {} }) {
  rejectSecrets(body); pickAllowed(body, ['id', 'type', 'base_url', 'model', 'enabled', 'api_key_env', 'free_tier_limits', 'label']);
  const id = body.id;
  if (typeof id !== 'string' || !ID_RE.test(id) || RESERVED_PROVIDER_IDS.has(id)) throw new ConfigError('id inválido (minúsculas, dígitos y _; 2-32; empieza por letra)');
  if (!PROVIDER_TYPES.includes(body.type)) throw new ConfigError(`type debe ser uno de: ${PROVIDER_TYPES.join(', ')} (los servicios que no son modelos de lenguaje no se registran aquí)`);
  const { allowPrivate, lookup } = ctxOf(opts);
  const urlRes = validateProviderUrl(body.base_url, body.type, { allowPrivate });
  const dnsRes = await checkDnsResolution(urlRes.hostname, body.type, { allowPrivate, lookup });
  const entry = { enabled: body.enabled !== false, type: body.type, base_url: urlRes.url, model: validateModel(body.model) };
  const envName = validateEnvName(body.api_key_env, body.type); if (envName) entry.api_key_env = envName;
  if (body.label !== undefined) { if (typeof body.label !== 'string' || body.label.length > 60) throw new ConfigError('label inválido (máx. 60)'); entry.label = body.label; }
  const lim = validateLimits(body.free_tier_limits); if (lim) entry.free_tier_limits = lim;
  const out = await mutate(opts, (raw) => {
    if (raw.providers[id]) throw new ConfigError(`El proveedor ${id} ya existe`, 409);
    raw.providers[id] = entry; return { id };
  }, body.if_version);
  return { ...out, warnings: [...urlRes.warnings, ...dnsRes.warnings] };
}

async function updateProvider({ id, body, opts = {} }) {
  rejectSecrets(body); pickAllowed(body, ['base_url', 'model', 'enabled', 'api_key_env', 'free_tier_limits', 'label', 'if_version', 'type']);
  if (body.type !== undefined) throw new ConfigError('type es inmutable; cree un proveedor nuevo');
  const { allowPrivate, lookup } = ctxOf(opts);
  let urlRes = null; let dnsRes = { warnings: [] };
  return mutate(opts, async (raw) => {
    const p = raw.providers[id]; if (!p) throw new ConfigError(`Proveedor inexistente: ${id}`, 404);
    if (body.base_url !== undefined) { urlRes = validateProviderUrl(body.base_url, p.type, { allowPrivate }); dnsRes = await checkDnsResolution(urlRes.hostname, p.type, { allowPrivate, lookup }); p.base_url = urlRes.url; }
    if (body.model !== undefined) p.model = validateModel(body.model);
    if (body.api_key_env !== undefined) { const n = validateEnvName(body.api_key_env, p.type); if (n) p.api_key_env = n; else delete p.api_key_env; }
    if (body.label !== undefined) { if (typeof body.label !== 'string' || body.label.length > 60) throw new ConfigError('label inválido (máx. 60)'); p.label = body.label; }
    if (body.free_tier_limits !== undefined) p.free_tier_limits = validateLimits(body.free_tier_limits);
    if (body.enabled !== undefined) {
      if (typeof body.enabled !== 'boolean') throw new ConfigError('enabled debe ser booleano');
      if (!body.enabled) {
        const blocking = Object.entries(raw.agents).filter(([, a]) => a.enabled !== false && a.primary === id).map(([a]) => a);
        if (blocking.length) throw new ConfigError(`No se puede deshabilitar ${id}: es el proveedor primario de agentes habilitados (${blocking.join(', ')}). Reasígnelos primero.`, 409, blocking);
      }
      p.enabled = body.enabled;
    }
    return { id, warnings: [...(urlRes ? urlRes.warnings : []), ...dnsRes.warnings] };
  }, body.if_version);
}

// ---------------- Agentes ----------------
function validateRoute(raw, primary, fallback, { grandfathered = [] } = {}) {
  if (typeof primary !== 'string' || !raw.providers[primary]) throw new ConfigError(`primary inexistente: ${primary}`);
  if (raw.providers[primary].enabled === false) throw new ConfigError(`primary deshabilitado: ${primary}`);
  if (!Array.isArray(fallback) || fallback.length > 6) throw new ConfigError('fallback debe ser una lista (máx. 6)');
  const seen = new Set([primary]);
  for (const f of fallback) {
    if (typeof f !== 'string' || !raw.providers[f]) throw new ConfigError(`fallback inexistente: ${f}`);
    if (seen.has(f)) throw new ConfigError(`fallback duplicado o igual al primary: ${f}`);
    seen.add(f);
    // Las rutas NUEVAS deben apuntar a proveedores habilitados; las ya existentes se toleran (el motor omite deshabilitados).
    if (raw.providers[f].enabled === false && !grandfathered.includes(f)) throw new ConfigError(`fallback deshabilitado: ${f}`);
  }
}
const strList = (v, name, max = 20, len = 300) => {
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || v.length > max || v.some((x) => typeof x !== 'string' || !x.trim() || x.length > len)) throw new ConfigError(`${name} debe ser una lista de textos (máx. ${max} elementos de ${len} caracteres)`);
  return v;
};
const text = (v, name, min, max) => { if (typeof v !== 'string' || v.trim().length < min || v.length > max) throw new ConfigError(`${name} inválido (${min}-${max} caracteres)`); return v; };
const maxTok = (v) => { if (!Number.isInteger(v) || v < 256 || v > 32768) throw new ConfigError('max_tokens debe ser un entero entre 256 y 32768'); return v; };

function agentView(id, a, raw, config) {
  const core = CORE_AGENT_IDS.includes(id);
  let instructions = null; let instructionsSource = 'config';
  if (core) { try { instructions = loadPrompt(CORE_PROMPT_FILES[id]); instructionsSource = `prompts/${CORE_PROMPT_FILES[id]} (solo lectura)`; } catch { instructions = null; instructionsSource = 'UNAVAILABLE'; } }
  const spec = core ? null : effectiveSpecialist(id, a);
  if (!core) instructions = spec.system_instructions;
  return {
    id, kind: core ? 'core' : 'specialist', name: (a.name || (spec && spec.name)) || id, purpose: (a.purpose || (spec && spec.purpose)) || null,
    responsibilities: a.responsibilities || (spec && spec.responsibilities) || [], system_instructions: instructions, system_instructions_source: instructionsSource,
    primary: a.primary, fallback: a.fallback || [], max_tokens: a.max_tokens, enabled: a.enabled !== false, role: a.role || null,
    category: core ? 'core' : spec.category, execution_mechanism: core ? 'pipeline_stage' : spec.execution_mechanism,
    required_external_tools: core ? [] : spec.required_external_tools, builtin_definition: core ? null : spec.builtin,
    registry_issues: core ? [] : validateSpecialist(id, a, config), executable: core ? true : validateSpecialist(id, a, config).length === 0 && a.enabled !== false,
  };
}

function listAgents({ opts = {} }) {
  const { configPath } = ctxOf(opts);
  const raw = readRawConfig(configPath); const config = loadConfig(opts.configOverrides || {});
  return { agents: Object.entries(raw.agents).map(([id, a]) => agentView(id, a, raw, config)), categories: CATEGORIES, tools: Object.entries(TOOL_CATALOG).map(([id, t]) => ({ id, label: t.label, available: Boolean(t.adapter) })), config_version: versionOf(fs.readFileSync(configPath, 'utf8')) };
}

const AGENT_FIELDS = ['name', 'purpose', 'responsibilities', 'system_instructions', 'primary', 'fallback', 'max_tokens', 'enabled', 'category', 'required_external_tools', 'if_version'];
function applyAgentFields(raw, id, a, body, core) {
  if (body.name !== undefined) a.name = text(body.name, 'name', 2, 80);
  if (body.purpose !== undefined) a.purpose = text(body.purpose, 'purpose', 5, 400);
  if (body.responsibilities !== undefined) a.responsibilities = strList(body.responsibilities, 'responsibilities');
  if (body.max_tokens !== undefined) a.max_tokens = maxTok(body.max_tokens);
  if (body.primary !== undefined || body.fallback !== undefined) {
    const primary = body.primary !== undefined ? body.primary : a.primary; const fallback = body.fallback !== undefined ? body.fallback : (a.fallback || []);
    validateRoute(raw, primary, fallback, { grandfathered: a.fallback || [] }); a.primary = primary; a.fallback = fallback;
  }
  if (core) {
    for (const k of ['system_instructions', 'category', 'required_external_tools']) if (body[k] !== undefined) throw new ConfigError(`${k} no es editable en agentes centrales (las instrucciones viven en prompts/*.md)`);
    if (body.enabled === false) throw new ConfigError(`El agente central ${id} no puede deshabilitarse: el pipeline lo requiere`, 409);
  } else {
    if (body.system_instructions !== undefined) a.system_instructions = text(body.system_instructions, 'system_instructions', 20, 8000);
    if (body.category !== undefined) { if (!CATEGORIES.includes(body.category)) throw new ConfigError(`category debe ser una de: ${CATEGORIES.join(', ')}`); a.category = body.category; }
    if (body.required_external_tools !== undefined) { const t = strList(body.required_external_tools, 'required_external_tools', 10, 40); for (const x of t) if (!TOOL_CATALOG[x]) throw new ConfigError(`Herramienta externa desconocida: ${x}`); a.required_external_tools = t; }
    if (body.enabled !== undefined) { if (typeof body.enabled !== 'boolean') throw new ConfigError('enabled debe ser booleano'); a.enabled = body.enabled; }
  }
}

async function createAgent({ body, opts = {} }) {
  rejectSecrets(body); pickAllowed(body, ['id', ...AGENT_FIELDS]);
  const id = body.id;
  if (typeof id !== 'string' || !AGENT_ID_RE.test(id)) throw new ConfigError('id inválido (minúsculas, dígitos y _; 3-48; empieza por letra)');
  if (CORE_AGENT_IDS.includes(id)) throw new ConfigError('id reservado por un agente central', 409);
  for (const k of ['name', 'purpose', 'system_instructions', 'primary', 'category']) if (body[k] === undefined) throw new ConfigError(`${k} es obligatorio para un especialista`);
  return mutate(opts, (raw) => {
    if (raw.agents[id]) throw new ConfigError(`El agente ${id} ya existe`, 409);
    const a = { kind: 'specialist', enabled: true, fallback: [], max_tokens: 4096 };
    applyAgentFields(raw, id, a, { fallback: [], ...body }, false);
    raw.agents[id] = a;
    const issues = validateSpecialist(id, a, raw); if (issues.length) throw new ConfigError('El especialista no cumple el contrato de ejecución', 422, issues);
    return { id };
  }, body.if_version);
}

async function updateAgent({ id, body, opts = {} }) {
  rejectSecrets(body); pickAllowed(body, AGENT_FIELDS);
  return mutate(opts, (raw) => {
    const a = raw.agents[id]; if (!a) throw new ConfigError(`Agente inexistente: ${id}`, 404);
    const core = CORE_AGENT_IDS.includes(id);
    applyAgentFields(raw, id, a, body, core);
    if (!core) { const issues = validateSpecialist(id, a, raw); if (issues.length && a.enabled !== false) throw new ConfigError('El especialista no cumple el contrato de ejecución', 422, issues); }
    return { id };
  }, body.if_version);
}

module.exports = {
  ConfigError, PROVIDER_TYPES, validateProviderUrl, checkDnsResolution, classifyIp, redactUrl, writeConfigAtomic, validateWholeConfig, versionOf,
  listProviders, createProvider, updateProvider, listAgents, createAgent, updateAgent, envStatus, FORBIDDEN_ENV,
};
