'use strict';

/**
 * Vercel Daemon: three grounded Urdu text posts per day for Quran Tafheem.
 * Config/state/tokens live in Postgres via cloud adapters.
 */

const path = require('path');
const { loadEnv } = require('../lib/loadEnv');

const ROOT_DIR = path.resolve(__dirname, '..');
loadEnv(path.join(ROOT_DIR, '.env'));

const { createCloudStore, createCloudConfigStore } = require('../lib/cloudStore');
const { createCloudPageRegistry } = require('../lib/cloudAdapters');
const { createTopicGenerator } = require('../lib/groqTopics');
const {
  readConfig,
  timeToMinutes,
} = require('../lib/autopilotScheduler');
const { createQuranAutopilot } = require('../lib/quranAutopilot');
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
    'config:quranAutopilot',
    readConfig(path.join(ROOT_DIR, 'config', 'quranAutopilot.json'))
  );
  const config = await configStore.load();
  const generator = createTopicGenerator({
    rootDir: ROOT_DIR,
    apiKey: process.env.GROQ_API_KEY,
    baseUrl: process.env.GROQ_BASE_URL,
    model: process.env.GROQ_MODEL_NAME,
    maxCaptionChars: config.maxCaptionChars || 2000,
  });
  const pages = createCloudPageRegistry({ rootDir: ROOT_DIR, store });
  const autopilot = createQuranAutopilot({
    rootDir: ROOT_DIR,
    configStore,
    stateStore: {
      load: () => store.getState('quran-autopilot-state', {
        lastDate: null,
        generatedAt: null,
        nextAyah: null,
        entries: [],
      }),
      save: (state) => store.setState('quran-autopilot-state', state),
    },
    generator,
    pages,
    enqueue: (payload) => enqueueUploadJob(payload, {}, 'quran-text'),
  });

  async function attempt() {
    try {
      const result = await autopilot.runOnce({ force, dryRun });
      console.log(`[cloudQuranAutopilot] ${JSON.stringify(result)}`);
    } catch (error) {
      console.error(`[cloudQuranAutopilot] batch failed: ${error.message}`);
    }
  }

  if (once) {
    await attempt();
    await store.close();
    process.exit(0);
  }

  const checkMs = Math.max(10000, Number(process.env.QURAN_AUTOPILOT_CHECK_MS) || 60000);
  console.log(`[cloudQuranAutopilot] ready; ayah ${config.startAyah}-${config.endAyah}`);

  let lastLog = '';
  const check = async () => {
    await configStore.refresh();
    const status = await autopilot.status();
    const summary = `${status.today} done=${status.doneToday} next=${status.nextAyah} enabled=${status.enabled}`;
    if (summary !== lastLog) {
      console.log(`[cloudQuranAutopilot] ${summary}`);
      lastLog = summary;
    }
    if (!status.enabled || status.doneToday || !afterGenerateTime(configStore.get())) return;
    await attempt();
  };

  await check();
  const timer = setInterval(() => {
    check().catch((error) =>
      console.error(`[cloudQuranAutopilot] check failed: ${error.message}`)
    );
  }, checkMs);

  const shutdown = async (signal) => {
    console.log(`[cloudQuranAutopilot] ${signal} — stopping`);
    clearInterval(timer);
    await store.close().catch(() => {});
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((error) => {
  console.error(`[cloudQuranAutopilot] fatal: ${error.stack || error.message}`);
  process.exit(1);
});
