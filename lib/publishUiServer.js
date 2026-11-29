'use strict';

/**
 * Local publishing UI server: static single-page app + JSON API.
 *
 * Endpoints
 *   GET  /                          the app
 *   GET  /api/pages                 pages from config/pages.json (+ hasToken)
 *   POST /api/pages/:id/token       { token } verify then save to .env
 *   GET  /api/videos                rendered MP4s in the MPT tasks folder
 *   GET  /api/videos/:id/preview    video stream (Range supported)
 *   POST /api/publish               { taskId, pageId?, platform?, postType,
 *                                     title, description, scheduleAt }
 *   POST /api/generate              { mode, pageId?, platform?, topic|ayah,
 *                                     title?, description?, scheduleAt }
 *   GET  /api/jobs/:id              live BullMQ state for a publish job
 *   GET  /api/history?limit=50      publishing log, newest first
 *   GET  /api/queue                 queue counts for the header
 *   GET  /healthz
 *
 * Everything is injected (pages, videos, history, enqueue, jobStatus) so the
 * whole API can be smoke-tested without Redis or Facebook.
 */

const http = require('http');
const fs = require('fs');
const fsp = require('fs').promises;
const path = require('path');
const { normalizePostType, normalizeScheduledPublishTime } = require('./facebookUploader');
const { normalizePlatform, normalizeYouTubePostType } = require('./platform');

const MAX_BODY_BYTES = 1024 * 1024;
const MAX_TITLE = 255;
const MAX_DESCRIPTION = 10000;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.mp4': 'video/mp4',
};

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.statusCode = status;
  }
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body, null, 2);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

/**
 * Scheduled posts are accepted by Facebook/YouTube before they go live, so the
 * log records "scheduled" at upload time. Once the slot has passed, show it as
 * published; the original timestamp stays in scheduledPublishTime.
 * Storage stays append-only — this is display-only normalization.
 */
function resolveScheduledStatus(entry, nowMs = Date.now()) {
  if (!entry || entry.status !== 'scheduled') return entry;
  const at = Number(entry.scheduledPublishTime);
  if (!Number.isFinite(at) || at <= 0 || at * 1000 > nowMs) return entry;
  return {
    ...entry,
    status: 'published',
    publishedAt: entry.scheduledPublishTime,
    originallyScheduled: true,
  };
}

async function readJsonBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, 'request body is too large');
    chunks.push(chunk);
  }
  if (size === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'request body is not valid JSON');
  }
}

function cleanText(value, maxLength) {
  if (value === undefined || value === null) return undefined;
  const text = String(value).trim();
  if (!text) return undefined;
  if (text.length > maxLength) {
    throw new HttpError(400, `text is too long (max ${maxLength} characters)`);
  }
  return text;
}

/** Map library/uploader/registry errors onto HTTP status codes. */
function errorStatus(error) {
  if (error instanceof HttpError) return error.statusCode;
  if (error && Number.isInteger(error.statusCode)) return error.statusCode;
  if (error && error.name === 'FacebookUploadError') return 400;
  if (error && error.name === 'YouTubeUploadError') return 400;
  if (error && error.name === 'UnrecoverableError') return 400;
  return 500;
}

function sendError(res, error, logger) {
  const status = errorStatus(error);
  if (status >= 500) logger.error(`[publishUi] ${error.stack || error.message}`);
  sendJson(res, status, {
    error: error.message || 'internal error',
    ...(error.code ? { code: error.code } : {}),
    ...(error.fbErrorCode ? { fbErrorCode: error.fbErrorCode } : {}),
  });
}

