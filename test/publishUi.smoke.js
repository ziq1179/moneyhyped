'use strict';

/**
 * Smoke tests for the publishing UI backend (no Redis, no Facebook):
 *   - page registry: listing, missing token, token validation + .env write
 *   - video library: scanning task dirs, newest-first, path safety
 *   - publish history: append/read ordering
 *   - HTTP API: pages, videos, preview (Range), publish validation,
 *     generate + publish (topic and Quran), YouTube Shorts platform payloads,
 *     scheduling window, job status, history, queue, triggers, token connect,
 *     statics
 *
 * Run: node test/publishUi.smoke.js
 */

const assert = require('assert');
const fs = require('fs');
const fsp = require('fs').promises;
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const { createPublishUiServer } = require('../lib/publishUiServer');
const { createVideoLibrary } = require('../lib/videoLibrary');
const { createPublishHistory } = require('../lib/publishHistory');
const {
  listPages,
  resolvePage,
  savePageToken,
} = require('../lib/pageRegistry');

const PORT = 18881;
const BASE = `http://127.0.0.1:${PORT}`;
const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');
const GOOD_TOKEN = `EAA${'A'.repeat(80)}`;

async function jsonRequest(pathname, options = {}) {
  const response = await fetch(`${BASE}${pathname}`, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
  });
  const text = await response.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { status: response.status, body, headers: response.headers };
}

function writeTask(tasksDir, taskId, { bytes, aspect, title, mtime }) {
  const dir = path.join(tasksDir, taskId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'final-1.mp4'), bytes);
  fs.writeFileSync(
    path.join(dir, 'script.json'),
    JSON.stringify({ params: { video_subject: title, video_aspect: aspect } })
  );
  if (mtime) fs.utimesSync(path.join(dir, 'final-1.mp4'), mtime, mtime);
}

