'use strict';

/**
 * Smoke tests for the daily autopilot (no Groq, Redis or Facebook):
 *   - Groq response parsing, dedupe and retry
 *   - five random slots inside the posting window with a minimum gap
 *   - one batch per day, force, dry-run, config toggle, state persistence
 *
 * Run: node test/autopilot.smoke.js
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const {
  extractJsonObject,
  normalizePosts,
  createTopicGenerator,
} = require('../lib/groqTopics');
const {
  buildSlots,
  createAutopilotScheduler,
  loadState,
  timeToMinutes,
} = require('../lib/autopilotScheduler');
const { buildHookScript } = require('../lib/reelHook');

const FAKE_POSTS = [
  {
    topic: 'Octopuses have three hearts',
    title: 'Three Hearts, One Weird Animal',
    hook: 'Can one animal need three hearts?',
    script: 'Two pump blood to the gills while one serves the body.',
    caption: 'Two pump blood to the gills, one to the body. #Reels #Facts #Nature',
  },
  {
    topic: 'Bananas are berries but strawberries are not',
    title: 'The Berry Plot Twist',
    hook: 'Your fruit bowl is botanically backwards',
    caption: 'Botany has receipts. #Reels #DidYouKnow #Food',
  },
  {
    topic: 'Your skeleton renews itself over a decade',
    title: 'You Are Not the Same Body',
    hook: 'Your bones are quietly replaced',
    caption: 'Cells quietly rebuild you over years. #Reels #Body #Science',
  },
  {
    topic: 'Lightning strikes the same place often',
    title: 'Lightning Has Favourites',
    hook: 'Lightning has favourite targets',
    caption: 'Tall objects get hit again and again. #Reels #Nature #Facts',
  },
  {
    topic: 'Honey never spoils in sealed jars',
    title: 'Edible Honey From 3000 Years Ago',
    hook: 'This food outlives empires',
    caption: 'Archaeologists found pots in tombs. #Reels #History #Facts',
  },
];

async function run() {
  const tempRoot = path.join(os.tmpdir(), `lvb-auto-${crypto.randomBytes(6).toString('hex')}`);
  fs.mkdirSync(tempRoot, { recursive: true });
  const configPath = path.join(tempRoot, 'autopilot.json');
  const statePath = path.join(tempRoot, 'state.json');
  const config = {
    enabled: true,
    pageId: '1324478354085216',
    postType: 'reel',
    postsPerDay: 5,
    generateAtLocal: '04:00',
    windowStartLocal: '09:00',
    windowEndLocal: '21:00',
    minGapMinutes: 90,
    maxCaptionChars: 600,
    avoidRepeatDays: 30,
    topicPrompt: 'Give me {count} topics. Avoid {avoid}.',
  };
  fs.writeFileSync(configPath, JSON.stringify(config));

  // ---------- Groq response handling ----------
  const parsed = extractJsonObject(
    'Sure!\n```json\n{"posts": ' + JSON.stringify(FAKE_POSTS) + '}\n```\nHope that helps.'
  );
  assert.strictEqual(parsed.posts.length, 5);
  assert.throws(() => extractJsonObject('no json here'), /did not return a JSON object/);

  const normalized = normalizePosts(parsed, {
    count: 5,
    maxCaptionChars: 600,
    avoidKeys: ['bananas are berries but strawberries are not'],
  });
  assert.strictEqual(normalized.length, 4, 'recently used topic is dropped');
  assert.ok(normalized.every((post) => post.topic && post.caption && post.title && post.hook));
  assert.strictEqual(
    normalized[1].script,
    normalized[1].caption,
    'script falls back to caption when the model omits it'
  );
  assert.strictEqual(
    normalized[0].script,
    'Two pump blood to the gills while one serves the body.',
    'explicit script stays intact'
  );
  const withScript = normalizePosts(
    {
      posts: [
        {
          topic: 'Narration script check',
          title: 'T',
          hook: 'Opening line',
          caption: 'C',
          script: 'S',
        },
      ],
    },
    { count: 1, maxCaptionChars: 600, avoidKeys: [] }
  );
  assert.strictEqual(withScript[0].hook, 'Opening line', 'hook is preserved');
  assert.strictEqual(withScript[0].script, 'S', 'explicit narration script is preserved');

  // Urdu topics that only share an ayah number must not be treated as repeats.
  const urduAvoid = ['سورۃ فصیلت آیت 23 میں کفار کا رویہ'];
  const urduDistinct = normalizePosts(
    {
      posts: [
        {
          topic: 'سورۃ فصیلت آیت 23 میں مومنوں کا کردار',
          title: 'T',
          caption: 'C',
        },
      ],
    },
    { count: 1, maxCaptionChars: 600, avoidKeys: urduAvoid }
  );
  assert.strictEqual(
    urduDistinct.length,
    1,
    'Urdu topics are compared by their words, not just the ayah number'
  );
  const urduRepeat = normalizePosts(
    {
      posts: [
        {
          topic: 'سورۃ فصیلت آیت 23 میں کفار کا رویہ',
          title: 'T',
          caption: 'C',
        },
      ],
    },
    { count: 1, maxCaptionChars: 600, avoidKeys: urduAvoid }
  );
  assert.strictEqual(urduRepeat.length, 0, 'identical Urdu topics are still repeats');

  // Placeholder / mojibake output must never reach Facebook.
  const placeholderPosts = normalizePosts(
    {
      posts: [
        {
          topic: 'سورۃ فصلت: آیت 20',
          title: 'آیت ۲۰',
          caption: '??? ?? ?? ??? ?? ???? ***** ?????',
        },
        {
          topic: 'سورۃ فصلت: آیت 21',
          title: 'آیت ۲۱',
          caption: 'یہ متن ٹھیک ہے۔ تفسیر جاری ہے۔',
        },
      ],
    },
    { count: 2, maxCaptionChars: 2000, avoidKeys: [] }
  );
  assert.strictEqual(placeholderPosts.length, 1, 'garbage captions are dropped');
  assert.strictEqual(placeholderPosts[0].topic, 'سورۃ فصلت: آیت 21', 'clean post survives');

  assert.strictEqual(
    buildHookScript('Opening line', 'Opening line. Details follow.'),
    'Opening line. Details follow.',
    'hook is not repeated when the script already starts with it'
  );
  assert.strictEqual(
    buildHookScript('Opening line', 'Details follow.'),
    'Opening line. Details follow.',
    'hook becomes the first spoken line'
  );
  console.log('ok  - groq: fenced JSON parsed, invalid text rejected, repeats dropped');

  const requests = [];
  let calls = 0;
  const generator = createTopicGenerator({
    apiKey: 'gsk-test',
    baseUrl: 'https://groq.example/v1',
    model: 'openai/gpt-oss-120b',
    maxAttempts: 3,
    retryDelayMs: 0,
    http: {
      post: async (url, body) => {
        requests.push({ url, body });
        calls += 1;
        // First response has a duplicate so the generator has to retry.
        const posts =
          calls === 1
            ? [
                FAKE_POSTS[0],
                { ...FAKE_POSTS[0], topic: 'Octopuses have three hearts!!' },
                ...FAKE_POSTS.slice(1, 4),
              ]
            : [
                ...FAKE_POSTS,
                {
                  topic: 'The Eiffel Tower grows in summer heat',
                  title: 'A Tower That Grows',
                  caption: 'Metal expands in the sun. #Reels #Facts #Science',
                },
              ];
        return { data: { choices: [{ message: { content: JSON.stringify({ posts }) } }] } };
      },
    },
  });
  const generated = await generator.generate({
    count: 5,
    prompt: config.topicPrompt,
    avoid: ['honey never spoils in sealed jars'],
  });
  assert.strictEqual(generated.length, 5);
  assert.strictEqual(calls, 2, 'a short batch triggers one retry');
  assert.strictEqual(requests[0].url, 'https://groq.example/v1/chat/completions');
  assert.strictEqual(requests[0].body.model, 'openai/gpt-oss-120b');
  assert.ok(requests[1].body.messages[0].content.includes('honey never spoils'));
  assert.ok(requests[0].body.messages[0].content.includes('Give me 5 topics'));
  console.log('ok  - groq: chat request, prompt substitution, retry until count met');

  // ---------- slot spread ----------
  const fixedNow = new Date(2026, 10, 28, 4, 30, 0);
  const slots = createAutopilotScheduler({
    configPath,
    statePath,
    config,
    clock: () => fixedNow,
    random: () => 0.5,
    generator,
    enqueue: async () => ({ id: 'x' }),
    pages: { resolve: () => ({ id: config.pageId, name: 'Mind Melt Facts', token: 'EAA-test' }) },
  }).buildSlots({
    date: fixedNow,
    count: 5,
    startLocal: '09:00',
    endLocal: '21:00',
    minGapMinutes: 90,
    random: () => 0.5,
    now: fixedNow,
  });
  assert.strictEqual(slots.length, 5);
  for (let index = 1; index < slots.length; index += 1) {
    assert.ok(slots[index].unixSeconds > slots[index - 1].unixSeconds, 'slots increase');
    assert.ok(
      slots[index].unixSeconds - slots[index - 1].unixSeconds >= 90 * 60,
      'at least 90 minutes apart'
    );
  }
  assert.ok(slots[0].localTime >= '09:00' && slots[4].localTime <= '21:00');
  assert.strictEqual(timeToMinutes('21:00') - timeToMinutes('09:00'), 720);
  console.log('ok  - slots: five increasing times inside 09:00-21:00 with 90m gaps');

  // A late start must still respect render lead time and never spill past end.
  const lateNow = new Date(2026, 10, 28, 10, 14, 0);
  const lateSlots = buildSlots({
    date: lateNow,
    count: 5,
    startLocal: '09:00',
    endLocal: '21:00',
    minGapMinutes: 90,
    random: () => 0,
    now: lateNow,
  });
  assert.strictEqual(lateSlots[0].localTime, '11:00', 'first slot keeps a 45-minute lead');
  assert.ok(lateSlots[4].localTime <= '21:00', 'late-start slots stay inside the window');

  // If the configured gap no longer fits, compress it but stay inside the day.
  const compressedNow = new Date(2026, 10, 28, 19, 0, 0);
  const compressedSlots = buildSlots({
    date: compressedNow,
    count: 5,
    startLocal: '09:00',
    endLocal: '21:00',
    minGapMinutes: 90,
    random: () => 0,
    now: compressedNow,
  });
  assert.ok(compressedSlots[0].localTime >= '19:45', 'compressed batch still waits for the lead');
  assert.ok(compressedSlots[4].localTime <= '21:00', 'compressed batch ends inside the window');
  for (let index = 1; index < compressedSlots.length; index += 1) {
    assert.ok(
      compressedSlots[index].unixSeconds > compressedSlots[index - 1].unixSeconds,
      'compressed slots still increase'
    );
  }

  // Too late to fit the batch: fail loudly rather than schedule in the past.
  assert.throws(
    () =>
      buildSlots({
        date: new Date(2026, 10, 28, 20, 30, 0),
        count: 5,
        startLocal: '09:00',
        endLocal: '21:00',
        minGapMinutes: 90,
        random: () => 0,
        now: new Date(2026, 10, 28, 20, 30, 0),
      }),
    /not enough time left/,
    'a too-late batch is rejected'
  );
  console.log('ok  - slots: late starts keep 45m lead and clamp/compress inside the window');

  // ---------- daily batch ----------
  const enqueued = [];
  let jobCounter = 10;
  const scheduler = createAutopilotScheduler({
    configPath,
    statePath,
    config,
    clock: () => fixedNow,
    random: () => 0.5,
    generator: {
      generate: async ({ count, avoid }) => {
        assert.strictEqual(count, 5);
        assert.ok(Array.isArray(avoid));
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
        assert.strictEqual(id, config.pageId);
        return { id, name: 'Mind Melt Facts', token: 'EAA-test-token' };
      },
    },
    logger: { log() {} },
  });

  const first = await scheduler.runOnce();
  assert.strictEqual(first.ran, true);
  assert.strictEqual(enqueued.length, 5);
  assert.strictEqual(first.entries.length, 5);
  for (const payload of enqueued) {
    assert.strictEqual(payload.pageId, config.pageId);
    assert.strictEqual(payload.pageName, 'Mind Melt Facts');
    assert.strictEqual(payload.pageAccessToken, 'EAA-test-token');
    assert.strictEqual(payload.postType, 'reel');
    assert.ok(payload.topic && payload.title && payload.description);
    assert.ok(payload.hook, 'hook is sent to the renderer');
    assert.ok(
      payload.videoScript.startsWith(payload.hook),
      'hook is the first spoken subtitle'
    );
    assert.strictEqual(payload.fontName, 'BeVietnamPro-Bold.ttf');
    assert.strictEqual(payload.fontSize, 72);
    assert.strictEqual(payload.subtitlePosition, 'two_thirds_bottom');
    assert.strictEqual(payload.roundedSubtitleBackground, true);
    assert.ok(payload.scheduledPublishTime > fixedNow.getTime() / 1000 + 600);
  }
  assert.deepStrictEqual(
    enqueued.map((payload) => payload.scheduledPublishTime),
    first.entries.map((entry) => entry.scheduledPublishTime)
  );

  const state = loadState(statePath);
  assert.strictEqual(state.lastDate, '2026-11-28');
  assert.strictEqual(state.entries.length, 5);
  assert.strictEqual(state.topics.length, 5);
  assert.strictEqual(scheduler.status().doneToday, true);
  assert.strictEqual(scheduler.status().entries.length, 5);

  const second = await scheduler.runOnce();
  assert.strictEqual(second.skipped, 'already-ran');
  assert.strictEqual(enqueued.length, 5, 'a second run must not duplicate jobs');

  const preview = await scheduler.runOnce({ dryRun: true, force: true });
  assert.strictEqual(preview.dryRun, true);
  assert.strictEqual(preview.entries.length, 5);
  assert.ok(preview.entries.every((entry) => entry.hook && entry.script));
  assert.strictEqual(enqueued.length, 5, 'dry run must not enqueue');
  assert.strictEqual(loadState(statePath).entries.length, 5);

  const forced = await scheduler.runOnce({ force: true });
  assert.strictEqual(forced.ran, true);
  assert.strictEqual(enqueued.length, 10);
  console.log('ok  - scheduler: five scheduled jobs, one batch/day, dry-run and force');

  assert.strictEqual(scheduler.setEnabled(false), false);
  assert.strictEqual(JSON.parse(fs.readFileSync(configPath, 'utf8')).enabled, false);
  const disabled = await scheduler.runOnce({ force: true });
  assert.strictEqual(disabled.skipped, 'disabled');
  scheduler.setEnabled(true);
  console.log('ok  - scheduler: enable/disable is persisted in config/autopilot.json');

  fs.rmSync(tempRoot, { recursive: true, force: true });
  console.log('\nAll autopilot smoke tests passed.');
}

run().catch((error) => {
  console.error(error);
  process.exit(1);
});
