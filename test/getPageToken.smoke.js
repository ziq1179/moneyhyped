'use strict';

/**
 * Smoke test for scripts/getPageToken.js against a mock Graph API.
 * Run: node test/getPageToken.smoke.js
 *
 * Covers:
 *   - long-lived exchange (--app-id/--app-secret) before reading pages
 *   - matching a page by its URL slug (@MindMeltFactsOfficial)
 *   - token inspection via /debug_token
 *   - .env persistence (FB_PAGE_ID / FB_PAGE_ACCESS_TOKEN / FB_PAGE_NAME)
 *   - unknown --page -> exit 2 with the available pages listed
 */

const http = require('http');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { execFile } = require('child_process');
const { promisify } = require('util');

const { loadEnv } = require('../lib/loadEnv');

const execFileAsync = promisify(execFile);

const GRAPH_PORT = 18770;

// Realistic-shaped fake tokens (the script rejects short/placeholder values).
const SHORT_USER = `EAA${'S'.repeat(60)}`;
const LONG_USER = `EAA${'L'.repeat(60)}`;
const PAGE_TOKEN = `EAAG${'A'.repeat(60)}`;
const OTHER_PAGE_TOKEN = `EAAG${'B'.repeat(60)}`;
const MISMATCH_USER = `EAA${'M'.repeat(60)}`;
const MISSING_SCOPE_USER = `EAA${'P'.repeat(60)}`;

const requests = [];

function json(res, status, payload) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(payload));
}

function startMockGraph() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url, 'http://x');
      requests.push({ path: url.pathname, params: Object.fromEntries(url.searchParams) });

      if (url.pathname === '/v23.0/app_1') {
        assert.strictEqual(url.searchParams.get('access_token'), 'app_1|secret_1');
        return json(res, 200, { id: 'app_1', name: 'Local Video Bot' });
      }

      if (url.pathname === '/v23.0/app_bad') {
        return json(res, 400, {
          error: {
            message: 'Error validating application. Cannot get application info due to a system error.',
            code: 190,
          },
        });
      }

      if (url.pathname === '/v23.0/oauth/access_token') {
        assert.strictEqual(url.searchParams.get('grant_type'), 'fb_exchange_token');
        assert.strictEqual(url.searchParams.get('fb_exchange_token'), SHORT_USER);
        return json(res, 200, { access_token: LONG_USER, expires_in: 5184000 });
      }

      if (url.pathname === '/v23.0/me/accounts') {
        assert.ok(
          [SHORT_USER, LONG_USER].includes(url.searchParams.get('access_token')),
          'accounts must use the supplied or exchanged user token'
        );
        assert.ok(url.searchParams.get('fields').includes('access_token'));
        return json(res, 200, {
          data: [
            {
              id: '111222333',
              name: 'Mind Melt Facts',
              // Meta now returns numeric links for many pages; matching must
              // fall back to the page name ("Mind Melt Facts" vs @...Official).
              link: 'https://www.facebook.com/111222333',
              tasks: ['CREATE_CONTENT', 'MANAGE'],
              access_token: PAGE_TOKEN,
            },
            {
              id: '444555666',
              name: 'Other Page',
              link: 'https://www.facebook.com/OtherPage/',
              tasks: [],
              access_token: OTHER_PAGE_TOKEN,
            },
          ],
        });
      }

      if (url.pathname === '/v23.0/debug_token') {
        const input = url.searchParams.get('input_token');
        if (input === SHORT_USER || input === LONG_USER) {
          assert.strictEqual(url.searchParams.get('access_token'), 'app_1|secret_1');
          return json(res, 200, {
            data: {
              type: 'USER',
              app_id: 'app_1',
              expires_at: Math.floor(Date.now() / 1000) + 3600,
              scopes: ['pages_show_list', 'pages_manage_posts', 'pages_read_engagement'],
            },
          });
        }
        if (input === MISMATCH_USER) {
          return json(res, 200, {
            data: {
              type: 'USER',
              app_id: 'app_2',
              expires_at: Math.floor(Date.now() / 1000) + 3600,
              scopes: ['pages_show_list', 'pages_manage_posts'],
            },
          });
        }
        if (input === MISSING_SCOPE_USER) {
          assert.strictEqual(url.searchParams.get('access_token'), 'app_1|secret_1');
          return json(res, 200, {
            data: {
              type: 'USER',
              app_id: 'app_1',
              expires_at: Math.floor(Date.now() / 1000) + 3600,
              scopes: ['pages_show_list', 'public_profile'],
            },
          });
        }
        assert.ok([PAGE_TOKEN, OTHER_PAGE_TOKEN].includes(input), 'unexpected debug input');
        return json(res, 200, {
          data: {
            type: 'PAGE',
            app_id: 'app_1',
            expires_at: 0,
            scopes: ['pages_show_list', 'pages_manage_posts', 'pages_read_engagement'],
          },
        });
      }

      return json(res, 404, { error: { message: 'unknown endpoint', code: 1 } });
    });
    server.listen(GRAPH_PORT, '127.0.0.1', () => resolve(server));
  });
}

