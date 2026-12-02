'use strict';

const crypto = require('crypto');

/**
 * Cloud state adapters.
 *
 * The local build keeps state in JSON/JSONL files. Vercel Services and Daemons
 * have ephemeral filesystems, so the cloud build stores the same data in
 * Postgres:
 *
 *   app_state        autopilot/Quran state, config overrides, small JSON
 *   page_tokens      Facebook page tokens (never committed or written to disk)
 *   publish_history  append-only publish log
 *   videos           rendered MP4 metadata + Blob URL
 *   manual_triggers  on-demand publish requests from the cloud UI, picked up
 *                    by the local renderer (rendering stays off Vercel)
 *
 * Redis/BullMQ remains a separate external service; it is not used here.
 */

const SCHEMA = `
CREATE TABLE IF NOT EXISTS app_state (
  key text PRIMARY KEY,
  value jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS page_tokens (
  page_id text PRIMARY KEY,
  token_env text NOT NULL,
  name text NOT NULL,
  token text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS publish_history (
  id text PRIMARY KEY,
  at timestamptz NOT NULL,
  entry jsonb NOT NULL
);
CREATE INDEX IF NOT EXISTS publish_history_at_idx ON publish_history (at DESC);

CREATE TABLE IF NOT EXISTS videos (
  task_id text PRIMARY KEY,
  file_name text NOT NULL,
  title text,
  aspect text,
  size_bytes bigint NOT NULL DEFAULT 0,
  duration_sec double precision,
  modified_at timestamptz NOT NULL,
  url text,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS videos_modified_at_idx ON videos (modified_at DESC);

CREATE TABLE IF NOT EXISTS manual_triggers (
  id text PRIMARY KEY,
  status text NOT NULL DEFAULT 'pending',
  payload jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  claimed_at timestamptz,
  job_id text,
  result jsonb,
  error text
);
CREATE INDEX IF NOT EXISTS manual_triggers_status_created_idx
  ON manual_triggers (status, created_at);
`;

function sslOptionsFor(databaseUrl) {
  const requiresSsl =
    process.env.PGSSLMODE === 'require' || /[?&]sslmode=require\b/i.test(databaseUrl);
  return requiresSsl ? { rejectUnauthorized: false } : undefined;
}

