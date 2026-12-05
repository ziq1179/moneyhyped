'use strict';

/**
 * Quran Tafheem text autopilot daemon.
 *
 *   node scripts/quranAutopilot.js                 daemon (checks each minute)
 *   node scripts/quranAutopilot.js --once          run today's 3 posts now
 *   node scripts/quranAutopilot.js --once --force  ignore the one-batch/day guard
 *   node scripts/quranAutopilot.js --dry-run       preview Urdu posts, post nothing
 *
 * Settings: config/quranAutopilot.json
 * Grounding: config/quran-fussilat-19-35.json (Urdu tafseer summaries)
 * Token:     .env (FB_PAGE_TOKEN_1360698820465218)
 */

const path = require('path');
const { loadEnv } = require('../lib/loadEnv');

const ROOT_DIR = path.resolve(__dirname, '..');
loadEnv(path.join(ROOT_DIR, '.env'));

const { createTopicGenerator } = require('../lib/groqTopics');
const { readConfig, timeToMinutes } = require('../lib/autopilotScheduler');
const { createQuranAutopilot } = require('../lib/quranAutopilot');
const { resolvePage } = require('../lib/pageRegistry');
const { enqueueUploadJob } = require('../workers/uploadWorker');

const args = new Set(process.argv.slice(2));
const once = args.has('--once');
const force = args.has('--force');
const dryRun = args.has('--dry-run');

const configPath = path.join(ROOT_DIR, 'config', 'quranAutopilot.json');
const config = readConfig(configPath);
const generator = createTopicGenerator({
  rootDir: ROOT_DIR,
  maxCaptionChars: config.maxCaptionChars || 2000,
});
const autopilot = createQuranAutopilot({
  rootDir: ROOT_DIR,
  config,
  generator,
  pages: { resolve: (pageId) => resolvePage(ROOT_DIR, pageId) },
  enqueue: (payload) => enqueueUploadJob(payload, {}, 'quran-text'),
});

function afterGenerateTime(now = new Date()) {
  if (!config.generateAtLocal) return true;
  return now.getHours() * 60 + now.getMinutes() >= timeToMinutes(config.generateAtLocal);
}

function printResult(result) {
  if (result.skipped === 'disabled') {
    console.log('[quranAutopilot] disabled in config/quranAutopilot.json — nothing to do.');
    return;
  }
  if (result.skipped === 'already-ran') {
    console.log(`[quranAutopilot] ${result.today} already planned; skipping.`);
    return;
  }
  if (!result.entries || result.entries.length === 0) {
    console.log('[quranAutopilot] no entries produced.');
    return;
  }
  console.log('');
  const reelCount = result.entries.filter((entry) => entry.postType === 'reel').length;
  const textCount = result.entries.filter((entry) => entry.postType !== 'reel').length;
  const kindLabel = [reelCount ? `${reelCount} Reel${reelCount === 1 ? '' : 's'}` : null, textCount ? `${textCount} text` : null]
    .filter(Boolean)
    .join(' + ');
  console.log(
    `  ${result.dryRun ? 'Preview' : 'Planned'}: ${kindLabel} posts ` +
      `for ${result.page.name} on ${result.today}`
  );
  for (const entry of result.entries) {
    const tag = entry.postType === 'reel' ? '🎬' : '📝';
    console.log(`  ${entry.localTime} ${tag} آیت ${entry.ayah}  ${entry.title}`);
    console.log(`             ${entry.text}`);
  }
  console.log('');
}

async function attempt() {
  try {
    const result = await autopilot.runOnce({ force, dryRun });
    printResult(result);
  } catch (error) {
    console.error(`[quranAutopilot] batch failed: ${error.message}`);
  }
}

async function main() {
  if (once) {
    await attempt();
    process.exit(0);
  }

  const checkMs = Math.max(10000, Number(process.env.QURAN_AUTOPILOT_CHECK_MS) || 60000);
  console.log('');
  console.log('  Local Video Bot — Quran Tafheem autopilot');
  console.log(
    `  Fussilat 41:${config.startAyah}-${config.endAyah}, ${config.postsPerDay} Reels + ` +
      `${config.textPostsPerDay || 0} text posts/day`
  );
  console.log(
    `  plans at ${config.generateAtLocal} local, publishes ${config.windowStartLocal}-${config.windowEndLocal}`
  );
  console.log('');

  let lastLog = '';
  const check = async () => {
    const status = await autopilot.status();
    const summary = `${status.today} done=${status.doneToday} next=ayah:${status.nextAyah}`;
    if (summary !== lastLog) {
      console.log(`[quranAutopilot] ${summary}`);
      lastLog = summary;
    }
    if (!status.enabled || status.doneToday || !afterGenerateTime()) return;
    await attempt();
  };

  await check();
  const timer = setInterval(() => {
    check().catch((error) => console.error(`[quranAutopilot] check failed: ${error.message}`));
  }, checkMs);

  const shutdown = (signal) => {
    console.log(`[quranAutopilot] ${signal} — stopping`);
    clearInterval(timer);
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((error) => {
  console.error(`[quranAutopilot] fatal: ${error.stack || error.message}`);
  process.exit(1);
});
