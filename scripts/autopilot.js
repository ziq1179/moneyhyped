'use strict';

/**
 * Autopilot daemon: five Groq-written Reels per day, rendered locally and
 * scheduled on Mind Melt Facts between 09:00 and 21:00.
 *
 *   node scripts/autopilot.js                long-running daemon (checks each minute)
 *   node scripts/autopilot.js --once         run the current day's batch immediately
 *   node scripts/autopilot.js --once --force ignore the one-batch-per-day guard
 *   node scripts/autopilot.js --dry-run      preview topics + slots, post nothing
 *
 * Settings live in config/autopilot.json. Tokens come from .env.
 */

const path = require('path');
const { loadEnv } = require('../lib/loadEnv');

const ROOT_DIR = path.resolve(__dirname, '..');
loadEnv(path.join(ROOT_DIR, '.env'));

const { createTopicGenerator } = require('../lib/groqTopics');
const {
  createAutopilotScheduler,
  readConfig,
  timeToMinutes,
} = require('../lib/autopilotScheduler');
const { resolvePage } = require('../lib/pageRegistry');
const { enqueueUploadJob } = require('../workers/uploadWorker');

const args = new Set(process.argv.slice(2));
const once = args.has('--once');
const force = args.has('--force');
const dryRun = args.has('--dry-run');

const config = readConfig();
const generator = createTopicGenerator({
  rootDir: ROOT_DIR,
  maxCaptionChars: config.maxCaptionChars,
});
const scheduler = createAutopilotScheduler({
  config,
  generator,
  pages: { resolve: (pageId) => resolvePage(ROOT_DIR, pageId) },
  enqueue: (payload) => enqueueUploadJob(payload, {}, 'autopilot'),
});

function afterGenerateTime(now = new Date()) {
  if (!config.generateAtLocal) return true;
  return now.getHours() * 60 + now.getMinutes() >= timeToMinutes(config.generateAtLocal);
}

function printResult(result) {
  if (result.skipped === 'disabled') {
    console.log('[autopilot] disabled in config/autopilot.json — nothing to do.');
    return;
  }
  if (result.skipped === 'already-ran') {
    console.log(`[autopilot] ${result.today} already planned; skipping.`);
    return;
  }
  if (!result.entries || result.entries.length === 0) {
    console.log('[autopilot] no entries produced.');
    return;
  }
  console.log('');
  console.log(
    `  ${result.dryRun ? 'Preview' : 'Planned'}: ${result.entries.length} ` +
      `${config.postType || 'reel'} posts for ${result.page.name} on ${result.today}`
  );
  for (const entry of result.entries) {
    console.log(`  ${entry.localTime}  ${entry.jobId ? `[${entry.jobId}] ` : ''}${entry.topic}`);
    console.log(`             ${entry.title}`);
  }
  console.log('');
}

async function attempt() {
  try {
    const result = await scheduler.runOnce({ force, dryRun });
    printResult(result);
  } catch (error) {
    console.error(`[autopilot] batch failed: ${error.message}`);
  }
}

async function main() {
  if (once) {
    await attempt();
    process.exit(0);
  }

  if (dryRun && force) {
    console.log('[autopilot] --force ignored in daemon mode (it only applies to --once).');
  }

  const checkMs = Math.max(10000, Number(process.env.AUTOPILOT_CHECK_MS) || 60000);
  console.log('');
  console.log('  Local Video Bot — autopilot daemon');
  console.log(`  page: ${config.pageId}   posts/day: ${config.postsPerDay}`);
  console.log(
    `  plans at ${config.generateAtLocal} local, publishes ${config.windowStartLocal}-${config.windowEndLocal}`
  );
  console.log(`  Groq model: ${generator.model}`);
  console.log('');

  let lastLog = '';
  const check = async () => {
    const status = await scheduler.status();
    const summary = `${status.today} done=${status.doneToday} enabled=${status.enabled}`;
    if (summary !== lastLog) {
      console.log(`[autopilot] ${summary}`);
      lastLog = summary;
    }
    if (!status.enabled || status.doneToday || !afterGenerateTime()) return;
    await attempt();
  };

  await check();
  const timer = setInterval(() => {
    check().catch((error) => console.error(`[autopilot] check failed: ${error.message}`));
  }, checkMs);

  const shutdown = (signal) => {
    console.log(`[autopilot] ${signal} — stopping (queued jobs keep running in the worker)`);
    clearInterval(timer);
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((error) => {
  console.error(`[autopilot] fatal: ${error.stack || error.message}`);
  process.exit(1);
});
