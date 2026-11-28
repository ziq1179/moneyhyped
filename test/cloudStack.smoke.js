'use strict';

/**
 * Smoke tests for the cloud adapters (no Vercel, Postgres or Blob required):
 *   - MPT config.toml generation from env secrets
 *   - Postgres-backed store queries via a mock pool
 *   - cloud page registry / video library
 *   - artifact localization from an HTTP URL
 *
 * Run: node test/cloudStack.smoke.js
 */

const assert = require('assert');
const fs = require('fs');
const fsp = require('fs').promises;
const http = require('http');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const { writeMptConfig } = require('../scripts/writeMptConfig');
const { createCloudStore, createCloudConfigStore } = require('../lib/cloudStore');
const {
  createCloudPageRegistry,
  createCloudVideoLibrary,
  createCloudPublishHistory,
} = require('../lib/cloudAdapters');
const { createArtifactStore } = require('../lib/artifactStore');

function mockPool(initial = {}) {
  const data = {
    state: new Map(Object.entries(initial.state || {})),
    tokens: new Map(Object.entries(initial.tokens || {})),
    history: [],
    videos: new Map(Object.entries(initial.videos || {})),
    queries: [],
  };

  return {
    data,
    async query(text, params = []) {
      data.queries.push({ text, params });
      const sql = String(text).replace(/\s+/g, ' ');

      if (sql.includes('CREATE TABLE')) return { rows: [] };
      if (sql.startsWith('SELECT value FROM app_state')) {
        return { rows: data.state.has(params[0]) ? [{ value: data.state.get(params[0]) }] : [] };
      }
      if (sql.startsWith('INSERT INTO app_state')) {
        data.state.set(params[0], JSON.parse(params[1]));
        return { rows: [] };
      }
      if (sql.startsWith('SELECT token FROM page_tokens')) {
        return { rows: data.tokens.has(params[0]) ? [{ token: data.tokens.get(params[0]) }] : [] };
      }
      if (sql.startsWith('INSERT INTO page_tokens')) {
        data.tokens.set(params[0], params[3]);
        return { rows: [] };
      }
      if (sql.startsWith('INSERT INTO publish_history')) {
        data.history.push(JSON.parse(params[2]));
        return { rows: [] };
      }
      if (sql.startsWith('SELECT entry FROM publish_history')) {
        return { rows: data.history.slice(0, params[0]).map((entry) => ({ entry })) };
      }
      if (sql.startsWith('SELECT * FROM videos WHERE task_id')) {
        return { rows: data.videos.has(params[0]) ? [data.videos.get(params[0])] : [] };
      }
      if (sql.startsWith('SELECT * FROM videos ORDER BY')) {
        return { rows: [...data.videos.values()] };
      }
      if (sql.startsWith('INSERT INTO videos')) {
        data.videos.set(params[0], {
          task_id: params[0],
          file_name: params[1],
          title: params[2],
          aspect: params[3],
          size_bytes: params[4],
          duration_sec: params[5],
          modified_at: params[6],
          url: params[7],
          metadata: JSON.parse(params[8]),
        });
        return { rows: [] };
      }
      throw new Error(`unexpected SQL: ${sql}`);
    },
  };
}