function contentTypeFor(filePath) {
  return MIME_TYPES[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
}

function createPublishUiServer(options) {
  const {
    publicDir,
    pages,
    videos,
    history,
    enqueue,
    buildGeneratePayload = null,
    jobStatus,
    queueCounts,
    triggers = null,
    verifyPageToken,
    autopilot,
    quranAutopilot,
    logger = console,
  } = options;

  const resolvedPublicDir = path.resolve(publicDir);

  async function serveStatic(res, pathname) {
    const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const filePath = path.resolve(resolvedPublicDir, relative);
    if (filePath !== resolvedPublicDir && !filePath.startsWith(resolvedPublicDir + path.sep)) {
      return sendJson(res, 404, { error: 'not found' });
    }
    let stat;
    try {
      stat = await fsp.stat(filePath);
    } catch {
      return sendJson(res, 404, { error: 'not found' });
    }
    if (!stat.isFile()) return sendJson(res, 404, { error: 'not found' });

    res.writeHead(200, {
      'Content-Type': contentTypeFor(filePath),
      'Content-Length': stat.size,
      'Cache-Control': 'no-cache',
    });
    fs.createReadStream(filePath).pipe(res);
  }

  async function serveVideoPreview(res, taskId, method, rangeHeader) {
    const video = await videos.resolve(taskId);

    // In the cloud build, MP4s live in Vercel Blob and the UI has no local copy.
    if (video.url) {
      res.writeHead(302, {
        Location: video.url,
        'Cache-Control': 'no-store',
      });
      return res.end();
    }

    const stat = await fsp.stat(video.filePath);
    const range = rangeHeader;

    res.setHeader('Content-Type', 'video/mp4');
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', 'no-store');

    if (!range) {
      res.writeHead(200, { 'Content-Length': stat.size });
      if (method === 'HEAD') return res.end();
      return fs.createReadStream(video.filePath).pipe(res);
    }

    const match = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
    if (!match) {
      res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
      return res.end();
    }
    const start = match[1] ? Number(match[1]) : 0;
    const end = match[2] ? Math.min(Number(match[2]), stat.size - 1) : stat.size - 1;
    if (start >= stat.size || start > end) {
      res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
      return res.end();
    }
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${stat.size}`,
      'Content-Length': end - start + 1,
    });
    if (method === 'HEAD') return res.end();
    return fs.createReadStream(video.filePath, { start, end }).pipe(res);
  }

  async function handlePublish(req, res) {
    const body = await readJsonBody(req);
    if (!body.taskId) throw new HttpError(400, 'choose a video first');

    const platform = normalizePlatform(body.platform);
    const video = await videos.resolve(body.taskId);
    // YouTube jobs are manual-only and carry no Facebook page credentials.
    const page = platform === 'facebook' ? await pages.resolve(body.pageId) : null;
    const postType = platform === 'youtube'
      ? normalizeYouTubePostType(body.postType)
      : normalizePostType(body.postType);

    const title = cleanText(body.title, MAX_TITLE);
    const description = cleanText(body.description, MAX_DESCRIPTION);

    let scheduledPublishTime = null;
    if (body.scheduleAt) {
      // Throws a permanent uploader error (HTTP 400) outside 10 min .. 29 days.
      scheduledPublishTime = normalizeScheduledPublishTime(body.scheduleAt);
    }

    const payload = {
      platform,
      filePath: video.filePath,
      taskId: video.taskId,
      postType,
      title,
      description,
      scheduledPublishTime,
    };
    if (page) {
      payload.pageId = page.id;
      payload.pageName = page.name;
      payload.pageAccessToken = page.token;
    }

    let job;
    try {
      job = await enqueue(payload);
    } catch (error) {
      throw new HttpError(503, `could not enqueue the job: ${error.message}`);
    }

    const destination = page ? page.name : 'YouTube Shorts';
    logger.log(
      `[publishUi] queued ${postType} for ${destination} (task ${video.taskId}, job ${job.id}` +
        `${scheduledPublishTime ? `, scheduled ${new Date(scheduledPublishTime * 1000).toISOString()}` : ''})`
    );

    sendJson(res, 202, {
      jobId: String(job.id),
      status: scheduledPublishTime ? 'scheduled' : 'queued',
      page: page ? { id: page.id, name: page.name } : null,
      video: { taskId: video.taskId, title: video.title, aspect: video.aspect },
      platform,
      postType,
      scheduledPublishTime,
    });
  }

  async function handleGenerate(req, res) {
    if (!buildGeneratePayload) {
      throw new HttpError(404, 'reel generation is not configured');
    }
    const body = await readJsonBody(req);
    const mode = String(body.mode || 'topic').trim().toLowerCase();
    if (mode !== 'topic' && mode !== 'quran') {
      throw new HttpError(400, 'Reel mode must be "topic" or "quran".');
    }
    const platform = normalizePlatform(body.platform);
    const page = platform === 'facebook' ? await pages.resolve(body.pageId) : null;

    const built = await buildGeneratePayload({
      ...body,
      platform,
      mode,
      topic: body.topic,
      ayah: body.ayah,
      title: body.title,
      description: body.description,
    });

    let scheduledPublishTime = null;
    if (body.scheduleAt) {
      scheduledPublishTime = normalizeScheduledPublishTime(body.scheduleAt);
    }

    const payload = {
      ...built,
      platform,
      scheduledPublishTime,
    };
    if (page) {
      payload.pageId = page.id;
      payload.pageName = page.name;
      payload.pageAccessToken = page.token;
    }

    let job;
    try {
      job = await enqueue(payload);
    } catch (error) {
      throw new HttpError(503, `could not enqueue the job: ${error.message}`);
    }

    const destination = page ? page.name : 'YouTube Shorts';
    logger.log(
      `[publishUi] queued generated ${mode} reel for ${destination} (job ${job.id}` +
        `${scheduledPublishTime ? `, scheduled ${new Date(scheduledPublishTime * 1000).toISOString()}` : ''})`
    );

    sendJson(res, 202, {
      jobId: String(job.id),
      status: scheduledPublishTime ? 'scheduled' : 'queued',
      page: page ? { id: page.id, name: page.name } : null,
      video: {
        taskId: built.taskId || null,
        title: built.title,
        aspect: '9:16',
      },
      platform,
      postType: built.postType || 'reel',
      scheduledPublishTime,
    });
  }

  async function handlePageToken(req, res, pageId) {
    const body = await readJsonBody(req);
    const token = String(body.token || '').trim();
    if (!token) throw new HttpError(400, 'paste a page access token');

    const page = (await pages.list()).find((candidate) => candidate.id === String(pageId));
    if (!page) throw new HttpError(404, `unknown page "${pageId}"`);

    // Verify against Facebook before writing anything to disk.
    const verifiedName = await verifyPageToken(page.id, token);
    const saved = await pages.saveToken(page.id, token);
    logger.log(`[publishUi] connected page ${saved.name} (${saved.id}) as ${verifiedName}`);
    sendJson(res, 200, { ok: true, page: { ...saved, hasToken: true } });
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
    const { pathname } = url;
    const method = req.method || 'GET';

    try {
      if (method === 'GET' && pathname === '/healthz') {
        return sendJson(res, 200, { ok: true, app: 'local-video-bot' });
      }

      if (pathname === '/api/pages' && method === 'GET') {
        return sendJson(res, 200, { pages: await pages.list() });
      }

      const tokenMatch = /^\/api\/pages\/([^/]+)\/token$/.exec(pathname);
      if (tokenMatch && method === 'POST') {
        return await handlePageToken(req, res, decodeURIComponent(tokenMatch[1]));
      }

      if (pathname === '/api/videos' && method === 'GET') {
        return sendJson(res, 200, { videos: await videos.list() });
      }

      const previewMatch = /^\/api\/videos\/([^/]+)\/preview$/.exec(pathname);
      if (previewMatch && (method === 'GET' || method === 'HEAD')) {
        return await serveVideoPreview(
          res,
          decodeURIComponent(previewMatch[1]),
          method,
          req.headers.range
        );
      }

      if (pathname === '/api/publish' && method === 'POST') {
        return await handlePublish(req, res);
      }

      if (pathname === '/api/generate' && method === 'POST') {
        return await handleGenerate(req, res);
      }

      const jobMatch = /^\/api\/jobs\/([^/]+)$/.exec(pathname);
      if (jobMatch && method === 'GET') {
        const status = await jobStatus(decodeURIComponent(jobMatch[1]));
        if (!status) return sendJson(res, 404, { error: 'job not found' });
        return sendJson(res, 200, status);
      }

      if (pathname === '/api/history' && method === 'GET') {
        const limit = Number(url.searchParams.get('limit')) || 50;
        const entries = (await history.read({ limit })).map((entry) =>
          resolveScheduledStatus(entry)
        );
        return sendJson(res, 200, { entries });
      }

      if (pathname === '/api/queue' && method === 'GET') {
        return sendJson(res, 200, await queueCounts());
      }

      if (pathname === '/api/triggers' && method === 'GET') {
        if (!triggers) return sendJson(res, 404, { error: 'manual triggers are not configured' });
        const limit = Number(url.searchParams.get('limit')) || 50;
        return sendJson(res, 200, { triggers: await triggers.list({ limit }) });
      }

      if (pathname === '/api/autopilot') {
        if (!autopilot) return sendJson(res, 404, { error: 'autopilot is not configured' });
        if (method === 'GET') {
          return sendJson(res, 200, await autopilot.status());
        }
        if (method === 'POST') {
          const body = await readJsonBody(req);
          if (typeof body.enabled !== 'boolean') {
            throw new HttpError(400, 'enabled must be true or false');
          }
          return sendJson(res, 200, { enabled: await autopilot.setEnabled(body.enabled) });
        }
      }

      if (pathname === '/api/quran-autopilot') {
        if (!quranAutopilot) {
          return sendJson(res, 404, { error: 'quran autopilot is not configured' });
        }
        if (method === 'GET') {
          return sendJson(res, 200, await quranAutopilot.status());
        }
        if (method === 'POST') {
          const body = await readJsonBody(req);
          if (typeof body.enabled !== 'boolean') {
            throw new HttpError(400, 'enabled must be true or false');
          }
          return sendJson(res, 200, { enabled: await quranAutopilot.setEnabled(body.enabled) });
        }
      }

      if (method === 'GET' && !pathname.startsWith('/api/')) {
        return await serveStatic(res, pathname);
      }

      sendJson(res, 404, { error: `no route for ${method} ${pathname}` });
    } catch (error) {
      sendError(res, error, logger);
    }
  });

  return { server };
}

module.exports = { createPublishUiServer, HttpError, MAX_DESCRIPTION, MAX_TITLE };
