'use strict';

/**
 * Push local configuration into the linked Vercel project without printing
 * secret values. Reads .env (app secrets) and .env.local (Vercel-injected
 * storage values), then calls `vercel env add` with values supplied via stdin.
 * Local-only keys (REDIS_URL, MPT_START_API, local ports, YouTube OAuth
 * credentials) are never pushed: this path keeps rendering on the local
 * machine and deploys no daemons.
 *
 * Usage:
 *   node scripts/vercelEnvSync.js --dry-run
 *   node scripts/vercelEnvSync.js
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { loadEnv } = require('../lib/loadEnv');

const ROOT_DIR = path.resolve(__dirname, '..');
const PROJECT = 'moneyhyped';
const ENVIRONMENT = 'production';

const STORAGE_KEYS = ['DATABASE_URL', 'BLOB_READ_WRITE_TOKEN'];
const STORAGE_CANDIDATES = {
  DATABASE_URL: [
    'DATABASE_URL',
    'POSTGRES_URL',
    'POSTGRES_PRISMA_URL',
    'NEON_DATABASE_URL',
  ],
  BLOB_READ_WRITE_TOKEN: ['BLOB_READ_WRITE_TOKEN', 'VERCEL_BLOB_READ_WRITE_TOKEN'],
};
// Values that are meaningful only on this Windows machine. TZ is reserved by
// Vercel and is already set in Dockerfile.web. YouTube OAuth credentials are
// local-only by design; the deployed UI never touches the YouTube API.
const EXCLUDE_KEYS = new Set([
  'REDIS_URL',
  'MPT_TASKS_DIR',
  'TZ',
  'YOUTUBE_CLIENT_ID',
  'YOUTUBE_CLIENT_SECRET',
  'YOUTUBE_REFRESH_TOKEN',
]);
// Cloud values that must win even if local .env has a different value.
const FORCE_CLOUD_DEFAULTS = new Set([
  'PUBLISH_UI_HOST',
  'PUBLISH_UI_PORT',
  'MPT_START_API',
  'MPT_API_URL',
]);
const SECRET_KEYS = new Set([
  ...STORAGE_KEYS,
  'GROQ_API_KEY',
  'PEXELS_API_KEY',
  'MPT_API_KEY',
  'FB_PAGE_ACCESS_TOKEN',
  'FB_PAGE_TOKEN_1360698820465218',
  'FB_PAGE_TOKEN_882471261626431',
]);
const REQUIRED_KEYS = [
  ...STORAGE_KEYS,
  'GROQ_API_KEY',
  'PEXELS_API_KEY',
  'FB_PAGE_ACCESS_TOKEN',
  'FB_PAGE_TOKEN_1360698820465218',
  'FB_PAGE_TOKEN_882471261626431',
];
const DEFAULTS = {
  GROQ_BASE_URL: 'https://api.groq.com/openai/v1',
  GROQ_MODEL_NAME: 'openai/gpt-oss-120b',
  LLM_PROVIDER: 'groq',
  MPT_START_API: 'true',
  MPT_API_URL: 'http://127.0.0.1:8080',
  MPT_READY_TIMEOUT_MS: '120000',
  PUBLISH_UI_HOST: '0.0.0.0',
  PUBLISH_UI_PORT: '3000',
  DATABASE_POOL_MAX: '5',
  UPLOAD_QUEUE_NAME: 'video-upload',
  UPLOAD_JOB_ATTEMPTS: '5',
  UPLOAD_BACKOFF_MS: '60000',
  UPLOAD_CONCURRENCY: '1',
  MPT_POLL_INTERVAL_MS: '10000',
  MPT_POLL_MAX_ATTEMPTS: '180',
  FB_CHUNK_SIZE_BYTES: '10485760',
  FB_TIMEOUT_MS: '120000',
  FB_REEL_STATUS_TIMEOUT_MS: '120000',
  AUTOPILOT_CHECK_MS: '60000',
  QURAN_AUTOPILOT_CHECK_MS: '60000',
};

function hasValue(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function firstValue(source, keys) {
  for (const key of keys) {
    if (hasValue(source[key])) return String(source[key]).trim();
  }
  return '';
}

/** Read only the two keys we need from MPT's TOML; never echo their values. */
function readMptSecrets() {
  const configPath = path.join(
    ROOT_DIR,
    'vendor',
    'MoneyPrinterTurbo',
    'config.toml'
  );
  const secrets = {};
  let text;
  try {
    text = fs.readFileSync(configPath, 'utf8');
  } catch {
    return secrets;
  }
  for (const line of text.split(/\r?\n/)) {
    let match = /^\s*groq_api_key\s*=\s*"([^"]+)"/.exec(line);
    if (match && !secrets.GROQ_API_KEY) secrets.GROQ_API_KEY = match[1];
    match = /^\s*pexels_api_keys\s*=\s*\[\s*"([^"]+)"/.exec(line);
    if (match && !secrets.PEXELS_API_KEY) secrets.PEXELS_API_KEY = match[1];
  }
  return secrets;
}

