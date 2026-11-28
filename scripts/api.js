'use strict';

/**
 * Local API server (replacement for the Vercel functions when running
 * entirely on one machine):
 *
 *   POST /api/enqueue  { topic, pageId, pageAccessToken, postType, title?, description? }
 *   GET  /api/status?jobId=<id>
 *   GET  /healthz
 *
 * pageId / pageAccessToken may be omitted: they fall back to FB_PAGE_ID and
 * FB_PAGE_ACCESS_TOKEN from .env (written by scripts/getPageToken.js), so the
 * 200-char token never has to be pasted into a shell.
 *
 * Auth: set ENQUEUE_API_TOKEN to require `Authorization: Bearer <token>`
 * on enqueue/status; leave unset for an open local dev endpoint.
 *
 * Start: node scripts/api.js   (listens on API_PORT, default 3001)
 */

const path = require('path');
const http = require('http');
const { loadEnv } = require('../lib/loadEnv');

loadEnv(path.resolve(__dirname, '..', '.env'));
const { enqueueUploadJob, validateJobPayload, getConnectionOptions, QUEUE_NAME } = require('../workers/uploadWorker');
const { Queue } = require('bullmq');

const PORT = Math.max(1, Number(process.env.API_PORT) || 3001);
const REQUIRED_TOKEN = process.env.ENQUEUE_API_TOKEN;

function authorize(req) {
  return !REQUIRED_TOKEN || req.headers.authorization === `Bearer ${REQUIRED_TOKEN}`;
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body, null, 2));
}

async function handleEnqueue(req, res) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  let payload;
  try {
    payload = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch {
    return sendJson(res, 400, { error: 'request body is not valid JSON' });
  }

  try {
    if (!payload.pageId && process.env.FB_PAGE_ID) payload.pageId = process.env.FB_PAGE_ID;
    if (!payload.pageAccessToken && process.env.FB_PAGE_ACCESS_TOKEN) {
      payload.pageAccessToken = process.env.FB_PAGE_ACCESS_TOKEN;
    }
    validateJobPayload(payload);
  } catch (error) {
    return sendJson(res, 400, { error: error.message });
  }

  try {
    const job = await enqueueUploadJob(payload);
    console.log(`[api] enqueued job ${job.id} (topic "${payload.topic}")`);
    return sendJson(res, 202, { jobId: job.id, queue: QUEUE_NAME });
  } catch (error) {
    console.error('[api] enqueue failed:', error.message);
    return sendJson(res, 500, { error: 'failed to enqueue job' });
  }
}

async function handleStatus(req, res, url) {
  const jobId = url.searchParams.get('jobId');
  if (!jobId) {
    return sendJson(res, 400, { error: 'jobId query parameter is required' });
  }
  const queue = new Queue(QUEUE_NAME, { connection: getConnectionOptions() });
  try {
    const job = await queue.getJob(jobId);
    if (!job) {
      return sendJson(res, 404, { error: 'job not found' });
    }
    return sendJson(res, 200, {
      id: job.id,
      state: await job.getState(),
      attemptsMade: job.attemptsMade,
      attemptsTotal: job.opts.attempts,
      failedReason: job.failedReason || undefined,
      result: job.returnvalue || undefined,
    });
  } catch (error) {
    console.error('[api] status query failed:', error.message);
    return sendJson(res, 500, { error: 'failed to query job status' });
  } finally {
    await queue.close();
  }
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const route = `${req.method} ${url.pathname}`;

  if (route === 'GET /healthz') {
    return sendJson(res, 200, { ok: true, queue: QUEUE_NAME });
  }
  if (!authorize(req)) {
    return sendJson(res, 401, { error: 'unauthorized' });
  }
  if (route === 'POST /api/enqueue') {
    return handleEnqueue(req, res).catch((err) => {
      console.error('[api] handler error:', err);
      sendJson(res, 500, { error: 'internal error' });
    });
  }
  if (route === 'GET /api/status') {
    return handleStatus(req, res, url).catch((err) => {
      console.error('[api] handler error:', err);
      sendJson(res, 500, { error: 'internal error' });
    });
  }
  sendJson(res, 404, { error: `no route for ${route}` });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[api] listening on http://127.0.0.1:${PORT} (queue: ${QUEUE_NAME})`);
});
