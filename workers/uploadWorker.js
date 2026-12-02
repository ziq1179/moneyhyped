'use strict';

/**
 * BullMQ worker: renders a video with MoneyPrinterTurbo, then publishes it to
 * Facebook (chunked Graph upload) or YouTube Shorts (resumable Data API upload).
 *
 * Job payload:
 *   {
 *     platform:        "facebook" | "youtube" (optional, default "facebook")
 *     topic:           string  (required unless filePath) subject fed to MPT
 *     filePath:        string  (optional) publish this MP4 and skip rendering
 *     taskId:          string  (optional) MPT task id, recorded in history
 *     pageId:          string  (required on Facebook) target page id
 *     pageAccessToken: string  (required on Facebook) page access token
 *     postType:        "reel" | "video" | "text" (Facebook) or
 *                      "shorts" (YouTube) — required
 *     title:           string  (optional) post title
 *     description:     string  (optional) post description/caption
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
 *   Facebook: Video Generation Started -> Video Rendered -> FB Chunked Upload
 *             Started -> FB Post Published
 *   YouTube:  Video Generation Started -> Video Rendered -> YT Short Upload
 *             Started -> YT Short Published/Scheduled
 *
 * YouTube is manual-only: it needs no page id/token and never runs in an
 * autopilot. Credentials come from YOUTUBE_* env vars on this machine.
 *
 * Retry policy: jobs are enqueued with exponential backoff (see
 * enqueueUploadJob). The processor rethrows normal errors so BullMQ retries
 * them, but throws UnrecoverableError for faults a retry can never fix:
 * invalid payloads, Facebook auth/permission/validation errors, and permanent
 * YouTube errors (bad credentials, quota exhausted, invalid metadata).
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
 *   YOUTUBE_CLIENT_ID / YOUTUBE_CLIENT_SECRET / YOUTUBE_REFRESH_TOKEN
 *                        see lib/youtubeUploader.js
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
const {
  uploadVideoToYouTube,
  YouTubeUploadError,
} = require('../lib/youtubeUploader');
const { normalizePlatform } = require('../lib/platform');
const { createPublishHistory } = require('../lib/publishHistory');

const QUEUE_NAME = process.env.UPLOAD_QUEUE_NAME || 'video-upload';
const JOB_ATTEMPTS = Math.max(1, Number(process.env.UPLOAD_JOB_ATTEMPTS) || 5);
const BACKOFF_DELAY_MS = Math.max(
  1000,
  Number(process.env.UPLOAD_BACKOFF_MS) || 60000
);

// Payload (camelCase) -> MoneyPrinterTurbo VideoParams (snake_case).
const SUBTITLE_STYLE_FIELDS = {
  fontName: 'font_name',
  fontSize: 'font_size',
  textForeColor: 'text_fore_color',
  strokeColor: 'stroke_color',
  strokeWidth: 'stroke_width',
  textBackgroundColor: 'text_background_color',
  roundedSubtitleBackground: 'rounded_subtitle_background',
  subtitlePosition: 'subtitle_position',
};
const SUBTITLE_POSITIONS = new Set([
  'top',
  'center',
  'bottom',
  'two_thirds_bottom',
  'custom',
]);

function subtitleStyleOverrides(data = {}) {
  const overrides = {};
  for (const [payloadKey, apiKey] of Object.entries(SUBTITLE_STYLE_FIELDS)) {
    const value = data[payloadKey];
    if (value === undefined || value === null || value === '') continue;
    if (payloadKey === 'fontSize' || payloadKey === 'strokeWidth') {
      const number = Number(value);
      if (!Number.isFinite(number) || number < (payloadKey === 'fontSize' ? 1 : 0)) continue;
      overrides[apiKey] = payloadKey === 'fontSize' ? Math.round(number) : number;
    } else if (payloadKey === 'roundedSubtitleBackground') {
      overrides[apiKey] = Boolean(value);
    } else if (payloadKey === 'subtitlePosition') {
      const position = String(value);
      if (SUBTITLE_POSITIONS.has(position)) overrides[apiKey] = position;
    } else {
      overrides[apiKey] = String(value);
    }
  }
  return overrides;
}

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

/** Permanent YouTube faults cannot be fixed by retrying the same job. */
function isPermanentYouTubeFailure(error) {
  return error instanceof YouTubeUploadError && error.retryable === false;
}

