'use strict';

/**
 * Smoke test for the upload pipeline:
 *   lib/facebookUploader.js  (both FB upload protocols against mock servers)
 *     - standard video : /videos start -> transfer (multipart) -> finish
 *     - reel           : /video_reels start -> rupload (raw binary) -> finish
 *   workers/uploadWorker.js  (processUploadJob without a live Redis connection)
 * Run: node test/uploadPipeline.smoke.js
 */

const http = require('http');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const assert = require('assert');
const { execFile } = require('child_process');
const { promisify } = require('util');

const execFileAsync = promisify(execFile);

const {
  FacebookUploadError,
  normalizePostType,
  uploadVideoToFacebook,
} = require('../lib/facebookUploader');
const {
  UnrecoverableError,
} = require('bullmq');
const { processUploadJob } = require('../workers/uploadWorker');

const FB_PORT = 18766;
const RUPORT = 18768;
const MPT_PORT = 18767;

let mptStartBody = null;

// ---------- shared mock state ----------

const fbState = {
  // standard video (/videos) protocol
  phases: [],
  chunkBytes: [],
  finishParams: null,
  // reel (/video_reels + rupload) protocol
  reelPhases: [],
  reelChunkBytes: [],
  reelFinishParams: null,
  reelOffsets: [],
  reelAuthHeaders: [],
  reelUploadPaths: [],
  omitUploadUrl: false,
  // setup
  fileSize: 0,
};

function resetFbState() {
  fbState.phases = [];
  fbState.chunkBytes = [];
  fbState.finishParams = null;
  fbState.reelPhases = [];
  fbState.reelChunkBytes = [];
  fbState.reelFinishParams = null;
  fbState.reelOffsets = [];
  fbState.reelAuthHeaders = [];
  fbState.reelUploadPaths = [];
  fbState.omitUploadUrl = false;
}

// Build a mock graph server that understands both upload protocols.
function startFbServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const bodyChunks = [];
      req.on('data', (c) => bodyChunks.push(c));
      req.on('end', () => {
        try {
          const raw = Buffer.concat(bodyChunks);
          const url = new URL(req.url, 'http://x');
          const json = (status, payload) => {
            res.writeHead(status, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(payload));
          };

          // Failure injection: pageAccessToken "fail_<code>" makes the start
          // phase return a Graph error with that code (works for both protocols).
          const token = url.searchParams.get('access_token') || '';
          const failMatch = /^fail_(\d+)$/.exec(token);
          const isStart = url.searchParams.get('upload_phase') === 'start';
          if (isStart && failMatch) {
            return json(500, { error: { message: 'mock failure', code: Number(failMatch[1]) } });
          }

          // ---------- status polling (reel finish) ----------
          if (req.method === 'GET' && /\/v23\.0\/vid_reel_1$/.test(url.pathname)) {
            return json(200, { status: { video_status: 'ready' } });
          }

          // ---------- standard video: /{page}/videos ----------
          if (/\/v23\.0\/page_42\/videos$/.test(url.pathname)) {
            const phase = url.searchParams.get('upload_phase');
            fbState.phases.push(phase);

            if (phase === 'start') {
              const fileSize = Number(url.searchParams.get('file_size'));
              assert.ok(fileSize > 0, 'start must receive file_size');
              fbState.fileSize = fileSize;
              return json(200, {
                upload_session_id: 'sess_1',
                start_offset: 0,
                end_offset: Math.min(100, fileSize), // dictate 100-byte chunks
              });
            }

            if (phase === 'transfer') {
              const startOffset = Number(url.searchParams.get('start_offset'));
              assert.strictEqual(url.searchParams.get('upload_session_id'), 'sess_1');
              const boundary = /boundary=(.+)$/.exec(req.headers['content-type'])[1];
              const marker = Buffer.from('name="video_file_chunk"', 'utf8');
              const markerIdx = raw.indexOf(marker);
              const headerEnd = raw.indexOf(Buffer.from('\r\n\r\n', 'utf8'), markerIdx);
              const bodyStart = headerEnd + 4;
              const bodyEnd = raw.indexOf(Buffer.from(`\r\n--${boundary}`, 'utf8'), bodyStart);
              const chunk = raw.subarray(bodyStart, bodyEnd);
              fbState.chunkBytes.push(chunk);
              const nextStart = startOffset + chunk.length;
              return json(200, {
                start_offset: nextStart,
                end_offset: Math.min(nextStart + 100, fbState.fileSize),
              });
            }

            if (phase === 'finish') {
              fbState.finishParams = Object.fromEntries(url.searchParams);
              return json(200, { success: true, video_id: 'vid_123' });
            }
          }

          // ---------- reel: /{page}/video_reels ----------
          if (/\/v23\.0\/page_42\/video_reels$/.test(url.pathname)) {
            const uploadPhase = url.searchParams.get('upload_phase');
            fbState.reelPhases.push(uploadPhase);

            if (uploadPhase === 'start') {
              const fileSize = Number(url.searchParams.get('file_size'));
              assert.ok(fileSize > 0, 'reel start must receive file_size');
              fbState.fileSize = fileSize;
              const body = { video_id: 'vid_reel_1' };
              if (!fbState.omitUploadUrl) {
                body.upload_url = `http://127.0.0.1:${RUPORT}/video-upload/v23.0/page_42/vid_reel_1`;
              }
              return json(200, body);
            }

            if (uploadPhase === 'finish') {
              fbState.reelFinishParams = Object.fromEntries(url.searchParams);
              return json(200, { success: true });
            }
          }

          return json(404, { error: { message: 'unknown endpoint', code: 1 } });
        } catch (error) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: error.message, code: 2 } }));
        }
      });
    });
    server.listen(FB_PORT, '127.0.0.1', () => resolve(server));
  });
}

