'use strict';

/**
 * Direct YouTube Shorts publisher (YouTube Data API v3, resumable upload).
 *
 * Flow:
 *   1. POST https://oauth2.googleapis.com/token
 *        grant_type=refresh_token -> short-lived access token
 *   2. POST /upload/youtube/v3/videos?part=snippet,status&uploadType=resumable
 *        with JSON metadata and X-Upload-Content-Length -> Location header
 *   3. PUT the MP4 in 8 MiB chunks with Content-Range to that Location
 *        308 = continue, 200/201 = published
 *
 * Scheduling uses `status.privacyStatus: "private"` plus `status.publishAt`.
 * YouTube silently ignores publishAt without private, so both are always set
 * together. Immediate uploads are public. `#shorts` is added to the title and
 * description when the caller did not include it.
 *
 * Environment:
 *   YOUTUBE_CLIENT_ID / YOUTUBE_CLIENT_SECRET / YOUTUBE_REFRESH_TOKEN
 *   YOUTUBE_OAUTH_URL / YOUTUBE_UPLOAD_URL  (overrides, useful for tests)
 *   YOUTUBE_CHUNK_SIZE_BYTES / YOUTUBE_TIMEOUT_MS
 *
 * The HTTP client is injectable (`httpClient.request(config)`), which keeps the
 * whole protocol testable without a live Google account.
 */

const fs = require('fs').promises;
const axios = require('axios');
const { normalizeScheduledPublishTime } = require('./facebookUploader');

const DEFAULT_OAUTH_URL = 'https://oauth2.googleapis.com/token';
const DEFAULT_UPLOAD_URL = 'https://www.googleapis.com/upload/youtube/v3/videos';
const YOUTUBE_UPLOAD_SCOPE = 'https://www.googleapis.com/auth/youtube.upload';
const DEFAULT_CHUNK_SIZE_BYTES = 8 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 120000;
const MAX_CHUNK_SEND_ATTEMPTS = 3;
const MAX_TITLE = 100;
const MAX_DESCRIPTION = 5000;
const SHORTS_TAG = '#shorts';

class YouTubeUploadError extends Error {
  /**
   * @param {string} message
   * @param {object} [options]
   * @param {string} [options.phase]      "credentials" | "initiate" | "transfer" | "pre-start"
   * @param {string} [options.code]       Stable machine-readable code.
   * @param {number} [options.status]     HTTP status returned by Google.
   * @param {string} [options.reason]     Google error reason, when available.
   * @param {boolean} [options.retryable] Defaults to true (transport/5xx).
   * @param {Error} [options.cause]
   */
  constructor(message, options = {}) {
    super(message);
    this.name = 'YouTubeUploadError';
    this.phase = options.phase || 'unknown';
    this.code = options.code || 'YT_UPLOAD_ERROR';
    if (options.status !== undefined) this.status = options.status;
    if (options.reason !== undefined) this.reason = options.reason;
    this.retryable = options.retryable !== false;
    if (options.cause !== undefined) this.cause = options.cause;
  }
}

