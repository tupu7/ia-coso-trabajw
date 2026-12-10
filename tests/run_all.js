'use strict';
const { spawnSync } = require('node:child_process'); let bad = 0;
for (const t of ['atomic.test.js', 'gateway.test.js']) { const r = spawnSync('node', [require('node:path').join(__dirname, t)], { stdio: 'inherit' }); if (r.status !== 0) bad++; }
console.log(bad ? `\n${bad} suite(s) con fallos` : '\nTodas las suites locales pasaron (simuladas; PostgreSQL y n8n NO cubiertos)'); process.exit(bad ? 1 : 0);
