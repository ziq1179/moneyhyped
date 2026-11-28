'use strict';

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
