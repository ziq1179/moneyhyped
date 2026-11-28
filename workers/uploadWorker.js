'use strict';

/**
 * BullMQ worker: renders a video with MoneyPrinterTurbo, then publishes it to
 * a Facebook page via the 3-phase chunked upload protocol.
 *
 * Job payload:
 *   {
 *     topic:           string  (required unless filePath) subject fed to MPT
 *     filePath:        string  (optional) publish this MP4 and skip rendering
 *     taskId:          string  (optional) MPT task id, recorded in history
 *     pageId:          string  (required) target Facebook page id
 *     pageAccessToken: string  (required) page access token
 *     postType:        "reel" | "video" (required) — both render 9:16; affects FB endpoint
 *     title:           string  (optional) FB post title
 *     description:     string  (optional) FB post description/caption
 *     pageName:        string  (optional) human page name for history
 *     scheduledPublishTime: number|string (optional) unix seconds or ISO date;
 *                          10 minutes to 29 days in the future
 *     videoScript:     string  (optional) pre-written script; skips MPT's LLM
 *                              script generation (useful when no LLM key is
 *                              configured server-side)
 *     videoSource:     string  (optional) MPT video_source, e.g. "local"
 *     videoMaterials:  array   (optional) MPT video_materials entries, e.g.
 *                              [{ provider: "local", url: "<uploaded filename>" }]
 *   }
 *
 * Flow:
 *   Video Generation Started -> Video Rendered -> FB Chunked Upload Started
 *   -> FB Post Published
 *
 * Retry policy: jobs are enqueued with exponential backoff (see
 * enqueueUploadJob). The processor rethrows normal errors so BullMQ retries
 * them, but throws UnrecoverableError for faults a retry can never fix:
 * invalid payloads and Facebook auth/permission/validation errors.
 *
 * Environment:
 *   REDIS_URL            Redis connection (default: redis://127.0.0.1:6379)
 *   UPLOAD_QUEUE_NAME    Queue name (default: video-upload)
 *   UPLOAD_JOB_ATTEMPTS  Max attempts per job (default: 5)
 *   UPLOAD_BACKOFF_MS    Base delay for exponential backoff (default: 60000)
 *   UPLOAD_CONCURRENCY   Worker concurrency (default: 1)
 *   MPT_API_URL / MPT_API_KEY / MPT_TASKS_DIR   see lib/moneyPrinterClient.js
 *   MPT_POLL_INTERVAL_MS   delay between task polls (default: 10000)
 *   MPT_POLL_MAX_ATTEMPTS  max polls before timeout (default: 180 = 30 min)
 *   FB_GRAPH_URL / FB_GRAPH_VERSION / FB_CHUNK_SIZE_BYTES / FB_TIMEOUT_MS
 *                        see lib/facebookUploader.js
 */

const path = require('path');
const fs = require('fs').promises;
const { Worker, Queue, UnrecoverableError } = require('bullmq');

const {
  requestVideoGeneration,
  pollTaskCompletion,
} = require('../lib/moneyPrinterClient');
const {
  uploadVideoToFacebook,
  normalizeScheduledPublishTime,
  FacebookUploadError,
} = require('../lib/facebookUploader');
const { publishTextToFacebook } = require('../lib/facebookTextPublisher');
const { createPublishHistory } = require('../lib/publishHistory');

const QUEUE_NAME = process.env.UPLOAD_QUEUE_NAME || 'video-upload';
const JOB_ATTEMPTS = Math.max(1, Number(process.env.UPLOAD_JOB_ATTEMPTS) || 5);
const BACKOFF_DELAY_MS = Math.max(
  1000,
  Number(process.env.UPLOAD_BACKOFF_MS) || 60000
);

function log(message, extra) {
  const suffix = extra !== undefined ? ` ${extra}` : '';
  console.log(`[uploadWorker] ${new Date().toISOString()} ${message}${suffix}`);
}

/** BullMQ connection options derived from REDIS_URL. */
function getConnectionOptions() {
  const url = new URL(process.env.REDIS_URL || 'redis://127.0.0.1:6379');
  const useTls =
    url.protocol === 'rediss:' ||
    url.searchParams.get('tls') === 'true' ||
    url.searchParams.get('ssl') === 'true';
  return {
    host: url.hostname,
    port: Number(url.port) || 6379,
    username: url.username || undefined,
    password: url.password || undefined,
    // Workers must keep reconnecting instead of failing requests out.
    maxRetriesPerRequest: null,
    ...(useTls ? { tls: {} } : {}),
  };
}