function buildValues() {
  const appEnv = loadEnv(path.join(ROOT_DIR, '.env'));
  const cloudEnv = loadEnv(path.join(ROOT_DIR, '.env.local'));
  const mptSecrets = readMptSecrets();
  const values = {};

  for (const [key, value] of Object.entries(appEnv)) {
    if (!EXCLUDE_KEYS.has(key) && hasValue(value)) values[key] = String(value).trim();
  }

  for (const key of STORAGE_KEYS) {
    const mapped = firstValue(cloudEnv, STORAGE_CANDIDATES[key]);
    if (mapped) values[key] = mapped;
  }

  for (const key of ['GROQ_API_KEY', 'PEXELS_API_KEY']) {
    if (!hasValue(values[key]) && hasValue(mptSecrets[key])) {
      values[key] = String(mptSecrets[key]).trim();
    }
  }

  for (const [key, defaultValue] of Object.entries(DEFAULTS)) {
    if (!hasValue(values[key])) values[key] = defaultValue;
  }
  for (const key of FORCE_CLOUD_DEFAULTS) {
    values[key] = DEFAULTS[key];
  }
  for (const key of EXCLUDE_KEYS) delete values[key];

  return values;
}

function addVariable(key, value) {
  const sensitive = SECRET_KEYS.has(key) ? '--sensitive' : '--no-sensitive';
  const command =
    `vercel env add ${key} --project ${PROJECT} ` +
    `--environment ${ENVIRONMENT} --force --yes ${sensitive}`;
  const result = spawnSync('cmd.exe', ['/c', command], {
    cwd: ROOT_DIR,
    input: value,
    encoding: 'utf8',
    windowsHide: true,
  });
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || '').trim().split(/\r?\n/).pop();
    throw new Error(`${key}: ${detail || `exit ${result.status}`}`);
  }
}

function main() {
  const dryRun = process.argv.includes('--dry-run');
  const values = buildValues();
  const missing = REQUIRED_KEYS.filter((key) => !hasValue(values[key]));
  const keys = Object.keys(values).sort();

  console.log(`[vercelEnvSync] ${dryRun ? 'dry run' : 'pushing'} ${keys.length} variables to ${PROJECT}`);
  for (const key of keys) {
    console.log(`  ${key}: ${hasValue(values[key]) ? 'set' : 'EMPTY'}`);
  }

  if (missing.length > 0) {
    console.error(`[vercelEnvSync] missing required values: ${missing.join(', ')}`);
    process.exitCode = 2;
    return;
  }
  if (dryRun) return;

  for (const key of keys) {
    addVariable(key, values[key]);
    console.log(`  pushed ${key}`);
  }
  console.log('[vercelEnvSync] done. Redeploy so the Vercel Service receives the variables.');
}

try {
  main();
} catch (error) {
  console.error(`[vercelEnvSync] failed: ${error && error.message ? error.message : error}`);
  process.exitCode = 1;
}