// Mock rupload.facebook.com — accepts raw binary chunks with offset headers.
function startRuploadServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const bodyChunks = [];
      req.on('data', (c) => bodyChunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(bodyChunks);
        fbState.reelChunkBytes.push(raw);
        fbState.reelOffsets.push(Number(req.headers.offset));
        fbState.reelAuthHeaders.push(req.headers.authorization);
        fbState.reelUploadPaths.push(req.url);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, start_offset: Number(req.headers.offset) + raw.length }));
      });
    });
    server.listen(RUPORT, '127.0.0.1', () => resolve(server));
  });
}

// ---------- mock MoneyPrinterTurbo ----------

function startMptServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        const ok = (data) => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ status: 200, message: 'success', data }));
        };
        if (req.method === 'POST' && req.url === '/api/v1/videos') {
          mptStartBody = JSON.parse(raw);
          assert.strictEqual(mptStartBody.video_aspect, '9:16');
          assert.strictEqual(mptStartBody.subtitle_enabled, true);
          return ok({ task_id: 'task-pipe-1' });
        }
        if (req.url === '/api/v1/tasks/task-pipe-1') {
          return ok({ task_id: 'task-pipe-1', state: 1, progress: 100, videos: ['/tasks/task-pipe-1/final-1.mp4'] });
        }
        res.writeHead(404); res.end();
      });
    });
    server.listen(MPT_PORT, '127.0.0.1', () => resolve(server));
  });
}

// ---------- helpers ----------

let consoleLines = [];
const originalLog = console.log;
function captureConsole(on) {
  console.log = on
    ? (msg, extra) => consoleLines.push(`${msg}${extra ? ` ${extra}` : ''}`)
    : originalLog;
}

async function writeFakeMp4(dir) {
  const bytes = crypto.randomBytes(350); // 4 chunks at 100B dictated by the mock
  const taskId = 'task-pipe-1';
  await fs.mkdir(path.join(dir, taskId), { recursive: true });
  const filePath = path.join(dir, taskId, 'final-1.mp4');
  await fs.writeFile(filePath, bytes);
  return { filePath, bytes };
}

