'use strict';

/**
 * Copy cloud storage values into the local .env so this machine keeps rendering
 * but writes metadata/history to Neon and finished MP4s to Vercel Blob.
 *
 * Reads .env.local (from `vercel env pull`) and MPT's config.toml. Values are
 * never printed. Local-only settings (local Redis, no embedded MPT API) are
 * written explicitly; vercelEnvSync.js excludes them from Vercel.
 *
 * Usage: node scripts/syncLocalCloudEnv.js
 */

const fs = require('fs');
const path = require('path');
const { loadEnv } = require('../lib/loadEnv');

const ROOT_DIR = path.resolve(__dirname, '..');
const ENV_PATH = path.join(ROOT_DIR, '.env');
const CLOUD_ENV_PATH = path.join(ROOT_DIR, '.env.local');
const MPT_CONFIG_PATH = path.join(
  ROOT_DIR,
  'vendor',
  'MoneyPrinterTurbo',
  'config.toml'
);

function readText(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return '';
  }
}

function mptSecrets() {
  const text = readText(MPT_CONFIG_PATH);
  const secrets = {};
  for (const line of text.split(/\r?\n/)) {
    let match = /^\s*groq_api_key\s*=\s*"([^"]+)"/.exec(line);
    if (match && match[1]) secrets.GROQ_API_KEY = match[1];
    match = /^\s*pexels_api_keys\s*=\s*\[\s*"([^"]+)"/.exec(line);
    if (match && match[1]) secrets.PEXELS_API_KEY = match[1];
  }
  return secrets;
}

function cloudValues() {
  const cloud = loadEnv(CLOUD_ENV_PATH);
  const secrets = mptSecrets();
  const values = {
    DATABASE_URL: cloud.DATABASE_URL || cloud.POSTGRES_URL || cloud.POSTGRES_PRISMA_URL || '',
    BLOB_READ_WRITE_TOKEN: cloud.BLOB_READ_WRITE_TOKEN || '',
    GROQ_API_KEY: secrets.GROQ_API_KEY || '',
    PEXELS_API_KEY: secrets.PEXELS_API_KEY || '',
    // The free cloud path renders locally, so Redis stays on this machine.
    REDIS_URL: 'redis://127.0.0.1:6379',
    MPT_START_API: 'false',
    MPT_API_URL: 'http://127.0.0.1:8080',
    TZ: 'Asia/Karachi',
  };
  return Object.fromEntries(
    Object.entries(values).filter(
      ([, value]) => typeof value === 'string' && value.trim() !== ''
    )
  );
}

function upsertEnv(existingText, values) {
  const eol = existingText.includes('\r\n') ? '\r\n' : '\n';
  const lines = existingText.split(/\r?\n/);
  const seen = new Set();

  for (let i = 0; i < lines.length; i++) {
    const match = /^(\s*)([A-Z0-9_]+)(\s*=)/.exec(lines[i]);
    if (!match) continue;
    const key = match[2];
    if (!(key in values) || seen.has(key)) continue;
    lines[i] = `${key}=${values[key]}`;
    seen.add(key);
  }

  const missing = Object.keys(values).filter((key) => !seen.has(key));
  if (missing.length > 0) {
    while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
    if (lines.length > 0) lines.push('');
    lines.push('# Cloud storage / local renderer bridge (managed by syncLocalCloudEnv.js)');
    for (const key of missing) lines.push(`${key}=${values[key]}`);
  }

  return lines.join(eol) + eol;
}

function main() {
  const values = cloudValues();
  const required = ['DATABASE_URL', 'BLOB_READ_WRITE_TOKEN', 'GROQ_API_KEY', 'PEXELS_API_KEY'];
  const missing = required.filter((key) => !values[key]);
  if (missing.length > 0) {
    console.error(`[syncLocalCloudEnv] missing: ${missing.join(', ')}`);
    console.error('[syncLocalCloudEnv] run `vercel.cmd env pull --project moneyhyped .env.local` first');
    process.exitCode = 2;
    return;
  }

  const before = readText(ENV_PATH);
  fs.writeFileSync(ENV_PATH, upsertEnv(before, values), 'utf8');
  const written = Object.keys(values).sort();
  console.log(`[syncLocalCloudEnv] updated .env (${written.length} keys): ${written.join(', ')}`);
  console.log('[syncLocalCloudEnv] values were not printed. Restart local services to apply.');
}

try {
  main();
} catch (error) {
  console.error(`[syncLocalCloudEnv] failed: ${error && error.message ? error.message : error}`);
  process.exitCode = 1;
}
