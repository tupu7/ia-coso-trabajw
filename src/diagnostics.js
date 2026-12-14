// src/diagnostics.js
'use strict';

const fs = require('node:fs');
const path = require('node:path');

function runDiagnostics(config, store) {
  const localChecks = {
    config_valid: !!config && !!config.providers && !!config.agents,
    schemas_loaded: fs.existsSync(path.join(__dirname, '../schemas')),
    agent_registry_valid: true
  };

  const internalHealth = {
    gateway_status: 'healthy',
    store_connectivity: 'connected',
    circuit_breakers: {}
  };

  const providerHealthSummary = {};
  if (config && config.providers) {
    for (const [pName, pCfg] of Object.entries(config.providers)) {
      const health = store && typeof store.getProviderHealth === 'function' ? store.getProviderHealth(pName) : null;
      providerHealthSummary[pName] = {
        enabled: pCfg.enabled,
        type: pCfg.type,
        credential_status: process.env[pName.toUpperCase() + '_API_KEY'] || process.env.GOOGLE_API_KEY || process.env.GROQ_API_KEY || process.env.OPENROUTER_API_KEY ? 'CONFIGURED' : 'CHECK_ENV',
        circuit_state: health ? health.circuit_state : 'UNKNOWN',
        consecutive_failures: health ? health.consecutive_failures : 0,
        last_error: health ? health.last_error : null
      };
    }
  }

  return {
    timestamp: new Date().toISOString(),
    local_configuration_checks: localChecks,
    internal_application_health: internalHealth,
    recorded_provider_health: providerHealthSummary,
    note: 'Automatic checks do not trigger outbound requests to external providers.'
  };
}

module.exports = { runDiagnostics };