/** Wrap permanent failures in UnrecoverableError so BullMQ skips the retry. */
function toUnrecoverableIfPermanent(error) {
  if (isPermanentFacebookFailure(error) || isPermanentYouTubeFailure(error)) {
    return new UnrecoverableError(error.message);
  }
  return error;
}

/**
 * Validate the job payload and normalize platform/postType.
 *
 * A job either renders first (needs `topic`), publishes an existing MP4
 * (needs `filePath`), or publishes a Facebook text-only post (postType "text",
 * needs `message`/`description`). YouTube jobs need no page id/token and only
 * accept postType "shorts".
 *
 * @returns {{platform, topic, filePath, message, taskId, pageId, pageAccessToken,
 *            postType, title, description, pageName, scheduledPublishTime}}
 * @throws {UnrecoverableError} when required fields are missing/invalid.
 */
function validateJobPayload(data) {
  const payload = data || {};

  let platform;
  try {
    platform = normalizePlatform(payload.platform);
  } catch (error) {
    throw new UnrecoverableError(error.message);
  }

  const normalizedType = String(payload.postType || '').trim().toLowerCase();
  if (platform === 'youtube') {
    if (normalizedType !== 'shorts') {
      throw new UnrecoverableError(
        `YouTube jobs require postType "shorts" (got "${payload.postType}")`
      );
    }
  } else if (!['reel', 'video', 'text'].includes(normalizedType)) {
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

  const fields = platform === 'youtube'
    ? (filePath ? ['postType'] : ['topic', 'postType'])
    : normalizedType === 'text'
      ? ['pageId', 'pageAccessToken', 'postType']
      : filePath
        ? ['pageId', 'pageAccessToken', 'postType']
        : ['topic', 'pageId', 'pageAccessToken', 'postType'];
  const missing = fields.filter(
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
    // Throws a permanent error with a human message when out of range.
    try {
      scheduledPublishTime = normalizeScheduledPublishTime(payload.scheduledPublishTime);
    } catch (error) {
      throw toUnrecoverableIfPermanent(error);
    }
  }

  return {
    platform,
    topic: payload.topic ? String(payload.topic).trim() : null,
    filePath,
    message,
    taskId: payload.taskId ? String(payload.taskId) : null,
    pageId: payload.pageId ? String(payload.pageId).trim() : null,
    pageAccessToken: payload.pageAccessToken ? String(payload.pageAccessToken) : null,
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
    platform,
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
      platform,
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
          platform,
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
    if (job.data.bgmType !== undefined) renderOverrides.bgm_type = String(job.data.bgmType);
    if (job.data.bgmVolume !== undefined) renderOverrides.bgm_volume = Number(job.data.bgmVolume);
    if (job.data.bgmFile) renderOverrides.bgm_file = String(job.data.bgmFile);
    Object.assign(renderOverrides, subtitleStyleOverrides(job.data));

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

  // ---- Step 3: publish to the selected destination ----
  const scheduleLabel = scheduledPublishTime
    ? `, scheduled ${new Date(scheduledPublishTime * 1000).toISOString()}`
    : '';
  let publishResult;
  if (platform === 'youtube') {
    log(`YT Short Upload Started (job ${job.id}${scheduleLabel})`);
    try {
      publishResult = await uploadVideoToYouTube({
        filePath: videoFilePath,
        title,
        description,
        scheduledPublishTime,
        accessToken: context.youtube?.accessToken,
        httpClient: context.youtube?.httpClient,
      });
    } catch (error) {
      throw toUnrecoverableIfPermanent(error);
    }
  } else {
    log(
      `FB Chunked Upload Started (job ${job.id}, postType ${postType}, page ${pageId}` +
        `${scheduleLabel})`
    );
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
  }

  // ---- Step 4: done ----
  const scheduled = Boolean(publishResult.scheduledPublishTime);
  if (platform === 'youtube') {
    log(
      `${scheduled ? 'YT Short Scheduled' : 'YT Short Published'} ` +
        `(job ${job.id}, video id ${publishResult.videoId})`
    );
  } else {
    log(
      `${scheduled ? 'FB Post Scheduled' : 'FB Post Published'} ` +
        `(job ${job.id}, video id ${publishResult.videoId})`
    );
  }

  const result = {
    platform,
    taskId,
    videoFilePath,
    videoUrl: videoArtifact ? videoArtifact.url : null,
    videoId: publishResult.videoId,
    postId: publishResult.postId,
    permalink: publishResult.permalink || null,
    scheduledPublishTime: publishResult.scheduledPublishTime || null,
    status: scheduled ? 'scheduled' : 'published',
  };
  if (platform === 'youtube') {
    result.privacyStatus = publishResult.privacyStatus;
  }

  // Optional cross-post: after a successful Facebook publish, enqueue the same
  // rendered video as a YouTube Short. Uses a stable URL when available so temp
  // artifact downloads can still be released safely.
  if (
    platform === 'facebook' &&
    job.data.crossPostToYoutube === true &&
    typeof context.enqueue === 'function' &&
    process.env.YOUTUBE_CLIENT_ID &&
    process.env.YOUTUBE_CLIENT_SECRET &&
    process.env.YOUTUBE_REFRESH_TOKEN
  ) {
    const crossPostFilePath = result.videoUrl || videoFilePath;
    try {
      const ytJob = await context.enqueue({
        platform: 'youtube',
        postType: 'shorts',
        filePath: crossPostFilePath,
        title: title || null,
        description: description || null,
        scheduledPublishTime: scheduledPublishTime || null,
        crossPostSourceJobId: String(job.id),
        crossPostSourcePlatform: 'facebook',
      });
      result.crossPostedYouTubeJobId = String(ytJob.id);
      log(`YT Cross-post Queued (source job ${job.id} -> yt job ${ytJob.id})`);
    } catch (error) {
      log(`could not enqueue YouTube cross-post for job ${job.id}: ${error.message}`);
    }
  }

  if (artifacts) await artifacts.release(videoFilePath);

  if (context.history) {
    try {
      await context.history.append({
        jobId: String(job.id),
        status: result.status,
        platform,
        pageId: platform === 'youtube' ? null : pageId,
        pageName: platform === 'youtube' ? 'YouTube Shorts' : (pageName || null),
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
 * @param {{history?: {append: Function}, artifacts?: object,
 *          youtube?: {accessToken?: string, httpClient?: object},
 *          enqueue?: Function}} [options]
 * @returns {import('bullmq').Worker}
 */
function createUploadWorker(options = {}) {
  const history = options.history || createPublishHistory({});
  const artifacts = options.artifacts || null;
  const youtube = options.youtube || {};
  const enqueue = typeof options.enqueue === 'function' ? options.enqueue : null;
  const worker = new Worker(
    QUEUE_NAME,
    (job) => processUploadJob(job, { history, artifacts, youtube, enqueue }),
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
        const platform = data.platform || 'facebook';
        await history.append({
          jobId: job ? String(job.id) : null,
          status: 'failed',
          platform,
          pageId: platform === 'youtube' ? null : (data.pageId || null),
          pageName: platform === 'youtube'
            ? 'YouTube Shorts'
            : (data.pageName || null),
          postType: data.postType || null,
          title: data.title || null,
          description: data.description || null,
          taskId: data.taskId || null,
          fileName: data.filePath ? path.basename(data.filePath) : null,
          error: err.message || String(err),
          fbErrorCode: err.fbErrorCode ?? null,
          errorCode: err.code ?? null,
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
  isPermanentFacebookFailure,
  isPermanentYouTubeFailure,
  getConnectionOptions,
};
