'use strict';

/**
 * Client wrapper for a self-hosted MoneyPrinterTurbo (FastAPI) microservice.
 *
 * Service reference: https://github.com/harry0703/MoneyPrinterTurbo
 * Endpoints used (mounted under /api/v1):
 *   - POST /api/v1/videos          -> { status, message, data: { task_id } }
 *   - GET  /api/v1/tasks/{task_id} -> { status, message, data: { task_id, state,
 *                                       progress, videos: [...], failed_stage, error } }
 *
 * Task states: 1 = completed, -1 = failed, anything else = still running.
 *
 * Environment:
 *   MPT_API_URL    Base URL of the service (default: http://localhost:8080)
 *   MPT_API_KEY    Optional API key, sent as the `x-api-key` header
 *   MPT_TIMEOUT_MS Optional per-request timeout in ms (default: 30000)
 *   MPT_TASKS_DIR  Optional absolute path to the service's `storage/tasks`
 *                  directory. When set, returned `/tasks/<id>/file.mp4`
 *                  artifact URIs are resolved to local filesystem paths.
 */

const axios = require('axios');
const path = require('path');

const DEFAULT_API_URL = 'http://localhost:8080';
const API_PREFIX = '/api/v1';
const DEFAULT_VOICE_NAME = 'en-US-ChristopherNeural';
const DEFAULT_REQUEST_TIMEOUT_MS = 30000;
const VALID_VIDEO_ASPECTS = new Set(['16:9', '9:16', '1:1']);

/**
 * Error type thrown for all moneyPrinterClient failures. `code` is stable and
 * machine-readable; the message is for humans. `cause` holds the original
 * axios/underlying error when one exists.
 */
class MoneyPrinterError extends Error {
  constructor(message, options = {}) {
    super(message);
    this.name = 'MoneyPrinterError';
    this.code = options.code || 'MPT_ERROR';
    if (options.taskId !== undefined) this.taskId = options.taskId;
    if (options.status !== undefined) this.status = options.status;
    if (options.cause !== undefined) this.cause = options.cause;
  }
}

function getBaseUrl() {
  const raw = process.env.MPT_API_URL || DEFAULT_API_URL;
  return String(raw).trim().replace(/\/+$/, '');
}

function buildHeaders() {
  const headers = { 'Content-Type': 'application/json' };
  const apiKey = process.env.MPT_API_KEY;
  if (apiKey) {
    headers['x-api-key'] = apiKey;
  }
  return headers;
}

function createClient() {
  const timeoutMs = Number(process.env.MPT_TIMEOUT_MS);
  return axios.create({
    baseURL: getBaseUrl(),
    timeout: Number.isFinite(timeoutMs) && timeoutMs > 0
      ? timeoutMs
      : DEFAULT_REQUEST_TIMEOUT_MS,
    headers: buildHeaders(),
    // MoneyPrinterTurbo returns a JSON envelope for both success and error
    // cases; never let axios parse it as text.
    responseType: 'json',
    // Task submissions and status reads are idempotent-safe GET/POSTs against
    // a local service; no redirect/auth dance needed.
    maxRedirects: 0,
    validateStatus: null, // surface non-2xx ourselves for better error context
  });
}

/**
 * Build a readable description from an axios failure, including the FastAPI
 * error body shape: { status, message } or { detail }.
 */
function describeAxiosError(error) {
  if (error.response) {
    const body = error.response.data || {};
    let detail = body.message || body.error || '';
    if (!detail && body.detail) {
      detail = typeof body.detail === 'string'
        ? body.detail
        : JSON.stringify(body.detail);
    }
    const suffix = detail ? `: ${detail}` : '';
    return `HTTP ${error.response.status} from MoneyPrinterTurbo${suffix}`;
  }
  if (error.request) {
    const reason = error.code || error.message || 'unknown transport error';
    return `No response from MoneyPrinterTurbo at ${getBaseUrl()} (${reason})`;
  }
  return error.message;
}

