'use strict';

/**
 * Vercel serverless function: GET /api/status?jobId=<id>
 *
 * Read-only view of a job's progress, so the frontend can poll without
 * touching the worker host. Requires the same bearer token as /api/enqueue
 * when ENQUEUE_API_TOKEN is set.
 *
 * Responses:
 *   200 { id, state, progress?, attemptsMade, failedReason?, result? }
 *   404 when the job id is unknown (expired from Redis or wrong id)
 */

const { Queue } = require('bullmq');
const { getConnectionOptions, QUEUE_NAME } = require('../workers/uploadWorker');

module.exports = async function handler(req, res) {
  const requiredToken = process.env.ENQUEUE_API_TOKEN;
  if (requiredToken && req.headers.authorization !== `Bearer ${requiredToken}`) {
    return res.status(401).json({ error: 'unauthorized' });
  }

  const jobId = req.query && req.query.jobId;
  if (!jobId) {
    return res.status(400).json({ error: 'jobId query parameter is required' });
  }

  const queue = new Queue(QUEUE_NAME, { connection: getConnectionOptions() });
  try {
    const job = await queue.getJob(String(jobId));
    if (!job) {
      return res.status(404).json({ error: 'job not found' });
    }
    const state = await job.getState();
    return res.status(200).json({
      id: job.id,
      state, // "waiting" | "active" | "completed" | "failed" | "delayed" | ...
      attemptsMade: job.attemptsMade,
      attemptsTotal: job.opts.attempts,
      failedReason: job.failedReason || undefined,
      result: job.returnvalue || undefined, // { taskId, videoFilePath, videoId, postId } on success
    });
  } catch (error) {
    console.error('[api/status] failed to query job:', error.message);
    return res.status(500).json({ error: 'failed to query job status' });
  } finally {
    await queue.close();
  }
};
