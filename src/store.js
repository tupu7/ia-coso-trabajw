'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function todayIsoDate() {
  return new Date().toISOString().slice(0, 10);
}

/**
 * Atomic file-backed persistence store implementing the exact schema of db/init/01_schema.sql.
 * Used for standalone mode and automated fault/restart persistence tests without needing Docker.
 */
class FilePersistenceStore {
  constructor(filePath) {
    this.filePath = filePath;
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    if (!fs.existsSync(this.filePath)) {
      this._write({
        agent_executions: {},
        idempotency_index: {},
        evaluator_runs: {},
        provider_health: {
          google: { provider: 'google', circuit_state: 'CLOSED', consecutive_failures: 0, opened_until: null, daily_requests: 0, daily_limit: null, quota_date: todayIsoDate(), last_error: null },
          groq: { provider: 'groq', circuit_state: 'CLOSED', consecutive_failures: 0, opened_until: null, daily_requests: 0, daily_limit: null, quota_date: todayIsoDate(), last_error: null },
          openrouter: { provider: 'openrouter', circuit_state: 'CLOSED', consecutive_failures: 0, opened_until: null, daily_requests: 0, daily_limit: 50, quota_date: todayIsoDate(), last_error: null },
          ollama: { provider: 'ollama', circuit_state: 'CLOSED', consecutive_failures: 0, opened_until: null, daily_requests: 0, daily_limit: null, quota_date: todayIsoDate(), last_error: null },
        },
        execution_events: [],
      });
    }
  }

  _read() {
    return JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
  }

