'use strict';

/**
 * Local renderer bridge: MoneyPrinterTurbo + BullMQ consumer + cloud trigger poll.
 *
 * On the free path this runs on the Windows machine, not in Vercel. It reuses
 * the already-running MPT API when MPT_START_API=false, consumes local BullMQ
 * jobs, and also polls `manual_triggers` in Postgres so the deployed UI can
 * request an on-demand publish. Finished videos are uploaded to Vercel Blob
 * and indexed in Postgres so the web service can list them.
 */

const path = require('path');
const { spawn } = require('child_process');
const { loadEnv } = require('../lib/loadEnv');

const ROOT_DIR = path.resolve(__dirname, '..');
loadEnv(path.join(ROOT_DIR, '.env'));

const { createCloudStore } = require('../lib/cloudStore');
const {
  createCloudPageRegistry,
  createCloudPublishHistory,
} = require('../lib/cloudAdapters');
const { createArtifactStore } = require('../lib/artifactStore');
const { writeMptConfig } = require('./writeMptConfig');
const {
  createUploadWorker,
  enqueueUploadJob,
  JOB_ATTEMPTS,
  QUEUE_NAME,
} = require('../workers/uploadWorker');

const MPT_DIR = path.join(ROOT_DIR, 'vendor', 'MoneyPrinterTurbo');
const TRIGGER_POLL_MS = Math.max(1000, Number(process.env.TRIGGER_POLL_MS) || 5000);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForMpt(url, timeoutMs = 120000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${url}/openapi.json`, { signal: AbortSignal.timeout(3000) });
      if (response.ok) return;
      lastError = new Error(`HTTP ${response.status}`);
    } catch (error) {
      lastError = error;
    }
    await sleep(1000);
  }
  throw new Error(`MoneyPrinterTurbo did not become ready: ${lastError && lastError.message}`);
}

async function main() {
  process.env.MPT_API_URL = process.env.MPT_API_URL || 'http://127.0.0.1:8080';
  process.env.MPT_TASKS_DIR = process.env.MPT_TASKS_DIR || path.join(MPT_DIR, 'storage', 'tasks');

  writeMptConfig();

  let mptProcess = null;
  if (process.env.MPT_START_API !== 'false') {
    const python = process.env.MPT_PYTHON || 'python';
    mptProcess = spawn(python, ['main.py'], {
      cwd: MPT_DIR,
      env: process.env,
      stdio: 'inherit',
    });
    mptProcess.on('exit', (code, signal) => {
      if (code && code !== 0) {
        console.error(`[cloudWorker] MPT exited unexpectedly (code ${code}, signal ${signal})`);
      }
    });
    await waitForMpt(process.env.MPT_API_URL, Number(process.env.MPT_READY_TIMEOUT_MS) || 120000);
  }

  const store = createCloudStore();
  await store.init();
  const pages = createCloudPageRegistry({ rootDir: ROOT_DIR, store });
  const history = createCloudPublishHistory(store);
  const artifacts = createArtifactStore({ store });
  const worker = createUploadWorker({ history, artifacts, enqueue: enqueueUploadJob });

  let shuttingDown = false;
  let triggerTimer = null;

  function updateTrigger(label, promise) {
    Promise.resolve(promise).catch((error) => {
      console.error(`[cloudWorker] ${label} failed: ${error.message}`);
    });
  }

  worker.on('active', (job) => {
    updateTrigger(
      `marking trigger active for job ${job.id}`,
      store.markManualTriggerActiveByJobId(String(job.id))
    );
  });
  worker.on('completed', (job, result) => {
    updateTrigger(
      `marking trigger completed for job ${job.id}`,
      store.markManualTriggerDoneByJobId(String(job.id), result || {})
    );
  });
  worker.on('failed', (job, error) => {
    const attemptsTotal = (job && job.opts && job.opts.attempts) || JOB_ATTEMPTS;
    const permanent = error && error.name === 'UnrecoverableError';
    const willRetry = job && !permanent && job.attemptsMade < attemptsTotal;
    if (willRetry) return;
    updateTrigger(
      `marking trigger failed for job ${job && job.id}`,
      store.markManualTriggerFailedByJobId(
        String((job && job.id) || ''),
        error && error.message ? error.message : 'unknown error'
      )
    );
  });
  worker.on('error', (error) => {
    console.error(`[cloudWorker] worker error: ${error.message}`);
  });

  async function enqueueTrigger(trigger) {
    const data = trigger.payload || {};
    const platform = data.platform || 'facebook';
    // YouTube triggers carry no page token; YouTube credentials stay on this PC.
    if (platform === 'facebook' && !data.pageId) {
      throw new Error('manual trigger is missing a pageId');
    }

    let payload = { ...data, platform };
    if (platform === 'facebook') {
      const page = await pages.resolve(data.pageId);
      payload = {
        ...payload,
        pageId: page.id,
        pageName: page.name,
        pageAccessToken: page.token,
      };
    }
    const job = await enqueueUploadJob(payload, {}, 'publish-existing');
    await store.markManualTriggerQueued(trigger.id, job.id);
    return String(job.id);
  }

  async function pollManualTriggers() {
    const pending = (await store.listManualTriggers({ limit: 20 })).filter(
      (trigger) => trigger.status === 'pending'
    );
    for (const candidate of pending) {
      if (shuttingDown) break;
      // Atomic claim: if another worker took it, claimManualTrigger returns null.
      // eslint-disable-next-line no-await-in-loop
      const claimed = await store.claimManualTrigger(candidate.id);
      if (!claimed) continue;
      try {
        // eslint-disable-next-line no-await-in-loop
        const jobId = await enqueueTrigger(claimed);
        console.log(`[cloudWorker] manual trigger ${claimed.id} -> job ${jobId}`);
      } catch (error) {
        console.error(`[cloudWorker] manual trigger ${claimed.id} failed: ${error.message}`);
        // eslint-disable-next-line no-await-in-loop
        await store.markManualTriggerFailed(claimed.id, error.message).catch((updateError) => {
          console.error(`[cloudWorker] could not fail trigger ${claimed.id}: ${updateError.message}`);
        });
      }
    }
  }

  async function pollTick() {
    if (shuttingDown) return;
    try {
      await pollManualTriggers();
    } catch (error) {
      console.error(`[cloudWorker] trigger poll failed: ${error.message}`);
    }
  }

  await store.requeueStaleManualTriggers();
  await pollTick();
  triggerTimer = setInterval(() => {
    pollTick();
  }, TRIGGER_POLL_MS);
  if (triggerTimer.unref) triggerTimer.unref();

  console.log(`[cloudWorker] ${QUEUE_NAME} worker ready (pid ${process.pid})`);
  console.log(`[cloudWorker] polling manual triggers every ${TRIGGER_POLL_MS}ms`);

  async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[cloudWorker] ${signal} received, draining active render...`);
    if (triggerTimer) clearInterval(triggerTimer);
    await worker.close();
    await store.close().catch(() => {});
    if (mptProcess && !mptProcess.killed) mptProcess.kill('SIGTERM');
    process.exit(0);
  }
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((error) => {
  console.error(`[cloudWorker] fatal: ${error.stack || error.message}`);
  process.exit(1);
});
