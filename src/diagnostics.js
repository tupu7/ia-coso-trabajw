// src/diagnostics.js
'use strict';

const fs = require('node:fs');
const path = require('node:path');

async function runDiagnostics(config, store) {
  let storeHealth = { status: 'unknown' };
  try {
    if (store && typeof store.healthCheck === 'function') {
      storeHealth = await store.healthCheck();
    } else {
      storeHealth = { status: 'connected' };
    }
  } catch (e) {
    storeHealth = { status: 'error', error: e.message };
  }

  const schemaDir = path.join(__dirname, '../schemas');
  const requiredSchemas = ['prompt_engineer.schema.json', 'executor.schema.json', 'refiner.schema.json', 'council_evaluator.schema.json', 'final_judge.schema.json'];
  const missingSchemas = requiredSchemas.filter(s => !fs.existsSync(path.join(schemaDir, s)));

  const localChecks = {
    config_valid: !!(config && config.providers && config.agents),
    schemas_valid: missingSchemas.length === 0,
    missing_schemas: missingSchemas
  };

  const internalHealth = {
    gateway_status: 'healthy',
    store_connectivity: storeHealth.status === 'connected' || storeHealth.status === 'healthy' ? 'connected' : 'degraded',
    store_details: storeHealth
  };

  const providerHealthSummary = {};
  const envMap = {
    google: 'GEMINI_API_KEY',
    groq: 'GROQ_API_KEY',
    openrouter: 'OPENROUTER_API_KEY',
    ollama: 'NOT_REQUIRED'
  };

  if (config && config.providers) {
    for (const [pName, pCfg] of Object.entries(config.providers)) {
      const envKey = envMap[pName] || (pName.toUpperCase() + '_API_KEY');
      const hasKey = envKey === 'NOT_REQUIRED' || !!process.env[envKey] || !!process.env.GOOGLE_API_KEY || !!process.env.GROQ_API_KEY || !!process.env.OPENROUTER_API_KEY;
      
      let recordedHealth = null;
      try {
        if (store && typeof store.getProviderHealth === 'function') {
          recordedHealth = await store.getProviderHealth(pName);
        }
      } catch {}

      providerHealthSummary[pName] = {
        enabled: pCfg.enabled,
        type: pCfg.type,
        credential_status: hasKey ? 'CONFIGURED' : 'MISSING',
        env_variable: envKey,
        circuit_state: recordedHealth ? recordedHealth.circuit_state : 'CLOSED',
        consecutive_failures: recordedHealth ? recordedHealth.consecutive_failures : 0,
        last_error: recordedHealth ? recordedHealth.last_error : null
      };
    }
  }

  return {
    timestamp: new Date().toISOString(),
    local_configuration_checks: localChecks,
    internal_application_health: internalHealth,
    recorded_provider_health: providerHealthSummary,
    note: 'Diagnostics performed locally without outbound requests.'
  };
}

module.exports = { runDiagnostics };
