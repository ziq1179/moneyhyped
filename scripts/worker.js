'use strict';

/**
 * Worker process entrypoint for long-lived hosts (VPS, Docker, Railway,
 * Render background worker, PM2, systemd...). NOT for Vercel — serverless
 * functions cannot sustain the minutes-long polling and persistent Redis
 * connection this process needs.
 *
 * Start: node scripts/worker.js
 */

const { createUploadWorker, enqueueUploadJob, QUEUE_NAME } = require('../workers/uploadWorker');

const worker = createUploadWorker({ enqueue: enqueueUploadJob });
console.log(`[worker.js] ${QUEUE_NAME} worker started (pid ${process.pid})`);

worker.on('error', (err) => {
  // Connection hiccups are logged by the library; this catches fatal ones.
  console.error(`[worker.js] worker error:`, err.message);
});

async function shutdown(signal) {
  console.log(`[worker.js] ${signal} received, draining...`);
  try {
    // Wait for the active job to finish (or its next await point) before exit.
    await worker.close();
    console.log('[worker.js] drained, exiting');
    process.exit(0);
  } catch (error) {
    console.error('[worker.js] error during shutdown:', error.message);
    process.exit(1);
  }
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
