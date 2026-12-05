'use strict';

/**
 * Smoke tests for the Quran Tafheem autopilot (no Groq or live Facebook):
 *   - ayah rotation/wrap and tafseer source lookup
 *   - 3 scheduled Urdu Reel jobs/day, idempotency, force and dry-run
 *   - worker postType "text" -> Graph /feed with history record (legacy path)
 *
 * Run: node test/quranAutopilot.smoke.js
 */

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const {
  createQuranAutopilot,
  loadState,
} = require('../lib/quranAutopilot');

const FAKE_POSTS = [19, 20, 21].map((ayah) => ({
  topic: `سورۃ فصلت: آیت ${ayah}`,
  title: `آیت ${ayah}: ایک نظر`,
  hook: `آیت ${ayah}: اللہ کا علمِ کامل`,
  script: `سورۃ فصلت کی آیت ${ayah} ہمیں بتاتی ہے کہ اللہ ہر چیز کو جانتا ہے اور ہر عمل کا حساب ہوگا۔`,
  caption: `سورۃ فصلت کی آیت ${ayah} کی مختصر تفسیر۔ اللہ ہر چیز کو جانتا ہے۔ #فصلت #تفسیر #قرآن`,
}));

const FIXED_NOW = new Date(2026, 10, 28, 4, 45, 0);
const ROOT_DIR = path.resolve(__dirname, '..');

