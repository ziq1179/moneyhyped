'use strict';

/**
 * Smoke tests for the manual YouTube Shorts path (no Google account needed):
 *   - platform/postType validation in the worker payload
 *   - OAuth refresh-token exchange and error classification
 *   - resumable upload metadata, #shorts, privacy/schedule semantics
 *   - worker milestones, history, permanent vs retryable failures
 *   - local OAuth helper URL/exchange (never prints token values)
 *
 * Run: node test/youtubeUploader.smoke.js
 */

const assert = require('assert');
const fs = require('fs');
const fsp = require('fs').promises;
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const { UnrecoverableError } = require('bullmq');
const {
  YouTubeUploadError,
  YOUTUBE_UPLOAD_SCOPE,
  buildYouTubeMetadata,
  normalizeYouTubeSchedule,
  refreshYouTubeAccessToken,
  uploadVideoToYouTube,
} = require('../lib/youtubeUploader');
const {
  validateJobPayload,
  processUploadJob,
} = require('../workers/uploadWorker');
const {
  buildAuthUrl,
  exchangeCodeForToken,
  parseArgs,
  redirectUri,
} = require('../scripts/getYouTubeToken');

function fakeClient(handler) {
  const calls = [];
  return {
    calls,
    async request(config) {
      calls.push(config);
      return handler(config, calls.length);
    },
  };
}

async function writeFakeMp4(dir) {
  const filePath = path.join(dir, 'short.mp4');
  await fsp.writeFile(filePath, crypto.randomBytes(200));
  return filePath;
}

