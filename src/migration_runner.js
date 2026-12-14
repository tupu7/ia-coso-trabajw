'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

async function runMigrations(pool) {
  // 1. Ensure schema_migrations tracking table exists
  await pool.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
        version     TEXT PRIMARY KEY,
        checksum    TEXT NOT NULL,
        applied_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  const initDir = path.resolve(__dirname, '..', 'db', 'init');
  if (!fs.existsSync(initDir)) return;

  const files = fs.readdirSync(initDir)
    .filter((f) => f.endsWith('.sql'))
    .sort();

  for (const file of files) {
    const filePath = path.join(initDir, file);
    const content = fs.readFileSync(filePath, 'utf8');
    const checksum = crypto.createHash('sha256').update(content).digest('hex');

    const check = await pool.query('SELECT checksum FROM schema_migrations WHERE version = $1', [file]);
    if (check.rows.length > 0) {
      if (check.rows[0].checksum !== checksum) {
        throw new Error(`Migration checksum mismatch for applied migration ${file}! Expected checksum ${check.rows[0].checksum}, got ${checksum}.`);
      }
      continue; // already applied and checksum matches
    }

    // Apply migration in transaction
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(content);
      await client.query(
        'INSERT INTO schema_migrations (version, checksum) VALUES ($1, $2) ON CONFLICT (version) DO UPDATE SET checksum = EXCLUDED.checksum',
        [file, checksum]
      );
      await client.query('COMMIT');
      console.log(`Migration applied successfully: ${file}`);
    } catch (e) {
      try { await client.query('ROLLBACK'); } catch {}
      throw new Error(`Failed to apply migration ${file}: ${e.message}`);
    } finally {
      client.release();
    }
  }
}

module.exports = { runMigrations };
