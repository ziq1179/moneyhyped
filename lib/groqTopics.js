'use strict';

/**
 * Daily topic planning with Groq (OpenAI-compatible chat completions API).
 *
 * The key is read from MoneyPrinterTurbo's config.toml by default, so the
 * autopilot uses the same credential the renderer already uses. Override with
 * GROQ_API_KEY / GROQ_BASE_URL / GROQ_MODEL_NAME in .env if desired.
 *
 * Prompts are validated locally: a malformed or duplicate-heavy response is
 * rejected instead of quietly turning into five broken render jobs.
 */

const fs = require('fs');
const path = require('path');
const axios = require('axios');
const { cleanHook } = require('./reelHook');

const DEFAULT_MODEL = 'openai/gpt-oss-120b';
const DEFAULT_BASE_URL = 'https://api.groq.com/openai/v1';
const DEFAULT_TIMEOUT_MS = 90000;

/** Read only the Groq lines from MPT's TOML (no TOML dependency needed). */
function readGroqSettings(rootDir) {
  const configPath = path.join(
    rootDir,
    'vendor',
    'MoneyPrinterTurbo',
    'config.toml'
  );
  let text;
  try {
    text = fs.readFileSync(configPath, 'utf8');
  } catch {
    return {};
  }
  function value(key) {
    const match = new RegExp(`^\\s*${key}\\s*=\\s*"([^"]*)"`, 'm').exec(text);
    return match ? match[1].trim() : '';
  }
  return {
    apiKey: value('groq_api_key'),
    baseUrl: value('groq_base_url'),
    model: value('groq_model_name'),
  };
}

/** Strip markdown fences and parse the JSON object in an LLM response. */
function extractJsonObject(text) {
  const raw = String(text || '').trim();
  const withoutFences = raw
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '');
  const start = withoutFences.indexOf('{');
  const end = withoutFences.lastIndexOf('}');
  if (start < 0 || end <= start) {
    throw new Error('Groq did not return a JSON object');
  }
  try {
    return JSON.parse(withoutFences.slice(start, end + 1));
  } catch (error) {
    throw new Error(`could not parse Groq's JSON: ${error.message}`);
  }
}

function normalizeKey(value) {
  return String(value || '')
    .toLowerCase()
    // Keep letters and digits from every script (Urdu topics would otherwise
    // collapse to their ayah number and falsely collide with older posts).
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function isRepeat(topic, avoidKeys) {
  const key = normalizeKey(topic);
  if (!key) return true;
  return avoidKeys.some((old) => {
    if (old === key) return true;
    // Catch trivial rewordings like "Deep Sea Creatures" / "Deep sea creature".
    const longest = key.length >= old.length ? key : old;
    const shortest = key.length >= old.length ? old : key;
    return shortest.length >= 18 && longest.includes(shortest);
  });
}

// Models sometimes emit placeholder garbage ("***", "script continues") or a
// mangled non-Latin string where every letter became "?" / U+FFFD. Publishing
// that to Facebook is worse than skipping the batch, so reject those posts.
const PLACEHOLDER_PATTERN =
  /\uFFFD|\*{3,}|\?{2,}|\?(?:\s+\?){2,}|script continues|\(continued\)/i;

function hasPlaceholder(value) {
  return PLACEHOLDER_PATTERN.test(String(value || ''));
}

function normalizePosts(parsed, { count, maxCaptionChars, avoidKeys }) {
  const rawList = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed && parsed.posts)
      ? parsed.posts
      : [];
  const posts = [];
  const seen = new Set();

  for (const item of rawList) {
    if (posts.length >= count) break;
    if (!item || typeof item !== 'object') continue;

    const topic = String(item.topic || item.subject || '').trim().replace(/\s+/g, ' ');
    if (topic.length < 8 || topic.length > 120) continue;
    if (hasPlaceholder(topic)) continue;
    if (isRepeat(topic, [...seen, ...avoidKeys])) continue;

    const title = String(item.title || topic).trim().replace(/\s+/g, ' ').slice(0, 80);
    const caption = String(item.caption || item.description || '')
      .trim()
      .slice(0, maxCaptionChars);
    if (!caption) continue;
    if (hasPlaceholder(title) || hasPlaceholder(caption)) continue;
    if (item.script || item.video_script) {
      if (hasPlaceholder(item.script || item.video_script)) continue;
    }

    // The hook is the first visible subtitle / opening narration line. Older
    // prompts that omit it still get a punchy first line from the title.
    const hook = cleanHook(item.hook) || cleanHook(title, 100) || topic.slice(0, 100);

    // Optional narration script for video posts. When the model does not supply
    // one (e.g. text-only autopilots), fall back to the caption so existing
    // callers keep working unchanged.
    const script = String(item.script || item.video_script || '')
      .trim()
      .slice(0, 1600) || caption;

    posts.push({ topic, title, hook, caption, script });
    seen.add(normalizeKey(topic));
  }
  return posts;
}