function createCloudStore(options = {}) {
  const databaseUrl = options.databaseUrl || process.env.DATABASE_URL;
  if (!databaseUrl && !options.pool) {
    throw new Error(
      'DATABASE_URL is required for cloud storage (or pass a mock pool with { pool })'
    );
  }

  let pool = options.pool || null;
  let poolOwned = Boolean(options.pool);

  function getPool() {
    if (pool) return pool;
    // Lazy require: local installs without Postgres do not need the dependency.
    // eslint-disable-next-line global-require
    const { Pool } = require('pg');
    pool = new Pool({
      connectionString: databaseUrl,
      ssl: sslOptionsFor(databaseUrl),
      max: Math.max(1, Number(process.env.DATABASE_POOL_MAX) || 5),
    });
    poolOwned = false;
    return pool;
  }

  async function init() {
    await getPool().query(SCHEMA);
    return store;
  }

  async function query(text, params = []) {
    const result = await getPool().query(text, params);
    return result.rows;
  }

  async function getState(key, fallback = null) {
    const rows = await query('SELECT value FROM app_state WHERE key = $1', [String(key)]);
    return rows.length ? rows[0].value : fallback;
  }

  async function setState(key, value) {
    await query(
      `INSERT INTO app_state (key, value, updated_at)
       VALUES ($1, $2::jsonb, now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
      [String(key), JSON.stringify(value === undefined ? null : value)]
    );
    return value;
  }

  async function deleteState(key) {
    await query('DELETE FROM app_state WHERE key = $1', [String(key)]);
  }

  async function listPageTokens() {
    return query(
      'SELECT page_id, token_env, name, token, updated_at FROM page_tokens ORDER BY name'
    );
  }

  async function getPageToken(pageId) {
    const rows = await query('SELECT token FROM page_tokens WHERE page_id = $1', [String(pageId)]);
    return rows.length ? rows[0].token : null;
  }

  async function savePageToken({ pageId, tokenEnv, name, token }) {
    await query(
      `INSERT INTO page_tokens (page_id, token_env, name, token, updated_at)
       VALUES ($1, $2, $3, $4, now())
       ON CONFLICT (page_id) DO UPDATE SET
         token_env = EXCLUDED.token_env,
         name = EXCLUDED.name,
         token = EXCLUDED.token,
         updated_at = now()`,
      [String(pageId), String(tokenEnv), String(name), String(token)]
    );
    return { pageId: String(pageId), tokenEnv: String(tokenEnv), name: String(name) };
  }

  async function appendHistory(entry = {}) {
    const stored = {
      id: entry.id || require('crypto').randomUUID(),
      at: entry.at || new Date().toISOString(),
      status: 'published',
      ...entry,
    };
    await query(
      `INSERT INTO publish_history (id, at, entry)
       VALUES ($1, $2, $3::jsonb)
       ON CONFLICT (id) DO NOTHING`,
      [String(stored.id), stored.at, JSON.stringify(stored)]
    );
    return stored;
  }

  async function readHistory({ limit = 50 } = {}) {
    const safeLimit = Math.max(1, Math.min(Number(limit) || 50, 500));
    const rows = await query(
      'SELECT entry FROM publish_history ORDER BY at DESC, id DESC LIMIT $1',
      [safeLimit]
    );
    return rows.map((row) => row.entry);
  }

  async function upsertVideo(video = {}) {
    const taskId = String(video.taskId || '').trim();
    if (!taskId) throw new Error('video metadata needs a taskId');
    await query(
      `INSERT INTO videos
         (task_id, file_name, title, aspect, size_bytes, duration_sec, modified_at, url, metadata)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)
       ON CONFLICT (task_id) DO UPDATE SET
         file_name = EXCLUDED.file_name,
         title = EXCLUDED.title,
         aspect = EXCLUDED.aspect,
         size_bytes = EXCLUDED.size_bytes,
         duration_sec = EXCLUDED.duration_sec,
         modified_at = EXCLUDED.modified_at,
         url = EXCLUDED.url,
         metadata = EXCLUDED.metadata`,
      [
        taskId,
        String(video.fileName || 'final-1.mp4'),
        video.title || null,
        video.aspect || null,
        Number(video.sizeBytes) || 0,
        video.durationSec === undefined || video.durationSec === null
          ? null
          : Number(video.durationSec),
        video.modifiedAt || new Date().toISOString(),
        video.url || null,
        JSON.stringify(video.metadata || {}),
      ]
    );
    return { ...video, taskId };
  }

  async function getVideo(taskId) {
    const rows = await query('SELECT * FROM videos WHERE task_id = $1', [String(taskId)]);
    if (!rows.length) return null;
    const row = rows[0];
    return {
      taskId: row.task_id,
      fileName: row.file_name,
      title: row.title,
      aspect: row.aspect,
      sizeBytes: Number(row.size_bytes),
      durationSec: row.duration_sec === null ? null : Number(row.duration_sec),
      modifiedAt: row.modified_at ? new Date(row.modified_at).toISOString() : null,
      url: row.url || null,
      metadata: row.metadata || {},
    };
  }

  async function listVideos() {
    const rows = await query('SELECT * FROM videos ORDER BY modified_at DESC LIMIT 200');
    return rows.map((row) => ({
      taskId: row.task_id,
      fileName: row.file_name,
      title: row.title,
      aspect: row.aspect,
      sizeBytes: Number(row.size_bytes),
      durationSec: row.duration_sec === null ? null : Number(row.duration_sec),
      modifiedAt: row.modified_at ? new Date(row.modified_at).toISOString() : null,
      url: row.url || null,
      metadata: row.metadata || {},
    }));
  }

  async function listOldVideos({ cutoff, limit = 500 } = {}) {
    if (!cutoff) throw new Error('listOldVideos needs a cutoff timestamp');
    const safeLimit = Math.max(1, Math.min(Number(limit) || 500, 2000));
    const rows = await query(
      'SELECT * FROM videos WHERE modified_at < $1 ORDER BY modified_at ASC LIMIT $2',
      [cutoff, safeLimit]
    );
    return rows.map((row) => ({
      taskId: row.task_id,
      fileName: row.file_name,
      title: row.title,
      aspect: row.aspect,
      sizeBytes: Number(row.size_bytes),
      durationSec: row.duration_sec === null ? null : Number(row.duration_sec),
      modifiedAt: row.modified_at ? new Date(row.modified_at).toISOString() : null,
      url: row.url || null,
      metadata: row.metadata || {},
    }));
  }

  async function deleteVideo(taskId) {
    const id = String(taskId || '').trim();
    if (!id) return false;
    const result = await pool.query('DELETE FROM videos WHERE task_id = $1', [id]);
    return (result.rowCount || 0) > 0;
  }

  function mapTrigger(row) {
    const parseJson = (value) => {
      if (value === null || value === undefined) return null;
      return typeof value === 'string' ? JSON.parse(value) : value;
    };
    return {
      id: String(row.id),
      status: String(row.status),
      payload: parseJson(row.payload) || {},
      createdAt: row.created_at ? new Date(row.created_at).toISOString() : null,
      claimedAt: row.claimed_at ? new Date(row.claimed_at).toISOString() : null,
      jobId: row.job_id || null,
      result: parseJson(row.result),
      error: row.error || null,
    };
  }

  async function createManualTrigger(payload = {}) {
    const id = crypto.randomUUID();
    const createdAt = new Date().toISOString();
    await query(
      `INSERT INTO manual_triggers (id, status, payload, created_at)
       VALUES ($1, 'pending', $2::jsonb, $3)`,
      [id, JSON.stringify(payload), createdAt]
    );
    return { id, status: 'pending', createdAt };
  }

  async function getManualTrigger(id) {
    const rows = await query('SELECT * FROM manual_triggers WHERE id = $1', [String(id)]);
    return rows.length ? mapTrigger(rows[0]) : null;
  }

  async function listManualTriggers({ limit = 50 } = {}) {
    const safeLimit = Math.max(1, Math.min(Number(limit) || 50, 200));
    const rows = await query(
      'SELECT * FROM manual_triggers ORDER BY created_at DESC, id DESC LIMIT $1',
      [safeLimit]
    );
    return rows.map(mapTrigger);
  }

  /** Atomically move one pending trigger to "claiming" so only one worker takes it. */
  async function claimManualTrigger(id) {
    const rows = await query(
      `UPDATE manual_triggers
          SET status = 'claiming', claimed_at = now()
        WHERE id = $1 AND status = 'pending'
        RETURNING *`,
      [String(id)]
    );
    return rows.length ? mapTrigger(rows[0]) : null;
  }

  async function markManualTriggerQueued(id, jobId) {
    const rows = await query(
      `UPDATE manual_triggers
          SET status = 'queued', job_id = $2, claimed_at = now()
        WHERE id = $1
        RETURNING *`,
      [String(id), String(jobId || '')]
    );
    return rows.length ? mapTrigger(rows[0]) : null;
  }

  async function markManualTriggerActiveByJobId(jobId) {
    const rows = await query(
      `UPDATE manual_triggers
          SET status = 'active'
        WHERE job_id = $1 AND status IN ('pending', 'claiming', 'queued')
        RETURNING *`,
      [String(jobId)]
    );
    return rows.length ? mapTrigger(rows[0]) : null;
  }

  async function markManualTriggerDoneByJobId(jobId, result) {
    const rows = await query(
      `UPDATE manual_triggers
          SET status = 'completed', result = $2::jsonb
        WHERE job_id = $1
        RETURNING *`,
      [String(jobId), JSON.stringify(result || {})]
    );
    return rows.length ? mapTrigger(rows[0]) : null;
  }

  async function markManualTriggerFailedByJobId(jobId, error) {
    const rows = await query(
      `UPDATE manual_triggers
          SET status = 'failed', error = $2
        WHERE job_id = $1
        RETURNING *`,
      [String(jobId), String(error || 'unknown error')]
    );
    return rows.length ? mapTrigger(rows[0]) : null;
  }

  async function markManualTriggerFailed(id, error) {
    const rows = await query(
      `UPDATE manual_triggers
          SET status = 'failed', error = $2
        WHERE id = $1
        RETURNING *`,
      [String(id), String(error || 'unknown error')]
    );
    return rows.length ? mapTrigger(rows[0]) : null;
  }

  async function requeueStaleManualTriggers() {
    await query(
      `UPDATE manual_triggers
          SET status = 'pending', claimed_at = NULL, job_id = NULL
        WHERE status = 'claiming' AND claimed_at < now() - interval '2 minutes'`
    );
  }

  async function close() {
    if (pool && !poolOwned) {
      await pool.end();
      pool = null;
    }
  }

  const store = {
    mode: 'postgres',
    init,
    query,
    getState,
    setState,
    deleteState,
    listPageTokens,
    getPageToken,
    savePageToken,
    appendHistory,
    readHistory,
    upsertVideo,
    getVideo,
    listVideos,
    listOldVideos,
    deleteVideo,
    createManualTrigger,
    getManualTrigger,
    listManualTriggers,
    claimManualTrigger,
    markManualTriggerQueued,
    markManualTriggerActiveByJobId,
    markManualTriggerDoneByJobId,
    markManualTriggerFailedByJobId,
    markManualTriggerFailed,
    requeueStaleManualTriggers,
    close,
  };
  return store;
}

/** A synchronous config wrapper so existing schedulers can read config cheaply. */
function createCloudConfigStore(store, key, defaultConfig) {
  let cached = null;
  return {
    async load() {
      cached = { ...defaultConfig, ...(await store.getState(key, {})) };
      return cached;
    },
    async refresh() {
      return this.load();
    },
    get() {
      if (!cached) throw new Error(`config ${key} has not been loaded`);
      return cached;
    },
    async set(config) {
      cached = { ...cached, ...config };
      await store.setState(key, cached);
      return cached;
    },
  };
}

module.exports = { createCloudStore, createCloudConfigStore, SCHEMA };