/** Facebook error codes for which a retry with the same inputs is pointless. */
function isPermanentFacebookFailure(error) {
  return (
    error instanceof FacebookUploadError &&
    (error.retryable === false || error.code === 'FB_INVALID_POST_TYPE')
  );
}

/** Wrap permanent failures in UnrecoverableError so BullMQ skips the retry. */
function toUnrecoverableIfPermanent(error) {
  if (isPermanentFacebookFailure(error)) {
    return new UnrecoverableError(error.message);
  }
  return error;
}

/**
 * Validate the job payload and normalize postType.
 *
 * A job either renders first (needs `topic`), publishes an existing MP4
 * (needs `filePath`), or publishes a text-only post (postType "text", needs
 * `message`/`description`). No video work happens for text posts.
 *
 * @returns {{topic, filePath, message, taskId, pageId, pageAccessToken,
 *            postType, title, description, pageName, scheduledPublishTime}}
 * @throws {UnrecoverableError} when required fields are missing/invalid.
 */
function validateJobPayload(data) {
  const payload = data || {};
  const normalizedType = String(payload.postType || '').trim().toLowerCase();
  if (!['reel', 'video', 'text'].includes(normalizedType)) {
    throw new UnrecoverableError(
      `postType must be "reel", "video" or "text" (got "${payload.postType}")`
    );
  }

  const filePath = payload.filePath && String(payload.filePath).trim() !== ''
    ? String(payload.filePath).trim()
    : null;
  const message =
    payload.message !== undefined && payload.message !== null && String(payload.message).trim()
      ? String(payload.message)
      : payload.description && String(payload.description).trim()
        ? String(payload.description)
        : null;

  const requiredFields =
    normalizedType === 'text'
      ? ['pageId', 'pageAccessToken', 'postType']
      : filePath
        ? ['pageId', 'pageAccessToken', 'postType']
        : ['topic', 'pageId', 'pageAccessToken', 'postType'];
  const missing = requiredFields.filter(
    (field) =>
      payload[field] === undefined ||
      payload[field] === null ||
      String(payload[field]).trim() === ''
  );
  if (normalizedType === 'text' && !message) missing.push('message');
  if (missing.length > 0) {
    throw new UnrecoverableError(
      `upload job payload is missing required field(s): ${missing.join(', ')}`
    );
  }

  let scheduledPublishTime = null;
  if (
    payload.scheduledPublishTime !== undefined &&
    payload.scheduledPublishTime !== null &&
    String(payload.scheduledPublishTime).trim() !== ''
  ) {
    // Throws FacebookUploadError with a human message when out of range.
    scheduledPublishTime = normalizeScheduledPublishTime(payload.scheduledPublishTime);
  }

  return {
    topic: payload.topic ? String(payload.topic).trim() : null,
    filePath,
    message,
    taskId: payload.taskId ? String(payload.taskId) : null,
    pageId: String(payload.pageId).trim(),
    pageAccessToken: String(payload.pageAccessToken),
    postType: normalizedType,
    title: payload.title ? String(payload.title) : undefined,
    description: payload.description ? String(payload.description) : undefined,
    pageName: payload.pageName ? String(payload.pageName) : undefined,
    scheduledPublishTime,
  };
}

/**
 * Job processor. Kept as a standalone function (separate from the Worker
 * constructor) so it can be exercised without a live Redis connection.
 *
 * @param {import('bullmq').Job} job
 */
