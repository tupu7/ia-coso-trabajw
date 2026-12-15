'use strict';

/**
 * Diagnóstico del sistema con cuatro secciones separadas. NUNCA contacta proveedores externos.
 *  1. local_config        – comprobaciones de configuración local
 *  2. internal_health     – salud interna de la aplicación
 *  3. recorded_provider_health – historial YA registrado (no es conectividad actual)
 *  4. live_tests          – pruebas en vivo: siempre NOT_TESTED salvo acción explícita del usuario
 * Cada comprobación indica exactamente cuál falló y por qué.
 */
const fs = require('node:fs');
const path = require('node:path');
const { ROOT_DIR, resolveConfigPath, readRawConfig, loadConfig, apiKeyEnvName, providerRequiresKey } = require('./config_loader');
const { validateWholeConfig, validateProviderUrl } = require('./config_manager');
const { CORE_AGENT_IDS, CORE_PROMPT_FILES, TOOL_CATALOG, validateSpecialist, listSpecialists, toolAvailability } = require('./specialists');
const { TEMPLATES, buildWorkstreamPlan } = require('./workstreams');

const REQUIRED_SCHEMAS = ['prompt_engineer', 'executor', 'refiner', 'council_evaluator', 'final_judge', 'specialist'];
const chk = (id, title, status, detail, extra = {}) => ({ id, title, status, detail, ...extra });

function templateGraphIssues() {
  const ids = new Set(TEMPLATES.map((t) => t.id)); const issues = [];
  for (const t of TEMPLATES) {
    if (Array.isArray(t.deps)) for (const d of t.deps) if (!ids.has(d)) issues.push(`${t.id} depende de ${d}, que no existe`);
    for (const g of t.tool_gate) if (!TOOL_CATALOG[g]) issues.push(`${t.id} usa una herramienta desconocida: ${g}`);
  }
  return issues;
}