function toMoneyPrinterError(error, message, options = {}) {
  if (error instanceof MoneyPrinterError) {
    return error;
  }
  return new MoneyPrinterError(`${message}: ${describeAxiosError(error)}`, {
    ...options,
    cause: error,
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Validate the caller-supplied params against the server-side Pydantic schema
 * (TaskVideoRequest) so obvious mistakes fail locally instead of as HTTP 400s.
 */
function buildVideoPayload(videoParams = {}) {
  const {
    video_subject,
    video_aspect = '9:16',
    voice_name = DEFAULT_VOICE_NAME,
    subtitle_enabled = true,
    ...extra
  } = videoParams;

  if (typeof video_subject !== 'string' || video_subject.trim() === '') {
    throw new MoneyPrinterError(
      'requestVideoGeneration: "video_subject" is required and must be a non-empty string',
      { code: 'MPT_INVALID_PARAMS' }
    );
  }
  if (!VALID_VIDEO_ASPECTS.has(video_aspect)) {
    throw new MoneyPrinterError(
      `requestVideoGeneration: "video_aspect" must be one of ${[...VALID_VIDEO_ASPECTS].join(', ')} (got "${video_aspect}")`,
      { code: 'MPT_INVALID_PARAMS' }
    );
  }
  if (typeof subtitle_enabled !== 'boolean') {
    throw new MoneyPrinterError(
      'requestVideoGeneration: "subtitle_enabled" must be a boolean',
      { code: 'MPT_INVALID_PARAMS' }
    );
  }

  return {
    video_subject: video_subject.trim(),
    video_aspect,
    voice_name,
    subtitle_enabled,
    ...extra, // pass through optional knobs (video_count, bgm_type, ...)
  };
}

/**
 * Submit a video generation task.
 *
 * @param {object} videoParams
 * @param {string} videoParams.video_subject       Topic of the video (required).
 * @param {"9:16"|"16:9"} [video_aspect]           Aspect ratio (default "9:16").
 * @param {string} [voice_name]                    TTS voice (default "en-US-ChristopherNeural").
 * @param {boolean} [subtitle_enabled]             Render subtitles (default true).
 * @returns {Promise<string>} The created task_id.
 */
async function requestVideoGeneration(videoParams) {
  const payload = buildVideoPayload(videoParams);

  let response;
  try {
    response = await createClient().post(`${API_PREFIX}/videos`, payload);
  } catch (error) {
    throw toMoneyPrinterError(
      error,
      'requestVideoGeneration: failed to submit video generation task'
    );
  }

  const body = response.data || {};
  if (response.status !== 200 || body.status !== 200) {
    throw new MoneyPrinterError(
      `requestVideoGeneration: task submission rejected — ${describeAxiosError({ response })}`,
      { code: 'MPT_SUBMIT_FAILED', status: response.status }
    );
  }

  const taskId = body.data && body.data.task_id;
  if (!taskId || typeof taskId !== 'string') {
    throw new MoneyPrinterError(
      `requestVideoGeneration: unexpected response, "data.task_id" missing — ${JSON.stringify(body).slice(0, 300)}`,
      { code: 'MPT_UNEXPECTED_RESPONSE' }
    );
  }
  return taskId;
}

/**
 * Extract the rendered MP4 path from a completed task payload.
 *
 * The service reports artifacts as either:
 *   - legacy/direct: an absolute local path or a "video_file" field
 *   - current:       "videos": ["/tasks/<task_id>/final-1.mp4"]
 *                    (absolute URL when an `endpoint` is configured server-side)
 *
 * When MPT_TASKS_DIR is configured, "/tasks/..." URIs are mapped onto the
 * local filesystem so downstream Node code can read the file directly.
 */
function extractVideoFilePath(task) {
  const taskId = task && task.task_id;
  const raw =
    (task && task.video_file) ||
    (task && Array.isArray(task.videos) && task.videos[0]) ||
    '';

  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new MoneyPrinterError(
      `pollTaskCompletion: task ${taskId || '(unknown)'} completed but the response contained no video output (videos=${JSON.stringify(task && task.videos)})`,
      { code: 'MPT_NO_VIDEO_OUTPUT', taskId }
    );
  }

  let filePath = raw.trim();
  if (/^https?:\/\//i.test(filePath)) {
    try {
      filePath = new URL(filePath).pathname;
    } catch {
      // keep the raw string if URL parsing somehow fails
    }
  }
  filePath = filePath.replace(/\/+$/, '');

  if (!filePath.startsWith('/tasks/')) {
    // Not a task-artifact URI — assume the service already returned a usable
    // path (e.g. an absolute local path from an older server version).
    return filePath;
  }

  const tasksDir = process.env.MPT_TASKS_DIR;
  if (tasksDir) {
    const relativeParts = filePath
      .replace(/^\/tasks\//, '')
      .split('/')
      .filter(Boolean);
    return path.join(tasksDir, ...relativeParts);
  }
  return filePath;
}

/**
 * Poll a task until it completes or fails.
 *
 * Transient transport errors (connection resets while the render is running)
 * are tolerated and retried within the attempt budget; definitive rejections
 * (401 bad API key, 404 unknown task) fail immediately.
 *
 * @param {string} taskId       Task id returned by requestVideoGeneration.
 * @param {number} [intervalMs] Delay between polls (default 5000).
 * @param {number} [maxAttempts] Max polls before timing out (default 60).
 * @returns {Promise<string>} Absolute local path of the rendered MP4.
 */
async function pollTaskCompletion(taskId, intervalMs = 5000, maxAttempts = 60) {
  if (typeof taskId !== 'string' || taskId.trim() === '') {
    throw new MoneyPrinterError(
      'pollTaskCompletion: "taskId" is required and must be a non-empty string',
      { code: 'MPT_INVALID_PARAMS' }
    );
  }
  const interval = Math.max(0, Number(intervalMs) || 0);
  const attempts = Math.max(1, Number(maxAttempts) || 1);
  const client = createClient();
  const id = taskId.trim();

  let lastError = null;

  for (let attempt = 1; attempt <= attempts; attempt++) {
    let response;
    try {
      response = await client.get(`${API_PREFIX}/tasks/${encodeURIComponent(id)}`);
    } catch (error) {
      lastError = toMoneyPrinterError(
        error,
        `pollTaskCompletion: failed to query task ${id} (attempt ${attempt}/${attempts})`,
        { taskId: id }
      );
      if (lastError.code === 'MPT_ERROR' && error.response) {
        const status = error.response.status;
        // The task will never appear/authenticate later — retrying is futile.
        if (status === 401 || status === 403 || status === 404) {
          throw lastError;
        }
      }
      if (attempt < attempts) {
        await sleep(interval);
        continue;
      }
      throw lastError;
    }

    const body = response.data || {};
    if (response.status !== 200 || body.status !== 200) {
      const description = describeAxiosError({ response });
      const status = response.status;
      if (status === 401 || status === 403 || status === 404) {
        throw new MoneyPrinterError(
          `pollTaskCompletion: query for task ${id} failed definitively — ${description}`,
          { code: 'MPT_QUERY_FAILED', taskId: id, status }
        );
      }
      lastError = new MoneyPrinterError(
        `pollTaskCompletion: query for task ${id} returned ${description} (attempt ${attempt}/${attempts})`,
        { code: 'MPT_QUERY_FAILED', taskId: id, status }
      );
      if (attempt < attempts) {
        await sleep(interval);
        continue;
      }
      throw lastError;
    }

    lastError = null;
    const task = body.data || {};
    const state = Number(task.state);

    if (state === 1) {
      return extractVideoFilePath({ ...task, task_id: id });
    }

    if (state === -1) {
      const stage = task.failed_stage ? ` during "${task.failed_stage}" stage` : '';
      const reason =
        task.error ||
        task.error_message ||
        task.message ||
        'no error message provided by the service';
      throw new MoneyPrinterError(
        `pollTaskCompletion: task ${id} failed${stage}: ${reason}`,
        { code: 'MPT_TASK_FAILED', taskId: id }
      );
    }

    // state === 0 (queued) / 4 (processing) etc. — keep polling.
    if (attempt < attempts) {
      await sleep(interval);
    }
  }

  const waitedMs = attempts * interval;
  throw new MoneyPrinterError(
    `pollTaskCompletion: timed out waiting for task ${id} after ${attempts} polls ` +
      `(~${Math.round(waitedMs / 1000)}s at ${interval}ms interval). The task may still be running — ` +
      `re-query GET ${getBaseUrl()}${API_PREFIX}/tasks/${id} to check its final state.`,
    { code: 'MPT_POLL_TIMEOUT', taskId: id }
  );
}

module.exports = {
  MoneyPrinterError,
  requestVideoGeneration,
  pollTaskCompletion,
  // exposed for tooling/tests; not part of the required public surface
  extractVideoFilePath,
};