function log(message, extra) {
  const suffix = extra !== undefined ? ` ${extra}` : '';
  console.log(`[youtubeUploader] ${new Date().toISOString()} ${message}${suffix}`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function numEnv(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function getYouTubeConfig() {
  return {
    oauthUrl: String(process.env.YOUTUBE_OAUTH_URL || DEFAULT_OAUTH_URL).replace(/\/+$/, ''),
    uploadUrl: String(process.env.YOUTUBE_UPLOAD_URL || DEFAULT_UPLOAD_URL).replace(/\/+$/, ''),
    chunkSizeBytes: numEnv('YOUTUBE_CHUNK_SIZE_BYTES', DEFAULT_CHUNK_SIZE_BYTES),
    timeoutMs: numEnv('YOUTUBE_TIMEOUT_MS', DEFAULT_TIMEOUT_MS),
  };
}

/** Keep the same 10-minute .. 29-day window as the Facebook paths. */
function normalizeYouTubeSchedule(value) {
  if (value === undefined || value === null || value === '') return null;
  try {
    return normalizeScheduledPublishTime(value);
  } catch (error) {
    throw new YouTubeUploadError(error.message, {
      phase: 'pre-start',
      code: 'YT_INVALID_SCHEDULE',
      retryable: false,
      cause: error,
    });
  }
}

/**
 * Build the `videos.insert` metadata body.
 * @returns {{snippet: object, status: object}}
 */
function buildYouTubeMetadata({ title, description, scheduledPublishTime, fileName } = {}) {
  const scheduled = Boolean(scheduledPublishTime);
  const needsTag = !String(title || '').toLowerCase().includes(SHORTS_TAG);

  let safeTitle = String(title || fileName || 'YouTube Short').trim().replace(/\s+/g, ' ');
  if (needsTag) {
    safeTitle = `${safeTitle.slice(0, MAX_TITLE - SHORTS_TAG.length - 1).trimEnd()} ${SHORTS_TAG}`;
  }
  safeTitle = safeTitle.slice(0, MAX_TITLE) || `YouTube Short ${SHORTS_TAG}`;

  const needsDescriptionTag = !String(description || '').toLowerCase().includes(SHORTS_TAG);
  const descriptionLimit = needsDescriptionTag ? MAX_DESCRIPTION - SHORTS_TAG.length - 2 : MAX_DESCRIPTION;
  let safeDescription = String(description || '').trim().slice(0, descriptionLimit);
  if (needsDescriptionTag) {
    safeDescription = `${safeDescription}${safeDescription ? '\n\n' : ''}${SHORTS_TAG}`;
  }

  const tags = [...String(description || '').matchAll(/#([^\s#]+)/g)]
    .map((match) => match[1])
    .filter(Boolean)
    .slice(0, 10);
  if (!tags.some((tag) => tag.toLowerCase() === 'shorts')) tags.unshift('shorts');

  return {
    snippet: {
      title: safeTitle,
      description: safeDescription,
      categoryId: '22', // People & Blogs
      tags,
    },
    status: {
      privacyStatus: scheduled ? 'private' : 'public',
      ...(scheduled
        ? { publishAt: new Date(scheduledPublishTime * 1000).toISOString() }
        : {}),
      selfDeclaredMadeForKids: false,
      embeddable: true,
    },
  };
}

/** Extract a Google error reason without ever echoing credentials. */
function errorReason(body) {
  const top = body && body.error;
  if (!top) return undefined;
  if (typeof top === 'string') return top;
  if (Array.isArray(top.errors) && top.errors[0] && top.errors[0].reason) {
    return String(top.errors[0].reason);
  }
  return top.reason ? String(top.reason) : undefined;
}

/**
 * 4xx responses will not succeed on retry with the same inputs (auth, quota,
 * invalid metadata). 429 and 5xx are transient.
 */
function retryableHttpStatus(status) {
  if (status === 429) return true;
  return !(status >= 400 && status < 500);
}

function httpFailure(phase, status, body) {
  const reason = errorReason(body);
  const message =
    `YouTube ${phase} request failed (HTTP ${status}${reason ? `, reason ${reason}` : ''}): ` +
    (body && typeof body.error === 'object' && body.error.message
      ? body.error.message
      : 'no message in response body');
  return new YouTubeUploadError(message, {
    phase,
    status,
    reason,
    code: 'YT_HTTP_ERROR',
    retryable: retryableHttpStatus(status),
  });
}

/**
 * Exchange the long-lived refresh token for an access token.
 * Credentials can be passed explicitly (tests) or come from the environment.
 */
async function refreshYouTubeAccessToken(options = {}) {
  const httpClient = options.httpClient || axios;
  const { oauthUrl, timeoutMs } = getYouTubeConfig();
  const clientId = options.clientId || process.env.YOUTUBE_CLIENT_ID;
  const clientSecret = options.clientSecret || process.env.YOUTUBE_CLIENT_SECRET;
  const refreshToken = options.refreshToken || process.env.YOUTUBE_REFRESH_TOKEN;

  if (!clientId || !clientSecret || !refreshToken) {
    throw new YouTubeUploadError(
      'YouTube is not connected: set YOUTUBE_CLIENT_ID, YOUTUBE_CLIENT_SECRET and ' +
        'YOUTUBE_REFRESH_TOKEN (run npm.cmd run yt:token).',
      { phase: 'credentials', code: 'YT_MISSING_CREDENTIALS', retryable: false }
    );
  }

  const url = options.oauthUrl || oauthUrl;
  let response;
  try {
    response = await httpClient.request({
      method: 'POST',
      url,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      data: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        refresh_token: refreshToken,
        grant_type: 'refresh_token',
      }).toString(),
      timeout: timeoutMs,
      validateStatus: null,
    });
  } catch (error) {
    throw new YouTubeUploadError(
      `YouTube token refresh transport failure (${error.code || error.message})`,
      { phase: 'credentials', code: 'YT_TRANSPORT_ERROR', cause: error }
    );
  }

  const body = response.data || {};
  const status = response.status;
  if (status >= 400 || body.error) {
    const reason = errorReason(body);
    const permanent = status === 400 || ['invalid_grant', 'invalid_client', 'unauthorized_client'].includes(reason);
    throw new YouTubeUploadError(
      `YouTube token refresh failed (HTTP ${status}${reason ? `, reason ${reason}` : ''})`,
      {
        phase: 'credentials',
        status,
        reason,
        code: 'YT_TOKEN_REFRESH_FAILED',
        retryable: !permanent,
      }
    );
  }
  if (!body.access_token) {
    throw new YouTubeUploadError('YouTube token refresh returned no access token', {
      phase: 'credentials',
      code: 'YT_NO_ACCESS_TOKEN',
      retryable: false,
    });
  }
  return body.access_token;
}

async function readChunk(fileHandle, start, length, fileSize) {
  const buffer = Buffer.alloc(length);
  const { bytesRead } = await fileHandle.read(buffer, 0, length, start);
  if (bytesRead !== length) {
    throw new YouTubeUploadError(
      `Short read at offset ${start}: expected ${length} bytes, got ${bytesRead} (file size ${fileSize})`,
      { phase: 'transfer', code: 'YT_FILE_READ_ERROR', retryable: false }
    );
  }
  return buffer;
}

function resultFromResponse(response, metadata, scheduledPublishTime) {
  const body = response.data || {};
  const videoId = body.id;
  if (!videoId) {
    throw new YouTubeUploadError(
      `YouTube upload finished without a video id: ${JSON.stringify(body).slice(0, 300)}`,
      { phase: 'transfer', code: 'YT_NO_VIDEO_ID', retryable: false }
    );
  }
  return {
    videoId: String(videoId),
    postId: String(videoId),
    permalink: `https://www.youtube.com/shorts/${videoId}`,
    privacyStatus: metadata.status.privacyStatus,
    scheduledPublishTime: scheduledPublishTime || null,
    raw: body,
  };
}

/**
 * A 308 response includes `Range: bytes=0-99` meaning bytes 0..99 were stored,
 * so the next offset is the second number + 1 (not the first).
 */
function resumedOffset(response, fallback) {
  const headers = response.headers || {};
  const range = headers.range || headers.Range;
  const match = /bytes\s*=\s*\d+-(\d+)/.exec(String(range || ''));
  return match ? Number(match[1]) + 1 : fallback;
}

/**
 * Publish an MP4 as a YouTube Short.
 *
 * @param {object} options
 * @param {string} options.filePath           Absolute path of the MP4.
 * @param {string} [options.title]
 * @param {string} [options.description]
 * @param {number|string} [options.scheduledPublishTime] unix seconds / ISO date.
 * @param {string} [options.accessToken]      Pre-refreshed token (tests/worker).
 * @param {object} [options.httpClient]       Injectable { request(config) } client.
 * @returns {Promise<{videoId, postId, permalink, privacyStatus, scheduledPublishTime, raw}>}
 */
async function uploadVideoToYouTube(options = {}) {
  const { filePath, title, description, httpClient = axios } = options;
  const scheduledPublishTime = normalizeYouTubeSchedule(options.scheduledPublishTime);
  if (!filePath) {
    throw new YouTubeUploadError('uploadVideoToYouTube requires a filePath', {
      phase: 'pre-start',
      code: 'YT_INVALID_PARAMS',
      retryable: false,
    });
  }

  const accessToken = options.accessToken || await refreshYouTubeAccessToken({ httpClient });
  const config = getYouTubeConfig();

  let stat;
  try {
    stat = await fs.stat(filePath);
  } catch (error) {
    throw new YouTubeUploadError(
      `Rendered video file is not readable: "${filePath}" (${error.code || error.message})`,
      { phase: 'pre-start', code: 'YT_FILE_NOT_FOUND', retryable: false, cause: error }
    );
  }
  if (!stat.size) {
    throw new YouTubeUploadError(`Rendered video file is empty: "${filePath}"`, {
      phase: 'pre-start',
      code: 'YT_EMPTY_FILE',
      retryable: false,
    });
  }

  const metadata = buildYouTubeMetadata({
    title,
    description,
    scheduledPublishTime,
    fileName: require('path').basename(filePath),
  });

  // ---- Step 1: initiate a resumable session ----
  let initiation;
  try {
    initiation = await httpClient.request({
      method: 'POST',
      url: config.uploadUrl,
      params: { part: 'snippet,status', uploadType: 'resumable' },
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Type': 'video/mp4',
        'X-Upload-Content-Length': String(stat.size),
      },
      data: JSON.stringify(metadata),
      timeout: config.timeoutMs,
      validateStatus: null,
    });
  } catch (error) {
    throw new YouTubeUploadError(
      `YouTube initiate transport failure (${error.code || error.message})`,
      { phase: 'initiate', code: 'YT_TRANSPORT_ERROR', cause: error }
    );
  }
  if (initiation.status >= 400) throw httpFailure('initiate', initiation.status, initiation.data);

  const headers = initiation.headers || {};
  const sessionUrl = headers.location || headers.Location;
  if (!sessionUrl) {
    throw new YouTubeUploadError('YouTube initiate returned no resumable session URL', {
      phase: 'initiate',
      code: 'YT_NO_SESSION_URL',
      retryable: false,
    });
  }

  log(
    `upload session started: size=${stat.size}B, privacy=${metadata.status.privacyStatus}` +
      (scheduledPublishTime
        ? `, scheduled ${new Date(scheduledPublishTime * 1000).toISOString()}`
        : '')
  );

  // ---- Step 2: resumable chunk transfer ----
  const fileHandle = await fs.open(filePath, 'r');
  try {
    let offset = 0;
    while (offset < stat.size) {
      const end = Math.min(offset + config.chunkSizeBytes, stat.size) - 1;
      const start = offset;
      const buffer = await readChunk(fileHandle, start, end - start + 1, stat.size);
      let nextChunkOffset = null;

      for (let attempt = 1; attempt <= MAX_CHUNK_SEND_ATTEMPTS; attempt++) {
        let response;
        try {
          response = await httpClient.request({
            method: 'PUT',
            url: sessionUrl,
            headers: {
              Authorization: `Bearer ${accessToken}`,
              'Content-Type': 'video/mp4',
              'Content-Length': String(buffer.length),
              'Content-Range': `bytes ${start}-${end}/${stat.size}`,
            },
            data: buffer,
            timeout: config.timeoutMs,
            validateStatus: null,
            maxBodyLength: Infinity,
            maxContentLength: Infinity,
          });
        } catch (error) {
          if (attempt === MAX_CHUNK_SEND_ATTEMPTS) {
            throw new YouTubeUploadError(
              `YouTube transfer transport failure at offset ${start} (${error.code || error.message})`,
              { phase: 'transfer', code: 'YT_TRANSPORT_ERROR', cause: error }
            );
          }
          await sleep(1000 * attempt);
          // eslint-disable-next-line no-continue
          continue;
        }

        const status = response.status;
        if (status === 308 || status === 309) {
          const next = resumedOffset(response, start);
          if (next > start && next < stat.size) {
            // Google confirmed bytes up to `next - 1`; resume from there with a
            // fresh Content-Range instead of re-sending the acknowledged bytes.
            nextChunkOffset = next;
            break;
          }
          if (attempt === MAX_CHUNK_SEND_ATTEMPTS) {
            throw new YouTubeUploadError(
              `YouTube resumable upload stalled at offset ${start}`,
              { phase: 'transfer', code: 'YT_UPLOAD_STALLED' }
            );
          }
          // eslint-disable-next-line no-continue
          continue;
        }

        if (status >= 200 && status < 300) {
          const result = resultFromResponse(response, metadata, scheduledPublishTime);
          log(`finish ok: videoId=${result.videoId}${scheduledPublishTime ? ' (scheduled)' : ''}`);
          return result;
        }

        const failure = httpFailure('transfer', status, response.data);
        if (!failure.retryable || attempt === MAX_CHUNK_SEND_ATTEMPTS) throw failure;
        log(`transfer failed at offset ${start} (attempt ${attempt}), retrying: ${failure.message}`);
        await sleep(1000 * attempt);
      }

      offset = nextChunkOffset === null ? end + 1 : nextChunkOffset;
    }
  } finally {
    await fileHandle.close();
  }

  throw new YouTubeUploadError('YouTube resumable upload ended without a published video id', {
    phase: 'transfer',
    code: 'YT_UPLOAD_INCOMPLETE',
    retryable: true,
  });
}

module.exports = {
  YouTubeUploadError,
  YOUTUBE_UPLOAD_SCOPE,
  DEFAULT_OAUTH_URL,
  DEFAULT_UPLOAD_URL,
  getYouTubeConfig,
  normalizeYouTubeSchedule,
  buildYouTubeMetadata,
  refreshYouTubeAccessToken,
  uploadVideoToYouTube,
};