function createTopicGenerator(options = {}) {
  const rootDir = options.rootDir || path.resolve(__dirname, '..');
  const settings = options.settings || readGroqSettings(rootDir);

  const apiKey =
    options.apiKey ||
    process.env.GROQ_API_KEY ||
    settings.apiKey;
  if (!apiKey) {
    throw new Error(
      'no Groq API key found — set GROQ_API_KEY in .env or groq_api_key in MPT config.toml'
    );
  }

  const baseUrl = String(
    options.baseUrl ||
      process.env.GROQ_BASE_URL ||
      settings.baseUrl ||
      DEFAULT_BASE_URL
  ).replace(/\/+$/, '');
  const model =
    options.model ||
    process.env.GROQ_MODEL_NAME ||
    settings.model ||
    DEFAULT_MODEL;
  const http = options.http || axios;
  const timeoutMs = Number(options.timeoutMs) || DEFAULT_TIMEOUT_MS;
  const maxAttempts = Math.max(1, Number(options.maxAttempts) || 3);
  const retryDelayMs =
    options.retryDelayMs === undefined ? 1500 : Number(options.retryDelayMs) || 0;
  const maxCaptionChars = Number(options.maxCaptionChars) || 600;

  /**
   * @param {{count:number, prompt:string, avoid?:string[]}} request
   * @returns {Promise<Array<{topic:string,title:string,caption:string}>>}
   */
  async function generate({ count = 5, prompt, avoid = [] } = {}) {
    if (!prompt) throw new Error('topic generator needs a prompt template');
    const avoidKeys = avoid.map(normalizeKey).filter(Boolean);
    let lastError = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const instructions = prompt
        .replaceAll('{count}', String(count))
        .replaceAll(
          '{avoid}',
          avoidKeys.length
            ? avoidKeys.slice(-40).map((key) => `"${key}"`).join(', ')
            : 'none'
        );
      try {
        const response = await http.post(
          `${baseUrl}/chat/completions`,
          {
            model,
            temperature: 0.95,
            messages: [
              { role: 'system', content: instructions },
              {
                role: 'user',
                content:
                  attempt === 1
                    ? 'Generate the batch now. Return only the JSON object.'
                    : `The previous response had unusable topics. Try again with completely different subjects (attempt ${attempt}). Return only the JSON object.`,
              },
            ],
          },
          {
            timeout: timeoutMs,
            headers: { Authorization: `Bearer ${apiKey}` },
          }
        );
        const choice =
          response && response.data && Array.isArray(response.data.choices)
            ? response.data.choices[0]
            : null;
        const text = choice && choice.message && choice.message.content;
        const parsed = extractJsonObject(text);
        const posts = normalizePosts(parsed, { count, maxCaptionChars, avoidKeys });
        if (posts.length < count) {
          throw new Error(
            `Groq returned only ${posts.length}/${count} usable, non-repeating topics`
          );
        }
        return posts;
      } catch (error) {
        lastError = error;
        if (attempt < maxAttempts && retryDelayMs > 0) {
          // A short pause avoids hammering a rate-limited free-tier key.
          await new Promise((resolve) => setTimeout(resolve, retryDelayMs * attempt));
        }
      }
    }
    throw new Error(`topic generation failed: ${lastError && lastError.message}`);
  }

  return { apiConfigured: true, baseUrl, model, generate };
}

module.exports = {
  DEFAULT_MODEL,
  DEFAULT_BASE_URL,
  readGroqSettings,
  extractJsonObject,
  normalizePosts,
  createTopicGenerator,
};