async function processUploadJob(job, context = {}) {
  const {
    topic,
    filePath: existingFile,
    taskId: payloadTaskId,
    pageId,
    pageAccessToken,
    postType,
    title,
    description,
    pageName,
    scheduledPublishTime,
    message,
  } = validateJobPayload(job.data);
  const artifacts = context.artifacts || null;

  // ---- Text-only Page post: no render, no upload, just Graph /feed ----
  if (postType === 'text') {
    log(
      `FB Text Post Started (job ${job.id}, page ${pageId}` +
        `${scheduledPublishTime ? `, scheduled ${new Date(scheduledPublishTime * 1000).toISOString()}` : ''})`
    );
    let textResult;
    try {
      textResult = await publishTextToFacebook({
        pageId,
        pageAccessToken,
        message,
        scheduledPublishTime,
      });
    } catch (error) {
      throw toUnrecoverableIfPermanent(error);
    }

    const scheduled = Boolean(textResult.scheduledPublishTime);
    log(
      `${scheduled ? 'FB Post Scheduled' : 'FB Post Published'} ` +
        `(job ${job.id}, text post ${textResult.postId || 'no id'})`
    );
    const result = {
      taskId: payloadTaskId || null,
      videoFilePath: null,
      videoId: textResult.postId,
      postId: textResult.postId,
      permalink: textResult.permalink,
      scheduledPublishTime: textResult.scheduledPublishTime,
      status: scheduled ? 'scheduled' : 'published',
      textPost: true,
    };

    if (context.history) {
      try {
        await context.history.append({
          jobId: String(job.id),
          status: result.status,
          pageId,
          pageName: pageName || null,
          postType: 'text',
          title: title || null,
          description: message,
          taskId: payloadTaskId || null,
          fileName: null,
          videoId: result.videoId,
          postId: result.postId,
          permalink: result.permalink,
          scheduledPublishTime: result.scheduledPublishTime,
          attempts: (job.attemptsMade || 0) + 1,
        });
      } catch (error) {
        log(`could not write publish history: ${error.message}`);
      }
    }
    return result;
  }

  // Every video this bot generates is portrait, including standard video posts.
  const aspect = '9:16';
  let taskId = payloadTaskId;
  let videoFilePath;
  let videoArtifact = null;

  if (existingFile) {
    // ---- Publish an already-rendered file: no MoneyPrinterTurbo involved ----
    // Blob URLs are localized into the worker's /tmp before Facebook upload.
    videoFilePath = artifacts
      ? await artifacts.localize(existingFile)
      : path.resolve(existingFile);
    let stat;
    try {
      stat = await fs.stat(videoFilePath);
    } catch (error) {
      throw new UnrecoverableError(
        `video file is not readable: "${videoFilePath}" (${error.code || error.message})`
      );
    }
    if (!stat.size) {
      throw new UnrecoverableError(`video file is empty: "${videoFilePath}"`);
    }
    log(`Video Selected (job ${job.id}, existing file ${videoFilePath}, ${stat.size}B)`);
  } else {
    // Optional MPT render overrides (script/source/materials) straight from the
    // payload; undefined keys are omitted from the request body.
    const renderOverrides = {};
    if (job.data.videoScript) renderOverrides.video_script = String(job.data.videoScript);
    if (job.data.videoSource) renderOverrides.video_source = String(job.data.videoSource);
    if (Array.isArray(job.data.videoMaterials)) {
      renderOverrides.video_materials = job.data.videoMaterials;
    }
    if (typeof job.data.subtitleEnabled === 'boolean') {
      renderOverrides.subtitle_enabled = job.data.subtitleEnabled;
    }
    if (job.data.voiceName) renderOverrides.voice_name = String(job.data.voiceName);
    if (job.data.videoLanguage) renderOverrides.video_language = String(job.data.videoLanguage);
    if (job.data.videoTerms) renderOverrides.video_terms = String(job.data.videoTerms);
    if (job.data.fontName) renderOverrides.font_name = String(job.data.fontName);
    if (job.data.videoScriptPrompt) {
      renderOverrides.video_script_prompt = String(job.data.videoScriptPrompt);
    }

    // ---- Step 1: MoneyPrinterTurbo generation ----
    log(`Video Generation Started (job ${job.id}, topic "${topic}", aspect ${aspect}, attempt ${job.attemptsMade + 1}/${job.opts?.attempts ?? JOB_ATTEMPTS})`);
    taskId = await requestVideoGeneration({
      video_subject: topic,
      video_aspect: aspect,
      subtitle_enabled: true,
      ...renderOverrides,
    });

    // ---- Step 2: wait for the render ----
    // Renders on CPU-only hardware routinely take 5-15+ minutes (TTS + Whisper
    // subtitles + encoding), so the poll budget must exceed that. Defaults are
    // 10 s x 180 = 30 min; tune via env if your hardware differs.
    const pollIntervalMs = Math.max(1000, Number(process.env.MPT_POLL_INTERVAL_MS) || 10000);
    const pollMaxAttempts = Math.max(1, Number(process.env.MPT_POLL_MAX_ATTEMPTS) || 180);
    videoFilePath = await pollTaskCompletion(taskId, pollIntervalMs, pollMaxAttempts);
    log(`Video Rendered (task ${taskId}, file ${videoFilePath})`);

    if (artifacts && artifacts.enabled) {
      videoArtifact = await artifacts.publishRenderedVideo({
        taskId: taskId || job.id,
        filePath: videoFilePath,
        title,
        aspect,
      });
      log(`Video Stored (task ${taskId}, url ${videoArtifact.url})`);
    }
  }

  // ---- Step 3: Facebook chunked upload ----
  log(
    `FB Chunked Upload Started (job ${job.id}, postType ${postType}, page ${pageId}` +
      `${scheduledPublishTime ? `, scheduled ${new Date(scheduledPublishTime * 1000).toISOString()}` : ''})`
  );
  let publishResult;
  try {
    publishResult = await uploadVideoToFacebook({
      filePath: videoFilePath,
      pageId,
      pageAccessToken,
      postType,
      title,
      description,
      scheduledPublishTime,
    });
  } catch (error) {
    throw toUnrecoverableIfPermanent(error);
  }

  // ---- Step 4: done ----
  const scheduled = Boolean(publishResult.scheduledPublishTime);
  log(
    `${scheduled ? 'FB Post Scheduled' : 'FB Post Published'} ` +
      `(job ${job.id}, video id ${publishResult.videoId})`
  );

  if (artifacts) await artifacts.release(videoFilePath);

  const result = {
    taskId,
    videoFilePath,
    videoUrl: videoArtifact ? videoArtifact.url : null,
    videoId: publishResult.videoId,
    postId: publishResult.postId,
    permalink: publishResult.permalink || null,
    scheduledPublishTime: publishResult.scheduledPublishTime || null,
    status: scheduled ? 'scheduled' : 'published',
  };

  if (context.history) {
    try {
      await context.history.append({
        jobId: String(job.id),
        status: result.status,
        pageId,
        pageName: pageName || null,
        postType,
        title: title || null,
        description: description || null,
        taskId: taskId || null,
        fileName: path.basename(videoFilePath),
        videoId: result.videoId,
        postId: result.postId,
        permalink: result.permalink,
        scheduledPublishTime: result.scheduledPublishTime,
        attempts: (job.attemptsMade || 0) + 1,
      });
    } catch (error) {
      log(`could not write publish history: ${error.message}`);
    }
  }

  return result;
}

