'use strict';

/**
 * Vercel Service entrypoint: the composer UI + JSON API backed by cloud
 * storage. Same routes as scripts/publishUi.js, but pages, history and videos
 * come from Postgres/Blob instead of local files.
 *
 * Required env: DATABASE_URL, BLOB_READ_WRITE_TOKEN, page tokens in the
 * page_tokens table. REDIS_URL is optional: with no cloud queue, the Publish
 * button writes a manual_trigger row that the local renderer picks up and
 * enqueues into its own Redis. Run node scripts/cloudSetup.js once after
 * deploying.
 */

const path = require('path');
const { loadEnv } = require('../lib/loadEnv');

const ROOT_DIR = path.resolve(__dirname, '..');
loadEnv(path.join(ROOT_DIR, '.env'));

const axios = require('axios');
const { Queue } = require('bullmq');

const { createPublishUiServer } = require('../lib/publishUiServer');
const { createCloudStore, createCloudConfigStore } = require('../lib/cloudStore');
const {
  createCloudPageRegistry,
  createCloudPublishHistory,
  createCloudVideoLibrary,
} = require('../lib/cloudAdapters');
const {
  createAutopilotScheduler,
  readConfig: readJsonConfig,
} = require('../lib/autopilotScheduler');
const { createQuranAutopilot } = require('../lib/quranAutopilot');
const { createReelGenerator } = require('../lib/reelGenerator');
const {
  enqueueUploadJob,
  getConnectionOptions,
  QUEUE_NAME,
} = require('../workers/uploadWorker');

const HOST = process.env.PUBLISH_UI_HOST || '0.0.0.0';
// Vercel Services inject PORT=80; locally fall back to the usual UI port 3002.
const PORT = Math.max(1, Number(process.env.PORT || process.env.PUBLISH_UI_PORT) || 3002);
const GRAPH_BASE = String(process.env.FB_GRAPH_URL || 'https://graph.facebook.com').replace(/\/+$/, '');
const GRAPH_VERSION = `v${String(process.env.FB_GRAPH_VERSION || 'v23.0').replace(/^v/i, '')}`;

async function verifyPageToken(pageId, token) {
  try {
    const response = await axios.get(`${GRAPH_BASE}/${GRAPH_VERSION}/${pageId}`, {
      params: { fields: 'id,name', access_token: token },
      timeout: 20000,
      validateStatus: null,
    });
    const body = response.data || {};
    if (response.status >= 400 || body.error) {
      const fb = body.error || {};
      const error = new Error(
        `Facebook rejected the token${fb.code ? ` (code ${fb.code})` : ''}: ${fb.message || 'unknown error'}`
      );
      error.statusCode = 400;
      error.fbErrorCode = fb.code;
      throw error;
    }
    if (String(body.id) !== String(pageId)) {
      const error = new Error(
        `that token belongs to page ${body.id}${body.name ? ` (${body.name})` : ''}, not ${pageId}`
      );
      error.statusCode = 400;
      throw error;
    }
    return body.name || pageId;
  } catch (error) {
    if (error.statusCode) throw error;
    const wrapped = new Error(`could not verify the token with Facebook: ${error.message}`);
    wrapped.statusCode = 502;
    throw wrapped;
  }
}

function cloudStateStore(store, key, defaults) {
  return {
    load: () => store.getState(key, defaults),
    save: (state) => store.setState(key, state),
  };
}

