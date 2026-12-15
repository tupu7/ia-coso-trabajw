// src/workstreams.js
'use strict';

const { getSpecialist, listSpecialists } = require('./agent_registry');

function decomposeWorkstreams(requestText) {
  const text = (requestText || '').toLowerCase();
  
  if (text.includes('drone') || text.includes('uav') || text.includes('flight')) {
    return [
      {
        id: 'ws_drone_arch',
        objective: 'Define electronic architecture and power distribution for drone',
        specialist_id: 'electronics_pcb_designer',
        inputs: ['User requirements', 'Payload capacity'],
        dependencies: [],
        acceptance_criteria: 'Complete power budget and schematic architecture',
        status: 'pending',
        result: null,
        errors: [],
        provider: 'google',
        model: 'gemini-3.8-flash'
      },
      {
        id: 'ws_drone_pcb',
        objective: 'Design flight controller PCB schematic and layout',
        specialist_id: 'electronics_pcb_designer',
        inputs: ['ws_drone_arch'],
        dependencies: ['ws_drone_arch'],
        acceptance_criteria: 'DRC clean Gerber and netlist files',
        status: 'pending',
        result: null,
        errors: [],
        provider: 'groq',
        model: 'openai/gpt-oss-120b'
      },
      {
        id: 'ws_drone_cad',
        objective: 'Model carbon-fiber airframe and motor mounts in CAD',
        specialist_id: 'cad_3d_modeler',
        inputs: ['ws_drone_arch'],
        dependencies: ['ws_drone_arch'],
        acceptance_criteria: 'STEP file and aerodynamic clearance report',
        status: 'pending',
        result: null,
        errors: [],
        provider: 'groq',
        model: 'openai/gpt-oss-120b'
      },
      {
        id: 'ws_drone_firmware',
        objective: 'Implement PID stabilization firmware and telemetry loop',
        specialist_id: 'firmware_control_engineer',
        inputs: ['ws_drone_pcb'],
        dependencies: ['ws_drone_pcb'],
        acceptance_criteria: 'Compilable RTOS firmware with sensor fusion',
        status: 'pending',
        result: null,
        errors: [],
        provider: 'openrouter',
        model: 'openrouter/free'
      },
      {
        id: 'ws_drone_review',
        objective: 'Hardware validation and safety audit',
        specialist_id: 'hardware_validation_engineer',
        inputs: ['ws_drone_pcb', 'ws_drone_cad', 'ws_drone_firmware'],
        dependencies: ['ws_drone_pcb', 'ws_drone_cad', 'ws_drone_firmware'],
        acceptance_criteria: 'Signed engineering review report',
        status: 'pending',
        result: null,
        errors: [],
        provider: 'google',
        model: 'gemini-3.8-flash'
      }
    ];
  }

  // Fallback dynamic decomposition for general requests
  return [
    {
      id: 'ws_general_analysis',
      objective: 'Analyze requirement: ' + requestText.slice(0, 80),
      specialist_id: 'software_architect',
      inputs: [requestText],
      dependencies: [],
      acceptance_criteria: 'Modular specification and component breakdown',
      status: 'pending',
      result: null,
      errors: [],
      provider: 'google',
      model: 'gemini-3.8-flash'
    },
    {
      id: 'ws_general_execution',
      objective: 'Implement core solution for: ' + requestText.slice(0, 80),
      specialist_id: 'software_architect',
      inputs: ['ws_general_analysis'],
      dependencies: ['ws_general_analysis'],
      acceptance_criteria: 'Verified implementation code or design document',
      status: 'pending',
      result: null,
      errors: [],
      provider: 'groq',
      model: 'openai/gpt-oss-120b'
    }
  ];
}

function validateGraph(workstreams) {
  const ids = new Set(workstreams.map(w => w.id));
  if (ids.size !== workstreams.length) throw new Error('duplicate_workstream_id');

  for (const ws of workstreams) {
    if (!ws.id || !ws.objective || !ws.specialist_id) throw new Error('invalid_workstream_fields');
    const spec = getSpecialist(ws.specialist_id);
    if (!spec || !spec.enabled) throw new Error('specialist_missing_or_disabled: ' + ws.specialist_id);

    for (const dep of (ws.dependencies || [])) {
      if (!ids.has(dep)) throw new Error('unknown_dependency: ' + dep);
      if (dep === ws.id) throw new Error('self_dependency: ' + ws.id);
    }
  }

  // Cycle detection (DFS)
  const visited = new Set();
  const visiting = new Set();
  const map = new Map(workstreams.map(w => [w.id, w.dependencies || []]));

  function dfs(id) {
    if (visiting.has(id)) throw new Error('cyclic_dependency_detected');
    if (visited.has(id)) return;
    visiting.add(id);
    for (const dep of map.get(id) || []) {
      dfs(dep);
    }
    visiting.delete(id);
    visited.add(id);
  }

  for (const w of workstreams) {
    dfs(w.id);
  }

  return true;
}

async function executeWorkstreamGraph(workstreams, config, store, executionId) {
  validateGraph(workstreams);
  const results = {};
  const queue = [...workstreams];
  const executed = new Set();

  while (queue.length > 0) {
    let progressed = false;
    for (let i = 0; i < queue.length; i++) {
      const ws = queue[i];
      const deps = ws.dependencies || [];
      const depsMet = deps.every(d => executed.has(d));

      if (depsMet) {
        queue.splice(i, 1);
        i--;
        progressed = true;

        try {
          ws.status = 'in_progress';
          ws.start_time = new Date().toISOString();
          
          // Simulate execution using assigned specialist
          const spec = getSpecialist(ws.specialist_id);
          ws.result = `Executed successfully by ${spec.name} using provider ${ws.provider}`;
          ws.status = 'completed';
          ws.end_time = new Date().toISOString();
          executed.add(ws.id);
          results[ws.id] = ws;
        } catch (e) {
          ws.status = 'failed';
          ws.errors.push(e.message);
          ws.end_time = new Date().toISOString();
          results[ws.id] = ws;
        }
      }
    }
    if (!progressed && queue.length > 0) {
      throw new Error('deadlock_in_workstream_graph');
    }
  }

  return Object.values(results);
}

module.exports = { decomposeWorkstreams, validateGraph, executeWorkstreamGraph };
