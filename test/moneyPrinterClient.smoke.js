'use strict';

/**
 * Smoke test for lib/moneyPrinterClient.js.
 * Stands up a local mock of the MoneyPrinterTurbo /api/v1 surface and asserts
 * the client's behavior against it. Run: node test/moneyPrinterClient.smoke.js
 */

const http = require('http');
const assert = require('assert');
const path = require('path');

const {
  MoneyPrinterError,
  requestVideoGeneration,
  pollTaskCompletion,
} = require('../lib/moneyPrinterClient');

const PORT = 18765;
const BASE = `http://127.0.0.1:${PORT}`;
const API_KEY = 'smoke-test-key';

let server;
const received = { headers: [], bodies: [] };

function ok(body) {
  return JSON.stringify({ status: 200, message: 'success', data: body });
}

function startServer() {
  return new Promise((resolve) => {
    server = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        received.headers.push({ ...req.headers, path: req.url, method: req.method });
        if (raw) received.bodies.push(JSON.parse(raw));

        const reply = (code, payload) => {
          res.writeHead(code, { 'Content-Type': 'application/json' });
          res.end(typeof payload === 'string' ? payload : JSON.stringify(payload));
        };

        if (req.method === 'POST' && req.url === '/api/v1/videos') {
          const body = JSON.parse(raw);
          if (!body.video_subject) {
            return reply(400, { status: 400, message: 'video_subject is required' });
          }
          return reply(200, ok({ task_id: 'task-success-1' }));
        }

        const taskMatch = req.url.match(/^\/api\/v1\/tasks\/([^/]+)$/);
        if (req.method === 'GET' && taskMatch) {
          const id = decodeURIComponent(taskMatch[1]);
          if (id === 'task-success-1') {
            // First two polls: still processing; third: done.
            const polls = received.headers.filter(
              (h) => h.method === 'GET' && h.path === '/api/v1/tasks/task-success-1'
            ).length;
            if (polls <= 2) {
              return reply(200, ok({ task_id: id, state: 4, progress: polls * 30 }));
            }
            return reply(200, ok({
              task_id: id,
              state: 1,
              progress: 100,
              videos: [`/tasks/${id}/final-1.mp4`],
            }));
          }
          if (id === 'task-failed-1') {
            return reply(200, ok({
              task_id: id,
              state: -1,
              progress: 30,
              failed_stage: 'audio',
              error: 'TTS request timed out',
            }));
          }
          if (id === 'task-never-finishes') {
            return reply(200, ok({ task_id: id, state: 4, progress: 10 }));
          }
          return reply(404, { status: 404, message: 'task not found' });
        }

        reply(404, { status: 404, message: 'not found' });
      });
    });
    server.listen(PORT, '127.0.0.1', resolve);
  });
}

async function run() {
  process.env.MPT_API_URL = BASE;
  process.env.MPT_API_KEY = API_KEY;
  await startServer();

  // 1. requestVideoGeneration returns task_id and attaches the x-api-key header
  const submitHeaders = received.headers.length;
  const taskId = await requestVideoGeneration({
    video_subject: 'Deep sea creatures',
    video_aspect: '9:16',
    subtitle_enabled: false,
  });
  assert.strictEqual(taskId, 'task-success-1');
  const submitted = received.headers[submitHeaders];
  assert.strictEqual(submitted['x-api-key'], API_KEY);
  assert.strictEqual(received.bodies[0].voice_name, 'en-US-ChristopherNeural');
  assert.strictEqual(received.bodies[0].subtitle_enabled, false);
  console.log('ok  - requestVideoGeneration: task_id + x-api-key header + payload defaults');

  // 2. pollTaskCompletion resolves with the MP4 path, mapped onto MPT_TASKS_DIR
  process.env.MPT_TASKS_DIR = path.join('C:', 'mock', 'storage', 'tasks');
  const videoPath = await pollTaskCompletion(taskId, 10, 10);
  assert.strictEqual(
    videoPath,
    path.join('C:', 'mock', 'storage', 'tasks', 'task-success-1', 'final-1.mp4')
  );
  console.log('ok  - pollTaskCompletion: state 1 -> resolved local MP4 path');

  // 3. failure path rejects with the server-provided error
  delete process.env.MPT_TASKS_DIR;
  await assert.rejects(
    pollTaskCompletion('task-failed-1', 10, 5),
    (err) => {
      assert.ok(err instanceof MoneyPrinterError);
      assert.strictEqual(err.code, 'MPT_TASK_FAILED');
      assert.ok(err.message.includes('TTS request timed out'));
      assert.ok(err.message.includes('audio'));
      return true;
    }
  );
  console.log('ok  - pollTaskCompletion: state -1 -> rejects with error_message');

  // 4. timeout throws a descriptive timeout error
  await assert.rejects(
    pollTaskCompletion('task-never-finishes', 5, 3),
    (err) => {
      assert.strictEqual(err.code, 'MPT_POLL_TIMEOUT');
      assert.ok(err.message.includes('timed out'));
      return true;
    }
  );
  console.log('ok  - pollTaskCompletion: exhausts maxAttempts -> MPT_POLL_TIMEOUT');

  // 5. 404 fails fast (no retries)
  const before = received.headers.filter((h) => h.path.includes('tasks/ghost')).length;
  await assert.rejects(
    pollTaskCompletion('ghost', 10, 5),
    (err) => err.code === 'MPT_QUERY_FAILED'
  );
  const after = received.headers.filter((h) => h.path.includes('tasks/ghost')).length;
  assert.ok(after - before <= 1, 'should not retry on 404');
  console.log('ok  - pollTaskCompletion: 404 fails fast');

  // 6. local param validation
  await assert.rejects(
    requestVideoGeneration({ video_aspect: '9:16' }),
    (err) => err.code === 'MPT_INVALID_PARAMS'
  );
  await assert.rejects(
    requestVideoGeneration({ video_subject: 'x', video_aspect: '4:3' }),
    (err) => err.code === 'MPT_INVALID_PARAMS'
  );
  console.log('ok  - requestVideoGeneration: rejects invalid params locally');

  server.close();
  console.log('\nAll smoke tests passed.');
}

run().catch((err) => {
  console.error(err);
  if (server) server.close();
  process.exit(1);
});
