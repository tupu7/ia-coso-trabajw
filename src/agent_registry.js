// src/agent_registry.js
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const CORE_AGENTS = ['prompt_engineer', 'executor', 'refiner', 'council_technical', 'council_adversarial', 'council_completeness', 'final_judge'];

const SPECIALISTS_FILE = path.join(__dirname, '../config/specialists.json');

const DEFAULT_SPECIALISTS = {
  'electronics_pcb_designer': {
    id: 'electronics_pcb_designer',
    name: 'Electronics & PCB Designer',
    purpose: 'Design functional electronic schematics and physical PCB layouts.',
    responsibilities: ['Circuit architecture', 'Component selection', 'Schematic capture', 'PCB routing'],
    system_instructions: 'You are a senior electronics and PCB design engineer. Produce precise circuit designs and netlists.',
    output_schema: 'executor.schema.json',
    primary: 'google',
    fallback: ['groq', 'ollama'],
    max_tokens: 4096,
    enabled: true,
    specialist_category: 'hardware'
  },
  'cad_3d_modeler': {
    id: 'cad_3d_modeler',
    name: 'CAD 3D Modeler',
    purpose: 'Design mechanical structures, enclosures, and 3D printable chassis.',
    responsibilities: ['Mechanical assembly', 'Enclosure modeling', 'Thermal clearance'],
    system_instructions: 'You are a mechanical CAD engineer. Specify precise 3D dimensions and mount points.',
    output_schema: 'executor.schema.json',
    primary: 'groq',
    fallback: ['google', 'ollama'],
    max_tokens: 4096,
    enabled: true,
    specialist_category: 'mechanical'
  },
  'firmware_control_engineer': {
    id: 'firmware_control_engineer',
    name: 'Firmware & Control Engineer',
    purpose: 'Develop low-level micro-controller firmware and real-time control loops.',
    responsibilities: ['MCU configuration', 'Sensor drivers', 'PID control loops'],
    system_instructions: 'You are an embedded firmware engineer. Write reliable C/C++ control code.',
    output_schema: 'executor.schema.json',
    primary: 'openrouter',
    fallback: ['google', 'ollama'],
    max_tokens: 4096,
    enabled: true,
    specialist_category: 'firmware'
  },
  'hardware_validation_engineer': {
    id: 'hardware_validation_engineer',
    name: 'Hardware Validation Engineer',
    purpose: 'Test electronic and physical designs against operational limits.',
    responsibilities: ['Signal integrity analysis', 'Thermal stress testing'],
    system_instructions: 'You are a validation test engineer. Inspect designs for safety margins and compliance.',
    output_schema: 'council_evaluator.schema.json',
    primary: 'google',
    fallback: ['groq', 'ollama'],
    max_tokens: 2048,
    enabled: true,
    specialist_category: 'validation'
  },
  'software_architect': {
    id: 'software_architect',
    name: 'Software Architect',
    purpose: 'Design overarching software architecture, APIs, and microservice integration.',
    responsibilities: ['System decomposition', 'API specification'],
    system_instructions: 'You are a software system architect. Define clean modular interfaces.',
    output_schema: 'executor.schema.json',
    primary: 'groq',
    fallback: ['openrouter', 'ollama'],
    max_tokens: 4096,
    enabled: true,
    specialist_category: 'software'
  }
};

function loadSpecialists() {
  try {
    if (fs.existsSync(SPECIALISTS_FILE)) {
      return JSON.parse(fs.readFileSync(SPECIALISTS_FILE, 'utf8'));
    }
  } catch {}
  saveSpecialists(DEFAULT_SPECIALISTS);
  return DEFAULT_SPECIALISTS;
}

function saveSpecialists(data) {
  fs.mkdirSync(path.dirname(SPECIALISTS_FILE), { recursive: true });
  const backupPath = SPECIALISTS_FILE + '.' + Date.now() + '.bak';
  if (fs.existsSync(SPECIALISTS_FILE)) {
    fs.copyFileSync(SPECIALISTS_FILE, backupPath);
  }
  fs.writeFileSync(SPECIALISTS_FILE, JSON.stringify(data, null, 2), 'utf8');
}

function listSpecialists() {
  const specs = loadSpecialists();
  return Object.values(specs);
}

function getSpecialist(id) {
  const specs = loadSpecialists();
  return specs[id] || null;
}

function registerOrUpdateSpecialist(id, payload, config) {
  if (!id || typeof id !== 'string' || !/^[a-z0-9_]+$/.test(id)) {
    throw new Error('invalid_specialist_id');
  }
  if (CORE_AGENTS.includes(id)) {
    throw new Error('cannot_overwrite_core_agent');
  }
  if (!payload || !payload.name || !payload.primary) {
    throw new Error('missing_required_fields');
  }
  if (payload.primary && config && config.providers && !config.providers[payload.primary]) {
    throw new Error('unknown_primary_provider');
  }
  if (payload.fallback && Array.isArray(payload.fallback) && config && config.providers) {
    for (const fb of payload.fallback) {
      if (!config.providers[fb]) throw new Error('unknown_fallback_provider: ' + fb);
    }
  }

  const specs = loadSpecialists();
  specs[id] = {
    id,
    name: String(payload.name),
    purpose: String(payload.purpose || ''),
    responsibilities: Array.isArray(payload.responsibilities) ? payload.responsibilities : [],
    system_instructions: String(payload.system_instructions || ''),
    output_schema: String(payload.output_schema || 'executor.schema.json'),
    primary: String(payload.primary),
    fallback: Array.isArray(payload.fallback) ? payload.fallback : [],
    max_tokens: Number(payload.max_tokens || 4096),
    enabled: payload.enabled !== false,
    specialist_category: String(payload.specialist_category || 'general')
  };
  saveSpecialists(specs);
  return specs[id];
}

module.exports = { listSpecialists, getSpecialist, registerOrUpdateSpecialist };
