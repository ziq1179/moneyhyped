'use strict';

/**
 * One-time cloud bootstrap. Creates Postgres tables and copies page tokens that
 * are already present as environment variables into the page_tokens table.
 * Tokens are never printed. Run after setting Vercel env vars:
 *
 *   DATABASE_URL=... node scripts/cloudSetup.js
 */

const path = require('path');
const { createCloudStore } = require('../lib/cloudStore');
const { readConfig, TOKEN_PATTERN } = require('../lib/pageRegistry');

async function main() {
  const rootDir = path.resolve(__dirname, '..');
  const store = createCloudStore();
  await store.init();
  console.log('[cloudSetup] Postgres schema ready');

  const pages = readConfig(rootDir);
  for (const page of pages) {
    // eslint-disable-next-line no-await-in-loop
    const existing = await store.getPageToken(page.id);
    const envToken = process.env[page.tokenEnv];
    if (existing) {
      console.log(`[cloudSetup] ${page.name}: token already stored`);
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
    console.log(`[cloudSetup] ${page.name}: imported token from ${page.tokenEnv}`);
  }

  console.log('[cloudSetup] done. Publish tokens through the UI after rotation.');
  await store.close();
}

main().catch((error) => {
  console.error(`[cloudSetup] fatal: ${error.message}`);
  process.exit(1);
});
