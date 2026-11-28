'use strict';

/**
 * Facebook video publisher supporting both Graph API upload protocols.
 *
 * ── Standard video (postType "video") : 3-phase chunked upload ─────────────
 *   start    POST /{pageId}/videos?upload_phase=start&file_size=N
 *            -> { upload_session_id, start_offset, end_offset }
 *   transfer POST /{pageId}/videos?upload_phase=transfer
 *            &upload_session_id=...&start_offset=N  + multipart "video_file_chunk"
 *            -> { start_offset, end_offset } for the next slice
 *   finish   POST /{pageId}/videos?upload_phase=finish&upload_session_id=...
 *            -> { success, video_id }
 *
 * ── Reel (postType "reel") : video_reels + rupload host ────────────────────
 *   start    POST /{pageId}/video_reels?upload_phase=start
 *            -> { video_id, upload_url }
 *   upload   POST {upload_url}   (raw binary, resumable via headers)
 *            Authorization: OAuth <token>, offset: N, file_size: N
 *   finish   POST /{pageId}/video_reels?upload_phase=finish&video_id=...
 *            &video_state=PUBLISHED&description=...
 *   status   GET  /{video_id}?fields=status  (poll until ready/error)
 *
 * Environment:
 *   FB_GRAPH_URL        Graph API base      (default: https://graph.facebook.com)
 *   FB_RUPLOAD_URL      Reels upload host   (default: https://rupload.facebook.com)
 *   FB_GRAPH_VERSION    Graph version       (default: v23.0)
 *   FB_CHUNK_SIZE_BYTES Chunk size          (default: 8388608 = 8 MiB)
 *   FB_TIMEOUT_MS       Per-request timeout (default: 120000)
 *   FB_REEL_STATUS_TIMEOUT_MS  Reel processing wait (default: 90000)
 */

const fs = require('fs').promises;
const axios = require('axios');

const DEFAULT_GRAPH_URL = 'https://graph.facebook.com';
const DEFAULT_RUPLOAD_URL = 'https://rupload.facebook.com';
const DEFAULT_GRAPH_VERSION = 'v23.0';
const DEFAULT_CHUNK_SIZE_BYTES = 8 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 120000;
const DEFAULT_REEL_STATUS_TIMEOUT_MS = 90000;
const MAX_CHUNK_SEND_ATTEMPTS = 3;
// Facebook error codes that retrying can never fix (auth/permission/validation).
const NON_RETRYABLE_FB_ERROR_CODES = new Set([100, 102, 190, 200]);

// Meta accepts scheduled Page posts between 10 minutes and 29 days ahead.
const MIN_SCHEDULE_LEAD_SECONDS = 10 * 60;
const MAX_SCHEDULE_LEAD_SECONDS = 29 * 24 * 60 * 60;

/**
 * Accept unix seconds, a numeric string, or an ISO timestamp.
 * @returns {number|null} unix seconds, or null meaning "publish now".
 */
function normalizeScheduledPublishTime(value) {
  if (value === undefined || value === null || value === '') return null;

  const raw = String(value).trim();
  const seconds = /^\d+$/.test(raw)
    ? Math.floor(Number(raw))
    : Math.floor(new Date(raw).getTime() / 1000);

  if (!Number.isFinite(seconds) || seconds <= 0) {
    throw new FacebookUploadError('the scheduled time is not a valid date', {
      phase: 'pre-start',
      code: 'FB_INVALID_SCHEDULE',
      retryable: false,
    });
  }
  const now = Math.floor(Date.now() / 1000);
  if (seconds < now + MIN_SCHEDULE_LEAD_SECONDS) {
    throw new FacebookUploadError(
      'the scheduled time must be at least 10 minutes in the future',
      { phase: 'pre-start', code: 'FB_INVALID_SCHEDULE', retryable: false }
    );
  }
  if (seconds > now + MAX_SCHEDULE_LEAD_SECONDS) {
    throw new FacebookUploadError(
      'the scheduled time must be within 29 days',
      { phase: 'pre-start', code: 'FB_INVALID_SCHEDULE', retryable: false }
    );
  }
  return seconds;
}