async function run() {
  const server = await startMockGraph();
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opencode', 'fb-token-'));
  const envPath = path.join(tempDir, '.env');
  const scriptPath = path.join(__dirname, '..', 'scripts', 'getPageToken.js');

  const baseEnv = {
    ...process.env,
    // Keep the mock isolated from real credentials now stored in local .env.
    FB_APP_ID: 'app_1',
    FB_APP_SECRET: 'secret_1',
    FB_GRAPH_URL: `http://127.0.0.1:${GRAPH_PORT}`,
    FB_GRAPH_VERSION: 'v23.0',
  };

  // 1. full flow: exchange, slug match, inspect, write .env
  const ok = await execFileAsync(process.execPath, [
    scriptPath,
    '--user-token', SHORT_USER,
    '--app-id', 'app_1',
    '--app-secret', 'secret_1',
    '--page', 'mindmeltfactsofficial',
    '--write-env', envPath,
  ], { env: baseEnv, timeout: 30000 });

  assert.ok(ok.stdout.includes('Mind Melt Facts'), 'should report the matched page');
  assert.ok(ok.stdout.includes('111222333'), 'should report the page id');
  assert.ok(ok.stdout.includes('user token ok'), 'should preflight-inspect the user token');
  assert.ok(ok.stdout.includes('never (long-lived)'), 'should report a non-expiring token');
  assert.ok(ok.stdout.includes('pages_manage_posts'), 'should report token scopes');
  assert.ok(
    requests.some((r) => r.path === '/v23.0/oauth/access_token'),
    'should perform the long-lived exchange when app credentials are given'
  );

  const env = loadEnv(envPath);
  assert.strictEqual(env.FB_PAGE_ID, '111222333');
  assert.strictEqual(env.FB_PAGE_ACCESS_TOKEN, PAGE_TOKEN);
  assert.strictEqual(env.FB_PAGE_NAME, 'Mind Melt Facts');
  console.log('ok  - getPageToken: exchange -> slug match -> debug -> .env with page id + token');

  // 2. .env upsert keeps unrelated lines
  await fs.writeFile(envPath, '# keep me\nSOMETHING=else\nFB_PAGE_ID=old\n\n', 'utf8');
  await execFileAsync(process.execPath, [
    scriptPath,
    '--user-token', SHORT_USER,
    '--page', '111222333',
    '--write-env', envPath,
  ], { env: baseEnv, timeout: 30000 });
  const rewritten = await fs.readFile(envPath, 'utf8');
  assert.ok(rewritten.includes('# keep me'), 'comments must survive');
  assert.ok(rewritten.includes('SOMETHING=else'), 'unrelated keys must survive');
  assert.ok(rewritten.includes('FB_PAGE_ID=111222333'), 'target key must be updated');
  assert.strictEqual(rewritten.match(/^FB_PAGE_ID=/gm).length, 1, 'no duplicate keys');
  console.log('ok  - getPageToken: .env upsert preserves comments and unrelated keys');

  // 3. unknown page -> usage error (exit 2) listing the options
  const bad = await execFileAsync(process.execPath, [
    scriptPath,
    '--user-token', SHORT_USER,
    '--page', 'does-not-exist',
  ], { env: baseEnv, timeout: 30000 }).then(
    () => { throw new Error('expected non-zero exit'); },
    (error) => error
  );
  assert.strictEqual(bad.code, 2);
  assert.ok(String(bad.stderr).includes('Mind Melt Facts'), 'should list available pages');
  console.log('ok  - getPageToken: unknown page exits 2 and lists available pages');

  // 4. placeholder/truncated token -> usage error before any network call
  const malformed = await execFileAsync(process.execPath, [
    scriptPath,
    '--user-token', 'EAA...',
    '--page', 'mindmeltfactsofficial',
  ], { env: baseEnv, timeout: 30000 }).then(
    () => { throw new Error('expected non-zero exit'); },
    (error) => error
  );
  assert.strictEqual(malformed.code, 2);
  assert.ok(String(malformed.stderr).includes('malformed'), 'should explain the token shape problem');
  console.log('ok  - getPageToken: placeholder/truncated token exits 2 with a shape explanation');

  // 5. token issued for a different app -> precise error, exit 1
  const mismatch = await execFileAsync(process.execPath, [
    scriptPath,
    '--user-token', MISMATCH_USER,
    '--app-id', 'app_1',
    '--app-secret', 'secret_1',
    '--page', 'mindmeltfactsofficial',
  ], { env: baseEnv, timeout: 30000 }).then(
    () => { throw new Error('expected non-zero exit'); },
    (error) => error
  );
  assert.strictEqual(mismatch.code, 1);
  assert.ok(
    String(mismatch.stderr).includes('issued for app app_2'),
    'should name the app mismatch instead of a bare 190'
  );
  console.log('ok  - getPageToken: token/app mismatch is reported precisely');

  // 6. invalid app id/secret -> app credential message (not a token message)
  const badApp = await execFileAsync(process.execPath, [
    scriptPath,
    '--user-token', SHORT_USER,
    '--app-id', 'app_bad',
    '--app-secret', 'wrong',
    '--page', 'mindmeltfactsofficial',
  ], { env: baseEnv, timeout: 30000 }).then(
    () => { throw new Error('expected non-zero exit'); },
    (error) => error
  );
  assert.strictEqual(badApp.code, 1);
  assert.ok(
    String(badApp.stderr).includes('App ID/Secret pair'),
    'should blame the app credentials, not the user token'
  );
  console.log('ok  - getPageToken: invalid app credentials are named correctly');

  // 7. token without pages_manage_posts -> refuse, and do not write .env
  const noPermEnv = path.join(tempDir, '.env-no-perm');
  const noPerm = await execFileAsync(process.execPath, [
    scriptPath,
    '--user-token', MISSING_SCOPE_USER,
    '--app-id', 'app_1',
    '--app-secret', 'secret_1',
    '--page', 'mindmeltfactsofficial',
    '--write-env', noPermEnv,
  ], { env: baseEnv, timeout: 30000 }).then(
    () => { throw new Error('expected non-zero exit'); },
    (error) => error
  );
  assert.strictEqual(noPerm.code, 1);
  assert.ok(
    String(noPerm.stderr).includes('missing pages_manage_posts'),
    'should tell the user which permission is missing'
  );
  await assert.rejects(fs.access(noPermEnv), 'must not save a token that cannot publish');
  console.log('ok  - getPageToken: token without pages_manage_posts is rejected, .env untouched');

  await fs.rm(tempDir, { recursive: true, force: true });
  server.close();
  console.log('\nAll getPageToken smoke tests passed.');
}

run().catch((error) => {
  console.error(error);
  process.exit(1);
});