async function run() {
  const tempRoot = path.join(os.tmpdir(), `lvb-quran-${crypto.randomBytes(6).toString('hex')}`);
  fs.mkdirSync(tempRoot, { recursive: true });
  const configPath = path.join(tempRoot, 'quranAutopilot.json');
  const statePath = path.join(tempRoot, 'state.json');
  const config = {
    enabled: true,
    pageId: '1360698820465218',
    postType: 'reel',
    voiceName: 'ur-PK-AsadNeural',
    videoLanguage: 'ur',
    videoSource: 'pexels',
    videoTerms: 'calm nature, night sky',
    fontName: 'MicrosoftYaHeiBold.ttc',
    subtitleStyle: {
      fontName: 'MicrosoftYaHeiBold.ttc',
      fontSize: 64,
      textForeColor: '#FFFFFF',
      strokeColor: '#000000',
      strokeWidth: 2,
      textBackgroundColor: '#123A2A',
      roundedSubtitleBackground: true,
      subtitlePosition: 'two_thirds_bottom',
    },
    postsPerDay: 3,
    generateAtLocal: '04:30',
    windowStartLocal: '08:00',
    windowEndLocal: '20:00',
    minGapMinutes: 180,
    startAyah: 19,
    endAyah: 35,
    sourceFile: 'config/quran-fussilat-19-35.json',
    topicPrompt: 'Source: {source}. Write {count} posts. Avoid {avoid}.',
  };
  fs.writeFileSync(configPath, JSON.stringify(config));

  const enqueued = [];
  let jobCounter = 40;
  let seenPrompt = '';
  const autopilot = createQuranAutopilot({
    rootDir: ROOT_DIR,
    configPath,
    statePath,
    config,
    clock: () => FIXED_NOW,
    random: () => 0.5,
    generator: {
      generate: async ({ count, prompt, avoid }) => {
        assert.strictEqual(count, 3);
        seenPrompt = prompt;
        assert.deepStrictEqual(avoid, [], 'rotation, not labels, prevents repeats');
        return FAKE_POSTS;
      },
    },
    enqueue: async (payload) => {
      enqueued.push(payload);
      jobCounter += 1;
      return { id: String(jobCounter) };
    },
    pages: {
      resolve: (id) => {
        assert.strictEqual(id, '1360698820465218');
        return { id, name: 'Quran Tafheem', token: 'EAA-test-token' };
      },
    },
    logger: { log() {} },
  });

  // ---------- rotation + grounding ----------
  assert.strictEqual(autopilot.wrap(19), 19);
  assert.strictEqual(autopilot.wrap(25), 25);
  assert.strictEqual(autopilot.wrap(36), 19, 'wraps from 35 back to 19');
  assert.strictEqual(autopilot.wrap(18), 35, 'wraps backwards to 35');
  assert.strictEqual(autopilot.wrap(52), 35, 'wraps across multiple cycles');
  assert.strictEqual(autopilot.wrap(53), 19, 'wraps exactly onto the start');

  const source = autopilot.sourceForAyat([19, 35]);
  assert.strictEqual(source.length, 2);
  assert.ok(source[0].includes('آیت 19'));
  assert.ok(source[0].includes('اردو ترجمہ:'));
  assert.ok(source[0].includes('مختصر تفسیر:'));
  assert.ok(source[1].includes('آیت 35'));
  assert.throws(() => autopilot.sourceForAyat([36]), /no tafseer source found for ayah 36/);
  console.log('ok  - quran: ayah 19-35 rotation wraps, tafseer source lookup is grounded');

  // ---------- dry run ----------
  const preview = await autopilot.runOnce({ dryRun: true });
  assert.strictEqual(preview.dryRun, true);
  assert.strictEqual(preview.entries.length, 3);
  assert.strictEqual(enqueued.length, 0, 'dry run must not enqueue');
  assert.strictEqual(loadState(statePath).lastDate, null, 'dry run must not mark the day done');
  assert.deepStrictEqual(
    preview.entries.map((entry) => entry.ayah),
    [19, 20, 21]
  );
  assert.ok(seenPrompt.includes('آیت 19') && seenPrompt.includes('آیت 21'), 'source is passed to Groq');
  assert.ok(seenPrompt.includes('Write {count} posts'), '{count} is left for the Groq client');
  assert.ok(preview.entries.every((entry) => entry.postType === 'reel' && entry.script));
  assert.ok(
    preview.entries.every((entry) => entry.script.startsWith(entry.hook)),
    'hook is the first spoken subtitle in the preview'
  );
  console.log('ok  - quran: dry-run previews 3 grounded Urdu Reels without enqueueing');

  // ---------- real (mocked) batch ----------
  const first = await autopilot.runOnce();
  assert.strictEqual(first.ran, true);
  assert.strictEqual(enqueued.length, 3);
  assert.deepStrictEqual(
    enqueued.map((payload) => payload.taskId),
    ['fussilat-41:19:reel', 'fussilat-41:20:reel', 'fussilat-41:21:reel']
  );
  for (const [index, payload] of enqueued.entries()) {
    assert.strictEqual(payload.postType, 'reel');
    assert.strictEqual(
      payload.topic,
      FAKE_POSTS[index].topic,
      'worker-required topic is included in the reel payload'
    );
    assert.strictEqual(payload.pageId, '1360698820465218');
    assert.strictEqual(payload.pageAccessToken, 'EAA-test-token');
    assert.strictEqual(payload.voiceName, 'ur-PK-AsadNeural');
    assert.strictEqual(payload.videoLanguage, 'ur');
    assert.strictEqual(payload.videoSource, 'pexels');
    assert.strictEqual(payload.videoTerms, 'calm nature, night sky');
    assert.strictEqual(payload.bgmType, '', 'Quran reels render without background music');
    assert.ok(payload.hook, 'respectful grounded hook is sent to the renderer');
    assert.ok(
      payload.videoScript.startsWith(payload.hook),
      'hook is the first spoken subtitle'
    );
    assert.ok(payload.videoScript.includes('اللہ ہر چیز کو جانتا ہے'), 'grounded Urdu script is sent to the renderer');
    assert.strictEqual(payload.fontName, 'MicrosoftYaHeiBold.ttc');
    assert.strictEqual(payload.fontSize, 64);
    assert.strictEqual(payload.textBackgroundColor, '#123A2A');
    assert.ok(payload.description.includes('سورۃ فصلت'));
    assert.ok(payload.scheduledPublishTime > FIXED_NOW.getTime() / 1000 + 600);
  }
  const scheduled = enqueued.map((payload) => payload.scheduledPublishTime);
  assert.ok(scheduled[0] < scheduled[1] && scheduled[1] < scheduled[2], 'slots increase');
  assert.ok(scheduled[1] - scheduled[0] >= 180 * 60, 'slots are 3 hours apart');

  let state = loadState(statePath);
  assert.strictEqual(state.lastDate, '2026-11-28');
  assert.strictEqual(state.nextAyah, 22, 'next batch resumes at ayah 22');
  assert.strictEqual(state.entries.length, 3);
  assert.strictEqual(autopilot.status().doneToday, true);
  assert.strictEqual(autopilot.status().postType, 'reel');

  const second = await autopilot.runOnce();
  assert.strictEqual(second.skipped, 'already-ran');
  assert.strictEqual(enqueued.length, 3, 'idempotency: no duplicate jobs');

  // Force uses the persisted nextAyah, not 19 again.
  seenPrompt = '';
  const forced = await autopilot.runOnce({ force: true });
  assert.strictEqual(forced.ran, true);
  assert.deepStrictEqual(
    forced.entries.map((entry) => entry.ayah),
    [22, 23, 24],
    'forced run continues the rotation'
  );
  assert.ok(seenPrompt.includes('آیت 22'), 'forced run uses ayah 22 source');
  assert.strictEqual(enqueued.length, 6);
  state = loadState(statePath);
  assert.strictEqual(state.nextAyah, 25);
  console.log('ok  - quran: 3 scheduled Urdu Reel jobs/day, idempotency, force continues ayah rotation');

  assert.strictEqual(autopilot.setEnabled(false), false);
  assert.strictEqual(JSON.parse(fs.readFileSync(configPath, 'utf8')).enabled, false);
  assert.strictEqual((await autopilot.runOnce({ force: true })).skipped, 'disabled');
  console.log('ok  - quran: enable/disable persists in config/quranAutopilot.json');

  // ---------- reel + text posts ----------
  {
    const temp2 = path.join(os.tmpdir(), `lvb-quran-txt-${crypto.randomBytes(6).toString('hex')}`);
    fs.mkdirSync(temp2, { recursive: true });
    const cfg2 = {
      ...config,
      enabled: true,
      textPostsPerDay: 2,
      endAyah: 35,
      sourceFile: 'config/quran-fussilat-19-35.json',
      minGapMinutes: 120,
    };
    fs.writeFileSync(path.join(temp2, 'quranAutopilot.json'), JSON.stringify(cfg2));
    const enq2 = [];
    let id2 = 100;
    let genCalls = 0;
    const ap2 = createQuranAutopilot({
      rootDir: ROOT_DIR,
      configPath: path.join(temp2, 'quranAutopilot.json'),
      statePath: path.join(temp2, 'state.json'),
      config: cfg2,
      clock: () => FIXED_NOW,
      random: () => 0.5,
      generator: {
        generate: async ({ count, prompt }) => {
          genCalls += 1;
          assert.ok(prompt.includes('آیت'), 'grounded source in prompt');
          return Array.from({ length: count }, (_, i) => ({
            topic: `سورۃ فصلت: آیت ${19 + i}`,
            title: `آیت ${19 + i}`,
            hook: `آیت ${19 + i} کا پیغام`,
            script: `یہ سورۃ فصلت کی آیت ${19 + i} کا خلاصہ ہے۔`,
            caption: `سورۃ فصلت آیت ${19 + i} کا پیغام۔ #قرآن`,
          }));
        },
      },
      enqueue: async (payload) => { enq2.push(payload); id2 += 1; return { id: String(id2) }; },
      pages: { resolve: (id) => ({ id, name: 'Quran Tafheem', token: 'EAA-test-token' }) },
      logger: { log() {} },
    });

    const res2 = await ap2.runOnce();
    assert.strictEqual(res2.ran, true);
    assert.strictEqual(enq2.length, 5, '3 reels + 2 text posts');
    assert.strictEqual(genCalls, 2, 'separate generation for reels and text');
    const reels = enq2.filter((p) => p.postType === 'reel');
    const texts = enq2.filter((p) => p.postType === 'text');
    assert.strictEqual(reels.length, 3);
    assert.strictEqual(texts.length, 2);
    assert.ok(reels.every((p) => p.videoScript && p.voiceName === 'ur-PK-AsadNeural'));
    assert.ok(texts.every((p) => !p.videoScript && !p.voiceName));
    assert.ok(texts.every((p) => p.description && p.pageId === '1360698820465218'));
    const st2 = loadState(path.join(temp2, 'state.json'));
    assert.strictEqual(st2.nextAyah, 24, 'rotation advanced by 5 ayahs');
    assert.strictEqual(st2.entries.length, 5);
    console.log('ok  - quran: 3 reels + 2 text posts/day, rotation advances by total');
    fs.rmSync(temp2, { recursive: true, force: true });
  }

  // ---------- worker text post path ----------
  const { UnrecoverableError } = require('bullmq');
  const { processUploadJob } = require('../workers/uploadWorker');
  const graphCalls = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const url = new URL(req.url, 'http://x');
      graphCalls.push({
        method: req.method,
        path: url.pathname,
        params: Object.fromEntries(url.searchParams),
      });
      const json = (status, payload) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      if (req.method === 'POST' && /\/v23\.0\/page_42\/feed$/.test(url.pathname)) {
        const token = url.searchParams.get('access_token') || '';
        if (token === 'fail_190') {
          return json(400, { error: { message: 'invalid token', code: 190 } });
        }
        return json(200, { id: 'post_99' });
      }
      if (req.method === 'GET' && /\/v23\.0\/post_99$/.test(url.pathname)) {
        return json(200, { permalink_url: 'https://www.facebook.com/permalink.php?story_fbid=post_99' });
      }
      return json(404, { error: { message: 'unknown endpoint', code: 1 } });
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const previousGraphUrl = process.env.FB_GRAPH_URL;
  process.env.FB_GRAPH_URL = `http://127.0.0.1:${server.address().port}`;
  const entries = [];
  const history = { append: (entry) => entries.push(entry) };
  // The worker validates against the real clock, not the mocked scheduler clock.
  const scheduleAt = Math.floor(Date.now() / 1000) + 3600;
  const lines = [];
  const originalLog = console.log;
  console.log = (...args) => lines.push(args.join(' '));
  try {
    const result = await processUploadJob(
      {
        id: 'quran-text-1',
        attemptsMade: 0,
        opts: {},
        data: {
          pageId: 'page_42',
          pageAccessToken: 'token_abc',
          postType: 'text',
          title: 'آیت 19',
          description: 'سورۃ فصلت کی آیت 19 کی تفسیر۔ #فصلت',
          scheduledPublishTime: scheduleAt,
        },
      },
      { history }
    );
    assert.strictEqual(result.status, 'scheduled');
    assert.strictEqual(result.postId, 'post_99');
    assert.strictEqual(result.textPost, true);
    assert.strictEqual(result.videoFilePath, null);
    assert.strictEqual(result.scheduledPublishTime, scheduleAt);

    const feedCall = graphCalls.find((call) => call.path.endsWith('/page_42/feed'));
    assert.ok(feedCall, 'POST to /{pageId}/feed');
    assert.strictEqual(feedCall.method, 'POST');
    assert.strictEqual(feedCall.params.published, 'false');
    assert.strictEqual(feedCall.params.scheduled_publish_time, String(scheduleAt));
    assert.ok(feedCall.params.message.includes('سورۃ فصلت'), 'Urdu message is sent');

    assert.strictEqual(entries.length, 1);
    assert.strictEqual(entries[0].status, 'scheduled');
    assert.strictEqual(entries[0].postType, 'text');
    assert.strictEqual(entries[0].jobId, 'quran-text-1');
    assert.strictEqual(entries[0].postId, 'post_99');
    assert.strictEqual(entries[0].title, 'آیت 19');

    const starts = ['FB Text Post Started', 'FB Post Scheduled'];
    const positions = starts.map((text) => lines.findIndex((line) => line.includes(text)));
    positions.forEach((position, index) => assert.ok(position !== -1, `milestone missing: ${starts[index]}`));
    assert.ok(positions[1] > positions[0], 'milestones in order');

    await assert.rejects(
      processUploadJob({
        id: 'quran-text-2',
        attemptsMade: 0,
        opts: {},
        data: {
          pageId: 'page_42',
          pageAccessToken: 'fail_190',
          postType: 'text',
          description: '测试',
        },
      }),
      UnrecoverableError,
      'permanent FB auth error must not retry'
    );

    await assert.rejects(
      processUploadJob({
        id: 'quran-text-3',
        attemptsMade: 0,
        opts: {},
        data: { pageId: 'page_42', pageAccessToken: 'token_abc', postType: 'text' },
      }),
      UnrecoverableError,
      'a text post without a message is a permanent payload error'
    );
  } finally {
    console.log = originalLog;
    if (previousGraphUrl === undefined) delete process.env.FB_GRAPH_URL;
    else process.env.FB_GRAPH_URL = previousGraphUrl;
    server.close();
  }
  console.log('ok  - worker: text post uses /feed with published=false and records history');

  fs.rmSync(tempRoot, { recursive: true, force: true });
  console.log('\nAll Quran autopilot smoke tests passed.');
}

run().catch((error) => {
  console.error(error);
  process.exit(1);
});