/** Absolute permalink for a published/scheduled video, when Meta exposes one. */
async function fetchPermalink(videoId, pageAccessToken, timeoutMs) {
  try {
    const body = await graphRequest('GET', videoId, {
      params: { fields: 'permalink_url', access_token: pageAccessToken },
      timeoutMs,
      phase: 'status',
    });
    const url = body && body.permalink_url;
    if (!url) return null;
    return url.startsWith('http') ? url : `https://www.facebook.com${url}`;
  } catch {
    return null;
  }
}

class FacebookUploadError extends Error {
  /**
   * @param {string} message
   * @param {object} options
   * @param {string} options.phase          "start" | "transfer" | "finish" | "status" | "pre-start"
   * @param {string} [options.code]         Stable machine-readable code.
   * @param {number} [options.status]       HTTP status from Facebook.
   * @param {number} [options.fbErrorCode]  Facebook error.code from the body.
   * @param {boolean} [options.retryable]
   * @param {Error} [options.cause]
   */
  constructor(message, options = {}) {
    super(message);
    this.name = 'FacebookUploadError';
    this.phase = options.phase || 'unknown';
    this.code = options.code || 'FB_UPLOAD_ERROR';
    if (options.status !== undefined) this.status = options.status;
    if (options.fbErrorCode !== undefined) this.fbErrorCode = options.fbErrorCode;
    this.retryable = options.retryable !== false &&
      !NON_RETRYABLE_FB_ERROR_CODES.has(options.fbErrorCode);
    if (options.cause !== undefined) this.cause = options.cause;
  }
}

const POST_TYPE_ALIASES = {
  reel: 'reel',
  reels: 'reel',
  video: 'video',
  videos: 'video',
  standard: 'video',
  standard_video: 'video',
};

function log(message, extra) {
  const suffix = extra !== undefined ? ` ${extra}` : '';
  console.log(`[facebookUploader] ${new Date().toISOString()} ${message}${suffix}`);
}

