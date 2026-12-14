// src/workstreams.js
'use strict';

function decomposeWorkstreams(requestText) {
  const text = (requestText || '').toLowerCase();
  const workstreams = [
    {
      id: 'ws_electronic_architecture',
      objective: 'Design electronic architecture and circuit schematic',
      required_inputs: ['System requirements', 'Power budget'],
      assigned_specialist: 'electronics_pcb_designer',
      provider: 'google',
      model: 'gemini-3.8-flash',
      dependencies: [],
      acceptance_criteria: 'Schematic netlist complete with component ratings',
      status: 'pending',
      result: null,
      errors: []
    },
    {
      id: 'ws_pcb_layout',
      objective: 'Generate physical PCB layout and routing',
      required_inputs: ['Schematic netlist', 'Form factor constraints'],
      assigned_specialist: 'electronics_pcb_designer',
      provider: 'groq',
      model: 'openai/gpt-oss-120b',
      dependencies: ['ws_electronic_architecture'],
      acceptance_criteria: 'DRC clean layout with specified layer count',
      status: 'pending',
      result: null,
      errors: []
    },
    {
      id: 'ws_mechanical_cad',
      objective: 'Design mechanical chassis and 3D enclosure',
      required_inputs: ['PCB dimensions', 'Mounting holes'],
      assigned_specialist: 'cad_3d_modeler',
      provider: 'groq',
      model: 'openai/gpt-oss-120b',
      dependencies: ['ws_electronic_architecture'],
      acceptance_criteria: 'STEP file for 3D printing and thermal clearance',
      status: 'pending',
      result: null,
      errors: []
    },
    {
      id: 'ws_firmware',
      objective: 'Develop low-level control firmware',
      required_inputs: ['MCU pinout', 'Sensor specs'],
      assigned_specialist: 'firmware_control_engineer',
      provider: 'openrouter',
      model: 'openrouter/free',
      dependencies: ['ws_electronic_architecture'],
      acceptance_criteria: 'Compilable C/C++ firmware with sensor drivers',
      status: 'pending',
      result: null,
      errors: []
    },
    {
      id: 'ws_validation',
      objective: 'Perform hardware validation and engineering review',
      required_inputs: ['All workstream deliverables'],
      assigned_specialist: 'hardware_validation_engineer',
      provider: 'google',
      model: 'gemini-3.8-flash',
      dependencies: ['ws_pcb_layout', 'ws_mechanical_cad', 'ws_firmware'],
      acceptance_criteria: 'Audit report confirming safety and compliance',
      status: 'pending',
      result: null,
      errors: []
    }
  ];
  return workstreams;
}

module.exports = { decomposeWorkstreams };