/**
 * Start the worker against Redis. Call this once from your process entrypoint.
 * @param {{history?: {append: Function}}} [options]
 * @returns {import('bullmq').Worker}
 */
function createUploadWorker(options = {}) {
  const history = options.history || createPublishHistory({});
  const artifacts = options.artifacts || null;
  const worker = new Worker(
    QUEUE_NAME,
    (job) => processUploadJob(job, { history, artifacts }),
    {
      connection: getConnectionOptions(),
      concurrency: Math.max(1, Number(process.env.UPLOAD_CONCURRENCY) || 1),
    }
  );
  worker.on('failed', async (job, err) => {
    const willRetry = job && job.attemptsMade < (job.opts?.attempts ?? JOB_ATTEMPTS);
    log(
      `Job ${job?.id} failed (attempt ${job?.attemptsMade}, ` +
        `${willRetry ? 'will retry with exponential backoff' : 'attempts exhausted'})`,
      err.message
    );
    if (!willRetry && history) {
      const data = (job && job.data) || {};
      try {
        await history.append({
          jobId: job ? String(job.id) : null,
          status: 'failed',
          pageId: data.pageId || null,
          pageName: data.pageName || null,
          postType: data.postType || null,
          title: data.title || null,
          description: data.description || null,
          taskId: data.taskId || null,
          fileName: data.filePath ? path.basename(data.filePath) : null,
          error: err.message || String(err),
          fbErrorCode: err.fbErrorCode ?? null,
          attempts: job?.attemptsMade ?? null,
        });
      } catch (error) {
        log(`could not write failure history: ${error.message}`);
      }
    }
  });
  worker.on('completed', (job) => log(`Job ${job.id} completed`));
  return worker;
}

/**
 * Enqueue a render-and-publish job with the exponential backoff retry policy.
 * @param {object} payload  see module docblock
 * @param {object} [queueOverrides] optional per-job BullMQ options
 * @param {string} [jobName] BullMQ job name (default: render-and-publish)
 * @returns {Promise<import('bullmq').Job>}
 */
async function enqueueUploadJob(payload, queueOverrides = {}, jobName = 'render-and-publish') {
  const queue = new Queue(QUEUE_NAME, {
    connection: getConnectionOptions(),
  });
  try {
    return await queue.add(jobName, payload, {
      attempts: JOB_ATTEMPTS,
      backoff: {
        type: 'exponential',
        delay: BACKOFF_DELAY_MS, // 60s -> 120s -> 240s -> 480s ...
      },
      removeOnComplete: { count: 500 },
      removeOnFail: { count: 500 },
      ...queueOverrides,
    });
  } finally {
    await queue.close();
  }
}

module.exports = {
  QUEUE_NAME,
  JOB_ATTEMPTS,
  BACKOFF_DELAY_MS,
  processUploadJob,
  createUploadWorker,
  enqueueUploadJob,
  // shared with api/* serverless functions (not used by the worker itself)
  validateJobPayload,
  getConnectionOptions,
};
