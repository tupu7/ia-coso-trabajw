'use strict';
// Ejecuta todas las suites locales y regenera docs/VALIDATION_REPORT.md. Las E2E con Docker/n8n se ejecutan aparte (tests/e2e/).
(async () => {
  let failed = 0;
  for (const s of ['engine.test.js', 'gateway.test.js', 'postgres.test.js', 'phases3_5_comprehensive.test.js']) failed += await require('./' + s)();
  const { execSync } = require('node:child_process');
  try { execSync('python3 scripts/validate_workflows.py', { stdio: 'inherit', cwd: require('node:path').join(__dirname, '..') }); } catch { failed++; }
  require('./make_report.js');
  console.log(failed ? `\n${failed} fallo(s)` : '\nTodas las suites locales pasaron');
  process.exit(failed ? 1 : 0);
})();
