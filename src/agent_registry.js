// src/agent_registry.js
'use strict';

const SPECIALISTS = {
  'electronics_pcb_designer': {
    id: 'electronics_pcb_designer',
    name: 'Electronics & PCB Designer',
    purpose: 'Design functional electronic schematics and physical PCB layouts.',
    responsibilities: ['Circuit architecture', 'Component selection', 'Schematic capture', 'PCB routing and DRC check'],
    system_instructions: 'You are a senior electronics and PCB design engineer. Produce precise circuit designs and schematic connection lists.',
    output_schema: 'executor.schema.json',
    primary_provider: 'google',
    fallback_chain: ['groq', 'ollama'],
    max_tokens: 4096,
    enabled: true,
    specialist_category: 'hardware'
  },
  'cad_3d_modeler': {
    id: 'cad_3d_modeler',
    name: 'CAD 3D Modeler',
    purpose: 'Design mechanical structures, enclosures, and 3D printable chassis.',
    responsibilities: ['Mechanical assembly', 'Enclosure modeling', 'Thermal clearance', 'DFM verification'],
    system_instructions: 'You are a mechanical CAD engineer. Specify precise 3D dimensions, mount points, and assembly steps.',
    output_schema: 'executor.schema.json',
    primary_provider: 'groq',
    fallback_chain: ['google', 'ollama'],
    max_tokens: 4096,
    enabled: true,
    specialist_category: 'mechanical'
  },
  'firmware_control_engineer': {
    id: 'firmware_control_engineer',
    name: 'Firmware & Control Engineer',
    purpose: 'Develop low-level micro-controller firmware and real-time control loops.',
    responsibilities: ['MCU configuration', 'Sensor drivers', 'PID control loops', 'Interrupt handling'],
    system_instructions: 'You are an embedded firmware engineer. Write reliable C/C++ control code and hardware initialization routines.',
    output_schema: 'executor.schema.json',
    primary_provider: 'openrouter',
    fallback_chain: ['google', 'ollama'],
    max_tokens: 4096,
    enabled: true,
    specialist_category: 'firmware'
  },
  'hardware_validation_engineer': {
    id: 'hardware_validation_engineer',
    name: 'Hardware Validation Engineer',
    purpose: 'Test electronic and physical designs against operational limits and fault conditions.',
    responsibilities: ['Signal integrity analysis', 'Thermal stress testing', 'Failure mode evaluation'],
    system_instructions: 'You are a validation test engineer. Inspect designs for safety margins, bottlenecks, and compliance.',
    output_schema: 'council_evaluator.schema.json',
    primary_provider: 'google',
    fallback_chain: ['groq', 'ollama'],
    max_tokens: 2048,
    enabled: true,
    specialist_category: 'validation'
  },
  'software_architect': {
    id: 'software_architect',
    name: 'Software Architect',
    purpose: 'Design overarching software architecture, APIs, and microservice integration.',
    responsibilities: ['System decomposition', 'API specification', 'Data flow design'],
    system_instructions: 'You are a software system architect. Define clean modular interfaces and interaction protocols.',
    output_schema: 'executor.schema.json',
    primary_provider: 'groq',
    fallback_chain: ['openrouter', 'ollama'],
    max_tokens: 4096,
    enabled: true,
    specialist_category: 'software'
  }
};

function getSpecialist(id) {
  return SPECIALISTS[id] || null;
}

function listSpecialists() {
  return Object.values(SPECIALISTS);
}

module.exports = { SPECIALISTS, getSpecialist, listSpecialists };
