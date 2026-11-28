'use strict';

/**
 * Publish an already-rendered MP4 to a Facebook page — no re-render.
 *
 * Useful for testing credentials/protocols with a video MoneyPrinterTurbo has
 * already produced, e.g.:
 *   vendor/MoneyPrinterTurbo/storage/tasks/<task-id>/final-1.mp4
 *
 * Usage:
 *   node scripts/publishExisting.js --file <path> --page-id <id> --token <token>
 *        [--post-type reel|video] [--title "..."] [--description "..."]
 *
 * Every flag can also come from the environment:
 *   PUBLISH_FILE, FB_PAGE_ID, FB_PAGE_ACCESS_TOKEN, FB_POST_TYPE, FB_TITLE,
 *   FB_DESCRIPTION
 *
 * A `.env` file in the current directory is loaded automatically, so after
 * scripts/getPageToken.js has run this is enough:
 *   node scripts/publishExisting.js --file <mp4> --post-type reel
 *
 * Upload protocol settings (FB_GRAPH_URL, FB_RUPLOAD_URL, FB_GRAPH_VERSION,
 * FB_CHUNK_SIZE_BYTES, FB_TIMEOUT_MS, FB_REEL_STATUS_TIMEOUT_MS) are read by
 * lib/facebookUploader.js.
 *
 * Exit codes: 0 published, 1 upload failed, 2 bad usage.
 */

const fs = require('fs');
const path = require('path');

const { loadEnv } = require('../lib/loadEnv');
const { uploadVideoToFacebook, FacebookUploadError } = require('../lib/facebookUploader');

// Allow credentials to live in .env (see scripts/getPageToken.js).
loadEnv(path.resolve(process.cwd(), '.env'));

const USAGE = `
Publish an existing MP4 to a Facebook page (no re-render).

Usage:
  node scripts/publishExisting.js --file <path> --page-id <id> --token <token>
       [--post-type reel|video] [--title "..."] [--description "..."]

Environment fallbacks:
  PUBLISH_FILE, FB_PAGE_ID, FB_PAGE_ACCESS_TOKEN, FB_POST_TYPE, FB_TITLE,
  FB_DESCRIPTION

Examples:
  node scripts/publishExisting.js \\
    --file "vendor/MoneyPrinterTurbo/storage/tasks/ac806919-334e-464b-bf7a-21193497339d/final-1.mp4" \\
    --page-id 1234567890 --token EAAG... --post-type reel \\
    --description "Deep sea creatures #shorts"
`.trim();

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--help' || token === '-h') {
      args.help = true;
      continue;
    }
    if (!token.startsWith('--')) {
      throw new Error(`unexpected argument "${token}"`);
    }
    const key = token.slice(2);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) {
      throw new Error(`missing value for ${token}`);
    }
    args[key] = value;
    i++;
  }
  return args;
}

function resolveOptions(argv) {
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (error) {
    console.error(`error: ${error.message}\n\n${USAGE}`);
    process.exit(2);
  }
  if (parsed.help) {
    console.log(USAGE);
    process.exit(0);
  }

  const filePath = parsed.file || process.env.PUBLISH_FILE;
  const pageId = parsed['page-id'] || process.env.FB_PAGE_ID;
  const pageAccessToken = parsed.token || process.env.FB_PAGE_ACCESS_TOKEN;
  const postType = parsed['post-type'] || process.env.FB_POST_TYPE || 'reel';
  const title = parsed.title || process.env.FB_TITLE;
  const description = parsed.description || process.env.FB_DESCRIPTION;

  const missing = [];
  if (!filePath) missing.push('--file (or PUBLISH_FILE)');
  if (!pageId) missing.push('--page-id (or FB_PAGE_ID)');
  if (!pageAccessToken) missing.push('--token (or FB_PAGE_ACCESS_TOKEN)');
  if (missing.length > 0) {
    console.error(`error: missing required option(s): ${missing.join(', ')}\n\n${USAGE}`);
    process.exit(2);
  }
  if (postType !== 'reel' && postType !== 'video') {
    console.error(`error: --post-type must be "reel" or "video" (got "${postType}")\n\n${USAGE}`);
    process.exit(2);
  }

  const absoluteFile = path.resolve(filePath);
  if (!fs.existsSync(absoluteFile)) {
    console.error(`error: file not found: ${absoluteFile}`);
    process.exit(2);
  }
  const stat = fs.statSync(absoluteFile);
  if (!stat.isFile() || stat.size === 0) {
    console.error(`error: not a non-empty file: ${absoluteFile}`);
    process.exit(2);
  }

  return {
    filePath: absoluteFile,
    fileSize: stat.size,
    pageId: String(pageId),
    pageAccessToken: String(pageAccessToken),
    postType,
    title,
    description,
  };
}

async function main() {
  const options = resolveOptions(process.argv.slice(2));

  console.log('[publishExisting] input:');
  console.log(`  file       : ${options.filePath} (${(options.fileSize / (1024 * 1024)).toFixed(2)} MB)`);
  console.log(`  page id    : ${options.pageId}`);
  console.log(`  token      : ${options.pageAccessToken.slice(0, 6)}… (${options.pageAccessToken.length} chars)`);
  console.log(`  post type  : ${options.postType}`);
  console.log(`  title      : ${options.title || '(none)'}`);
  console.log(`  description: ${options.description ? `${options.description.slice(0, 80)}${options.description.length > 80 ? '…' : ''}` : '(none)'}`);

  console.log('[publishExisting] FB Chunked Upload Started');
  const result = await uploadVideoToFacebook(options);

  console.log('[publishExisting] FB Post Published');
  console.log(JSON.stringify(result, null, 2));
  if (result.videoId) {
    console.log(`[publishExisting] video: https://www.facebook.com/${options.pageId}/videos/${result.videoId}`);
  }
}

main().catch((error) => {
  console.error(`[publishExisting] upload failed: ${error.message}`);
  if (error instanceof FacebookUploadError) {
    console.error(JSON.stringify({
      phase: error.phase,
      code: error.code,
      status: error.status,
      fbErrorCode: error.fbErrorCode,
      retryable: error.retryable,
    }, null, 2));
    if (error.fbErrorCode === 190 || error.fbErrorCode === 102) {
      console.error(
        '[publishExisting] hint: the token is invalid/expired. Use a PAGE access token ' +
        'with pages_manage_posts, pages_read_engagement and pages_show_list.'
      );
    }
    if (error.fbErrorCode === 200) {
      console.error(
        '[publishExisting] hint: permission error. The token user must be an admin/editor ' +
        'of the page and the token needs pages_manage_posts.'
      );
    }
  }
  process.exit(1);
});
