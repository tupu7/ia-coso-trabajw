const { runMigrations } = require('./migration_runner');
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
/** Normaliza una fila de telemetría: los tokens ausentes quedan en null (nunca se estiman). */
function normalizeTelemetry(e) {
  const n = (v) => (typeof v === 'number' && Number.isFinite(v) ? Math.trunc(v) : null);
  return {
    execution_id: e.execution_id ?? null, stage: String(e.stage), agent: String(e.agent || e.stage), provider: String(e.provider), model: e.model ?? null,
    attempt: n(e.attempt) ?? 1, chain_index: n(e.chain_index), is_retry: Boolean(e.is_retry), latency_ms: n(e.latency_ms), http_status: n(e.http_status),
    success: Boolean(e.success), outcome: e.outcome ?? null, error_message: e.error_message ? String(e.error_message).slice(0, 300) : null, retry_after_ms: n(e.retry_after_ms),
    prompt_tokens: n(e.prompt_tokens), completion_tokens: n(e.completion_tokens), total_tokens: n(e.total_tokens), usage_available: Boolean(e.usage_available), metadata: e.metadata || {},
  };
}

class LeaseLostError extends Error {
  constructor(message = 'Lease perdido: este proceso ya no es el propietario de la ejecución') { super(message); this.name = 'LeaseLostError'; this.code = 'LEASE_LOST'; }
}

