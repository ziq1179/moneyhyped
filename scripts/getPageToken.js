'use strict';

/**
 * Exchange a Facebook USER access token for the PAGE access token of the page
 * you want to publish to, verify it, and optionally save it to `.env`.
 *
 * This exists because the token people usually have is a *user* token (from the
 * Graph API Explorer); publishing to a page needs the *page* token, which is
 * obtained with `GET /me/accounts`. Copying it by hand is error-prone, so this
 * does the whole dance, including the long-lived exchange.
 *
 * Usage:
 *   node scripts/getPageToken.js --user-token <token> --page MindMeltFactsOfficial
 *        [--app-id <id> --app-secret <secret>]   # makes the token long-lived
 *        [--write-env .env] [--env-key FB_PAGE_TOKEN_<id>] [--no-write] [--list]
 *
 * Environment:
 *   FB_USER_ACCESS_TOKEN   user token (fallback for --user-token)
 *   FB_APP_ID / FB_APP_SECRET
 *   FB_GRAPH_URL / FB_GRAPH_VERSION   (default: https://graph.facebook.com, v23.0)
 *
 * What it writes to .env (unless --no-write):
 *   FB_PAGE_ID=..., FB_PAGE_ACCESS_TOKEN=..., FB_PAGE_NAME=...   (default key)
 *   <env-key>=...                                               (custom key)
 *
 * Exit codes: 0 found, 1 Graph/API failure, 2 bad usage.
 */

const path = require('path');
const axios = require('axios');
const { loadEnv, upsertEnvFile } = require('../lib/loadEnv');

// Allow `FB_USER_ACCESS_TOKEN` etc. to live in .env too.
loadEnv(path.resolve(process.cwd(), '.env'));

const DEFAULT_GRAPH_URL = 'https://graph.facebook.com';
const DEFAULT_GRAPH_VERSION = 'v23.0';

// Permissions the user token must carry; a page token cannot have more than its
// parent user token. pages_read_engagement is requested in the docs but renamed
// in the 2026 UI, so only the two indispensable scopes are enforced here.
const REQUIRED_USER_SCOPES = ['pages_show_list', 'pages_manage_posts'];
const REQUIRED_PAGE_SCOPES = ['pages_manage_posts'];

function missingScopes(scopes, required) {
  return required.filter((scope) => !scopes.includes(scope));
}

/**
 * Direct OAuth dialog URL. Graph Explorer only offers scopes the app already
 * has, so when a permission is configured but not surfaced in Explorer this
 * mints a token that asks for it explicitly.
 */
function oauthUrl(appId) {
  const redirect = encodeURIComponent('https://www.facebook.com/connect/login_success.html');
  const scope = encodeURIComponent(
    ['pages_show_list', 'pages_read_engagement', 'pages_manage_posts'].join(',')
  );
  return (
    `https://www.facebook.com/${DEFAULT_GRAPH_VERSION}/dialog/oauth` +
    `?client_id=${appId}&redirect_uri=${redirect}&scope=${scope}&response_type=token`
  );
}

const USAGE = `
Find your Facebook Page ID and Page access token.

Usage:
  node scripts/getPageToken.js --user-token <USER_TOKEN> [options]

Options:
  --page <id|name|slug>   Page to select (default: the only page on the account)
  --app-id <id>           App id, enables the long-lived token exchange
  --app-secret <secret>   App secret, required with --app-id
  --write-env [file]      Where to save credentials (default: .env)
  --env-key KEY           Env var for the page token (default: FB_PAGE_ACCESS_TOKEN)
  --no-write              Print only, do not touch .env
  --list                  List all pages, do not select one
  -h, --help              Show this help

Environment fallbacks:
  FB_USER_ACCESS_TOKEN, FB_APP_ID, FB_APP_SECRET

Get a user token in 30 seconds:
  1. https://developers.facebook.com/tools/explorer/
  2. Select your app -> Permissions: pages_show_list, pages_read_engagement,
     pages_manage_posts
  3. Generate Access Token
  4. node scripts/getPageToken.js --user-token <token> --page mindmeltfactsofficial

If pages_manage_posts is missing from Explorer, the app is not configured for it.
Mint the token with the OAuth dialog instead (replace APP_ID):
  https://www.facebook.com/v23.0/dialog/oauth?client_id=APP_ID&redirect_uri=https%3A%2F%2Fwww.facebook.com%2Fconnect%2Flogin_success.html&scope=pages_show_list%2Cpages_read_engagement%2Cpages_manage_posts&response_type=token
  Approve the dialog, then copy the access_token value from the address bar.

Notes:
  - The user token must belong to someone who is an admin/editor of the page.
  - A page token from a short-lived user token expires in ~1 hour. Passing
    --app-id/--app-secret exchanges it for a long-lived user token first, whose
    page tokens do not expire (recommended for automation).
`.trim();