async function run() {
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'opencode', 'yt-shorts-'));
  const filePath = await writeFakeMp4(tempDir);

  // ---------- metadata ----------
  const immediate = buildYouTubeMetadata({ title: 'Ocean facts', description: 'Deep sea' });
  assert.strictEqual(immediate.status.privacyStatus, 'public');
  assert.strictEqual(immediate.status.publishAt, undefined);
  assert.ok(immediate.snippet.title.endsWith('#shorts'));
  assert.ok(immediate.snippet.description.includes('#shorts'));
  assert.strictEqual(immediate.snippet.categoryId, '22');
  assert.strictEqual(immediate.status.selfDeclaredMadeForKids, false);

  const scheduledAt = Math.floor(Date.now() / 1000) + 3600;
  const scheduled = buildYouTubeMetadata({
    title: 'آیت 22 #Shorts',
    description: ' cur Urdu ',
    scheduledPublishTime: scheduledAt,
  });
  assert.strictEqual(scheduled.status.privacyStatus, 'private');
  assert.strictEqual(scheduled.status.publishAt, new Date(scheduledAt * 1000).toISOString());
  assert.strictEqual((scheduled.snippet.title.match(/#shorts/gi) || []).length, 1);
  assert.ok(scheduled.snippet.title.length <= 100);
  console.log('ok  - metadata: #shorts, public/private, publishAt, title cap');

  // ---------- schedule window ----------
  assert.strictEqual(normalizeYouTubeSchedule(undefined), null);
  assert.throws(
    () => normalizeYouTubeSchedule(new Date(Date.now() + 60 * 1000).toISOString()),
    (error) => error instanceof YouTubeUploadError && error.retryable === false
  );
  assert.throws(
    () => normalizeYouTubeSchedule(new Date(Date.now() + 40 * 24 * 3600 * 1000).toISOString()),
    /within 29 days/
  );
  console.log('ok  - schedule: 10-minute minimum and 29-day maximum');

  // ---------- OAuth refresh ----------
  const oauthClient = fakeClient(() => ({
    status: 200,
    data: { access_token: 'ya29.fake' , expires_in: 3600 },
  }));
  const accessToken = await refreshYouTubeAccessToken({
    clientId: 'client-id',
    clientSecret: 'client-secret',
    refreshToken: 'refresh-token',
    httpClient: oauthClient,
  });
  assert.strictEqual(accessToken, 'ya29.fake');
  const tokenRequest = oauthClient.calls[0];
  assert.strictEqual(tokenRequest.method, 'POST');
  assert.ok(tokenRequest.data.includes('grant_type=refresh_token'));
  assert.ok(tokenRequest.data.includes('client_secret=client-secret'));
  console.log('ok  - OAuth: refresh_token grant returns an access token');

  await assert.rejects(
    refreshYouTubeAccessToken({
      clientId: 'client-id',
      clientSecret: 'client-secret',
      refreshToken: 'refresh-token',
      httpClient: fakeClient(() => ({ status: 400, data: { error: 'invalid_grant' } })),
    }),
    (error) => error instanceof YouTubeUploadError && error.retryable === false
  );
  await assert.rejects(
    refreshYouTubeAccessToken({
      clientId: 'client-id',
      clientSecret: 'client-secret',
      refreshToken: 'refresh-token',
      httpClient: fakeClient(() => ({ status: 200, data: {} })),
    }),
    /no access token/
  );
  console.log('ok  - OAuth: invalid_grant is permanent, empty response is rejected');

  // ---------- resumable upload ----------
  const uploadClient = fakeClient((config) => {
    if (config.method === 'POST') {
      return { status: 200, headers: { location: 'https://upload.example/session' }, data: {} };
    }
    return { status: 200, headers: {}, data: { id: 'yt_short_1' } };
  });
  const uploaded = await uploadVideoToYouTube({
    filePath,
    title: 'Test Short',
    description: 'Testing #Shorts',
    accessToken: 'ya29.fake',
    httpClient: uploadClient,
  });
  assert.strictEqual(uploaded.videoId, 'yt_short_1');
  assert.strictEqual(uploaded.permalink, 'https://www.youtube.com/shorts/yt_short_1');
  assert.strictEqual(uploaded.privacyStatus, 'public');
  const initiate = uploadClient.calls.find((call) => call.method === 'POST');
  assert.strictEqual(initiate.params.uploadType, 'resumable');
  assert.strictEqual(initiate.headers.Authorization, 'Bearer ya29.fake');
  assert.strictEqual(initiate.headers['X-Upload-Content-Length'], '200');
  const sentMeta = JSON.parse(initiate.data);
  assert.ok(sentMeta.snippet.title.includes('#shorts'));
  const put = uploadClient.calls.find((call) => call.method === 'PUT');
  assert.strictEqual(put.headers['Content-Range'], 'bytes 0-199/200');
  console.log('ok  - upload: resumable session, metadata, byte range, permalink');

  // 308 resume: follow the server-reported Range header
  let putCount = 0;
  const resumeClient = fakeClient((config) => {
    if (config.method === 'POST') {
      return { status: 200, headers: { Location: 'https://upload.example/session' }, data: {} };
    }
    putCount++;
    if (putCount === 1) {
      return { status: 308, headers: { Range: 'bytes=0-99' }, data: {} };
    }
    return { status: 200, headers: {}, data: { id: 'yt_short_resumed' } };
  });
  const previousChunk = Number(process.env.YOUTUBE_CHUNK_SIZE_BYTES);
  process.env.YOUTUBE_CHUNK_SIZE_BYTES = '100';
  try {
    const resumed = await uploadVideoToYouTube({
      filePath,
      accessToken: 'ya29.fake',
      httpClient: resumeClient,
    });
    assert.strictEqual(resumed.videoId, 'yt_short_resumed');
    const puts = resumeClient.calls.filter((call) => call.method === 'PUT');
    assert.strictEqual(puts[1].headers['Content-Range'], 'bytes 100-199/200');
  } finally {
    if (Number.isFinite(previousChunk) && previousChunk > 0) {
      process.env.YOUTUBE_CHUNK_SIZE_BYTES = String(previousChunk);
    } else {
      delete process.env.YOUTUBE_CHUNK_SIZE_BYTES;
    }
  }
  console.log('ok  - upload: 308 resume continues at the reported offset');

  // ---------- worker payload validation ----------
  const youtubePayload = validateJobPayload({
    platform: 'youtube',
    postType: 'shorts',
    topic: 'Ocean facts',
  });
  assert.strictEqual(youtubePayload.platform, 'youtube');
  assert.strictEqual(youtubePayload.pageId, null);
  assert.throws(
    () => validateJobPayload({ platform: 'youtube', postType: 'reel', topic: 'Ocean facts' }),
    UnrecoverableError
  );
  assert.throws(
    () => validateJobPayload({ platform: 'tiktok', postType: 'shorts', topic: 'Ocean facts' }),
    UnrecoverableError
  );
  assert.throws(
    () => validateJobPayload({ platform: 'youtube', postType: 'shorts' }),
    /missing required field\(s\): topic/
  );
  console.log('ok  - worker payload: youtube/shorts needs no page, rejects other types');

  // ---------- worker pipeline milestones + history ----------
  const historyEntries = [];
  const lines = [];
  const originalLog = console.log;
  console.log = (line) => lines.push(String(line));
  const workerClient = fakeClient((config) => {
    if (config.method === 'POST') {
      return { status: 200, headers: { location: 'https://upload.example/session' }, data: {} };
    }
    return { status: 200, headers: {}, data: { id: 'yt_short_job' } };
  });
  let jobResult;
  try {
    jobResult = await processUploadJob(
      {
        id: 'yt-job-1',
        attemptsMade: 0,
        opts: { attempts: 5 },
        data: {
          platform: 'youtube',
          postType: 'shorts',
          filePath,
          title: 'Worker Short',
        },
      },
      {
        history: { append: async (entry) => historyEntries.push(entry) },
        youtube: { accessToken: 'ya29.fake', httpClient: workerClient },
      }
    );
  } finally {
    console.log = originalLog;
  }
  assert.strictEqual(jobResult.platform, 'youtube');
  assert.strictEqual(jobResult.videoId, 'yt_short_job');
  const milestones = ['YT Short Upload Started', 'YT Short Published'];
  const positions = milestones.map((milestone) => lines.findIndex((line) => line.includes(milestone)));
  positions.forEach((position, index) => assert.ok(position !== -1, `missing: ${milestones[index]}`));
  assert.ok(positions[1] > positions[0]);
  assert.strictEqual(lines.some((line) => line.includes('FB Chunked Upload Started')), false);
  assert.strictEqual(historyEntries.length, 1);
  assert.strictEqual(historyEntries[0].platform, 'youtube');
  assert.strictEqual(historyEntries[0].pageName, 'YouTube Shorts');
  assert.strictEqual(historyEntries[0].postType, 'shorts');
  console.log('ok  - worker: YT milestones in order, no FB upload, history tagged youtube');

  // Permanent quota error -> no retry; transient 503 -> retryable
  await assert.rejects(
    processUploadJob(
      {
        id: 'yt-job-2',
        attemptsMade: 0,
        opts: { attempts: 5 },
        data: { platform: 'youtube', postType: 'shorts', filePath },
      },
      {
        youtube: {
          accessToken: 'ya29.fake',
          httpClient: fakeClient(() => ({
            status: 403,
            data: { error: { errors: [{ reason: 'quotaExceeded' }], message: 'quota' } },
          })),
        },
      }
    ),
    UnrecoverableError
  );
  await assert.rejects(
    processUploadJob(
      {
        id: 'yt-job-3',
        attemptsMade: 0,
        opts: { attempts: 5 },
        data: { platform: 'youtube', postType: 'shorts', filePath },
      },
      {
        youtube: {
          accessToken: 'ya29.fake',
          httpClient: fakeClient(() => ({ status: 503, data: { error: 'busy' } })),
        },
      }
    ),
    (error) => error instanceof YouTubeUploadError && error.retryable === true
  );
  console.log('ok  - worker: quota 403 is permanent, 503 stays retryable');

  // ---------- local OAuth helper ----------
  const authUrl = buildAuthUrl({ clientId: 'public-client-id', port: 8090, state: 'abc123' });
  assert.ok(authUrl.startsWith('https://accounts.google.com/o/oauth2/v2/auth?'));
  assert.ok(authUrl.includes(encodeURIComponent(YOUTUBE_UPLOAD_SCOPE)));
  assert.ok(authUrl.includes(encodeURIComponent(redirectUri(8090))));
  assert.ok(authUrl.includes('state=abc123'));

  const codeClient = fakeClient(() => ({
    status: 200,
    data: { refresh_token: 'fake-refresh', scope: YOUTUBE_UPLOAD_SCOPE },
  }));
  const tokens = await exchangeCodeForToken({
    code: 'one-time-code',
    clientId: 'public-client-id',
    clientSecret: 'secret',
    port: 8090,
    httpClient: codeClient,
  });
  assert.strictEqual(tokens.refreshToken, 'fake-refresh');
  assert.ok(codeClient.calls[0].data.includes('grant_type=authorization_code'));
  assert.deepStrictEqual(parseArgs(['--port', '8099', '--no-write']).port, '8099');
  assert.ok(parseArgs(['--no-write'])._flags.has('no-write'));
  console.log('ok  - yt:token: consent URL, state, code exchange, flag parsing');

  await fsp.rm(tempDir, { recursive: true, force: true });
  console.log('\nAll YouTube Shorts smoke tests passed.');
}

run().catch((error) => {
  console.error(error);
  process.exit(1);
});
