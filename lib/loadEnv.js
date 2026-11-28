'use strict';

/**
 * Minimal .env loader (no dependency). Existing process env always wins unless
 * { override: true } is passed.
 *
 * Supported syntax:
 *   KEY=value
 *   KEY="value with spaces"
 *   export KEY=value
 *   # comment
 *
 * @param {string} [filePath] defaults to <cwd>/.env
 * @param {{override?: boolean}} [options]
 * @returns {Record<string,string>} the values read from the file
 */

const fs = require('fs');
const path = require('path');

function parseEnvValue(raw) {
  const value = raw.trim();
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    return value.slice(1, -1).replace(/\\"/g, '"');
  }
  return value;
}

function loadEnv(filePath = path.resolve(process.cwd(), '.env'), options = {}) {
  let text;
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }

  const loaded = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;

    let key = line.slice(0, eq).trim();
    if (key.startsWith('export ')) key = key.slice('export '.length).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;

    const value = parseEnvValue(line.slice(eq + 1));
    loaded[key] = value;
    if (options.override || process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
  return loaded;
}

/** Upsert keys into a .env file, preserving comments and unrelated lines. */
function upsertEnvFile(filePath, values) {
  let lines = [];
  try {
    lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  const keys = new Set(Object.keys(values));
  const seen = new Set();
  const quote = (value) =>
    /[\s#"']/.test(value) ? `"${String(value).replace(/"/g, '\\"')}"` : String(value);

  const out = lines.map((line) => {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
    if (match && keys.has(match[1])) {
      seen.add(match[1]);
      return `${match[1]}=${quote(values[match[1]])}`;
    }
    return line;
  });

  while (out.length > 0 && out[out.length - 1].trim() === '') out.pop();
  for (const key of keys) {
    if (!seen.has(key)) out.push(`${key}=${quote(values[key])}`);
  }

  fs.writeFileSync(filePath, `${out.join('\n')}\n`, 'utf8');
}

module.exports = { loadEnv, upsertEnvFile };