function parseArgs(argv) {
  const args = { _flags: new Set() };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--help' || token === '-h') {
      args._flags.add('help');
      continue;
    }
    if (token === '--no-write' || token === '--list') {
      args._flags.add(token.slice(2));
      continue;
    }
    if (!token.startsWith('--')) throw new Error(`unexpected argument "${token}"`);
    const key = token.slice(2);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) {
      // --write-env may be used without a path (defaults to .env)
      if (key === 'write-env') {
        args[key] = '.env';
        continue;
      }
      throw new Error(`missing value for ${token}`);
    }
    args[key] = value;
    i++;
  }
  return args;
}

function failUsage(message, showHelp = true) {
  console.error(`error: ${message}${showHelp ? `\n\n${USAGE}` : ''}`);
  process.exit(2);
}

function graphConfig() {
  const version = String(process.env.FB_GRAPH_VERSION || DEFAULT_GRAPH_VERSION).replace(/^v/i, '');
  return {
    base: String(process.env.FB_GRAPH_URL || DEFAULT_GRAPH_URL).replace(/\/+$/, ''),
    version: `v${version}`,
  };
}

async function graphGet(pathname, params) {
  const { base, version } = graphConfig();
  const url = `${base}/${version}/${pathname.replace(/^\/+/, '')}`;
  try {
    const response = await axios.get(url, {
      params,
      timeout: 30000,
      validateStatus: null,
    });
    const body = response.data || {};
    if (response.status >= 400 || body.error) {
      const fb = body.error || {};
      const error = new Error(
        `Graph ${pathname} failed (HTTP ${response.status}` +
          `${fb.code ? `, FB code ${fb.code}` : ''}): ${fb.message || 'no message'}`
      );
      error.fbErrorCode = fb.code;
      error.status = response.status;
      throw error;
    }
    return body;
  } catch (error) {
    if (error.fbErrorCode !== undefined) throw error;
    throw new Error(
      `Graph ${pathname} transport failure: ${error.code || error.message}`
    );
  }
}

function mask(token) {
  if (!token) return '(none)';
  if (token.length <= 12) return `${token.slice(0, 4)}…`;
  return `${token.slice(0, 8)}…${token.slice(-4)} (${token.length} chars)`;
}