async function runDiagnostics({ store, opts = {}, env = process.env, gateway = {} }) {
  const local = []; const internal = []; const recorded = []; const live = [];
  const configPath = resolveConfigPath(opts.configOverrides || {});
  let raw = null; let config = null;

  // ---- 1. Configuración local ----
  try { raw = readRawConfig(configPath); local.push(chk('config_file', 'Archivo de configuración legible y JSON válido', 'PASS', `Leído ${path.basename(configPath)}`)); }
  catch (e) { local.push(chk('config_file', 'Archivo de configuración legible y JSON válido', 'FAIL', `No se pudo leer/parsear ${path.basename(configPath)}: ${e.message}`)); }
  if (raw) {
    const errs = validateWholeConfig(raw);
    local.push(chk('config_structure', 'Estructura de configuración consistente (proveedores, agentes, rutas)', errs.length ? 'FAIL' : 'PASS', errs.length ? errs.join('; ') : 'Proveedores, agentes y rutas válidos', errs.length ? { failures: errs } : {}));
    try { config = loadConfig(opts.configOverrides || {}); } catch (e) { local.push(chk('config_load', 'Carga de configuración efectiva (overrides de entorno)', 'FAIL', e.message)); }
    for (const [id, p] of Object.entries(raw.providers)) {
      let urlStatus = 'PASS'; let urlDetail = 'URL válida';
      try { validateProviderUrl((config && config.providers[id] ? config.providers[id].base_url : p.base_url), p.type, { allowPrivate: Boolean(opts.allowPrivateProviderUrls) }); } catch (e) { urlStatus = 'WARNING'; urlDetail = `base_url no pasa la validación de seguridad: ${e.message}`; }
      local.push(chk(`provider_url:${id}`, `URL del proveedor ${id}`, urlStatus, urlDetail));
      if (providerRequiresKey(p)) {
        const name = apiKeyEnvName(id, p); const present = Boolean(name && env[name]);
        local.push(chk(`credential:${id}`, `Credencial de ${id} (${name || 'sin api_key_env'})`, present ? 'PASS' : (p.enabled !== false ? 'WARNING' : 'PASS'), present ? 'CONFIGURED' : (p.enabled !== false ? `MISSING: la variable ${name || '(sin definir)'} no está definida; el proveedor habilitado se omitirá en las ejecuciones` : 'MISSING pero el proveedor está deshabilitado'), { credential_status: present ? 'CONFIGURED' : 'MISSING' }));
      } else local.push(chk(`credential:${id}`, `Credencial de ${id}`, 'PASS', 'No requerida (NOT_REQUIRED)', { credential_status: 'NOT_REQUIRED' }));
    }
    const sd = path.join(ROOT_DIR, 'schemas');
    const badSchemas = [];
    for (const n of REQUIRED_SCHEMAS) { const f = path.join(sd, `${n}${n === 'specialist' ? '' : ''}.schema.json`); try { const j = JSON.parse(fs.readFileSync(f, 'utf8')); if (j.type !== 'object') badSchemas.push(`${n}: type distinto de object`); } catch (e) { badSchemas.push(`${n}: ${e.code === 'ENOENT' ? 'archivo ausente' : e.message}`); } }
    local.push(chk('schemas', 'Esquemas JSON cargables', badSchemas.length ? 'FAIL' : 'PASS', badSchemas.length ? badSchemas.join('; ') : `${REQUIRED_SCHEMAS.length} esquemas cargados`, badSchemas.length ? { failures: badSchemas } : {}));
    const missingPrompts = [...new Set(Object.values(CORE_PROMPT_FILES))].filter((f) => !fs.existsSync(path.join(ROOT_DIR, 'prompts', f)));
    local.push(chk('prompts', 'Prompts de los agentes centrales presentes', missingPrompts.length ? 'FAIL' : 'PASS', missingPrompts.length ? `Faltan: ${missingPrompts.join(', ')}` : 'Presentes'));

    // Registro de agentes
    const agentIssues = [];
    for (const id of CORE_AGENT_IDS) if (!raw.agents[id]) agentIssues.push({ id, issue: 'agente central ausente', enabled: true });
    for (const [id, a] of Object.entries(raw.agents)) if (a.kind === 'specialist') for (const issue of validateSpecialist(id, a, config || raw)) agentIssues.push({ id, issue, enabled: a.enabled !== false });
    const blocking = agentIssues.filter((i) => i.enabled);
    local.push(chk('agent_registry', 'Registro de agentes y especialistas válido', blocking.length ? 'FAIL' : (agentIssues.length ? 'WARNING' : 'PASS'), agentIssues.length ? agentIssues.map((i) => `${i.id}: ${i.issue}${i.enabled ? '' : ' (deshabilitado)'}`).join('; ') : `${Object.keys(raw.agents).length} agentes válidos (${listSpecialists(config || raw).length} especialistas)`, agentIssues.length ? { failures: agentIssues } : {}));

    // Registro de workstreams
    const gi = templateGraphIssues();
    local.push(chk('workstream_templates', 'Plantillas de workstreams consistentes (dependencias y herramientas)', gi.length ? 'FAIL' : 'PASS', gi.length ? gi.join('; ') : `${TEMPLATES.length} plantillas consistentes`));
    if (config) {
      const probe = buildWorkstreamPlan({ request: 'Diseña un dron con electrónica, PCB, estructura mecánica, firmware y sistema de control', config });
      const unresolved = probe.workstreams.filter((w) => w.status === 'failed').map((w) => `${w.workstream_id}: ${(w.errors[0] || {}).message}`);
      local.push(chk('workstream_registry', 'Todos los workstreams del plan de ejemplo tienen un especialista ejecutable', !probe.multidisciplinary ? 'WARNING' : (unresolved.length ? 'FAIL' : 'PASS'), !probe.multidisciplinary ? `La planificación multidisciplinar está desactivada o no detecta dominios (${probe.reason})` : (unresolved.length ? unresolved.join('; ') : `${probe.workstreams.length} workstreams asignables`), unresolved.length ? { failures: unresolved } : {}));
      local.push(chk('parallelism', 'Concurrencia configurada (max_parallel_evaluators)', 'PASS', `Valor efectivo: ${config.execution.max_parallel_evaluators} (se respeta en el Council y en los workstreams)`, { value: config.execution.max_parallel_evaluators }));
    }
    for (const [id] of Object.entries(TOOL_CATALOG)) { const t = toolAvailability(id); local.push(chk(`integration:${id}`, `Integración externa: ${t.label}`, t.available ? 'PASS' : 'WARNING', t.available ? 'Adaptador disponible' : 'NO DISPONIBLE: sin adaptador. Los workstreams que la necesiten quedarán "partial" y se marcarán para validación humana.', { kind: 'unsupported_integration', available: t.available })); }
  }

  // ---- 2. Salud interna ----
  internal.push(chk('gateway', 'Gateway HTTP respondiendo', 'PASS', `Escuchando (modo auth: ${gateway.insecureNoAuth ? 'SIN AUTENTICACIÓN (solo pruebas)' : 'activa'})`));
  if (gateway.insecureNoAuth) internal.push(chk('auth_mode', 'Autenticación habilitada', 'WARNING', 'El gateway corre con insecureNoAuth; no usar en producción'));
  let info = { type: 'unknown' };
  try { if (typeof store.storeInfo === 'function') info = store.storeInfo(); const ok = await store.healthCheck(); internal.push(chk('store', `Conectividad del store (${info.type})`, ok ? 'PASS' : 'FAIL', ok ? `Store ${info.type} accesible` : 'healthCheck devolvió false')); }
  catch (e) { internal.push(chk('store', `Conectividad del store (${info.type})`, 'FAIL', `healthCheck falló: ${e.message}`)); }
  const need = ['recordTelemetry', 'getTelemetry', 'saveWorkstream', 'getWorkstreams'].filter((m) => typeof store[m] !== 'function');
  internal.push(chk('store_features', 'El store implementa telemetría y workstreams', need.length ? 'FAIL' : 'PASS', need.length ? `Faltan métodos: ${need.join(', ')}` : 'Implementados'));
  internal.push(chk('active_runs', 'Ejecuciones activas en este proceso', 'PASS', `${gateway.activeRuns ?? 0} en curso`));

  // ---- 3. Salud registrada (historial, no conectividad actual) ----
  if (raw) for (const [id, p] of Object.entries(raw.providers)) {
    let h = null; try { h = await store.getProviderHealth(id, p.free_tier_limits?.rpd ?? null); } catch (e) { recorded.push(chk(`recorded:${id}`, `Salud registrada de ${id}`, 'FAIL', `No se pudo leer el historial: ${e.message}`)); continue; }
    const never = !h.last_success_at && !h.last_error_at && !h.daily_requests;
    const status = h.circuit_state === 'OPEN' ? 'WARNING' : (never ? 'NOT_TESTED' : (h.consecutive_failures > 0 ? 'WARNING' : 'PASS'));
    recorded.push(chk(`recorded:${id}`, `Historial registrado de ${id} (NO es conectividad actual)`, status, never ? 'Sin solicitudes registradas: estado desconocido (UNKNOWN)' : `circuito ${h.circuit_state}, fallos consecutivos ${h.consecutive_failures}, último éxito ${h.last_success_at || 'NOT AVAILABLE'}, último error ${h.last_error ? `${h.last_error_at || ''} ${String(h.last_error).slice(0, 120)}` : 'ninguno'}`, { circuit_state: h.circuit_state, consecutive_failures: h.consecutive_failures, last_success_at: h.last_success_at || null, last_error_at: h.last_error_at || null }));
  }

  // ---- 4. Pruebas en vivo (solo bajo acción explícita) ----
  if (raw) for (const [id, p] of Object.entries(raw.providers)) { const last = (gateway.lastLiveTests || {})[id]; live.push(chk(`live:${id}`, `Prueba en vivo de ${id}`, last ? (last.ok ? 'PASS' : 'FAIL') : 'NOT_TESTED', last ? `Última prueba explícita ${last.at}: ${last.ok ? 'OK' : last.error}` : 'No ejecutada. Requiere POST /admin/providers/' + id + '/test con confirm_external_request=true (consume 1 solicitud externa).', { consumes_external_request: true })); }

  const all = [...local, ...internal, ...recorded, ...live];
  const count = (s) => all.filter((c) => c.status === s).length;
  return {
    generated_at: new Date().toISOString(), contacted_external_providers: false,
    summary: { PASS: count('PASS'), FAIL: count('FAIL'), WARNING: count('WARNING'), BLOCKED: count('BLOCKED'), NOT_TESTED: count('NOT_TESTED') },
    overall: count('FAIL') ? 'FAIL' : (count('WARNING') ? 'WARNING' : 'PASS'),
    failed_checks: all.filter((c) => c.status === 'FAIL').map((c) => ({ id: c.id, title: c.title, reason: c.detail })),
    sections: { local_config: local, internal_health: internal, recorded_provider_health: recorded, live_tests: live },
  };
}

module.exports = { runDiagnostics };
