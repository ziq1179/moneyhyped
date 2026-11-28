'use strict';

/**
 * Vercel Daemon entrypoint: MoneyPrinterTurbo renderer + BullMQ consumer.
 *
 * MPT and the worker must run in the same container because MPT writes the
 * final MP4 to a local path. This script starts MPT, waits for its API, then
 * consumes the queue. Finished videos are uploaded to Vercel Blob and indexed
 * in Postgres so the web service (a separate container) can list them.
 */

const path = require('path');
const { spawn } = require('child_process');
const { loadEnv } = require('../lib/loadEnv');

const ROOT_DIR = path.resolve(__dirname, '..');
loadEnv(path.join(ROOT_DIR, '.env'));

const { createCloudStore } = require('../lib/cloudStore');
const { createCloudPublishHistory } = require('../lib/cloudAdapters');
const { createArtifactStore } = require('../lib/artifactStore');
const { writeMptConfig } = require('./writeMptConfig');
const { createUploadWorker, QUEUE_NAME } = require('../workers/uploadWorker');

const MPT_DIR = path.join(ROOT_DIR, 'vendor', 'MoneyPrinterTurbo');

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
  const history = createCloudPublishHistory(store);
  const artifacts = createArtifactStore({ store });
  const worker = createUploadWorker({ history, artifacts });

  console.log(`[cloudWorker] ${QUEUE_NAME} worker ready (pid ${process.pid})`);

  let shuttingDown = false;
  async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[cloudWorker] ${signal} received, draining active render...`);
    await worker.close();
    await store.close().catch(() => {});
    if (mptProcess && !mptProcess.killed) mptProcess.kill('SIGTERM');
    process.exit(0);
  }
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  worker.on('error', (error) => {
    console.error(`[cloudWorker] worker error: ${error.message}`);
  });
}

main().catch((error) => {
  console.error(`[cloudWorker] fatal: ${error.stack || error.message}`);
  process.exit(1);
});
