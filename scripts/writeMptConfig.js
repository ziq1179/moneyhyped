'use strict';

/**
 * Generate MoneyPrinterTurbo's config.toml from environment variables.
 *
 * Cloud containers never commit config.toml (it contains live API keys), so the
 * worker writes it at startup from Vercel secrets. Existing values in
 * config.example.toml are preserved; only the keys below are overridden.
 */

const fs = require('fs');
const path = require('path');

const ROOT_DIR = path.resolve(__dirname, '..');
const DEFAULT_EXAMPLE = path.join(ROOT_DIR, 'vendor', 'MoneyPrinterTurbo', 'config.example.toml');
const DEFAULT_OUTPUT = path.join(ROOT_DIR, 'vendor', 'MoneyPrinterTurbo', 'config.toml');

function tomlString(value) {
  return `"${String(value).replace(/\r?\n/g, ' ').replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function tomlArray(values) {
  return `[${values.map(tomlString).join(', ')}]`;
}

function settingsFromEnv(env = process.env) {
  const pexelsKeys = String(env.PEXELS_API_KEY || '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);

  const settings = [];
  const add = (section, key, value, formatter = tomlString) => {
    if (value !== undefined && value !== null && String(value) !== '') {
      settings.push({ section, key, value: formatter(value) });
    }
  };
  const addNumber = (section, key, value) =>
    add(section, key, value, (raw) => String(raw));

  add('', 'log_level', env.MPT_LOG_LEVEL || 'WARNING');
  addNumber('', 'listen_port', env.MPT_LISTEN_PORT);
  add('', 'listen_host', env.MPT_LISTEN_HOST || '0.0.0.0');
  add('app', 'api_key', env.MPT_API_KEY);
  add('app', 'llm_provider', env.LLM_PROVIDER || 'groq');
  add('app', 'groq_api_key', env.GROQ_API_KEY);
  add('app', 'groq_base_url', env.GROQ_BASE_URL);
  add('app', 'groq_model_name', env.GROQ_MODEL_NAME || 'openai/gpt-oss-120b');
  add('app', 'video_source', env.MPT_VIDEO_SOURCE || 'pexels');
  add('app', 'subtitle_provider', env.MPT_SUBTITLE_PROVIDER || 'edge');
  if (pexelsKeys.length) {
    settings.push({ section: 'app', key: 'pexels_api_keys', value: tomlArray(pexelsKeys) });
  }
  return settings;
}

function applySettings(template, settings) {
  let section = '';
  const remaining = new Map();
  for (const setting of settings) {
    remaining.set(`${setting.section}.${setting.key}`, setting);
  }

  const output = template.split(/\r?\n/).map((line) => {
    const sectionMatch = /^\s*\[([^\]]+)\]\s*(?:#.*)?$/.exec(line);
    if (sectionMatch) {
      section = sectionMatch[1].trim();
      return line;
    }

    const keyMatch = /^(\s*)([A-Za-z0-9_-]+)(\s*=\s*)(.*)$/.exec(line);
    if (!keyMatch) return line;
    const mapKey = `${section}.${keyMatch[2]}`;
    const setting = remaining.get(mapKey);
    if (!setting) return line;

    remaining.delete(mapKey);
    const rendered =
      typeof setting.value === 'number' || /^-?\d+(?:\.\d+)?$/.test(String(setting.value))
        ? String(setting.value)
        : setting.value;
    return `${keyMatch[1]}${keyMatch[2]}${keyMatch[3]}${rendered}`;
  });

  const missing = [...remaining.keys()];
  if (missing.length) {
    throw new Error(`config.example.toml is missing keys: ${missing.join(', ')}`);
  }
  return output.join('\n');
}

function writeMptConfig(options = {}) {
  const examplePath = path.resolve(options.examplePath || DEFAULT_EXAMPLE);
  const outputPath = path.resolve(options.outputPath || DEFAULT_OUTPUT);
  const env = options.env || process.env;
  const template = fs.readFileSync(examplePath, 'utf8');
  const rendered = applySettings(template, settingsFromEnv(env));
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, rendered, 'utf8');
  return { outputPath, settings: settingsFromEnv(env).map((setting) => setting.key) };
}

if (require.main === module) {
  try {
    const result = writeMptConfig();
    console.log(`[writeMptConfig] wrote ${result.outputPath}`);
  } catch (error) {
    console.error(`[writeMptConfig] ${error.message}`);
    process.exit(1);
  }
}

module.exports = { writeMptConfig, applySettings, settingsFromEnv, tomlString, tomlArray };