function normalize(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

function slugOf(link) {
  if (!link) return '';
  try {
    return new URL(link).pathname.replace(/^\/+|\/+$/g, '');
  } catch {
    return '';
  }
}

/**
 * Match a page by id, name, URL slug, or a handle that differs from the page
 * name by a common suffix — e.g. "@MindMeltFactsOfficial" -> "Mind Melt Facts".
 * Meta now returns numeric links for many pages, so slug-only matching fails.
 */
function selectPage(pages, wanted) {
  const wantedNorm = normalize(wanted);
  const exact =
    pages.find((page) => String(page.id) === String(wanted)) ||
    pages.find((page) => normalize(page.name) === wantedNorm) ||
    pages.find((page) => normalize(slugOf(page.link)) === wantedNorm);
  if (exact) return exact;

  const base = wantedNorm.replace(/(official|page|hq|tv|real)$/, '');
  const needles = base.length >= 4 && base !== wantedNorm ? [wantedNorm, base] : [wantedNorm];
  for (const needle of needles) {
    const found = pages.find((page) => {
      const keys = [normalize(page.name), normalize(slugOf(page.link))].filter(
        (key) => key.length >= 4 && !/^\d+$/.test(key)
      );
      return keys.some(
        (key) => key === needle || key.startsWith(needle) || needle.startsWith(key)
      );
    });
    if (found) return found;
  }
  return undefined;
}

function describeExpiry(debug) {
  if (!debug) return 'unknown';
  const expiresAt = Number(debug.expires_at);
  if (!expiresAt || expiresAt === 0) return 'never (long-lived)';
  const date = new Date(expiresAt * 1000);
  const minutes = Math.round((expiresAt * 1000 - Date.now()) / 60000);
  return `${date.toISOString()} (~${minutes} min)`;
}

/** Trim, and drop quotes that come along when pasting from a terminal/chat. */
function clean(value) {
  return String(value ?? '')
    .trim()
    .replace(/^["'`]+|["'`]+$/g, '')
    .trim();
}

/**
 * Reject obviously broken tokens before hitting the network. A real Meta token
 * is one long alphanumeric run; whitespace, dots or an ellipsis mean it was
 * truncated or copied from a placeholder ("EAA...").
 */
function assertTokenShape(token) {
  const problems = [];
  if (/\s/.test(token)) problems.push('contains whitespace/newlines');
  if (/[.…]/.test(token)) problems.push('contains dots/ellipsis (placeholder or truncated)');
  if (!/^EAA[A-Za-z0-9_-]+$/.test(token)) problems.push('does not start with "EAA"');
  if (token.length < 50) problems.push(`is only ${token.length} chars (real tokens are 100+)`);
  if (problems.length > 0) {
    throw new Error(
      `the user token looks malformed: it ${problems.join(', ')}. ` +
        `Received ${token.length} chars starting with "${token.slice(0, 6)}…". ` +
        'Re-copy it from Graph API Explorer with Ctrl+A then Ctrl+C (no ellipsis, no quotes, ' +
        'no line breaks) and try again.'
    );
  }
}

/** Meta reports invalid app credentials as code 101 *or* 190/"validating application". */
function isAppCredentialError(error) {
  return (
    error.fbErrorCode === 101 ||
    /validating application|application info|invalid app|app secret/i.test(error.message || '')
  );
}

function appCredentialMessage(error) {
  const code = error.fbErrorCode ? `FB code ${error.fbErrorCode}: ` : '';
  return (
    `Facebook rejected the App ID/Secret pair (${code}${error.message}). ` +
    'Both values must come from the same app: App settings → Basic. The App ID is numeric ' +
    '(15–16 digits) and the App secret is exactly 32 characters after clicking Show. ' +
    'If they look right, the app may still be provisioning or Meta may be having a ' +
    'transient system error — wait a few minutes and retry.'
  );
}

/**
 * Inspect a user token with the app access token. This catches the two most
 * common setup mistakes with a precise message instead of a bare code 190:
 *   - the token belongs to a different app than --app-id
 *   - the app id/secret pair is wrong
 */
async function preflightToken(token, appId, appSecret) {
  const appToken = `${appId}|${appSecret}`;
  const body = await graphGet('debug_token', {
    input_token: token,
    access_token: appToken,
  });
  const debug = body.data || {};
  if (debug.app_id && String(debug.app_id) !== String(appId)) {
    throw new Error(
      `the user token was issued for app ${debug.app_id}, but --app-id is ${appId}. ` +
        'Generate the token in Graph Explorer while the same app is selected in the ' +
        '"Meta App" dropdown.'
    );
  }
  const scopes = Array.isArray(debug.scopes) ? debug.scopes : [];
  console.log(
    `[getPageToken] user token ok: app=${debug.app_id || appId}, ` +
      `expires=${describeExpiry(debug)}` +
      `${scopes.length ? `, scopes=${scopes.join(',')}` : ''}`
  );
  const missing = missingScopes(scopes, REQUIRED_USER_SCOPES);
  if (missing.length > 0) {
    throw new Error(
      `the user token is missing ${missing.join(', ')}. Graph API Explorer only lists ` +
        'permissions the app is already configured for; if pages_manage_posts is not in ' +
        'its list, mint the token with the OAuth dialog instead:\n\n  ' +
        oauthUrl(appId) +
        '\n\nApprove every permission, then copy the access_token value from the address ' +
        'bar (everything after "#access_token=" up to "&"). Publishing cannot work ' +
        'without pages_manage_posts.'
    );
  }
  return debug;
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    failUsage(error.message);
  }

  if (args._flags.has('help')) {
    console.log(USAGE);
    return;
  }

  const userToken = clean(args['user-token'] || process.env.FB_USER_ACCESS_TOKEN);
  if (!userToken) {
    failUsage('missing --user-token (or FB_USER_ACCESS_TOKEN)');
  }
  try {
    assertTokenShape(userToken);
  } catch (error) {
    failUsage(error.message);
  }

  const appId = clean(args['app-id'] || process.env.FB_APP_ID);
  const appSecret = clean(args['app-secret'] || process.env.FB_APP_SECRET);

  let workingToken = userToken;

  // ---- optional: short-lived user token -> long-lived user token ----
  if (appId && appSecret) {
    // Meta reports bad app credentials as code 190 with "Error validating
    // application", which looks exactly like a token problem. Check the pair on
    // its own first so the error names the right culprit.
    console.log(
      `[getPageToken] checking app credentials: id=${appId} ` +
        `(${appId.length} chars), secret=${appSecret.length} chars`
    );
    if (!/^\d+$/.test(appId)) {
      console.warn(
        '[getPageToken] WARNING: the App ID is not all digits — that usually means ' +
          'something other than the App ID was pasted.'
      );
    }
    if (appSecret.length !== 32) {
      console.warn(
        `[getPageToken] WARNING: Meta app secrets are 32 characters; got ${appSecret.length}.`
      );
    }
    try {
      const app = await graphGet(String(appId), {
        fields: 'id,name',
        access_token: `${appId}|${appSecret}`,
      });
      console.log(
        `[getPageToken] app credentials ok: ${app.name || '(unnamed app)'} (id ${app.id || appId})`
      );
    } catch (error) {
      throw new Error(appCredentialMessage(error));
    }

    // Now verify the token itself and its app pairing.
    try {
      await preflightToken(userToken, appId, appSecret);
    } catch (error) {
      if (isAppCredentialError(error)) {
        throw new Error(appCredentialMessage(error));
      }
      if (error.fbErrorCode === 190) {
        throw new Error(
          `Facebook cannot parse the user token (code 190). Re-copy it from Graph API ` +
            `Explorer — do not type it, and do not use the "EAA..." placeholder. (${error.message})`
        );
      }
      throw error;
    }

    try {
      const exchanged = await graphGet('oauth/access_token', {
        grant_type: 'fb_exchange_token',
        client_id: appId,
        client_secret: appSecret,
        fb_exchange_token: userToken,
      });
      if (exchanged.access_token) {
        workingToken = exchanged.access_token;
        console.log('[getPageToken] exchanged short-lived user token for a long-lived one');
      }
    } catch (error) {
      console.warn(`[getPageToken] token exchange skipped: ${error.message}`);
      console.warn(
        '[getPageToken] continuing with the short-lived token — the page token will ' +
          'expire with it (~1 hour).'
      );
    }
  } else {
    console.warn(
      '[getPageToken] no --app-id/--app-secret: page token will expire when the ' +
        'user token does (usually ~1 hour). Pass both for a long-lived token.'
    );
  }

  // ---- list pages the user can publish to ----
  console.log('[getPageToken] reading /me/accounts …');
  const accounts = await graphGet('me/accounts', {
    fields: 'id,name,link,tasks,access_token',
    limit: 100,
    access_token: workingToken,
  });
  const pages = (accounts.data || []).filter((page) => page && page.id);
  if (pages.length === 0) {
    throw new Error(
      'no pages returned for this token. Either the token user is not a page ' +
        'admin/editor, or the token lacks pages_show_list / pages_read_engagement.'
    );
  }

  console.log(`[getPageToken] ${pages.length} page(s) available:`);
  for (const page of pages) {
    const slug = slugOf(page.link);
    const showSlug = slug && slug !== String(page.id) && !/^\d+$/.test(slug);
    const tasks = Array.isArray(page.tasks) && page.tasks.length ? page.tasks.join(',') : '(no tasks)';
    console.log(
      `  - ${page.name}` +
        `${showSlug ? `  @${slug}` : ''}  id=${page.id}  tasks=${tasks}  token=${mask(page.access_token)}`
    );
  }

  if (args._flags.has('list')) return;

  // ---- select the page ----
  const wanted = clean(args.page);
  let selected;
  if (wanted) {
    selected = selectPage(pages, wanted);
    if (!selected) {
      failUsage(
        `no page matched "${wanted}". Available: ` +
          pages.map((page) => `${page.name} (${page.id})`).join(', '),
        false
      );
    }
  } else if (pages.length === 1) {
    selected = pages[0];
  } else {
    failUsage(
      `multiple pages found — choose one with --page <id|name|slug>. Available: ` +
        pages.map((page) => `${page.name} (${page.id})`).join(', '),
      false
    );
  }

  if (!selected.access_token) {
    throw new Error(
      `page "${selected.name}" (${selected.id}) returned no access_token. ` +
        'The token user probably needs pages_manage_posts and an admin/editor role.'
    );
  }

  // ---- verify the page token ----
  let debug = null;
  try {
    const debugBody = await graphGet('debug_token', {
      input_token: selected.access_token,
      access_token: workingToken,
    });
    debug = debugBody.data || null;
  } catch (error) {
    console.warn(`[getPageToken] could not inspect token: ${error.message}`);
  }

  console.log('');
  console.log('[getPageToken] selected page:');
  console.log(`  name      : ${selected.name}`);
  console.log(`  page id   : ${selected.id}`);
  console.log(`  token     : ${mask(selected.access_token)}`);
  console.log(`  expires   : ${describeExpiry(debug)}`);
  if (debug && Array.isArray(debug.scopes) && debug.scopes.length > 0) {
    console.log(`  scopes    : ${debug.scopes.join(', ')}`);
    const missing = missingScopes(debug.scopes, REQUIRED_PAGE_SCOPES);
    if (missing.length > 0) {
      throw new Error(
        `the page token for "${selected.name}" is missing ${missing.join(', ')} — ` +
          'not saving .env. In Graph API Explorer add pages_manage_posts, click ' +
          'Generate Access Token again, approve the dialog, and run this script again.'
      );
    }
  }

  // ---- persist ----
  if (!args._flags.has('no-write')) {
    const envKey = String(args['env-key'] || 'FB_PAGE_ACCESS_TOKEN');
    if (!/^[A-Z][A-Z0-9_]*$/.test(envKey)) {
      failUsage(`invalid --env-key "${envKey}" (use UPPER_SNAKE_CASE)`);
    }
    const envPath = path.resolve(process.cwd(), args['write-env'] || '.env');
    const values =
      envKey === 'FB_PAGE_ACCESS_TOKEN'
        ? {
            FB_PAGE_ID: String(selected.id),
            FB_PAGE_ACCESS_TOKEN: String(selected.access_token),
            FB_PAGE_NAME: String(selected.name),
          }
        : { [envKey]: String(selected.access_token) };
    upsertEnvFile(envPath, values);
    console.log(`[getPageToken] saved ${Object.keys(values).join(', ')} to ${envPath}`);
  }

  console.log('');
  console.log('[getPageToken] publish an existing render (no re-render):');
  console.log(
    '  node scripts/publishExisting.js --file "vendor\\MoneyPrinterTurbo\\storage\\tasks\\<task-id>\\final-1.mp4" ' +
      '--post-type reel --description "..."'
  );
}

main().catch((error) => {
  console.error(`[getPageToken] failed: ${error.message}`);
  if (error.fbErrorCode === 190) {
    console.error(
      '[getPageToken] hint: the user token is invalid/expired — generate a new one in ' +
        'Graph API Explorer and try again.'
    );
  }
  if (error.fbErrorCode === 200) {
    console.error(
      '[getPageToken] hint: permission denied — the token needs pages_show_list, ' +
        'pages_read_engagement and pages_manage_posts, and the user must be a page admin/editor.'
    );
  }
  process.exit(1);
});
