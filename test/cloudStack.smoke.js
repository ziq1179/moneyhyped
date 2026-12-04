'use strict';

/**
 * Smoke tests for the cloud adapters (no Vercel, Postgres or Blob required):
 *   - MPT config.toml generation from env secrets
 *   - Postgres-backed store queries via a mock pool
 *   - cloud page registry / video library
 *   - on-demand topic and grounded Quran Reel payloads
 *   - artifact localization from an HTTP URL
 *   - YouTube credentials excluded from Vercel env sync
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
const { createReelGenerator } = require('../lib/reelGenerator');

function mockPool(initial = {}) {
  const data = {
    state: new Map(Object.entries(initial.state || {})),
    tokens: new Map(Object.entries(initial.tokens || {})),
    history: [],
    videos: new Map(Object.entries(initial.videos || {})),
    triggers: new Map(Object.entries(initial.triggers || {})),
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
      if (sql.startsWith('INSERT INTO manual_triggers')) {
        data.triggers.set(params[0], {
          id: params[0],
          status: 'pending',
          payload: JSON.parse(params[1]),
          created_at: params[2],
          claimed_at: null,
          job_id: null,
          result: null,
          error: null,
        });
        return { rows: [] };
      }
      if (sql.startsWith('SELECT * FROM manual_triggers WHERE id')) {
        const row = data.triggers.get(params[0]);
        return { rows: row ? [{ ...row }] : [] };
      }
      if (sql.startsWith('SELECT * FROM manual_triggers ORDER BY')) {
        const rows = [...data.triggers.values()]
          .sort(
            (a, b) =>
              String(b.created_at).localeCompare(String(a.created_at)) ||
              String(b.id).localeCompare(String(a.id))
          )
          .slice(0, params[0])
          .map((row) => ({ ...row }));
        return { rows };
      }
      if (sql.includes('UPDATE manual_triggers')) {
        const updated = [];
        for (const row of data.triggers.values()) {
          let matched = false;
          if (sql.includes("SET status = 'claiming'")) {
            matched = row.id === params[0] && row.status === 'pending';
            if (matched) {
              row.status = 'claiming';
              row.claimed_at = new Date().toISOString();
            }
          } else if (sql.includes("SET status = 'queued'")) {
            matched = row.id === params[0];
            if (matched) {
              row.status = 'queued';
              row.job_id = params[1];
              row.claimed_at = new Date().toISOString();
            }
          } else if (sql.includes("status IN ('pending', 'claiming', 'queued')")) {
            matched = row.job_id === params[0] &&
              ['pending', 'claiming', 'queued'].includes(row.status);
            if (matched) row.status = 'active';
          } else if (sql.includes("SET status = 'completed'")) {
            matched = row.job_id === params[0];
            if (matched) {
              row.status = 'completed';
              row.result = JSON.parse(params[1]);
            }
          } else if (sql.includes("SET status = 'failed', error = $2 WHERE job_id")) {
            matched = row.job_id === params[0];
            if (matched) {
              row.status = 'failed';
              row.error = params[1];
            }
          } else if (sql.includes("SET status = 'failed', error = $2 WHERE id")) {
            matched = row.id === params[0];
            if (matched) {
              row.status = 'failed';
              row.error = params[1];
            }
          } else if (sql.includes("SET status = 'pending', claimed_at = NULL")) {
            matched = row.status === 'claiming';
            if (matched) {
              row.status = 'pending';
              row.claimed_at = null;
              row.job_id = null;
            }
          }
          if (matched) updated.push({ ...row });
        }
        return { rows: updated };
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

  // ---------- YouTube credentials must stay off Vercel ----------
  const envSyncPath = path.resolve(__dirname, '..', 'scripts', 'vercelEnvSync.js');
  const envSyncSource = fs.readFileSync(envSyncPath, 'utf8');
  const excludeMatch = /const EXCLUDE_KEYS = new Set\(\[([\s\S]*?)\]\);/.exec(envSyncSource);
  assert.ok(excludeMatch, 'vercelEnvSync must define EXCLUDE_KEYS');
  for (const key of ['YOUTUBE_CLIENT_ID', 'YOUTUBE_CLIENT_SECRET', 'YOUTUBE_REFRESH_TOKEN']) {
    assert.ok(excludeMatch[1].includes(`'${key}'`), `${key} must never be pushed to Vercel`);
  }
  console.log('ok  - env sync skips all local-only YouTube credentials');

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

  // ---------- manual trigger queue ----------
  const trigger = await store.createManualTrigger({
    pageId: 'p1',
    postType: 'reel',
    filePath: 'https://blob.example/a.mp4',
  });
  assert.strictEqual(trigger.status, 'pending');
  const claimed = await store.claimManualTrigger(trigger.id);
  assert.ok(claimed);
  assert.strictEqual(claimed.status, 'claiming');
  assert.strictEqual(await store.claimManualTrigger(trigger.id), null, 'claim is atomic');
  const queued = await store.markManualTriggerQueued(trigger.id, 'job-trigger-1');
  assert.strictEqual(queued.status, 'queued');
  assert.strictEqual(queued.jobId, 'job-trigger-1');
  const active = await store.markManualTriggerActiveByJobId('job-trigger-1');
  assert.strictEqual(active.status, 'active');
  const completed = await store.markManualTriggerDoneByJobId('job-trigger-1', {
    permalink: 'https://www.facebook.com/reel/1',
  });
  assert.strictEqual(completed.status, 'completed');
  assert.strictEqual(completed.result.permalink, 'https://www.facebook.com/reel/1');

  const failed = await store.createManualTrigger({ pageId: 'p1' });
  await store.markManualTriggerQueued(failed.id, 'job-trigger-2');
  const failedByJob = await store.markManualTriggerFailedByJobId('job-trigger-2', 'bad token');
  assert.strictEqual(failedByJob.status, 'failed');
  assert.strictEqual(failedByJob.error, 'bad token');

  const stale = await store.createManualTrigger({ pageId: 'p1' });
  await store.claimManualTrigger(stale.id);
  await store.requeueStaleManualTriggers();
  assert.strictEqual((await store.getManualTrigger(stale.id)).status, 'pending');

  const triggerRows = await store.listManualTriggers({ limit: 10 });
  assert.strictEqual(triggerRows.length, 3);
  assert.ok(triggerRows.some((row) => row.status === 'completed'));
  assert.ok(triggerRows.some((row) => row.status === 'failed'));
  assert.ok(triggerRows.some((row) => row.status === 'pending'));
  console.log('ok  - manual triggers claim, queue, status updates and requeue');

  // ---------- on-demand Reel payloads ----------
  const repoRoot = path.resolve(__dirname, '..');
  const generator = createReelGenerator({ rootDir: repoRoot });
  const topicPayload = await generator.buildPayload({
    mode: 'topic',
    topic: 'Ocean animals that glow',
    title: 'Living light',
  });
  assert.strictEqual(topicPayload.postType, 'reel');
  assert.strictEqual(topicPayload.topic, 'Ocean animals that glow');
  assert.strictEqual(topicPayload.title, 'Living light');
  assert.strictEqual(topicPayload.grounded, undefined);
  assert.strictEqual(topicPayload.fontName, 'BeVietnamPro-Bold.ttf');
  assert.strictEqual(topicPayload.fontSize, 72);
  assert.strictEqual(topicPayload.subtitlePosition, 'two_thirds_bottom');

  const quranPayload = await generator.buildPayload({
    mode: 'quran',
    ayah: 22,
    title: 'Invented claim',
    description: 'Invented caption',
  });
  const source = JSON.parse(
    fs.readFileSync(path.join(repoRoot, 'config', 'quran-fussilat-19-35.json'), 'utf8')
  );
  const ayah22 = source.ayahs.find((item) => Number(item.ayah) === 22);
  assert.strictEqual(quranPayload.postType, 'reel');
  assert.strictEqual(quranPayload.grounded, true);
  assert.strictEqual(quranPayload.title, 'سورۃ فصلت: آیت 22');
  assert.ok(!String(quranPayload.description).includes('Invented'));
  assert.ok(quranPayload.videoScript.includes(ayah22.urduTranslation));
  assert.ok(quranPayload.videoScript.includes(ayah22.tafseerPoint));
  assert.ok(quranPayload.hook.includes('آیت 22'), 'grounded first-frame caption');
  assert.ok(quranPayload.videoScript.startsWith(quranPayload.hook));
  assert.strictEqual(quranPayload.fontName, 'MicrosoftYaHeiBold.ttc');
  assert.strictEqual(quranPayload.fontSize, 64);
  assert.strictEqual(quranPayload.textBackgroundColor, '#123A2A');
  assert.strictEqual(quranPayload.voiceName, 'ur-PK-AsadNeural');
  await assert.rejects(
    () => generator.buildPayload({ mode: 'quran', ayah: 26 }),
    /between 19 and 25/
  );
  console.log('ok  - on-demand Reel payloads: topic and grounded Quran');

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