async function run() {
  const fbServer = await startFbServer();
  const ruploadServer = await startRuploadServer();
  const mptServer = await startMptServer();

  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opencode', 'mpt-pipeline-'));
  process.env.MPT_API_URL = `http://127.0.0.1:${MPT_PORT}`;
  process.env.MPT_TASKS_DIR = tempDir;
  process.env.FB_GRAPH_URL = `http://127.0.0.1:${FB_PORT}`;
  process.env.FB_RUPLOAD_URL = `http://127.0.0.1:${RUPORT}`;
  process.env.FB_GRAPH_VERSION = 'v23.0';
  process.env.FB_CHUNK_SIZE_BYTES = '100';
  process.env.FB_REEL_STATUS_TIMEOUT_MS = '5000';
  process.env.MPT_POLL_INTERVAL_MS = '100';
  process.env.MPT_POLL_MAX_ATTEMPTS = '3';

  // 1. postType normalization
  assert.strictEqual(normalizePostType('Reel'), 'reel');
  assert.strictEqual(normalizePostType('standard video'), 'video');
  assert.throws(() => normalizePostType('story'), FacebookUploadError);
  console.log('ok  - normalizePostType maps reel/video and rejects unknown types');

  const { filePath, bytes } = await writeFakeMp4(tempDir);

  // 2. standard video: /videos start -> transfer xN -> finish
  resetFbState();
  const videoResult = await uploadVideoToFacebook({
    filePath,
    pageId: 'page_42',
    pageAccessToken: 'token_abc',
    postType: 'video',
    title: 'Test Title',
    description: 'Test Description',
  });
  assert.strictEqual(videoResult.videoId, 'vid_123');
  assert.deepStrictEqual(fbState.phases, ['start', 'transfer', 'transfer', 'transfer', 'transfer', 'finish']);
  assert.strictEqual(Buffer.concat(fbState.chunkBytes).toString('hex'), bytes.toString('hex'));
  assert.strictEqual(fbState.finishParams.upload_phase, 'finish');
  assert.strictEqual(fbState.finishParams.title, 'Test Title');
  assert.strictEqual(fbState.finishParams.description, 'Test Description');
  console.log('ok  - standard video: /videos 3-phase protocol, byte-exact, title/description in finish');

  // 3. reel: /video_reels start -> rupload xN -> finish(PUBLISHED) -> status
  resetFbState();
  const reelResult = await uploadVideoToFacebook({
    filePath,
    pageId: 'page_42',
    pageAccessToken: 'token_abc',
    postType: 'reel',
    title: 'Reel title',
    description: 'Reel caption',
  });
  assert.strictEqual(reelResult.videoId, 'vid_reel_1');
  assert.strictEqual(reelResult.status, 'ready');
  assert.deepStrictEqual(fbState.reelPhases, ['start', 'finish']);
  assert.strictEqual(fbState.reelChunkBytes.length, 4, 'expected 4 raw chunks');
  assert.strictEqual(Buffer.concat(fbState.reelChunkBytes).toString('hex'), bytes.toString('hex'));
  assert.deepStrictEqual(fbState.reelOffsets, [0, 100, 200, 300]);
  fbState.reelAuthHeaders.forEach((h) => assert.strictEqual(h, 'OAuth token_abc'));
  assert.strictEqual(fbState.reelFinishParams.upload_phase, 'finish');
  assert.strictEqual(fbState.reelFinishParams.video_id, 'vid_reel_1');
  assert.strictEqual(fbState.reelFinishParams.video_state, 'PUBLISHED');
  assert.strictEqual(fbState.reelFinishParams.title, 'Reel title');
  assert.strictEqual(fbState.reelFinishParams.description, 'Reel caption');
  assert.strictEqual(fbState.phases.length, 0, 'reel must not touch /videos');
  console.log('ok  - reel: /video_reels + rupload raw chunks, PUBLISHED finish, status polled');

  // 3b. no upload_url in the start response -> documented fallback without page id
  resetFbState();
  fbState.omitUploadUrl = true;
  await uploadVideoToFacebook({
    filePath,
    pageId: 'page_42',
    pageAccessToken: 'token_abc',
    postType: 'reel',
    description: 'fallback url',
  });
  assert.ok(fbState.reelUploadPaths.length > 0, 'expected chunks to be uploaded');
  fbState.reelUploadPaths.forEach((p) =>
    assert.strictEqual(p, '/video-upload/v23.0/vid_reel_1',
      'fallback rupload url must be /video-upload/{version}/{video-id}')
  );
  console.log('ok  - reel: falls back to /video-upload/{version}/{video-id}');

  // 4. full worker pipeline over the reel protocol (four milestones in order)
  resetFbState();
  consoleLines = [];
  captureConsole(true);
  const jobResult = await processUploadJob({
    id: 'job-1',
    attemptsMade: 0,
    opts: { attempts: 5 },
    data: {
      topic: 'Deep sea creatures',
      pageId: 'page_42',
      pageAccessToken: 'token_abc',
      postType: 'reel',
      title: 'T',
      description: 'D',
    },
  });
  captureConsole(false);
  assert.strictEqual(jobResult.taskId, 'task-pipe-1');
  assert.strictEqual(jobResult.videoId, 'vid_reel_1');
  assert.ok(jobResult.videoFilePath.endsWith(path.join('task-pipe-1', 'final-1.mp4')));
  assert.strictEqual(mptStartBody.video_aspect, '9:16');
  const milestones = ['Video Generation Started', 'Video Rendered', 'FB Chunked Upload Started', 'FB Post Published'];
  const positions = milestones.map((m) => consoleLines.findIndex((l) => l.includes(m)));
  positions.forEach((p, i) => assert.ok(p !== -1, `milestone missing: ${milestones[i]}`));
  assert.ok(positions.every((p, i) => i === 0 || p > positions[i - 1]), 'milestones out of order');
  console.log('ok  - processUploadJob: full pipeline with all four milestones in order');

  // 4b. standard video posts also render 9:16
  resetFbState();
  mptStartBody = null;
  captureConsole(true);
  await processUploadJob({
    id: 'job-video',
    attemptsMade: 0,
    opts: { attempts: 5 },
    data: {
      topic: 'Deep sea creatures',
      pageId: 'page_42',
      pageAccessToken: 'token_abc',
      postType: 'video',
      title: 'T',
      description: 'D',
    },
  });
  captureConsole(false);
  assert.strictEqual(mptStartBody.video_aspect, '9:16');
  console.log('ok  - processUploadJob: standard video post also renders 9:16');

  // 4c. Urdu Reel render overrides (fixed script + voice) reach MoneyPrinterTurbo
  resetFbState();
  mptStartBody = null;
  captureConsole(true);
  await processUploadJob({
    id: 'job-urdu',
    attemptsMade: 0,
    opts: { attempts: 5 },
    data: {
      topic: 'سورۃ فصلت: آیت 19',
      pageId: 'page_42',
      pageAccessToken: 'token_abc',
      postType: 'reel',
      title: 'آیت 19',
      description: 'مختصر تفسیر #فصلت',
      videoScript: 'اللہ ہر چیز کو جانتا ہے۔',
      videoSource: 'pexels',
      videoTerms: 'calm nature, night sky',
      voiceName: 'ur-PK-AsadNeural',
      videoLanguage: 'ur',
      subtitleEnabled: true,
      fontName: 'MicrosoftYaHeiBold.ttc',
      fontSize: 64,
      textForeColor: '#FFFFFF',
      strokeColor: '#000000',
      strokeWidth: 2,
      textBackgroundColor: '#123A2A',
      roundedSubtitleBackground: true,
      subtitlePosition: 'two_thirds_bottom',
    },
  });
  captureConsole(false);
  assert.strictEqual(mptStartBody.video_script, 'اللہ ہر چیز کو جانتا ہے۔');
  assert.strictEqual(mptStartBody.voice_name, 'ur-PK-AsadNeural');
  assert.strictEqual(mptStartBody.video_language, 'ur');
  assert.strictEqual(mptStartBody.video_terms, 'calm nature, night sky');
  assert.strictEqual(mptStartBody.font_name, 'MicrosoftYaHeiBold.ttc');
  assert.strictEqual(mptStartBody.font_size, 64);
  assert.strictEqual(mptStartBody.text_fore_color, '#FFFFFF');
  assert.strictEqual(mptStartBody.stroke_width, 2);
  assert.strictEqual(mptStartBody.text_background_color, '#123A2A');
  assert.strictEqual(mptStartBody.rounded_subtitle_background, true);
  assert.strictEqual(mptStartBody.subtitle_position, 'two_thirds_bottom');
  console.log('ok  - processUploadJob: Urdu Reel script, voice and subtitle style reach MPT');

  // 5. invalid payload -> UnrecoverableError (no retry)
  await assert.rejects(
    processUploadJob({ id: 'job-2', attemptsMade: 0, opts: {}, data: { topic: 'x' } }),
    UnrecoverableError
  );
  console.log('ok  - processUploadJob: invalid payload -> UnrecoverableError');

  // 6. permanent FB error (code 190) -> UnrecoverableError, standard video
  await assert.rejects(
    processUploadJob({
      id: 'job-3', attemptsMade: 0, opts: {},
      data: { topic: 't', pageId: 'p', pageAccessToken: 'fail_190', postType: 'video' },
    }),
    UnrecoverableError
  );
  console.log('ok  - processUploadJob: FB auth error (190, /videos) -> UnrecoverableError');

  // 7. permanent FB error (code 190) -> UnrecoverableError, reel
  await assert.rejects(
    processUploadJob({
      id: 'job-3b', attemptsMade: 0, opts: {},
      data: { topic: 't', pageId: 'p', pageAccessToken: 'fail_190', postType: 'reel' },
    }),
    UnrecoverableError
  );
  console.log('ok  - processUploadJob: FB auth error (190, reels) -> UnrecoverableError');

  // 8. transient FB error (code 368) -> retryable, NOT UnrecoverableError
  await assert.rejects(
    processUploadJob({
      id: 'job-4', attemptsMade: 0, opts: {},
      data: { topic: 't', pageId: 'p', pageAccessToken: 'fail_368', postType: 'video' },
    }),
    (err) => !(err instanceof UnrecoverableError) && err instanceof FacebookUploadError
  );
  console.log('ok  - processUploadJob: transient FB error (368) stays retryable');

  // 9. publishExisting CLI publishes a file without re-rendering
  resetFbState();
  const cliRun = await execFileAsync(process.execPath, [
    path.join(__dirname, '..', 'scripts', 'publishExisting.js'),
    '--file', filePath,
    '--page-id', 'page_42',
    '--token', 'token_abc',
    '--post-type', 'video',
    '--title', 'CLI Title',
    '--description', 'CLI Description',
  ], { env: process.env, timeout: 30000 });
  assert.ok(cliRun.stdout.includes('FB Post Published'), 'CLI should log the publish milestone');
  assert.ok(cliRun.stdout.includes('"videoId": "vid_123"'), 'CLI should print the video id');
  assert.strictEqual(fbState.finishParams.title, 'CLI Title');
  assert.strictEqual(fbState.finishParams.description, 'CLI Description');
  console.log('ok  - publishExisting CLI: publishes an existing file through the standard flow');

  // 10. publishExisting CLI with a bad token exits non-zero and reports the phase
  const badRun = await execFileAsync(process.execPath, [
    path.join(__dirname, '..', 'scripts', 'publishExisting.js'),
    '--file', filePath,
    '--page-id', 'page_42',
    '--token', 'fail_190',
    '--post-type', 'reel',
  ], { env: process.env, timeout: 30000 }).then(
    () => { throw new Error('CLI should have failed for token fail_190'); },
    (error) => error
  );
  assert.strictEqual(badRun.code, 1);
  assert.ok(String(badRun.stderr).includes('FB code 190'), 'CLI should surface the FB error code');
  console.log('ok  - publishExisting CLI: auth failure exits 1 with the FB error code');

  await fs.rm(tempDir, { recursive: true, force: true });
  fbServer.close();
  ruploadServer.close();
  mptServer.close();
  console.log('\nAll pipeline smoke tests passed.');
}

run().catch((err) => {
  captureConsole(false);
  console.error(err);
  process.exit(1);
});
