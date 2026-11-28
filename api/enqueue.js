'use strict';

/**
 * Vercel serverless function: POST /api/enqueue
 *
 * Validates the payload and pushes a render-and-publish job onto the BullMQ
 * queue consumed by workers/uploadWorker.js running on a long-lived host.
 * This function is intentionally thin — it never renders or uploads.
 *
 * Auth: set ENQUEUE_API_TOKEN to require `Authorization: Bearer <token>`.
 * If unset, the endpoint is open (fine for private/testing use only).
 *
 * Request body:
 *   { topic, pageId, pageAccessToken, postType: "reel"|"video", title?, description? }
 *
 * Responses:
 *   202 { jobId, queue }                  accepted
 *   400 { error }                         invalid payload
 *   401 { error }                         bad/missing bearer token
 *   405 { error }                         wrong method
 *   500 { error }                         Redis/queue failure
 */

const { enqueueUploadJob, validateJobPayload, QUEUE_NAME } = require('../workers/uploadWorker');

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'method not allowed, use POST' });
  }

  const requiredToken = process.env.ENQUEUE_API_TOKEN;
  if (requiredToken && req.headers.authorization !== `Bearer ${requiredToken}`) {
    return res.status(401).json({ error: 'unauthorized' });
  }

  let payload = req.body;
  if (typeof payload === 'string') {
    try {
      payload = JSON.parse(payload);
    } catch {
      return res.status(400).json({ error: 'request body is not valid JSON' });
    }
  }

  try {
    validateJobPayload(payload);
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }

  try {
    const job = await enqueueUploadJob(payload);
    return res.status(202).json({ jobId: job.id, queue: QUEUE_NAME });
  } catch (error) {
    console.error('[api/enqueue] failed to enqueue job:', error.message);
    return res.status(500).json({ error: 'failed to enqueue job' });
  }
};
