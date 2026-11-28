'use strict';

/**
 * Catalogue of Facebook Pages the UI can publish to.
 *
 * Page ids and names live in `config/pages.json` (safe to commit). Tokens never
 * do: each page points at an environment variable name, and the value is read
 * from `.env`. The first page reuses FB_PAGE_ACCESS_TOKEN so the CLI and the UI
 * share one credential; additional pages get their own FB_PAGE_TOKEN_<id> key.
 */

const fs = require('fs');
const path = require('path');
const { upsertEnvFile } = require('./loadEnv');

const DEFAULT_PAGES = [
  {
    id: '1324478354085216',
    name: 'Mind Melt Facts',
    tokenEnv: 'FB_PAGE_ACCESS_TOKEN',
  },
  {
    id: '1360698820465218',
    name: 'Quran Tafheem',
    tokenEnv: 'FB_PAGE_TOKEN_1360698820465218',
  },
  {
    id: '882471261626431',
    name: 'Moral Values',
    tokenEnv: 'FB_PAGE_TOKEN_882471261626431',
  },
];

/** A page token is a long alphanumeric run starting with EAA. */
const TOKEN_PATTERN = /^EAA[A-Za-z0-9_-]{50,}$/;

function configPath(rootDir) {
  return path.join(rootDir, 'config', 'pages.json');
}

function readConfig(rootDir) {
  try {
    const parsed = JSON.parse(fs.readFileSync(configPath(rootDir), 'utf8'));
    if (Array.isArray(parsed) && parsed.length > 0) return parsed;
  } catch (error) {
    if (error.code !== 'ENOENT') {
      throw new Error(`cannot read config/pages.json: ${error.message}`);
    }
  }
  return DEFAULT_PAGES;
}

/**
 * @param {string} rootDir
 * @param {Record<string,string|undefined>} [env]
 * @returns {Array<{id:string,name:string,tokenEnv:string,hasToken:boolean}>}
 */
function listPages(rootDir, env = process.env) {
  return readConfig(rootDir).map((page) => ({
    id: String(page.id),
    name: String(page.name),
    tokenEnv: String(page.tokenEnv),
    hasToken: Boolean(env[page.tokenEnv]),
  }));
}

/**
 * @returns {{id:string,name:string,tokenEnv:string,token:string}}
 * @throws {Error} when the page is unknown or has no token configured.
 */
function resolvePage(rootDir, pageId, env = process.env) {
  const wanted = String(pageId);
  const page = readConfig(rootDir).find((candidate) => String(candidate.id) === wanted);
  if (!page) {
    const known = listPages(rootDir, env).map((p) => `${p.name} (${p.id})`).join(', ');
    const error = new Error(`unknown page "${wanted}". Known pages: ${known}`);
    error.statusCode = 404;
    throw error;
  }
  const token = env[page.tokenEnv];
  if (!token) {
    const error = new Error(
      `page "${page.name}" is not connected yet — add its page access token in the UI`
    );
    error.statusCode = 409;
    error.code = 'PAGE_NO_TOKEN';
    throw error;
  }
  return {
    id: String(page.id),
    name: String(page.name),
    tokenEnv: String(page.tokenEnv),
    token: String(token),
  };
}

/** Persist a page token into `.env` under the page's tokenEnv key. */
function savePageToken(rootDir, pageId, token, envPath, env = process.env) {
  const value = String(token || '').trim().replace(/^["'`]+|["'`]+$/g, '');
  if (!TOKEN_PATTERN.test(value)) {
    const error = new Error(
      'that does not look like a page access token (expected a long "EAA..." string, ' +
        '100+ characters). Copy it from Graph API Explorer or scripts/getPageToken.js.'
    );
    error.statusCode = 400;
    throw error;
  }
  const page = readConfig(rootDir).find((candidate) => String(candidate.id) === String(pageId));
  if (!page) {
    const error = new Error(`unknown page "${pageId}"`);
    error.statusCode = 404;
    throw error;
  }
  upsertEnvFile(envPath, { [page.tokenEnv]: value });
  env[page.tokenEnv] = value;
  return { id: String(page.id), name: String(page.name), tokenEnv: String(page.tokenEnv) };
}

module.exports = {
  DEFAULT_PAGES,
  TOKEN_PATTERN,
  readConfig,
  listPages,
  resolvePage,
  savePageToken,
};