async function main() {
  const store = createCloudStore();
  await store.init();

  const pages = createCloudPageRegistry({ rootDir: ROOT_DIR, store });
  const videos = createCloudVideoLibrary(store);
  const history = createCloudPublishHistory(store);
  // The free cloud path keeps rendering on the local machine, so Vercel does not
  // need its own Redis. The queue is only used for live status/enqueue; without
  // REDIS_URL those routes degrade gracefully instead of crashing the service.
  const queue = process.env.REDIS_URL
    ? new Queue(QUEUE_NAME, { connection: getConnectionOptions() })
    : null;
  // With no cloud Redis, the Publish button writes a trigger into Postgres.
  // The local renderer polls these and enqueues them into its own BullMQ.
  const manualTriggers = {
    list: (options) => store.listManualTriggers(options),
  };
  const enqueueManualTrigger = async (payload) => {
    // Never duplicate the live Facebook token into the trigger row. The local
    // worker resolves it from page_tokens using pageId before rendering.
    const { pageAccessToken, ...triggerPayload } = payload || {};
    void pageAccessToken;
    const trigger = await store.createManualTrigger(triggerPayload);
    console.log(`[cloudPublishUi] manual trigger ${trigger.id} queued for local worker`);
    return { id: trigger.id };
  };

  const autopilotConfig = createCloudConfigStore(
    store,
    'config:autopilot',
    readJsonConfig(path.join(ROOT_DIR, 'config', 'autopilot.json'))
  );
  await autopilotConfig.load();
  const quranConfig = createCloudConfigStore(
    store,
    'config:quranAutopilot',
    readJsonConfig(path.join(ROOT_DIR, 'config', 'quranAutopilot.json'))
  );
  await quranConfig.load();

  const unavailableGenerator = {
    generate: async () => {
      throw new Error('start the autopilot daemons to generate batches');
    },
  };
  const unavailableEnqueue = async () => {
    throw new Error('start the autopilot daemons to enqueue batches');
  };

  const { server } = createPublishUiServer({
    publicDir: path.join(ROOT_DIR, 'public'),
    pages,
    videos,
    history,
    enqueue: queue
      ? (payload) => enqueueUploadJob(payload, {}, 'publish-existing')
      : enqueueManualTrigger,
    buildGeneratePayload: createReelGenerator({ rootDir: ROOT_DIR }).buildPayload,
    jobStatus: async (jobId) => {
      if (!queue) {
        const trigger = await store.getManualTrigger(jobId);
        if (!trigger) return null;
        const stateMap = {
          pending: 'waiting',
          claiming: 'waiting',
          queued: 'waiting',
          active: 'active',
          completed: 'completed',
          failed: 'failed',
        };
        const data = trigger.payload || {};
        return {
          id: trigger.id,
          name: 'manual-trigger',
          state: stateMap[trigger.status] || trigger.status,
          attemptsMade: 0,
          attemptsTotal: null,
          failedReason: trigger.error || null,
          result: trigger.result || null,
          platform: data.platform || 'facebook',
          pageId: data.pageId || null,
          pageName: data.pageName || null,
          postType: data.postType || null,
          mode: data.grounded ? 'quran' : data.topic ? 'topic' : null,
          topic: data.topic || null,
          title: data.title || null,
          scheduledPublishTime: data.scheduledPublishTime || null,
        };
      }
      const job = await queue.getJob(jobId);
      if (!job) return null;
      const data = job.data || {};
      return {
        id: String(job.id),
        name: job.name,
        state: await job.getState(),
        attemptsMade: job.attemptsMade,
        attemptsTotal: job.opts?.attempts ?? null,
        failedReason: job.failedReason || null,
        result: job.returnvalue || null,
        platform: data.platform || 'facebook',
        pageId: data.pageId || null,
        pageName: data.pageName || null,
        postType: data.postType || null,
        mode: data.grounded ? 'quran' : data.topic ? 'topic' : null,
        topic: data.topic || null,
        title: data.title || null,
        scheduledPublishTime: data.scheduledPublishTime || null,
      };
    },
    queueCounts: async () => {
      if (!queue) {
        const all = await store.listManualTriggers({ limit: 200 });
        const count = (status) => all.filter((trigger) => trigger.status === status).length;
        return {
          queue: QUEUE_NAME,
          unavailable: true,
          manual: true,
          waiting: count('pending') + count('claiming') + count('queued'),
          active: count('active'),
          completed: count('completed'),
          failed: count('failed'),
          delayed: 0,
        };
      }
      const counts = await queue.getJobCounts('waiting', 'active', 'completed', 'failed', 'delayed');
      return { queue: QUEUE_NAME, ...counts };
    },
    triggers: manualTriggers,
    verifyPageToken,
    autopilot: createAutopilotScheduler({
      configStore: autopilotConfig,
      stateStore: cloudStateStore(store, 'autopilot-state', {
        lastDate: null,
        generatedAt: null,
        entries: [],
        topics: [],
      }),
      generator: unavailableGenerator,
      enqueue: unavailableEnqueue,
      pages,
      logger: { log() {} },
    }),
    quranAutopilot: createQuranAutopilot({
      rootDir: ROOT_DIR,
      configStore: quranConfig,
      stateStore: cloudStateStore(store, 'quran-autopilot-state', {
        lastDate: null,
        generatedAt: null,
        nextAyah: null,
        entries: [],
      }),
      generator: unavailableGenerator,
      enqueue: unavailableEnqueue,
      pages,
      logger: { log() {} },
    }),
  });

  await new Promise((resolve) => server.listen(PORT, HOST, resolve));
  console.log(`[cloudPublishUi] listening on http://${HOST}:${PORT}`);

  async function shutdown(signal) {
    console.log(`[cloudPublishUi] ${signal} — shutting down`);
    server.close();
    if (queue) await queue.close().catch(() => {});
    await store.close().catch(() => {});
    process.exit(0);
  }
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((error) => {
  console.error(`[cloudPublishUi] fatal: ${error.stack || error.message}`);
  process.exit(1);
});