async function run() {
  const tempRoot = path.join(os.tmpdir(), `lvb-ui-${crypto.randomBytes(6).toString('hex')}`);
  const tasksDir = path.join(tempRoot, 'tasks');
  const envPath = path.join(tempRoot, '.env');
  fs.mkdirSync(tasksDir, { recursive: true });
  fs.writeFileSync(path.join(tempRoot, 'config.json'), '[]');

  // ---------- page registry ----------
  const registryRoot = path.join(tempRoot, 'registry');
  fs.mkdirSync(path.join(registryRoot, 'config'), { recursive: true });
  fs.writeFileSync(
    path.join(registryRoot, 'config', 'pages.json'),
    JSON.stringify([
      { id: 'p1', name: 'Page One', tokenEnv: 'FB_PAGE_ACCESS_TOKEN' },
      { id: 'p2', name: 'Page Two', tokenEnv: 'FB_PAGE_TOKEN_P2' },
    ])
  );

  const env = { FB_PAGE_ACCESS_TOKEN: GOOD_TOKEN };
  const listed = listPages(registryRoot, env);
  assert.deepStrictEqual(listed.map((p) => [p.id, p.hasToken]), [['p1', true], ['p2', false]]);
  assert.strictEqual(resolvePage(registryRoot, 'p1', env).token, GOOD_TOKEN);
  assert.throws(() => resolvePage(registryRoot, 'p2', env), /not connected/);
  assert.throws(() => resolvePage(registryRoot, 'nope', env), /unknown page/);
  assert.throws(() => savePageToken(registryRoot, 'p1', 'not-a-token', envPath, env), /does not look like/);
  assert.ok(!fs.existsSync(envPath), 'bad token must not create .env');

  savePageToken(registryRoot, 'p2', GOOD_TOKEN, envPath, env);
  assert.strictEqual(env.FB_PAGE_TOKEN_P2, GOOD_TOKEN);
  assert.ok(fs.readFileSync(envPath, 'utf8').includes('FB_PAGE_TOKEN_P2='));
  console.log('ok  - page registry: listing, missing token, validation, .env write');

  // ---------- video library ----------
  const bytesA = crypto.randomBytes(256);
  const bytesB = crypto.randomBytes(512);
  writeTask(tasksDir, 'task-old', {
    bytes: bytesA,
    aspect: '9:16',
    title: 'Older Reel',
    mtime: new Date('2026-11-01T10:00:00Z'),
  });
  writeTask(tasksDir, 'task-new', {
    bytes: bytesB,
    aspect: '16:9',
    title: 'Newer Video',
    mtime: new Date('2026-11-27T10:00:00Z'),
  });
  fs.mkdirSync(path.join(tasksDir, 'task-empty'), { recursive: true });

  const videos = createVideoLibrary({
    tasksDir,
    ffprobePath: path.join(tempRoot, 'no-ffprobe-here'),
  });
  const listedVideos = await videos.list();
  assert.strictEqual(listedVideos.length, 2, 'only tasks with final-*.mp4 are listed');
  assert.deepStrictEqual(listedVideos.map((v) => v.taskId), ['task-new', 'task-old']);
  assert.strictEqual(listedVideos[0].title, 'Newer Video');
  assert.strictEqual(listedVideos[0].aspect, '16:9');
  assert.strictEqual(listedVideos[1].sizeBytes, bytesA.length);

  const resolved = await videos.resolve('task-old');
  assert.strictEqual(resolved.fileName, 'final-1.mp4');
  assert.strictEqual(resolved.filePath, path.join(tasksDir, 'task-old', 'final-1.mp4'));
  await assert.rejects(() => videos.resolve('task-empty'), /no rendered video/);
  await assert.rejects(() => videos.resolve('../../etc'), /invalid task id/);
  console.log('ok  - video library: scan, newest-first, resolve, traversal rejected');

  // ---------- history ----------
  const history = createPublishHistory({ filePath: path.join(tempRoot, 'history.jsonl') });
  assert.deepStrictEqual(history.read(), []);
  history.append({ status: 'published', pageId: 'p1', pageName: 'Page One', postId: '111' });
  await new Promise((resolve) => setTimeout(resolve, 5));
  history.append({ status: 'failed', pageId: 'p2', error: 'boom' });
  const historyEntries = history.read({ limit: 10 });
  assert.strictEqual(historyEntries.length, 2);
  assert.strictEqual(historyEntries[0].status, 'failed', 'newest first');
  assert.ok(historyEntries[0].id && historyEntries[0].at);
  console.log('ok  - history: append, newest-first, ids and timestamps');

  // ---------- HTTP API ----------
  const pagesState = [
    { id: 'p1', name: 'Page One', hasToken: true },
    { id: 'p2', name: 'Page Two', hasToken: false },
  ];
  const calls = { enqueue: [], saved: [] };
  const triggerRows = [
    {
      id: 'trigger-1',
      status: 'queued',
      payload: { pageId: 'p1', postType: 'reel' },
      createdAt: new Date().toISOString(),
      claimedAt: null,
      jobId: 'job-1',
      result: null,
      error: null,
    },
  ];

  const { server } = createPublishUiServer({
    publicDir: PUBLIC_DIR,
    pages: {
      // Cloud registries are async; the HTTP layer must await before serializing.
      list: async () => pagesState,
      resolve: (id) => {
        const page = pagesState.find((candidate) => candidate.id === String(id));
        if (!page) {
          const error = new Error(`unknown page "${id}"`);
          error.statusCode = 404;
          throw error;
        }
        if (!page.hasToken) {
          const error = new Error('page "Page Two" is not connected yet');
          error.statusCode = 409;
          throw error;
        }
        return { ...page, token: GOOD_TOKEN };
      },
      saveToken: (id, token) => {
        calls.saved.push([id, token]);
        return { id, name: 'Page Two', tokenEnv: 'FB_PAGE_TOKEN_P2' };
      },
    },
    videos,
    history,
    enqueue: async (payload) => {
      calls.enqueue.push(payload);
      return { id: `job-${calls.enqueue.length}` };
    },
    buildGeneratePayload: async ({ mode, topic, ayah, title, description, platform }) => {
      const youtube = platform === 'youtube';
      if (mode === 'quran') {
        return {
          platform,
          postType: youtube ? 'shorts' : 'reel',
          topic: `سورۃ فصلت: آیت ${ayah}`,
          title: `سورۃ فصلت: آیت ${ayah}`,
          description: 'curated Urdu translation',
          taskId: `fussilat-41:${ayah}`,
          videoScript: 'curated Urdu tafseer',
          grounded: true,
        };
      }
      return {
        platform,
        postType: youtube ? 'shorts' : 'reel',
        topic: String(topic || '').trim(),
        title: String(title || topic).trim(),
        description: String(description || topic).trim(),
        taskId: null,
      };
    },
    jobStatus: async (id) => {
      if (id !== 'job-1') return null;
      return {
        id: 'job-1',
        state: 'completed',
        result: { videoId: 'vid_9', permalink: 'https://www.facebook.com/reel/vid_9' },
      };
    },
    queueCounts: async () => ({ queue: 'video-upload', waiting: 1, active: 0, failed: 2 }),
    triggers: {
      list: async ({ limit = 50 } = {}) => triggerRows.slice(0, Number(limit) || 50),
    },
    verifyPageToken: async (pageId, token) => {
      if (token !== GOOD_TOKEN) {
        const error = new Error('Facebook rejected the token');
        error.statusCode = 400;
        throw error;
      }
      return `Verified ${pageId}`;
    },
    logger: { log() {}, error() {} },
  });

  await new Promise((resolve) => server.listen(PORT, '127.0.0.1', resolve));

  try {
    // statics
    let response = await fetch(`${BASE}/`);
    assert.strictEqual(response.status, 200);
    assert.ok((await response.text()).includes('Local Video Bot'));
    response = await fetch(`${BASE}/app.js`);
    assert.strictEqual(response.status, 200);
    const appSource = await response.text();
    assert.ok(appSource.includes('Video · 9:16'));
    assert.ok(!appSource.includes('Video · 16:9'));
    assert.ok(appSource.includes('YouTube Shorts'), 'destination control must be present');
    const cssSource = fs.readFileSync(path.join(PUBLIC_DIR, 'styles.css'), 'utf8');
    assert.ok(cssSource.includes('aspect-ratio: 9 / 16'));
    assert.ok(
      cssSource.includes('width: min(100%, 220px)'),
      'the portrait preview must stay compact in a wide card'
    );
    response = await fetch(`${BASE}/nope.js`);
    assert.strictEqual(response.status, 404);
    console.log('ok  - http: serves the app, 404 for unknown files, compact 9:16 preview');

    // pages
    let result = await jsonRequest('/api/pages');
    assert.strictEqual(result.status, 200);
    assert.strictEqual(result.body.pages.length, 2);
    console.log('ok  - http: GET /api/pages (async registry is awaited)');

    // videos
    result = await jsonRequest('/api/videos');
    assert.strictEqual(result.status, 200);
    assert.deepStrictEqual(result.body.videos.map((v) => v.taskId), ['task-new', 'task-old']);
    console.log('ok  - http: GET /api/videos');

    // preview full + range
    response = await fetch(`${BASE}/api/videos/task-old/preview`);
    assert.strictEqual(response.status, 200);
    assert.strictEqual(response.headers.get('content-type'), 'video/mp4');
    assert.deepStrictEqual(Buffer.from(await response.arrayBuffer()), bytesA);

    response = await fetch(`${BASE}/api/videos/task-old/preview`, {
      headers: { Range: 'bytes=0-9' },
    });
    assert.strictEqual(response.status, 206);
    assert.strictEqual(response.headers.get('content-range'), `bytes 0-9/${bytesA.length}`);
    assert.strictEqual((await response.arrayBuffer()).byteLength, 10);

    response = await fetch(`${BASE}/api/videos/task-old/preview`, { method: 'HEAD' });
    assert.strictEqual(response.status, 200);
    assert.strictEqual(Number(response.headers.get('content-length')), bytesA.length);

    response = await fetch(`${BASE}/api/videos/..%2F..%2Fwin.ini/preview`);
    assert.strictEqual(response.status, 400, 'traversal must be rejected');
    console.log('ok  - http: video preview, Range 206, HEAD, traversal rejected');

    // publish now
    result = await jsonRequest('/api/publish', {
      method: 'POST',
      body: JSON.stringify({
        taskId: 'task-old',
        pageId: 'p1',
        postType: 'reel',
        title: '  My Title  ',
        description: '  Caption  ',
      }),
    });
    assert.strictEqual(result.status, 202);
    assert.strictEqual(result.body.jobId, 'job-1');
    assert.strictEqual(result.body.status, 'queued');
    assert.strictEqual(calls.enqueue.length, 1);
    const sent = calls.enqueue[0];
    assert.strictEqual(sent.filePath, path.join(tasksDir, 'task-old', 'final-1.mp4'));
    assert.strictEqual(sent.pageName, 'Page One');
    assert.strictEqual(sent.pageAccessToken, GOOD_TOKEN);
    assert.strictEqual(sent.postType, 'reel');
    assert.strictEqual(sent.title, 'My Title');
    assert.strictEqual(sent.description, 'Caption');
    assert.strictEqual(sent.scheduledPublishTime, null);
    console.log('ok  - http: POST /api/publish enqueues the existing file');

    // publish scheduled
    const scheduleAt = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
    result = await jsonRequest('/api/publish', {
      method: 'POST',
      body: JSON.stringify({ taskId: 'task-new', pageId: 'p1', postType: 'video', scheduleAt }),
    });
    assert.strictEqual(result.status, 202);
    assert.strictEqual(result.body.status, 'scheduled');
    assert.strictEqual(
      calls.enqueue[1].scheduledPublishTime,
      Math.floor(new Date(scheduleAt).getTime() / 1000)
    );
    console.log('ok  - http: scheduled publish converts ISO date to unix seconds');

    // validation failures
    result = await jsonRequest('/api/publish', {
      method: 'POST',
      body: JSON.stringify({ taskId: 'task-old', pageId: 'p2', postType: 'reel' }),
    });
    assert.strictEqual(result.status, 409, 'page without token is a conflict');

    result = await jsonRequest('/api/publish', {
      method: 'POST',
      body: JSON.stringify({ taskId: 'task-old', pageId: 'p1', postType: 'story' }),
    });
    assert.strictEqual(result.status, 400);

    result = await jsonRequest('/api/publish', {
      method: 'POST',
      body: JSON.stringify({
        taskId: 'task-old',
        pageId: 'p1',
        postType: 'reel',
        scheduleAt: new Date(Date.now() + 60 * 1000).toISOString(),
      }),
    });
    assert.strictEqual(result.status, 400);
    assert.ok(/at least 10 minutes/.test(result.body.error));

    result = await jsonRequest('/api/publish', {
      method: 'POST',
      body: JSON.stringify({ taskId: 'missing-task', pageId: 'p1', postType: 'reel' }),
    });
    assert.strictEqual(result.status, 404);

    result = await jsonRequest('/api/publish', { method: 'POST', body: JSON.stringify({}) });
    assert.strictEqual(result.status, 400);
    assert.strictEqual(calls.enqueue.length, 2, 'invalid requests must not enqueue');
    console.log('ok  - http: publish validation (token, type, schedule window, task)');

    // generate + publish (topic)
    result = await jsonRequest('/api/generate', {
      method: 'POST',
      body: JSON.stringify({
        mode: 'topic',
        pageId: 'p1',
        topic: 'Ocean animals that glow',
        title: ' Living light ',
        description: ' Deep sea facts ',
      }),
    });
    assert.strictEqual(result.status, 202);
    assert.strictEqual(result.body.status, 'queued');
    assert.strictEqual(result.body.postType, 'reel');
    assert.strictEqual(calls.enqueue.length, 3);
    const generated = calls.enqueue[2];
    assert.strictEqual(generated.topic, 'Ocean animals that glow');
    assert.strictEqual(generated.title, 'Living light');
    assert.strictEqual(generated.description, 'Deep sea facts');
    assert.strictEqual(generated.postType, 'reel');
    assert.strictEqual(generated.pageAccessToken, GOOD_TOKEN);
    console.log('ok  - http: POST /api/generate renders and publishes a topic Reel');

    // generate + publish (grounded Quran ayah)
    result = await jsonRequest('/api/generate', {
      method: 'POST',
      body: JSON.stringify({ mode: 'quran', pageId: 'p1', ayah: 22 }),
    });
    assert.strictEqual(result.status, 202);
    assert.strictEqual(calls.enqueue.length, 4);
    const quranGenerated = calls.enqueue[3];
    assert.strictEqual(quranGenerated.taskId, 'fussilat-41:22');
    assert.strictEqual(quranGenerated.grounded, true);
    assert.ok(quranGenerated.videoScript.includes('curated Urdu tafseer'));
    assert.strictEqual(quranGenerated.postType, 'reel');
    console.log('ok  - http: POST /api/generate uses the grounded Quran path');

    result = await jsonRequest('/api/generate', {
      method: 'POST',
      body: JSON.stringify({ mode: 'story', pageId: 'p1', topic: 'A topic here' }),
    });
    assert.strictEqual(result.status, 400);
    assert.strictEqual(calls.enqueue.length, 4, 'invalid generation must not enqueue');
    console.log('ok  - http: generate validation (mode, topic)');

    // publish existing video to YouTube Shorts (no Facebook page credentials)
    result = await jsonRequest('/api/publish', {
      method: 'POST',
      body: JSON.stringify({
        taskId: 'task-old',
        platform: 'youtube',
        postType: 'shorts',
        title: 'Short title',
        description: 'Short caption',
      }),
    });
    assert.strictEqual(result.status, 202);
    assert.strictEqual(result.body.platform, 'youtube');
    assert.strictEqual(result.body.postType, 'shorts');
    assert.strictEqual(result.body.page, null);
    assert.strictEqual(calls.enqueue.length, 5);
    const youtubeSent = calls.enqueue[4];
    assert.strictEqual(youtubeSent.platform, 'youtube');
    assert.strictEqual(youtubeSent.postType, 'shorts');
    assert.strictEqual(youtubeSent.filePath, path.join(tasksDir, 'task-old', 'final-1.mp4'));
    assert.strictEqual(youtubeSent.title, 'Short title');
    assert.strictEqual(youtubeSent.description, 'Short caption');
    assert.ok(!Object.prototype.hasOwnProperty.call(youtubeSent, 'pageId'));
    assert.ok(!Object.prototype.hasOwnProperty.call(youtubeSent, 'pageAccessToken'));
    console.log('ok  - http: YouTube publish enqueues shorts without a page token');

    result = await jsonRequest('/api/publish', {
      method: 'POST',
      body: JSON.stringify({ taskId: 'task-old', platform: 'youtube', postType: 'reel' }),
    });
    assert.strictEqual(result.status, 400);
    result = await jsonRequest('/api/publish', {
      method: 'POST',
      body: JSON.stringify({ taskId: 'task-old', platform: 'tiktok', postType: 'shorts' }),
    });
    assert.strictEqual(result.status, 400);
    assert.strictEqual(calls.enqueue.length, 5, 'invalid destinations must not enqueue');
    console.log('ok  - http: YouTube accepts only shorts; unknown platforms rejected');

    // generate + publish a Short from a topic
    result = await jsonRequest('/api/generate', {
      method: 'POST',
      body: JSON.stringify({
        mode: 'topic',
        platform: 'youtube',
        topic: 'Ocean animals that glow',
      }),
    });
    assert.strictEqual(result.status, 202);
    assert.strictEqual(result.body.platform, 'youtube');
    assert.strictEqual(result.body.postType, 'shorts');
    assert.strictEqual(calls.enqueue.length, 6);
    const generatedShort = calls.enqueue[5];
    assert.strictEqual(generatedShort.platform, 'youtube');
    assert.strictEqual(generatedShort.postType, 'shorts');
    assert.ok(!Object.prototype.hasOwnProperty.call(generatedShort, 'pageAccessToken'));

    // generate + publish a grounded Quran Short
    result = await jsonRequest('/api/generate', {
      method: 'POST',
      body: JSON.stringify({ mode: 'quran', platform: 'youtube', ayah: 23 }),
    });
    assert.strictEqual(result.status, 202);
    assert.strictEqual(calls.enqueue.length, 7);
    const quranShort = calls.enqueue[6];
    assert.strictEqual(quranShort.platform, 'youtube');
    assert.strictEqual(quranShort.postType, 'shorts');
    assert.strictEqual(quranShort.taskId, 'fussilat-41:23');
    assert.strictEqual(quranShort.grounded, true);
    console.log('ok  - http: generate Shorts from topic and grounded Quran ayah');

    // jobs
    result = await jsonRequest('/api/jobs/job-1');
    assert.strictEqual(result.status, 200);
    assert.strictEqual(result.body.state, 'completed');
    assert.strictEqual(result.body.result.permalink, 'https://www.facebook.com/reel/vid_9');
    result = await jsonRequest('/api/jobs/nope');
    assert.strictEqual(result.status, 404);
    console.log('ok  - http: GET /api/jobs/:id');

    // history + queue: due scheduled slots resolve to published, future stay scheduled
    const nowSec = Math.floor(Date.now() / 1000);
    history.append({
      status: 'scheduled',
      pageId: 'p1',
      postId: 'due-post',
      scheduledPublishTime: nowSec - 60,
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    history.append({
      status: 'scheduled',
      pageId: 'p1',
      postId: 'future-post',
      scheduledPublishTime: nowSec + 3600,
    });

    result = await jsonRequest('/api/history?limit=5');
    assert.strictEqual(result.status, 200);
    assert.strictEqual(result.body.entries.length, 4);
    assert.strictEqual(result.body.entries[0].status, 'scheduled', 'future slot stays scheduled');
    assert.strictEqual(result.body.entries[1].status, 'published', 'due slot resolves to published');
    assert.strictEqual(result.body.entries[1].originallyScheduled, true);
    assert.strictEqual(result.body.entries[2].status, 'failed');

    result = await jsonRequest('/api/queue');
    assert.strictEqual(result.status, 200);
    assert.strictEqual(result.body.waiting, 1);
    console.log('ok  - http: GET /api/history and /api/queue');

    result = await jsonRequest('/api/triggers?limit=5');
    assert.strictEqual(result.status, 200);
    assert.strictEqual(result.body.triggers.length, 1);
    assert.strictEqual(result.body.triggers[0].id, 'trigger-1');
    console.log('ok  - http: GET /api/triggers');

    // token connect
    result = await jsonRequest('/api/pages/p2/token', {
      method: 'POST',
      body: JSON.stringify({ token: 'bad-token' }),
    });
    assert.strictEqual(result.status, 400);
    assert.strictEqual(calls.saved.length, 0, 'rejected token must not be saved');

    result = await jsonRequest('/api/pages/p2/token', {
      method: 'POST',
      body: JSON.stringify({ token: GOOD_TOKEN }),
    });
    assert.strictEqual(result.status, 200);
    assert.deepStrictEqual(calls.saved, [['p2', GOOD_TOKEN]]);
    console.log('ok  - http: page token is verified before it is saved');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await fsp.rm(tempRoot, { recursive: true, force: true });
  }

  console.log('\nAll publishUi smoke tests passed.');
}

run().catch((error) => {
  console.error(error);
  process.exit(1);
});
