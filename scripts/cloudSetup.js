'use strict';

/**
 * One-time cloud bootstrap. Creates Postgres tables and copies page tokens that
 * are already present as environment variables into the page_tokens table.
 * Tokens are never printed. Run after setting Vercel env vars:
 *
 *   npm.cmd run cloud:setup -- --force
 *
 * Use --force after rotating tokens so the newly generated env values replace
 * the ones imported on the first run.
 */

const path = require('path');
const { loadEnv } = require('../lib/loadEnv');

const ROOT_DIR = path.resolve(__dirname, '..');
loadEnv(path.join(ROOT_DIR, '.env'));
// Vercel Marketplace values are pulled into .env.local locally. Load them too
// so cloud bootstrap can see DATABASE_URL/REDIS_URL/BLOB_READ_WRITE_TOKEN.
loadEnv(path.join(ROOT_DIR, '.env.local'));

const { createCloudStore } = require('../lib/cloudStore');
const { readConfig, TOKEN_PATTERN } = require('../lib/pageRegistry');

async function main() {
  const rootDir = ROOT_DIR;
  const force = process.argv.includes('--force');
  const store = createCloudStore();
  await store.init();
  console.log('[cloudSetup] Postgres schema ready');

  const pages = readConfig(rootDir);
  for (const page of pages) {
    // eslint-disable-next-line no-await-in-loop
    const existing = await store.getPageToken(page.id);
    const envToken = process.env[page.tokenEnv];
    if (existing && !force) {
      console.log(`[cloudSetup] ${page.name}: token already stored (use --force to replace)`);
      continue;
    }
    if (!envToken) {
      console.log(`[cloudSetup] ${page.name}: set ${page.tokenEnv} (or connect it in the UI)`);
      continue;
    }
    if (!TOKEN_PATTERN.test(String(envToken).trim())) {
      console.warn(`[cloudSetup] ${page.name}: ${page.tokenEnv} is not a valid page token`);
      continue;
    }
    // eslint-disable-next-line no-await-in-loop
    await store.savePageToken({
      pageId: String(page.id),
      tokenEnv: String(page.tokenEnv),
      name: String(page.name),
      token: String(envToken).trim(),
    });
    console.log(
      `[cloudSetup] ${page.name}: ${existing ? 'updated' : 'imported'} token from ${page.tokenEnv}`
    );
  }

  console.log('[cloudSetup] done. Publish tokens through the UI after rotation.');
  await store.close();
}

main().catch((error) => {
  console.error(`[cloudSetup] fatal: ${error.message}`);
  process.exit(1);
});
