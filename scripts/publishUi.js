'use strict';

/**
 * Local Video Bot — publishing UI entrypoint.
 *
 * Serves the single-page app on http://127.0.0.1:3002 and wires it to:
 *   - config/pages.json + .env        (page selector, tokens)
 *   - MoneyPrinterTurbo storage/tasks (rendered video library)
 *   - BullMQ "video-upload" queue     (the same worker the CLI uses)
 *   - data/publish-history.jsonl      (publishing history)
 *
 * Start: node scripts/publishUi.js     (PUBLISH_UI_PORT, default 3002)
 */

const path = require('path');
const axios = require('axios');
const { loadEnv } = require('../lib/loadEnv');

const ROOT_DIR = path.resolve(__dirname, '..');
const ENV_PATH = path.join(ROOT_DIR, '.env');
loadEnv(ENV_PATH);

const { Queue } = require('bullmq');
const { createPublishUiServer } = require('../lib/publishUiServer');
const { listPages, resolvePage, savePageToken } = require('../lib/pageRegistry');
const { createVideoLibrary } = require('../lib/videoLibrary');
const { createPublishHistory } = require('../lib/publishHistory');
const { createAutopilotScheduler } = require('../lib/autopilotScheduler');
const { createQuranAutopilot } = require('../lib/quranAutopilot');
const { createReelGenerator } = require('../lib/reelGenerator');
const {
  enqueueUploadJob,
  getConnectionOptions,
  QUEUE_NAME,
} = require('../workers/uploadWorker');

const PORT = Math.max(1, Number(process.env.PUBLISH_UI_PORT) || 3002);
const HOST = '127.0.0.1';
const GRAPH_BASE = String(process.env.FB_GRAPH_URL || 'https://graph.facebook.com').replace(/\/+$/, '');
const GRAPH_VERSION = `v${String(process.env.FB_GRAPH_VERSION || 'v23.0').replace(/^v/i, '')}`;

const queue = new Queue(QUEUE_NAME, { connection: getConnectionOptions() });
const videos = createVideoLibrary({});
const history = createPublishHistory({});

/** Confirm a pasted token really belongs to the page before saving it. */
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

const { server } = createPublishUiServer({
  publicDir: path.join(ROOT_DIR, 'public'),
  pages: {
    list: () => listPages(ROOT_DIR),
    resolve: (pageId) => resolvePage(ROOT_DIR, pageId),
    saveToken: (pageId, token) => savePageToken(ROOT_DIR, pageId, token, ENV_PATH),
  },
  videos,
  history,
  enqueue: (payload) => enqueueUploadJob(payload, {}, 'publish-existing'),
  buildGeneratePayload: createReelGenerator({ rootDir: ROOT_DIR }).buildPayload,
  jobStatus: async (jobId) => {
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
    const counts = await queue.getJobCounts('waiting', 'active', 'completed', 'failed', 'delayed');
    return { queue: QUEUE_NAME, ...counts };
  },
  verifyPageToken,
  autopilot: createAutopilotScheduler({
    // The daemon owns batch generation; the UI only reads status and pauses.
    generator: {
      generate: async () => {
        throw new Error('start scripts/autopilot.js to generate a batch');
      },
    },
    enqueue: async () => {
      throw new Error('start scripts/autopilot.js to enqueue a batch');
    },
    pages: { resolve: (pageId) => resolvePage(ROOT_DIR, pageId) },
    logger: { log() {} },
  }),
  quranAutopilot: createQuranAutopilot({
    rootDir: ROOT_DIR,
    // The daemon owns batch generation; the UI only reads status and pauses.
    generator: {
      generate: async () => {
        throw new Error('start scripts/quranAutopilot.js to generate a batch');
      },
    },
    enqueue: async () => {
      throw new Error('start scripts/quranAutopilot.js to enqueue a batch');
    },
    pages: { resolve: (pageId) => resolvePage(ROOT_DIR, pageId) },
    logger: { log() {} },
  }),
});

server.listen(PORT, HOST, () => {
  console.log('');
  console.log('  Local Video Bot — publishing UI');
  console.log(`  http://${HOST}:${PORT}`);
  console.log(`  queue: ${QUEUE_NAME}   videos: ${videos.tasksDir}`);
  console.log(`  history: ${history.filePath}`);
  console.log('');
});

async function shutdown(signal) {
  console.log(`[publishUi] ${signal} — shutting down`);
  server.close();
  try {
    await queue.close();
  } catch {
    // already closed
  }
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