async function run() {
  const tempRoot = path.join(os.tmpdir(), `lvb-cloud-${crypto.randomBytes(6).toString('hex')}`);
  await fsp.mkdir(tempRoot, { recursive: true });

  // ---------- MPT config generation ----------
  const examplePath = path.resolve(__dirname, '..', 'vendor', 'MoneyPrinterTurbo', 'config.example.toml');
  const outputPath = path.join(tempRoot, 'config.toml');
  writeMptConfig({
    examplePath,
    outputPath,
    env: {
      GROQ_API_KEY: 'gsk-test-only',
      GROQ_MODEL_NAME: 'openai/gpt-oss-120b',
      PEXELS_API_KEY: 'pex-a, pex-b',
      MPT_API_KEY: 'mpt-test-key',
      MPT_LISTEN_PORT: '8090',
    },
  });
  const generated = fs.readFileSync(outputPath, 'utf8');
  assert.ok(generated.includes('llm_provider = "groq"'));
  assert.ok(generated.includes('groq_api_key = "gsk-test-only"'));
  assert.ok(generated.includes('pexels_api_keys = ["pex-a", "pex-b"]'));
  assert.ok(generated.includes('api_key = "mpt-test-key"'));
  assert.ok(generated.includes('listen_port = 8090'));
  console.log('ok  - MPT config.toml is generated from env secrets');

  // ---------- Postgres store via mock pool ----------
  const pool = mockPool();
  const store = createCloudStore({ pool });
  await store.init();
  await store.setState('autopilot-state', { lastDate: '2026-11-28', entries: [] });
  assert.deepStrictEqual(await store.getState('autopilot-state'), {
    lastDate: '2026-11-28',
    entries: [],
  });
  assert.deepStrictEqual(await store.getState('missing', { fallback: true }), { fallback: true });

  const configStore = createCloudConfigStore(store, 'config:test', { enabled: true, postsPerDay: 5 });
  assert.deepStrictEqual(await configStore.load(), { enabled: true, postsPerDay: 5 });
  await configStore.set({ enabled: false });
  assert.strictEqual(configStore.get().enabled, false);
  console.log('ok  - cloud store state/config uses Postgres JSONB');

  const history = createCloudPublishHistory(store);
  await history.append({ status: 'scheduled', postId: 'p1' });
  const entries = await history.read({ limit: 10 });
  assert.strictEqual(entries.length, 1);
  assert.strictEqual(entries[0].postId, 'p1');
  console.log('ok  - cloud publish history appends and reads newest first');

  // ---------- cloud page registry ----------
  const configDir = path.join(tempRoot, 'config');
  await fsp.mkdir(configDir, { recursive: true });
  await fsp.writeFile(
    path.join(configDir, 'pages.json'),
    JSON.stringify([{ id: 'p1', name: 'Page One', tokenEnv: 'FB_PAGE_ACCESS_TOKEN' }]),
    'utf8'
  );
  const goodToken = `EAA${'B'.repeat(80)}`;
  pool.data.tokens.set('p1', goodToken);
  const pages = createCloudPageRegistry({ rootDir: tempRoot, store });
  assert.deepStrictEqual(await pages.list(), [
    { id: 'p1', name: 'Page One', tokenEnv: 'FB_PAGE_ACCESS_TOKEN', hasToken: true },
  ]);
  assert.strictEqual((await pages.resolve('p1')).token, goodToken);
  await pages.saveToken('p1', `EAA${'C'.repeat(80)}`);
  assert.notStrictEqual(await store.getPageToken('p1'), goodToken);
  await assert.rejects(() => pages.saveToken('p1', 'bad'), /does not look like/);
  console.log('ok  - cloud page registry reads/writes tokens in Postgres');

  // ---------- cloud video library ----------
  await store.upsertVideo({
    taskId: 'task-cloud',
    fileName: 'final-1.mp4',
    title: 'Cloud Reel',
    aspect: '9:16',
    sizeBytes: 123,
    modifiedAt: new Date('2026-11-28T10:00:00Z').toISOString(),
    url: 'https://blob.example/videos/task-cloud/final-1.mp4',
  });
  const videos = createCloudVideoLibrary(store);
  assert.strictEqual((await videos.list()).length, 1);
  const resolved = await videos.resolve('task-cloud');
  assert.strictEqual(resolved.url, 'https://blob.example/videos/task-cloud/final-1.mp4');
  assert.strictEqual(resolved.filePath, resolved.url);
  await assert.rejects(() => videos.resolve('../../etc'), /invalid task id/);
  console.log('ok  - cloud video library resolves Blob-backed metadata');

  // ---------- artifact localization ----------
  const bytes = crypto.randomBytes(512);
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'video/mp4' });
    res.end(bytes);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/final-1.mp4`;
  const artifacts = createArtifactStore({
    store: null,
    blobToken: null,
    downloadDir: path.join(tempRoot, 'downloads'),
  });
  const localPath = await artifacts.localize(url);
  assert.deepStrictEqual(fs.readFileSync(localPath), bytes);
  await artifacts.release(localPath);
  assert.ok(!fs.existsSync(localPath));
  await new Promise((resolve) => server.close(resolve));
  console.log('ok  - remote artifacts are downloaded to /tmp and released');

  // ---------- cloudSetup --force replaces stored tokens ----------
  const saved = [];
  let markClosed;
  const closed = new Promise((resolve) => {
    markClosed = resolve;
  });
  const setupStore = {
    init: async () => {},
    getPageToken: async (pageId) =>
      pageId === '1324478354085216' ? `EAA${'X'.repeat(80)}` : null,
    savePageToken: async (entry) => saved.push(entry),
    close: async () => markClosed(),
  };
  const cloudStorePath = require.resolve('../lib/cloudStore');
  const loadEnvPath = require.resolve('../lib/loadEnv');
  const setupScriptPath = require.resolve('../scripts/cloudSetup');
  const originalStoreExports = require.cache[cloudStorePath].exports;
  // Keep the real .env out of this isolated test.
  require(loadEnvPath);
  const originalLoadEnvExports = require.cache[loadEnvPath].exports;
  require.cache[loadEnvPath].exports = { ...originalLoadEnvExports, loadEnv: () => ({}) };
  const originalArgv = process.argv;
  const originalToken = process.env.FB_PAGE_ACCESS_TOKEN;
  const freshToken = `EAA${'D'.repeat(80)}`;
  require.cache[cloudStorePath].exports = {
    ...originalStoreExports,
    createCloudStore: () => setupStore,
  };
  delete require.cache[setupScriptPath];
  process.argv = ['node', 'cloudSetup.js', '--force'];
  process.env.FB_PAGE_ACCESS_TOKEN = freshToken;
  try {
    require('../scripts/cloudSetup');
    await closed;
    assert.strictEqual(saved.length, 1);
    assert.strictEqual(saved[0].pageId, '1324478354085216');
    assert.strictEqual(saved[0].token, freshToken);
    console.log('ok  - cloudSetup --force replaces an existing stored token');
  } finally {
    require.cache[cloudStorePath].exports = originalStoreExports;
    require.cache[loadEnvPath].exports = originalLoadEnvExports;
    delete require.cache[setupScriptPath];
    process.argv = originalArgv;
    if (originalToken === undefined) delete process.env.FB_PAGE_ACCESS_TOKEN;
    else process.env.FB_PAGE_ACCESS_TOKEN = originalToken;
  }

  await store.close();
  await fsp.rm(tempRoot, { recursive: true, force: true });
  console.log('\nAll cloud stack smoke tests passed.');
}

run().catch((error) => {
  console.error(error);
  process.exit(1);
});