  _write(data) {
    const tmp = `${this.filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmp, this.filePath);
  }

  async healthCheck() {
    this._read();
    return true;
  }

  async createOrGetExecution({ original_request, idempotency_key }) {
    const db = this._read();
    if (idempotency_key && db.idempotency_index[idempotency_key]) {
      const existingId = db.idempotency_index[idempotency_key];
      const existing = db.agent_executions[existingId];
      if (existing) {
        return { execution: existing, deduplicated: true };
      }
    }

    const execution_id = crypto.randomUUID();
    const now = new Date().toISOString();
    const row = {
      execution_id,
      idempotency_key: idempotency_key || null,
      original_request,
      optimized_prompt: null,
      constraints: [],
      acceptance_criteria: [],
      executor_output: null,
      refined_solution: null,
      evaluator_results: [],
      final_verdict: null,
      final_result: null,
      execution_status: 'queued',
      current_stage: 'initialized',
      retry_count: 0,
      provider_used: {},
      error_logs: [],
      refinement_skipped: false,
      audit_completeness: 'NONE',
      created_at: now,
      updated_at: now,
    };
    db.agent_executions[execution_id] = row;
    if (idempotency_key) {
      db.idempotency_index[idempotency_key] = execution_id;
    }
    this._write(db);
    return { execution: row, deduplicated: false };
  }

  async getExecution(execution_id) {
    const db = this._read();
    return db.agent_executions[execution_id] || null;
  }

  async listExecutions(limit = 20) {
    const db = this._read();
    return Object.values(db.agent_executions)
      .sort((a, b) => (b.created_at || '').localeCompare(a.created_at || ''))
      .slice(0, limit);
  }

  async updateExecution(execution_id, patch) {
    const db = this._read();
    const row = db.agent_executions[execution_id];
    if (!row) throw new Error(`Execution not found: ${execution_id}`);
    Object.assign(row, patch, { updated_at: new Date().toISOString() });
    this._write(db);
    return row;
  }

  async saveEvaluatorRun(run) {
    const db = this._read();
    if (!db.evaluator_runs[run.execution_id]) {
      db.evaluator_runs[run.execution_id] = {};
    }
    db.evaluator_runs[run.execution_id][run.evaluator_role] = {
      ...run,
      updated_at: new Date().toISOString(),
    };
    this._write(db);
  }

  async getEvaluatorRuns(execution_id) {
    const db = this._read();
    const map = db.evaluator_runs[execution_id] || {};
    return Object.values(map);
  }

  async appendEvent(event) {
    const db = this._read();
    db.execution_events.push({
      event_id: db.execution_events.length + 1,
      ...event,
      created_at: new Date().toISOString(),
    });
    this._write(db);
  }

  async getEvents(execution_id) {
    const db = this._read();
    return db.execution_events.filter((e) => e.execution_id === execution_id);
  }

  async getProviderHealth(provider, defaultDailyLimit = null) {
    const db = this._read();
    let row = db.provider_health[provider];
    const today = todayIsoDate();
    if (!row) {
      row = {
        provider,
        circuit_state: 'CLOSED',
        consecutive_failures: 0,
        opened_until: null,
        daily_requests: 0,
        daily_limit: defaultDailyLimit,
        quota_date: today,
        last_error: null,
      };
    }
    if (row.quota_date !== today) {
      row.daily_requests = 0;
      row.quota_date = today;
    }
    if (defaultDailyLimit !== null && defaultDailyLimit !== undefined) {
      row.daily_limit = defaultDailyLimit;
    }
    db.provider_health[provider] = row;
    this._write(db);
    return row;
  }

  async updateProviderHealth(provider, patch) {
    const db = this._read();
    const current = await this.getProviderHealth(provider);
    db.provider_health[provider] = {
      ...current,
      ...patch,
      updated_at: new Date().toISOString(),
    };
    this._write(db);
    return db.provider_health[provider];
  }

  // ---- Operaciones atómicas de salud de proveedor (el cuerpo no tiene await: lectura+escritura indivisibles en el proceso) ----
  _healthRow(db, provider, defaultDailyLimit) {
    const today = todayIsoDate();
    let row = db.provider_health[provider];
    if (!row) row = { provider, circuit_state: 'CLOSED', consecutive_failures: 0, opened_until: null, daily_requests: 0, daily_limit: defaultDailyLimit ?? null, quota_date: today, last_error: null };
    if (row.quota_date !== today) { row.daily_requests = 0; row.quota_date = today; }
    if (defaultDailyLimit !== null && defaultDailyLimit !== undefined) row.daily_limit = defaultDailyLimit;
    db.provider_health[provider] = row;
    return row;
  }

  async reserveProviderCall(provider, defaultDailyLimit = null) {
    const db = this._read(); const row = this._healthRow(db, provider, defaultDailyLimit);
    const granted = row.daily_limit === null || row.daily_limit === undefined || row.daily_requests < row.daily_limit;
    if (granted) row.daily_requests += 1;
    row.updated_at = new Date().toISOString(); this._write(db);
    return { granted, health: { ...row } };
  }

  async recordProviderFailure(provider, { threshold, cooldownSec, error }) {
    const db = this._read(); const row = this._healthRow(db, provider);
    row.consecutive_failures += 1;
    if (row.consecutive_failures >= threshold) { row.circuit_state = 'OPEN'; row.opened_until = new Date(Date.now() + cooldownSec * 1000).toISOString(); }
    row.last_error = String(error || '').slice(0, 500); row.updated_at = new Date().toISOString(); this._write(db);
    return { ...row };
  }

  async recordProviderSuccess(provider) {
    const db = this._read(); const row = this._healthRow(db, provider);
    Object.assign(row, { consecutive_failures: 0, circuit_state: 'CLOSED', opened_until: null, last_error: null, updated_at: new Date().toISOString() });
    this._write(db); return { ...row };
  }

  // ---- Lease (un solo procesador por ejecución). Cuerpos sin await => atómicos dentro del proceso. ----
  async acquireLease(id, owner, sec) {
    const db = this._read(); const r = db.agent_executions[id];
    if (!r || r.execution_status === 'completed') return null;
    const now = Date.now(); const cur = r.lease_until ? Date.parse(r.lease_until) : 0;
    if (r.lease_owner && cur > now && r.lease_owner !== owner) return null;
    r.lease_owner = owner; r.lease_until = new Date(now + sec * 1000).toISOString(); this._write(db); return { ...r };
  }

  async releaseLease(id, owner) {
    const db = this._read(); const r = db.agent_executions[id];
    if (r && r.lease_owner === owner) { r.lease_owner = null; r.lease_until = null; this._write(db); }
  }

  async findRecoverable(staleSec = 30) {
    const db = this._read(); const now = Date.now();
    return Object.values(db.agent_executions).filter((e) => ['queued', 'processing', 'interrupted'].includes(e.execution_status)
      && (!e.lease_until || Date.parse(e.lease_until) < now) && now - Date.parse(e.updated_at) >= staleSec * 1000);
  }

  async reopenFailed(id) {
    const db = this._read(); const r = db.agent_executions[id];
    if (!r || r.execution_status !== 'failed') return null;
    Object.assign(r, { execution_status: 'interrupted', current_stage: 'initialized', lease_owner: null, lease_until: null, updated_at: new Date().toISOString() });
    this._write(db); return { ...r };
  }

  async findInterruptedExecutions() {
    const db = this._read();
    return Object.values(db.agent_executions).filter((e) =>
      ['queued', 'processing', 'interrupted'].includes(e.execution_status)
    );
  }
}

/**
 * PostgreSQL-backed persistence store (used inside Docker Compose with pg package).
 */
class PostgresPersistenceStore {
  constructor(pool) {
    this.pool = pool;
  }

  async healthCheck() {
    await this.pool.query('SELECT 1');
    return true;
  }

  async createOrGetExecution({ original_request, idempotency_key }) {
    if (idempotency_key) {
      const existing = await this.pool.query(
        'SELECT * FROM agent_executions WHERE idempotency_key = $1',
        [idempotency_key]
      );
      if (existing.rows.length > 0) {
        return { execution: existing.rows[0], deduplicated: true };
      }
    }

    const res = await this.pool.query(
      `INSERT INTO agent_executions (idempotency_key, original_request, execution_status, current_stage)
       VALUES ($1, $2, 'queued', 'initialized')
       ON CONFLICT (idempotency_key) DO UPDATE SET updated_at = agent_executions.updated_at
       RETURNING *, (xmax = 0) AS inserted`,
      [idempotency_key || null, original_request]
    );
    const row = res.rows[0];
    const deduplicated = row.inserted === false;
    delete row.inserted;
    return { execution: row, deduplicated };
  }

  async getExecution(execution_id) {
    const res = await this.pool.query(
      'SELECT * FROM agent_executions WHERE execution_id = $1',
      [execution_id]
    );
    return res.rows[0] || null;
  }

  async listExecutions(limit = 20) {
    const res = await this.pool.query(
      'SELECT * FROM agent_executions ORDER BY created_at DESC LIMIT $1',
      [limit]
    );
    return res.rows;
  }

  async updateExecution(execution_id, patch) {
    const jsonFields = new Set([
      'optimized_prompt',
      'constraints',
      'acceptance_criteria',
      'executor_output',
      'refined_solution',
      'evaluator_results',
      'final_result',
      'provider_used',
      'error_logs',
    ]);
    const keys = Object.keys(patch);
    const sets = keys.map((k, idx) => `${k} = $${idx + 2}${jsonFields.has(k) ? '::jsonb' : ''}`);
    const values = keys.map((k) => (jsonFields.has(k) ? JSON.stringify(patch[k]) : patch[k]));
    const res = await this.pool.query(
      `UPDATE agent_executions SET ${sets.join(', ')} WHERE execution_id = $1 RETURNING *`,
      [execution_id, ...values]
    );
    if (res.rows.length === 0) throw new Error(`Execution not found: ${execution_id}`);
    return res.rows[0];
  }

  async saveEvaluatorRun(run) {
    await this.pool.query(
      `INSERT INTO evaluator_runs
         (execution_id, evaluator_role, provider, model, status, overall_score, verdict, parsed_json, error_message, latency_ms)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10)
       ON CONFLICT (execution_id, evaluator_role) DO UPDATE SET
         provider = EXCLUDED.provider,
         model = EXCLUDED.model,
         status = EXCLUDED.status,
         overall_score = EXCLUDED.overall_score,
         verdict = EXCLUDED.verdict,
         parsed_json = EXCLUDED.parsed_json,
         error_message = EXCLUDED.error_message,
         latency_ms = EXCLUDED.latency_ms`,
      [
        run.execution_id,
        run.evaluator_role,
        run.provider,
        run.model,
        run.status,
        run.overall_score ?? null,
        run.verdict ?? null,
        run.parsed_json ? JSON.stringify(run.parsed_json) : null,
        run.error_message ?? null,
        run.latency_ms ?? null,
      ]
    );
  }

  async getEvaluatorRuns(execution_id) {
    const res = await this.pool.query(
      'SELECT * FROM evaluator_runs WHERE execution_id = $1 ORDER BY created_at ASC',
      [execution_id]
    );
    return res.rows;
  }

  async appendEvent(event) {
    await this.pool.query(
      `INSERT INTO execution_events (execution_id, stage, provider, model, event_type, http_status, message, metadata)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)`,
      [
        event.execution_id,
        event.stage,
        event.provider ?? null,
        event.model ?? null,
        event.event_type,
        event.http_status ?? null,
        event.message,
        JSON.stringify(event.metadata || {}),
      ]
    );
  }

  async getEvents(execution_id) {
    const res = await this.pool.query(
      'SELECT * FROM execution_events WHERE execution_id = $1 ORDER BY created_at ASC',
      [execution_id]
    );
    return res.rows;
  }

  async getProviderHealth(provider, defaultDailyLimit = null) {
    await this.pool.query(
      `INSERT INTO provider_health (provider, daily_limit)
       VALUES ($1, $2)
       ON CONFLICT (provider) DO NOTHING`,
      [provider, defaultDailyLimit]
    );
    await this.pool.query(
      `UPDATE provider_health
       SET daily_requests = 0, quota_date = CURRENT_DATE
       WHERE provider = $1 AND quota_date < CURRENT_DATE`,
      [provider]
    );
    if (defaultDailyLimit !== null && defaultDailyLimit !== undefined) {
      await this.pool.query(
        'UPDATE provider_health SET daily_limit = $2 WHERE provider = $1',
        [provider, defaultDailyLimit]
      );
    }
    const res = await this.pool.query('SELECT * FROM provider_health WHERE provider = $1', [provider]);
    return res.rows[0];
  }

  async updateProviderHealth(provider, patch) {
    const keys = Object.keys(patch);
    const sets = keys.map((k, idx) => `${k} = $${idx + 2}`);
    const values = keys.map((k) => patch[k]);
    const res = await this.pool.query(
      `UPDATE provider_health SET ${sets.join(', ')}, updated_at = NOW() WHERE provider = $1 RETURNING *`,
      [provider, ...values]
    );
    return res.rows[0];
  }

  // ---- Operaciones atómicas: UNA sentencia SQL cada una (sin lectura previa en la aplicación) ----
  async reserveProviderCall(provider, defaultDailyLimit = null) {
    await this.pool.query('INSERT INTO provider_health (provider, daily_limit) VALUES ($1, $2) ON CONFLICT (provider) DO NOTHING', [provider, defaultDailyLimit]);
    const res = await this.pool.query(
      `UPDATE provider_health SET
         daily_requests = CASE WHEN quota_date < CURRENT_DATE THEN 1 ELSE daily_requests + 1 END,
         quota_date = CURRENT_DATE,
         daily_limit = COALESCE($2::int, daily_limit),
         updated_at = NOW()
       WHERE provider = $1
         AND (COALESCE($2::int, daily_limit) IS NULL OR quota_date < CURRENT_DATE OR daily_requests < COALESCE($2::int, daily_limit))
       RETURNING *`, [provider, defaultDailyLimit]);
    if (res.rows.length === 1) return { granted: true, health: res.rows[0] };
    return { granted: false, health: await this.getProviderHealth(provider, defaultDailyLimit) };
  }

  async recordProviderFailure(provider, { threshold, cooldownSec, error }) {
    const res = await this.pool.query(
      `UPDATE provider_health SET
         consecutive_failures = consecutive_failures + 1,
         circuit_state = CASE WHEN consecutive_failures + 1 >= $2::int THEN 'OPEN' ELSE circuit_state END,
         opened_until = CASE WHEN consecutive_failures + 1 >= $2::int THEN NOW() + ($3::int * INTERVAL '1 second') ELSE opened_until END,
         last_error = LEFT($4::text, 500), updated_at = NOW()
       WHERE provider = $1 RETURNING *`, [provider, threshold, cooldownSec, String(error || '')]);
    return res.rows[0];
  }

  async recordProviderSuccess(provider) {
    const res = await this.pool.query(
      `UPDATE provider_health SET consecutive_failures = 0, circuit_state = 'CLOSED', opened_until = NULL, last_error = NULL, updated_at = NOW()
       WHERE provider = $1 RETURNING *`, [provider]);
    return res.rows[0];
  }

  async acquireLease(id, owner, sec) {
    const res = await this.pool.query(
      `UPDATE agent_executions SET lease_owner = $2, lease_until = NOW() + ($3::int * INTERVAL '1 second')
       WHERE execution_id = $1 AND execution_status <> 'completed' AND (lease_until IS NULL OR lease_until < NOW() OR lease_owner = $2)
       RETURNING *`, [id, owner, sec]);
    return res.rows[0] || null;
  }

  async releaseLease(id, owner) {
    await this.pool.query('UPDATE agent_executions SET lease_owner = NULL, lease_until = NULL WHERE execution_id = $1 AND lease_owner = $2', [id, owner]);
  }

  async findRecoverable(staleSec = 30) {
    const res = await this.pool.query(
      `SELECT * FROM agent_executions WHERE execution_status IN ('queued', 'processing', 'interrupted')
         AND (lease_until IS NULL OR lease_until < NOW()) AND updated_at <= NOW() - ($1::int * INTERVAL '1 second')
       ORDER BY created_at ASC LIMIT 20`, [staleSec]);
    return res.rows;
  }

  async reopenFailed(id) {
    const res = await this.pool.query(
      `UPDATE agent_executions SET execution_status = 'interrupted', current_stage = 'initialized', lease_owner = NULL, lease_until = NULL
       WHERE execution_id = $1 AND execution_status = 'failed' RETURNING *`, [id]);
    return res.rows[0] || null;
  }

  async findInterruptedExecutions() {
    const res = await this.pool.query(
      `SELECT * FROM agent_executions
       WHERE execution_status IN ('queued', 'processing', 'interrupted')
       ORDER BY created_at ASC`
    );
    return res.rows;
  }
}

function createStore({ postgresPool = null, dataFilePath = null } = {}) {
  if (postgresPool) {
    return new PostgresPersistenceStore(postgresPool);
  }
  const target = dataFilePath || path.resolve(__dirname, '..', 'data', 'council-state.json');
  return new FilePersistenceStore(target);
}

module.exports = {
  FilePersistenceStore,
  PostgresPersistenceStore,
  createStore,
};