function numEnv(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function getGraphConfig() {
  const version = String(process.env.FB_GRAPH_VERSION || DEFAULT_GRAPH_VERSION)
    .replace(/^v/i, '');
  return {
    graphBase: String(process.env.FB_GRAPH_URL || DEFAULT_GRAPH_URL).replace(/\/+$/, ''),
    ruploadBase: String(process.env.FB_RUPLOAD_URL || DEFAULT_RUPLOAD_URL).replace(/\/+$/, ''),
    version: `v${version}`,
    chunkSizeBytes: numEnv('FB_CHUNK_SIZE_BYTES', DEFAULT_CHUNK_SIZE_BYTES),
    timeoutMs: numEnv('FB_TIMEOUT_MS', DEFAULT_TIMEOUT_MS),
    reelStatusTimeoutMs: numEnv('FB_REEL_STATUS_TIMEOUT_MS', DEFAULT_REEL_STATUS_TIMEOUT_MS),
  };
}

function normalizePostType(postType) {
  const key = String(postType || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  const normalized = POST_TYPE_ALIASES[key];
  if (!normalized) {
    throw new FacebookUploadError(
      `Unsupported postType "${postType}" — expected "reel" or "video"`,
      { phase: 'pre-start', code: 'FB_INVALID_POST_TYPE', retryable: false }
    );
  }
  return normalized;
}

/** Normalize a Graph error body into a FacebookUploadError. */
function graphError(phase, status, body) {
  const fbError = (body && body.error) || {};
  return new FacebookUploadError(
    `Facebook ${phase} request failed (HTTP ${status}` +
      `${fbError.code ? `, FB code ${fbError.code}` : ''}): ` +
      `${fbError.message || (body && body.message) || 'no message in response body'}`,
    { phase, status, fbErrorCode: fbError.code, code: 'FB_GRAPH_ERROR' }
  );
}

/** POST/GET against graph.facebook.com with uniform error handling. */
async function graphRequest(method, path, { params, timeoutMs, phase }) {
  const { graphBase, version } = getGraphConfig();
  const url = `${graphBase}/${version}/${path}`;
  let response;
  try {
    response = await axios.request({
      method,
      url,
      params,
      timeout: timeoutMs,
      validateStatus: null,
      maxBodyLength: Infinity,
    });
  } catch (error) {
    const description = error.response
      ? `HTTP ${error.response.status}`
      : (error.code || error.message);
    throw new FacebookUploadError(
      `Facebook ${phase} request transport failure (${description})`,
      { phase, code: 'FB_TRANSPORT_ERROR', cause: error }
    );
  }
  const body = response.data || {};
  if (response.status >= 400 || body.error) {
    throw graphError(phase, response.status, body);
  }
  return body;
}

async function getFileInfo(filePath) {
  try {
    return await fs.stat(filePath);
  } catch (error) {
    throw new FacebookUploadError(
      `Rendered video file is not readable: "${filePath}" (${error.code || error.message})`,
      { phase: 'pre-start', code: 'FB_FILE_NOT_FOUND', cause: error }
    );
  }
}

async function readChunk(fileHandle, start, length, fileSize) {
  const buffer = Buffer.alloc(length);
  const { bytesRead } = await fileHandle.read(buffer, 0, length, start);
  if (bytesRead !== length) {
    throw new FacebookUploadError(
      `Short read at offset ${start}: expected ${length} bytes, got ${bytesRead} (file size ${fileSize})`,
      { phase: 'transfer', code: 'FB_FILE_READ_ERROR' }
    );
  }
  return buffer;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ───────────────────────────── standard video ─────────────────────────────

/** Serialize one chunk as multipart/form-data (built by hand for stability). */
function buildChunkMultipartBody(buffer) {
  const boundary = `----FBChunkForm${require('crypto').randomBytes(12).toString('hex')}`;
  const body = Buffer.concat([
    Buffer.from(
      `--${boundary}\r\n` +
      'Content-Disposition: form-data; name="video_file_chunk"; filename="video_file_chunk.mp4"\r\n' +
      'Content-Type: application/octet-stream\r\n\r\n',
      'utf8'
    ),
    buffer,
    Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8'),
  ]);
  return { body, contentType: `multipart/form-data; boundary=${boundary}` };
}

async function sendMultipartChunk(edge, params, buffer, timeoutMs) {
  const { graphBase, version } = getGraphConfig();
  const url = `${graphBase}/${version}/${edge}`;
  let lastError;
  for (let attempt = 1; attempt <= MAX_CHUNK_SEND_ATTEMPTS; attempt++) {
    const { body, contentType } = buildChunkMultipartBody(buffer);
    try {
      const response = await axios.post(url, body, {
        params,
        headers: { 'Content-Type': contentType },
        timeout: timeoutMs,
        validateStatus: null,
        maxBodyLength: Infinity,
      });
      const resBody = response.data || {};
      if (response.status >= 400 || resBody.error) {
        throw graphError('transfer', response.status, resBody);
      }
      return resBody;
    } catch (error) {
      lastError = error instanceof FacebookUploadError
        ? error
        : new FacebookUploadError(
            `Facebook transfer request transport failure (${error.code || error.message})`,
            { phase: 'transfer', code: 'FB_TRANSPORT_ERROR', cause: error }
          );
      const isTransport = lastError.code === 'FB_TRANSPORT_ERROR';
      const isServerFault = lastError.status !== undefined && lastError.status >= 500;
      if (!isTransport && !isServerFault) throw lastError;
      if (attempt < MAX_CHUNK_SEND_ATTEMPTS) {
        const delayMs = 1000 * attempt;
        log(`transfer chunk failed (attempt ${attempt}), retrying in ${delayMs}ms: ${lastError.message}`);
        await sleep(delayMs);
      }
    }
  }
  throw lastError;
}

async function uploadStandardVideo({ filePath, fileSize, pageId, pageAccessToken, title, description, scheduledPublishTime }) {
  const edge = `${pageId}/videos`;
  const { chunkSizeBytes, timeoutMs } = getGraphConfig();

  const start = await graphRequest('POST', edge, {
    params: { upload_phase: 'start', file_size: fileSize, access_token: pageAccessToken },
    timeoutMs,
    phase: 'start',
  });
  const sessionId = start.upload_session_id || start.video_id;
  if (!sessionId) {
    throw new FacebookUploadError(
      `Facebook start phase did not return an upload session id`,
      { phase: 'start', code: 'FB_NO_SESSION_ID' }
    );
  }

  let offset = Number.isFinite(start.start_offset) ? start.start_offset : 0;
  let endOffset = Number.isFinite(start.end_offset)
    ? start.end_offset
    : Math.min(chunkSizeBytes, fileSize);
  log(`start ok: session=${sessionId}, size=${fileSize}B, edge=videos`);

  const fileHandle = await fs.open(filePath, 'r');
  try {
    while (offset < fileSize) {
      const previousOffset = offset;
      const length = endOffset - offset;
      if (length <= 0) {
        throw new FacebookUploadError(
          `Facebook returned non-advancing offsets (${offset}->${endOffset}); aborting session ${sessionId}`,
          { phase: 'transfer', code: 'FB_UPLOAD_STALLED' }
        );
      }
      const buffer = await readChunk(fileHandle, offset, length, fileSize);
      const res = await sendMultipartChunk(
        edge,
        {
          upload_phase: 'transfer',
          upload_session_id: sessionId,
          start_offset: offset,
          access_token: pageAccessToken,
        },
        buffer,
        timeoutMs
      );
      offset = Number.isFinite(res.start_offset) ? res.start_offset : endOffset;
      endOffset = Number.isFinite(res.end_offset)
        ? res.end_offset
        : Math.min(offset + chunkSizeBytes, fileSize);
      if (offset <= previousOffset) {
        throw new FacebookUploadError(
          `Facebook transfer did not advance past offset ${previousOffset}; aborting session ${sessionId}`,
          { phase: 'transfer', code: 'FB_UPLOAD_STALLED' }
        );
      }
      log(`transfer progress: ${offset}/${fileSize}B (${Math.round((offset / fileSize) * 100)}%)`);
    }
  } finally {
    await fileHandle.close();
  }

  const finishParams = { upload_phase: 'finish', upload_session_id: sessionId, access_token: pageAccessToken };
  if (title) finishParams.title = title;
  if (description) finishParams.description = description;
  if (scheduledPublishTime) {
    finishParams.published = false;
    finishParams.scheduled_publish_time = scheduledPublishTime;
  }
  const finish = await graphRequest('POST', edge, { params: finishParams, timeoutMs, phase: 'finish' });
  log(
    `finish ok: videoId=${finish.video_id || sessionId}` +
      `${scheduledPublishTime ? ` scheduled for ${new Date(scheduledPublishTime * 1000).toISOString()}` : ''}`
  );

  const postId = finish.post_id || finish.id || null;
  return {
    videoId: finish.video_id || sessionId,
    postId,
    permalink: postId ? `https://www.facebook.com/${postId}` : null,
    scheduledPublishTime: scheduledPublishTime || null,
    raw: finish,
  };
}

// ─────────────────────────────────── reels ─────────────────────────────────

/**
 * Upload one raw binary chunk to the rupload host (resumable protocol).
 * Headers per Meta docs: Authorization: OAuth <token>, offset, file_size.
 */
async function sendRuploaChunk(uploadUrl, buffer, offset, fileSize, pageAccessToken, timeoutMs) {
  let lastError;
  for (let attempt = 1; attempt <= MAX_CHUNK_SEND_ATTEMPTS; attempt++) {
    try {
      const response = await axios.post(uploadUrl, buffer, {
        headers: {
          Authorization: `OAuth ${pageAccessToken}`,
          offset: String(offset),
          file_size: String(fileSize),
          'Content-Type': 'application/octet-stream',
        },
        timeout: timeoutMs,
        validateStatus: null,
        maxBodyLength: Infinity,
      });
      const body = response.data || {};
      if (response.status >= 400 || body.error) {
        throw graphError('transfer', response.status, body);
      }
      return body;
    } catch (error) {
      lastError = error instanceof FacebookUploadError
        ? error
        : new FacebookUploadError(
            `Facebook reel chunk upload transport failure (${error.code || error.message})`,
            { phase: 'transfer', code: 'FB_TRANSPORT_ERROR', cause: error }
          );
      const isTransport = lastError.code === 'FB_TRANSPORT_ERROR';
      const isServerFault = lastError.status !== undefined && lastError.status >= 500;
      if (!isTransport && !isServerFault) throw lastError;
      if (attempt < MAX_CHUNK_SEND_ATTEMPTS) {
        const delayMs = 1000 * attempt;
        log(`reel chunk failed at offset ${offset} (attempt ${attempt}), retrying in ${delayMs}ms: ${lastError.message}`);
        await sleep(delayMs);
      }
    }
  }
  throw lastError;
}

async function waitForReelReady(videoId, pageAccessToken, timeoutMs) {
  const { timeoutMs: requestTimeout } = getGraphConfig();
  const deadline = Date.now() + timeoutMs;
  let lastStatus = 'unknown';
  while (Date.now() < deadline) {
    const body = await graphRequest('GET', videoId, {
      params: { fields: 'status', access_token: pageAccessToken },
      timeoutMs: requestTimeout,
      phase: 'status',
    });
    const status = (body.status && (body.status.video_status || body.status.status)) || body.status;
    if (typeof status === 'string') lastStatus = status;
    if (lastStatus === 'ready' || lastStatus === 'published') {
      log(`reel processing ok: videoId=${videoId} status=${lastStatus}`);
      return lastStatus;
    }
    if (lastStatus === 'error') {
      const detail = body.status && (body.status.error || body.status.processing_phase);
      throw new FacebookUploadError(
        `Facebook reel ${videoId} failed processing${detail ? `: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`,
        { phase: 'status', code: 'FB_REEL_PROCESSING_ERROR' }
      );
    }
    await sleep(5000);
  }
  // Still processing server-side: the publish has been accepted, so don't fail
  // the job. Surface the state so callers can log it.
  log(`reel still processing after ${Math.round(timeoutMs / 1000)}s (status=${lastStatus}); publish accepted`);
  return lastStatus;
}

async function uploadReel({ filePath, fileSize, pageId, pageAccessToken, title, description, scheduledPublishTime }) {
  const { ruploadBase, version, chunkSizeBytes, timeoutMs, reelStatusTimeoutMs } = getGraphConfig();
  const edge = `${pageId}/video_reels`;

  // Phase 1: start. Meta requires upload_phase (not upload_type) here.
  const start = await graphRequest('POST', edge, {
    params: {
      upload_phase: 'start',
      file_size: fileSize,
      access_token: pageAccessToken,
    },
    timeoutMs,
    phase: 'start',
  });
  const videoId = start.video_id;
  if (!videoId) {
    throw new FacebookUploadError(
      `Facebook reel start did not return video_id: ${JSON.stringify(start).slice(0, 300)}`,
      { phase: 'start', code: 'FB_NO_SESSION_ID' }
    );
  }
  // Prefer the upload URL the API hands back; fall back to the documented form
  // (no page id in the path: /video-upload/{version}/{video-id}).
  const uploadUrl = start.upload_url ||
    `${ruploadBase}/video-upload/${version}/${videoId}`;
  log(`reel start ok: videoId=${videoId}, size=${fileSize}B`);

  // Phase 2: raw binary chunks via rupload (resumable offsets)
  const fileHandle = await fs.open(filePath, 'r');
  try {
    let offset = 0;
    while (offset < fileSize) {
      const length = Math.min(chunkSizeBytes, fileSize - offset);
      const buffer = await readChunk(fileHandle, offset, length, fileSize);
      await sendRuploaChunk(uploadUrl, buffer, offset, fileSize, pageAccessToken, timeoutMs);
      offset += length;
      log(`reel transfer progress: ${offset}/${fileSize}B (${Math.round((offset / fileSize) * 100)}%)`);
    }
  } finally {
    await fileHandle.close();
  }

  // Phase 3: finish + publish (or schedule)
  const finishParams = {
    upload_phase: 'finish',
    video_id: videoId,
    video_state: scheduledPublishTime ? 'SCHEDULED' : 'PUBLISHED',
    access_token: pageAccessToken,
  };
  if (scheduledPublishTime) finishParams.scheduled_publish_time = scheduledPublishTime;
  if (title) finishParams.title = title;
  if (description) finishParams.description = description;
  const finish = await graphRequest('POST', edge, {
    params: finishParams,
    timeoutMs,
    phase: 'finish',
  });
  if (finish.success === false) {
    throw new FacebookUploadError(
      `Facebook reel finish reported success=false: ${JSON.stringify(finish).slice(0, 300)}`,
      { phase: 'finish', code: 'FB_FINISH_REJECTED' }
    );
  }
  log(
    `reel finish ok: videoId=${videoId}` +
      `${scheduledPublishTime ? ` scheduled for ${new Date(scheduledPublishTime * 1000).toISOString()}` : ''}`
  );

  const finalStatus = await waitForReelReady(videoId, pageAccessToken, reelStatusTimeoutMs);
  const permalink = await fetchPermalink(videoId, pageAccessToken, timeoutMs);
  return {
    videoId,
    postId: finish.post_id || finish.id || null,
    status: finalStatus,
    permalink,
    scheduledPublishTime: scheduledPublishTime || null,
    raw: finish,
  };
}

// ────────────────────────────────── public ────────────────────────────────

/**
 * Publish a rendered MP4 to a Facebook page.
 *
 * @param {object} options
 * @param {string} options.filePath          Absolute path of the MP4.
 * @param {string} options.pageId            Target page id.
 * @param {string} options.pageAccessToken   Page access token with pages_manage_posts.
 * @param {"reel"|"video"} options.postType  reels vs standard video.
 * @param {string} [options.title]           Post title (standard video and reels).
 * @param {string} [options.description]     Caption.
 * @param {number|string} [options.scheduledPublishTime]  unix seconds or ISO date;
 *        omit/empty to publish immediately.
 * @returns {Promise<{videoId: string, postId: string|null, status?: string, permalink?: string|null, scheduledPublishTime?: number|null, raw: object}>}
 */
async function uploadVideoToFacebook(options = {}) {
  const { filePath, pageId, pageAccessToken, postType, title, description } = options;
  const scheduledPublishTime = normalizeScheduledPublishTime(options.scheduledPublishTime);

  if (!filePath || !pageId || !pageAccessToken) {
    throw new FacebookUploadError(
      'uploadVideoToFacebook requires filePath, pageId and pageAccessToken',
      { phase: 'pre-start', code: 'FB_INVALID_PARAMS', retryable: false }
    );
  }
  const type = normalizePostType(postType);
  const stat = await getFileInfo(filePath);
  if (stat.size === 0) {
    throw new FacebookUploadError(
      `Rendered video file is empty: "${filePath}"`,
      { phase: 'pre-start', code: 'FB_EMPTY_FILE', retryable: false }
    );
  }

  const common = {
    filePath,
    fileSize: stat.size,
    pageId: String(pageId),
    pageAccessToken,
    title,
    description,
    scheduledPublishTime,
  };
  return type === 'reel' ? uploadReel(common) : uploadStandardVideo(common);
}

module.exports = {
  FacebookUploadError,
  NON_RETRYABLE_FB_ERROR_CODES,
  getGraphConfig,
  graphRequest,
  normalizePostType,
  normalizeScheduledPublishTime,
  uploadVideoToFacebook,
};
