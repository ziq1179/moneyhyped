'use strict';

/**
 * Vercel Daemon: five Groq-written Reels per day, rendered early and scheduled
 * on Mind Melt Facts. Config/state/tokens live in Postgres via cloud adapters.
 */

const path = require('path');
const { loadEnv } = require('../lib/loadEnv');

const ROOT_DIR = path.resolve(__dirname, '..');
loadEnv(path.join(ROOT_DIR, '.env'));

const { createCloudStore, createCloudConfigStore } = require('../lib/cloudStore');
const { createCloudPageRegistry } = require('../lib/cloudAdapters');
const { createTopicGenerator } = require('../lib/groqTopics');
const {
  createAutopilotScheduler,
  readConfig,
  timeToMinutes,
} = require('../lib/autopilotScheduler');
const { enqueueUploadJob } = require('../workers/uploadWorker');

const args = new Set(process.argv.slice(2));
const once = args.has('--once');
const force = args.has('--force');
const dryRun = args.has('--dry-run');

function afterGenerateTime(config, now = new Date()) {
  if (!config.generateAtLocal) return true;
  return now.getHours() * 60 + now.getMinutes() >= timeToMinutes(config.generateAtLocal);
}

async function main() {
  const store = createCloudStore();
  await store.init();

  const configStore = createCloudConfigStore(
    store,
    'config:autopilot',
    readConfig(path.join(ROOT_DIR, 'config', 'autopilot.json'))
  );
  const config = await configStore.load();
  const generator = createTopicGenerator({
    rootDir: ROOT_DIR,
    apiKey: process.env.GROQ_API_KEY,
    baseUrl: process.env.GROQ_BASE_URL,
    model: process.env.GROQ_MODEL_NAME,
    maxCaptionChars: config.maxCaptionChars,
  });
  const pages = createCloudPageRegistry({ rootDir: ROOT_DIR, store });
  const scheduler = createAutopilotScheduler({
    configStore,
    stateStore: {
      load: () => store.getState('autopilot-state', {
        lastDate: null,
        generatedAt: null,
        entries: [],
        topics: [],
      }),
      save: (state) => store.setState('autopilot-state', state),
    },
    generator,
    pages,
    enqueue: (payload) => enqueueUploadJob(payload, {}, 'autopilot'),
  });

  async function attempt() {
    try {
      const result = await scheduler.runOnce({ force, dryRun });
      console.log(`[cloudAutopilot] ${JSON.stringify(result)}`);
    } catch (error) {
      console.error(`[cloudAutopilot] batch failed: ${error.message}`);
    }
  }

  if (once) {
    await attempt();
    await store.close();
    process.exit(0);
  }

  const checkMs = Math.max(10000, Number(process.env.AUTOPILOT_CHECK_MS) || 60000);
  console.log(`[cloudAutopilot] ready; model ${generator.model}; interval ${checkMs}ms`);

  let lastLog = '';
  const check = async () => {
    await configStore.refresh();
    const status = await scheduler.status();
    const summary = `${status.today} done=${status.doneToday} enabled=${status.enabled}`;
    if (summary !== lastLog) {
      console.log(`[cloudAutopilot] ${summary}`);
      lastLog = summary;
    }
    if (!status.enabled || status.doneToday || !afterGenerateTime(configStore.get())) return;
    await attempt();
  };

  await check();
  const timer = setInterval(() => {
    check().catch((error) => console.error(`[cloudAutopilot] check failed: ${error.message}`));
  }, checkMs);

  const shutdown = async (signal) => {
    console.log(`[cloudAutopilot] ${signal} — stopping`);
    clearInterval(timer);
    await store.close().catch(() => {});
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((error) => {
  console.error(`[cloudAutopilot] fatal: ${error.stack || error.message}`);
  process.exit(1);
});
