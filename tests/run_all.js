'use strict';
// Ejecuta TODAS las suites locales (simuladas). PostgreSQL / n8n / Docker / APIs reales NO se ejecutan aquí: aparecen como NOT TESTED.
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const os = require('node:os');
let failed = 0;
const pending = [];

for (const t of ['engine', 'gateway', 'fencing', 'judge_policy', 'provider_keys', 'security', 'concurrency', 'abort', 'telemetry', 'providers_admin', 'agents_specialists', 'workstreams', 'diagnostics']) {
  const r = spawnSync('node', [path.join(__dirname, `${t}.test.js`)], { stdio: 'inherit' });
  if (r.error || r.status !== 0) {
    failed++;
    console.log(`>>> FAIL: suite ${t} (exit code: ${r.status}, error: ${r.error?.message || 'none'})`);
  }
}

for (const t of ['postgres', 'postgres_fencing', 'postgres_platform']) {
  const r = spawnSync('node', [path.join(__dirname, `${t}.test.js`)], { stdio: 'inherit', env: process.env });
  if (r.status === 3) pending.push(t);
  else if (r.error || r.status !== 0) {
    failed++;
    console.log(`>>> FAIL: suite ${t} (exit code: ${r.status}, error: ${r.error?.message || 'none'})`);
  }
}

// Python workflow validator with multiplatform detection (Windows: py -3, Linux/Mac: python3 or python)
let pyCmd = 'python3';
let pyArgs = [path.join(__dirname, '..', 'scripts', 'validate_workflows.py')];
if (os.platform() === 'win32') {
  // Test if py -3 works
  const pyTest = spawnSync('py', ['-3', '--version']);
  if (!pyTest.error && pyTest.status === 0) {
    pyCmd = 'py';
    pyArgs = ['-3', path.join(__dirname, '..', 'scripts', 'validate_workflows.py')];
  } else {
    pyCmd = 'python';
  }
}

const v = spawnSync(pyCmd, pyArgs, { stdio: 'inherit' });
if (v.error || v.status !== 0) {
  console.log(`>>> WARNING / FAIL: validate_workflows python execution failed or not available: ${v.error?.message || 'status ' + v.status}`);
  // If python/validator is strictly required or failed with exit code != 0:
  if (v.status !== 0) failed++;
}

require('./make_report.js');
console.log(failed ? `\n${failed} suite(s) con fallos` : `\nSuites locales simuladas: PASS. NOT TESTED (no ejecutadas): ${pending.join(', ') || 'ninguna'}, n8n real, Docker, proveedores reales.`);
process.exit(failed ? 1 : 0);
