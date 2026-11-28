'use strict';

/**
 * Capture a YouTube OAuth refresh token with a local loopback callback.
 *
 * One-time setup:
 *   1. In Google Cloud Console, enable YouTube Data API v3 and create an OAuth
 *      client of type "Desktop app".
 *   2. Add http://127.0.0.1:8090/oauth2callback as an authorized redirect URI.
 *   3. Run: npm.cmd run yt:token
 *      (or pass --client-id / --client-secret explicitly)
 *   4. Approve the consent screen in the browser. The refresh token is written
 *      to local .env as YOUTUBE_REFRESH_TOKEN. The value is NEVER printed.
 *
 * Usage:
 *   node scripts/getYouTubeToken.js [--port 8090] [--no-write]
 *        [--env-path .env] [--client-id ID] [--client-secret SECRET]
 *
 * Exit codes: 0 saved, 1 OAuth/HTTP failure, 2 bad usage.
 */

const http = require('http');
const path = require('path');
const crypto = require('crypto');
const axios = require('axios');
const { loadEnv, upsertEnvFile } = require('../lib/loadEnv');
const { YOUTUBE_UPLOAD_SCOPE } = require('../lib/youtubeUploader');

const ROOT_DIR = path.resolve(__dirname, '..');
const ENV_PATH = path.join(ROOT_DIR, '.env');
const DEFAULT_PORT = 8090;
const CALLBACK_PATH = '/oauth2callback';
const AUTH_BASE_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const CALLBACK_TIMEOUT_MS = 5 * 60 * 1000;

const USAGE = `
Capture a YouTube refresh token for manual Short uploads.

Usage:
  npm.cmd run yt:token -- [--port 8090] [--no-write] [--env-path .env]

Options:
  --port <n>          Loopback callback port (default 8090)
  --client-id <id>    OAuth client id (fallback: YOUTUBE_CLIENT_ID in .env)
  --client-secret <s> OAuth client secret (fallback: YOUTUBE_CLIENT_SECRET)
  --env-path <file>   Where to save the three YOUTUBE_* values (default: .env)
  --no-write          Do not touch .env; still validates the token response
  -h, --help          Show this help

Before running, add this redirect URI to the OAuth client in Google Cloud:
  http://127.0.0.1:8090/oauth2callback
`.trim();

function parseArgs(argv) {
  const args = { _flags: new Set() };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--help' || token === '-h') {
      args._flags.add('help');
      continue;
    }
    if (token === '--no-write') {
      args._flags.add('no-write');
      continue;
    }
    if (!token.startsWith('--')) throw new Error(`unexpected argument "${token}"`);
    const key = token.slice(2);
    const value = argv[i + 1];
    if (!value || value.startsWith('--')) throw new Error(`missing value for --${key}`);
    args[key.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())] = value;
    i++;
  }
  return args;
}

function redirectUri(port) {
  return `http://127.0.0.1:${Number(port) || DEFAULT_PORT}${CALLBACK_PATH}`;
}

/** Build the consent-screen URL. The client id is public; tokens never appear here. */
function buildAuthUrl({ clientId, port, state }) {
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri(port),
    response_type: 'code',
    scope: YOUTUBE_UPLOAD_SCOPE,
    access_type: 'offline',
    prompt: 'consent',
    include_granted_scopes: 'true',
    state,
  });
  return `${AUTH_BASE_URL}?${params.toString()}`;
}

/** Exchange the one-time code for a refresh token. */
async function exchangeCodeForToken(options = {}) {
  const httpClient = options.httpClient || axios;
  let response;
  try {
    response = await httpClient.request({
      method: 'POST',
      url: options.tokenUrl || TOKEN_URL,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      data: new URLSearchParams({
        client_id: options.clientId,
        client_secret: options.clientSecret,
        code: options.code,
        grant_type: 'authorization_code',
        redirect_uri: redirectUri(options.port),
      }).toString(),
      timeout: 30000,
      validateStatus: null,
    });
  } catch (error) {
    throw new Error(`could not reach Google's token endpoint: ${error.code || error.message}`);
  }
  const body = response.data || {};
  if (response.status >= 400 || body.error) {
    const reason = typeof body.error === 'string'
      ? body.error
      : (body.error && body.error.message) || 'unknown error';
    throw new Error(`Google rejected the code (HTTP ${response.status}): ${reason}`);
  }
  if (!body.refresh_token) {
    throw new Error('Google did not return a refresh token — check the OAuth client and scope.');
  }
  return { refreshToken: body.refresh_token, scope: body.scope || null };
}