// Comprueba el fencing token: propietario + token + lease vigente. Se usa en TODA escritura crítica.
function fenceOk(row, fence) {
  return !!row && row.lease_owner === fence.owner && Number(row.lease_epoch) === Number(fence.token) && row.lease_until && Date.parse(row.lease_until) > Date.now();
}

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
        telemetry: [],
        workstreams: {},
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

  async ensureSchema() {}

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
      recovery_attempts: 0,
      max_recovery_attempts: 3,
      next_attempt_at: null,
      last_recovery_error: null,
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

  async updateExecution(execution_id, patch, fence = null) {
    const db = this._read();
    const row = db.agent_executions[execution_id];
    if (!row) throw new Error(`Execution not found: ${execution_id}`);
    if (fence && !fenceOk(row, fence)) throw new LeaseLostError();
    Object.assign(row, patch, { updated_at: new Date().toISOString() });
    this._write(db);
    return row;
  }

  async saveEvaluatorRun(run, fence = null) {
    const db = this._read();
    if (fence && !fenceOk(db.agent_executions[run.execution_id], fence)) throw new LeaseLostError();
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

  async appendEvent(event, fence = null) {
    const db = this._read();
    if (fence) {
      const row = db.agent_executions[event.execution_id];
      if (!fenceOk(row, fence)) throw new LeaseLostError();
    }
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

  // ---- Telemetría por intento (uso de tokens real o null) ----
  async recordTelemetry(entry, fence = null) {
    const db = this._read();
    if (fence && entry.execution_id && !fenceOk(db.agent_executions[entry.execution_id], fence)) throw new LeaseLostError();
    db.telemetry = db.telemetry || [];
    db.telemetry.push({ telemetry_id: db.telemetry.length + 1, ...normalizeTelemetry(entry), created_at: new Date().toISOString() });
    this._write(db);
  }

  async getTelemetry(execution_id) {
    const db = this._read();
    return (db.telemetry || []).filter((t) => t.execution_id === execution_id);
  }

  // ---- Workstreams persistentes ----
  async saveWorkstream(ws, fence = null) {
    const db = this._read();
    if (fence && !fenceOk(db.agent_executions[ws.execution_id], fence)) throw new LeaseLostError();
    db.workstreams = db.workstreams || {};
    const bucket = (db.workstreams[ws.execution_id] = db.workstreams[ws.execution_id] || {});
    const prev = bucket[ws.workstream_id];
    bucket[ws.workstream_id] = { ...(prev || {}), ...ws, created_at: (prev && prev.created_at) || new Date().toISOString(), updated_at: new Date().toISOString() };
    this._write(db);
    return bucket[ws.workstream_id];
  }

  async getWorkstreams(execution_id) {
    const db = this._read();
    return Object.values((db.workstreams || {})[execution_id] || {}).sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
  }

  storeInfo() { return { type: 'file', location: path.basename(this.filePath) }; }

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

  async findInterruptedExecutions({ staleSec = 0 } = {}) {
    const db = this._read();
    const now = Date.now();
    return Object.values(db.agent_executions).filter((e) =>
      ['queued', 'processing', 'interrupted'].includes(e.execution_status) &&
      e.recovery_attempts < (e.max_recovery_attempts ?? 3) &&
      (!e.next_attempt_at || Date.parse(e.next_attempt_at) <= now) &&
      (!e.lease_until || Date.parse(e.lease_until) < now) &&
      now - Date.parse(e.updated_at) >= staleSec * 1000
    );
  }

  // ---- Integración: operaciones atómicas (sin await entre lectura y escritura) ----
  async reserveProviderCall(provider, dailyLimit = null) {
    const db = this._read();
    const today = todayIsoDate();
    let row = db.provider_health[provider] || { provider, circuit_state: 'CLOSED', consecutive_failures: 0, opened_until: null, daily_requests: 0, daily_limit: dailyLimit, quota_date: today, last_error: null };
    if (row.quota_date !== today) { row.daily_requests = 0; row.quota_date = today; }
    if (dailyLimit !== null && dailyLimit !== undefined) row.daily_limit = dailyLimit;
    const limit = row.daily_limit;
    const allowed = limit === null || limit === undefined || row.daily_requests < limit;
    if (allowed) row.daily_requests += 1;
    db.provider_health[provider] = row;
    this._write(db);
    return { allowed, row };
  }

  async recordProviderSuccess(provider) {
    const db = this._read();
    const row = db.provider_health[provider];
    if (!row) return null;
    Object.assign(row, { consecutive_failures: 0, circuit_state: 'CLOSED', opened_until: null, last_error: null, last_success_at: new Date().toISOString() });
    this._write(db);
    return row;
  }

  async recordProviderFailure(provider, { threshold, cooldownSec, error }) {
    const db = this._read();
    const row = db.provider_health[provider];
    if (!row) return null;
    row.consecutive_failures += 1;
    row.last_error = error || null;
    row.last_error_at = new Date().toISOString();
    const opened = row.consecutive_failures >= threshold;
    if (opened) { row.circuit_state = 'OPEN'; row.opened_until = new Date(Date.now() + cooldownSec * 1000).toISOString(); }
    this._write(db);
    return { row, opened };
  }

  async acquireLease(execution_id, owner, ttlSec = 600) {
    const db = this._read();
    const row = db.agent_executions[execution_id];
    if (!row || row.execution_status === 'completed') return null;
    if (!['queued', 'processing', 'interrupted'].includes(row.execution_status)) return null;
    const valid = row.lease_until && Date.parse(row.lease_until) >= Date.now();
    const free = !valid || row.lease_owner === owner;
    if (!free) return null;
    // Nuevo término de propiedad => nuevo fencing token; la renovación del mismo propietario con lease vigente lo conserva
    if (!(valid && row.lease_owner === owner)) row.lease_epoch = Number(row.lease_epoch || 0) + 1;
    row.lease_owner = owner;
    row.lease_until = new Date(Date.now() + ttlSec * 1000).toISOString();
    row.updated_at = new Date().toISOString();
    this._write(db);
    return row;
  }

  async releaseLease(execution_id, owner, fenceEpoch = null) {
    const db = this._read();
    const row = db.agent_executions[execution_id];
    if (!row) return;
    if (row.lease_owner !== owner || (fenceEpoch !== null && fenceEpoch !== undefined && Number(row.lease_epoch) !== Number(fenceEpoch))) {
      throw new LeaseLostError('No se puede liberar el lease: propietario o epoch de fencing inválido');
    }
    row.lease_owner = null;
    row.lease_until = null;
    this._write(db);
  }

  async resetFailed(execution_id) {
    const db = this._read();
    const row = db.agent_executions[execution_id];
    if (!row || row.execution_status !== 'failed') return null;
    Object.assign(row, { execution_status: 'interrupted', lease_owner: null, lease_until: null, updated_at: new Date().toISOString() });
    this._write(db);
    return row;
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

  async updateExecution(execution_id, patch, fence = null) {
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
      'workstream_plan',
    ]);
    const keys = Object.keys(patch);
    const sets = keys.map((k, idx) => `${k} = $${idx + 2}${jsonFields.has(k) ? '::jsonb' : ''}`);
    const values = keys.map((k) => (jsonFields.has(k) ? JSON.stringify(patch[k]) : patch[k]));
    const n = keys.length + 2;
    const fenceSql = fence ? ` AND lease_owner = $${n} AND lease_epoch = $${n + 1} AND lease_until > NOW()` : '';
    const res = await this.pool.query(
      `UPDATE agent_executions SET ${sets.join(', ')} WHERE execution_id = $1${fenceSql} RETURNING *`,
      [execution_id, ...values, ...(fence ? [fence.owner, fence.token] : [])]
    );
    if (res.rows.length === 0) { if (fence) throw new LeaseLostError(); throw new Error(`Execution not found: ${execution_id}`); }
    return res.rows[0];
  }

  async saveEvaluatorRun(run, fence = null) {
    if (!fence) return this._insertRun(this.pool, run);
    // El FOR SHARE bloquea cualquier toma de lease concurrente (UPDATE) hasta el COMMIT: no hay ventana entre comprobar y escribir.
    const c = await this.pool.connect();
    try {
      await c.query('BEGIN');
      const ok = await c.query('SELECT 1 FROM agent_executions WHERE execution_id = $1 AND lease_owner = $2 AND lease_epoch = $3 AND lease_until > NOW() FOR SHARE', [run.execution_id, fence.owner, fence.token]);
      if (!ok.rows.length) { await c.query('ROLLBACK'); throw new LeaseLostError(); }
      await this._insertRun(c, run); await c.query('COMMIT');
    } catch (e) { try { await c.query('ROLLBACK'); } catch {} throw e; } finally { c.release(); }
  }

  async _insertRun(client, run) {
    await client.query(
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

  async appendEvent(event, fence = null) {
    if (!fence) {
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
      return;
    }

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const lockRes = await client.query(
        'SELECT lease_owner, lease_epoch, lease_until FROM agent_executions WHERE execution_id = $1 FOR UPDATE',
        [event.execution_id]
      );
      if (!lockRes.rows.length) {
        await client.query('ROLLBACK');
        throw new LeaseLostError(`Execution not found: ${event.execution_id}`);
      }
      const row = lockRes.rows[0];
      const valid = row.lease_owner === fence.owner &&
                    Number(row.lease_epoch) === Number(fence.token) &&
                    row.lease_until &&
                    new Date(row.lease_until).getTime() > Date.now();
      if (!valid) {
        await client.query('ROLLBACK');
        throw new LeaseLostError();
      }

      await client.query(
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
      await client.query('COMMIT');
    } catch (e) {
      try { await client.query('ROLLBACK'); } catch {}
      throw e;
    } finally {
      client.release();
    }
  }

  async getEvents(execution_id) {
    const res = await this.pool.query(
      'SELECT * FROM execution_events WHERE execution_id = $1 ORDER BY created_at ASC',
      [execution_id]
    );
    return res.rows;
  }

  async recordTelemetry(entry, fence = null) {
    const t = normalizeTelemetry(entry);
    const cols = [t.execution_id, t.stage, t.agent, t.provider, t.model, t.attempt, t.chain_index, t.is_retry, t.latency_ms, t.http_status, t.success, t.outcome, t.error_message, t.retry_after_ms, t.prompt_tokens, t.completion_tokens, t.total_tokens, t.usage_available, JSON.stringify(t.metadata)];
    const insertCols = 'execution_id, stage, agent, provider, model, attempt, chain_index, is_retry, latency_ms, http_status, success, outcome, error_message, retry_after_ms, prompt_tokens, completion_tokens, total_tokens, usage_available, metadata';
    if (!fence || !t.execution_id) {
      await this.pool.query(`INSERT INTO provider_telemetry (${insertCols}) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19::jsonb)`, cols);
      return;
    }
    // Una sola sentencia: inserta solo si el fencing token sigue vigente.
    const res = await this.pool.query(
      `INSERT INTO provider_telemetry (${insertCols})
       SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19::jsonb
       WHERE EXISTS (SELECT 1 FROM agent_executions WHERE execution_id = $1 AND lease_owner = $20 AND lease_epoch = $21 AND lease_until > NOW())`,
      [...cols, fence.owner, fence.token]
    );
    if (res.rowCount === 0) throw new LeaseLostError();
  }

  async getTelemetry(execution_id) {
    const res = await this.pool.query('SELECT * FROM provider_telemetry WHERE execution_id = $1 ORDER BY telemetry_id ASC', [execution_id]);
    return res.rows;
  }

  async saveWorkstream(ws, fence = null) {
    const j = (v) => JSON.stringify(v ?? null);
    const vals = [ws.execution_id, ws.workstream_id, ws.seq ?? 0, ws.objective, ws.specialist, ws.category ?? null, ws.provider ?? null, ws.model ?? null,
      j(ws.required_inputs || []), j(ws.dependencies || []), j(ws.acceptance_criteria || []), ws.status || 'pending', ws.result == null ? null : j(ws.result),
      j(ws.errors || []), j(ws.unresolved_issues || []), j(ws.external_tools_required || []), Boolean(ws.human_validation_required), ws.latency_ms ?? null, ws.started_at ?? null, ws.finished_at ?? null];
    const body = `INSERT INTO workstreams (execution_id, workstream_id, seq, objective, specialist, category, provider, model, required_inputs, dependencies, acceptance_criteria, status, result, errors, unresolved_issues, external_tools_required, human_validation_required, latency_ms, started_at, finished_at)`;
    const values = `$1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10::jsonb,$11::jsonb,$12,$13::jsonb,$14::jsonb,$15::jsonb,$16::jsonb,$17,$18,$19,$20`;
    const upsert = `ON CONFLICT (execution_id, workstream_id) DO UPDATE SET seq=EXCLUDED.seq, objective=EXCLUDED.objective, specialist=EXCLUDED.specialist, category=EXCLUDED.category, provider=EXCLUDED.provider, model=EXCLUDED.model, required_inputs=EXCLUDED.required_inputs, dependencies=EXCLUDED.dependencies, acceptance_criteria=EXCLUDED.acceptance_criteria, status=EXCLUDED.status, result=EXCLUDED.result, errors=EXCLUDED.errors, unresolved_issues=EXCLUDED.unresolved_issues, external_tools_required=EXCLUDED.external_tools_required, human_validation_required=EXCLUDED.human_validation_required, latency_ms=EXCLUDED.latency_ms, started_at=EXCLUDED.started_at, finished_at=EXCLUDED.finished_at, updated_at=NOW() RETURNING *`;
    if (!fence) { const r = await this.pool.query(`${body} VALUES (${values}) ${upsert}`, vals); return r.rows[0]; }
    const r = await this.pool.query(
      `${body} SELECT ${values} WHERE EXISTS (SELECT 1 FROM agent_executions WHERE execution_id = $1 AND lease_owner = $21 AND lease_epoch = $22 AND lease_until > NOW()) ${upsert}`,
      [...vals, fence.owner, fence.token]
    );
    if (!r.rows.length) throw new LeaseLostError();
    return r.rows[0];
  }

  async getWorkstreams(execution_id) {
    const res = await this.pool.query('SELECT * FROM workstreams WHERE execution_id = $1 ORDER BY seq ASC, workstream_id ASC', [execution_id]);
    return res.rows;
  }

  storeInfo() { return { type: 'postgres', location: 'DATABASE_URL (redacted)' }; }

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

  async findInterruptedExecutions({ staleSec = 0 } = {}) {
    const res = await this.pool.query(
      `SELECT * FROM agent_executions
       WHERE execution_status IN ('queued', 'processing', 'interrupted')
         AND (lease_until IS NULL OR lease_until < NOW())
         AND updated_at < NOW() - make_interval(secs => $1::int)
       ORDER BY created_at ASC LIMIT 20`, [staleSec]
    );
    return res.rows;
  }

  // ---- Integración: operaciones atómicas en una sola sentencia SQL ----
  async ensureSchema() {
    await runMigrations(this.pool);
  }

  async reserveProviderCall(provider, dailyLimit = null) {
    await this.pool.query('INSERT INTO provider_health (provider, daily_limit) VALUES ($1, $2) ON CONFLICT (provider) DO NOTHING', [provider, dailyLimit]);
    const res = await this.pool.query(
      `UPDATE provider_health SET
         daily_requests = CASE WHEN quota_date < CURRENT_DATE THEN 1 ELSE daily_requests + 1 END,
         quota_date = CURRENT_DATE,
         daily_limit = COALESCE($2::int, daily_limit),
         updated_at = NOW()
       WHERE provider = $1
         AND (CASE WHEN quota_date < CURRENT_DATE THEN 0 ELSE daily_requests END) < COALESCE($2::int, daily_limit, 2147483647)
       RETURNING *`,
      [provider, dailyLimit]
    );
    if (res.rows.length) return { allowed: true, row: res.rows[0] };
    const cur = await this.pool.query('SELECT * FROM provider_health WHERE provider = $1', [provider]);
    return { allowed: false, row: cur.rows[0] };
  }

  async recordProviderSuccess(provider) {
    const res = await this.pool.query(
      `UPDATE provider_health SET consecutive_failures = 0, circuit_state = 'CLOSED', opened_until = NULL, last_error = NULL, last_success_at = NOW(), updated_at = NOW()
       WHERE provider = $1 RETURNING *`, [provider]);
    return res.rows[0] || null;
  }

  async recordProviderFailure(provider, { threshold, cooldownSec, error }) {
    const res = await this.pool.query(
      `UPDATE provider_health SET
         consecutive_failures = consecutive_failures + 1,
         circuit_state = CASE WHEN consecutive_failures + 1 >= $2 THEN 'OPEN' ELSE circuit_state END,
         opened_until  = CASE WHEN consecutive_failures + 1 >= $2 THEN NOW() + make_interval(secs => $3::int) ELSE opened_until END,
         last_error = $4, last_error_at = NOW(), updated_at = NOW()
       WHERE provider = $1 RETURNING *, (consecutive_failures >= $2) AS opened`,
      [provider, threshold, cooldownSec, error || null]);
    return res.rows[0] ? { row: res.rows[0], opened: res.rows[0].opened } : null;
  }

  async acquireLease(execution_id, owner, ttlSec = 600) {
    const res = await this.pool.query(
      `UPDATE agent_executions SET
         lease_epoch = CASE WHEN lease_owner = $2 AND lease_until >= NOW() THEN lease_epoch ELSE lease_epoch + 1 END,
         lease_owner = $2, lease_until = NOW() + make_interval(secs => $3::int)
       WHERE execution_id = $1 AND execution_status IN ('queued','processing','interrupted')
         AND (lease_until IS NULL OR lease_until < NOW() OR lease_owner = $2)
       RETURNING *`, [execution_id, owner, ttlSec]);
    return res.rows[0] || null;
  }

  async releaseLease(execution_id, owner, fenceEpoch = null) {
    if (fenceEpoch !== null && fenceEpoch !== undefined) {
      await this.pool.query(
        'UPDATE agent_executions SET lease_owner = NULL, lease_until = NULL WHERE execution_id = $1 AND lease_owner = $2 AND lease_epoch = $3',
        [execution_id, owner, fenceEpoch]
      );
    } else {
      await this.pool.query(
        'UPDATE agent_executions SET lease_owner = NULL, lease_until = NULL WHERE execution_id = $1 AND lease_owner = $2',
        [execution_id, owner]
      );
    }
  }

  async resetFailed(execution_id) {
    const res = await this.pool.query(
      `UPDATE agent_executions SET execution_status = 'interrupted', lease_owner = NULL, lease_until = NULL
       WHERE execution_id = $1 AND execution_status = 'failed' RETURNING *`, [execution_id]);
    return res.rows[0] || null;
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
  LeaseLostError,
  FilePersistenceStore,
  PostgresPersistenceStore,
  createStore,
};