/** Listen on loopback until Google redirects back with the authorization code. */
function waitForCallback({ port, state }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const server = http.createServer((req, res) => {
      const url = new URL(req.url, `http://127.0.0.1:${port}`);
      if (url.pathname !== CALLBACK_PATH) {
        res.writeHead(404);
        res.end('not found');
        return;
      }
      const finish = (status, html, error) => {
        res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(html);
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          server.close();
          if (error) reject(error);
          else resolve(url.searchParams.get('code'));
        }
      };
      const googleError = url.searchParams.get('error');
      if (googleError) {
        finish(400, '<h3>Authorization was denied or failed. You can close this tab.</h3>',
          new Error(`Google returned ${googleError}: ${url.searchParams.get('error_description') || 'no details'}`));
        return;
      }
      if (url.searchParams.get('state') !== state) {
        finish(400, '<h3>State mismatch. You can close this tab.</h3>',
          new Error('OAuth state mismatch — possible forged callback'));
        return;
      }
      finish(200, '<h3>YouTube connected. You can close this tab and return to the terminal.</h3>');
    });

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      server.close();
      reject(new Error(`timed out after ${Math.round(CALLBACK_TIMEOUT_MS / 1000)}s waiting for the callback`));
    }, CALLBACK_TIMEOUT_MS);

    server.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`could not listen on ${redirectUri(port)}: ${error.message}`));
    });
    server.listen(port, '127.0.0.1');
  });
}

function openBrowser(url) {
  if (process.platform !== 'win32') return;
  try {
    // eslint-disable-next-line global-require
    const { spawn } = require('child_process');
    // cmd.exe treats & as a command separator, so quote the URL and pass the
    // arguments verbatim. Otherwise the browser receives a truncated URL and
    // Google reports "Required parameter is missing: response_type".
    spawn('cmd', ['/c', 'start', '', `"${url}"`], {
      detached: true,
      stdio: 'ignore',
      windowsVerbatimArguments: true,
    }).unref();
  } catch {
    // Printing the URL below is enough if the shell cannot open a browser.
  }
}

async function run(argv = []) {
  const args = parseArgs(argv);
  if (args._flags.has('help')) {
    console.log(USAGE);
    return { saved: false };
  }

  loadEnv(ENV_PATH);
  const clientId = args.clientId || process.env.YOUTUBE_CLIENT_ID;
  const clientSecret = args.clientSecret || process.env.YOUTUBE_CLIENT_SECRET;
  const port = Number(args.port) || DEFAULT_PORT;
  if (!clientId || !clientSecret) {
    throw new Error('YOUTUBE_CLIENT_ID and YOUTUBE_CLIENT_SECRET are required (see --help).');
  }

  const state = crypto.randomBytes(16).toString('hex');
  const authUrl = buildAuthUrl({ clientId, port, state });
  const codePromise = waitForCallback({ port, state });

  console.log('');
  console.log('  YouTube Shorts — one-time connection');
  console.log(`  Redirect URI: ${redirectUri(port)}`);
  console.log('  Open this URL in your browser and approve the youtube.upload scope:');
  console.log(`  ${authUrl}`);
  console.log('  (the refresh token will be saved locally and never printed)');
  console.log('');
  openBrowser(authUrl);

  const code = await codePromise;
  if (!code) throw new Error('the callback did not include an authorization code');
  const tokens = await exchangeCodeForToken({ code, clientId, clientSecret, port });

  if (!args._flags.has('no-write')) {
    upsertEnvFile(args.envPath || ENV_PATH, {
      YOUTUBE_CLIENT_ID: clientId,
      YOUTUBE_CLIENT_SECRET: clientSecret,
      YOUTUBE_REFRESH_TOKEN: tokens.refreshToken,
    });
    console.log(`[yt:token] credentials saved to ${args.envPath || ENV_PATH} (values hidden)`);
  } else {
    console.log('[yt:token] token validated; --no-write was set, nothing saved');
  }
  if (tokens.scope && !tokens.scope.includes('youtube.upload')) {
    console.log('[yt:token] warning: the granted scope does not include youtube.upload');
  }
  return { saved: !args._flags.has('no-write') };
}

if (require.main === module) {
  run(process.argv.slice(2)).catch((error) => {
    console.error(`[yt:token] ${error.message}`);
    process.exit(error.message.includes('required') || error.message.includes('unexpected') ? 2 : 1);
  });
}

module.exports = {
  USAGE,
  DEFAULT_PORT,
  CALLBACK_PATH,
  redirectUri,
  buildAuthUrl,
  exchangeCodeForToken,
  waitForCallback,
  parseArgs,
  run,
};
