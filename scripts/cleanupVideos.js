'use strict';

/**
 * Cleanup old rendered video artifacts.
 *
 * Defaults to dry-run. Pass --apply to delete.
 *
 * Examples:
 *   node scripts/cleanupVideos.js --days 2 --dry-run
 *   node scripts/cleanupVideos.js --days 2 --apply
 *
 * Scope:
 * - Local MPT task folders under MPT_TASKS_DIR (or default MoneyPrinterTurbo/storage/tasks)
 * - Cloud video metadata rows in Postgres and their Vercel Blob objects, when
 *   DATABASE_URL/BLOB_READ_WRITE_TOKEN are configured
 *
 * Safety:
 * - Publish history is never touched.
 * - Task IDs referenced by waiting/active/delayed/prioritized/paused queue jobs are skipped.
 * - Dry-run is the default unless --apply is passed.
 */

const fs = require('fs').promises;
const fsSync = require('fs');
const path = require('path');
const { loadEnv } = require('../lib/loadEnv');

const ROOT_DIR = path.resolve(__dirname, '..');
loadEnv(path.join(ROOT_DIR, '.env'));
loadEnv(path.join(ROOT_DIR, '.env.local'));

// This repo vendors MoneyPrinterTurbo under vendor/, but some installs keep it
// as a sibling directory. Prefer whichever actually exists so local rendered
// artifacts are not silently skipped.
const DEFAULT_TASKS_DIR =
  [
    path.resolve(ROOT_DIR, 'vendor', 'MoneyPrinterTurbo', 'storage', 'tasks'),
    path.resolve(ROOT_DIR, '..', 'MoneyPrinterTurbo', 'storage', 'tasks'),
  ].find((dir) => fsSync.existsSync(dir)) ||
  path.resolve(ROOT_DIR, '..', 'MoneyPrinterTurbo', 'storage', 'tasks');
const QUEUE_JOB_STATES = ['waiting', 'active', 'delayed', 'prioritized', 'paused'];

function argValue(name) {
  const prefix = `--${name}=`;
  for (const arg of process.argv.slice(2)) {
    if (arg.startsWith(prefix)) return arg.slice(prefix.length);
  }
  const idx = process.argv.indexOf(`--${name}`);
  if (idx !== -1 && process.argv[idx + 1] && !process.argv[idx + 1].startsWith('--')) {
    return process.argv[idx + 1];
  }
  return null;
}

function hasFlag(name) {
  return process.argv.includes(`--${name}`);
}

function parseDays() {
  const raw = argValue('days') ?? process.env.VIDEO_RETENTION_DAYS ?? '2';
  const days = Number(raw);
  if (!Number.isFinite(days) || days < 0) {
    throw new Error(`invalid --days value "${raw}"`);
  }
  return days;
}

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n}B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)}KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)}MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)}GB`;
}

async function pathExists(target) {
  try {
    await fs.access(target);
    return true;
  } catch {
    return false;
  }
}

async function getProtectedTaskIds({ skipQueueGuard = false } = {}) {
  if (skipQueueGuard) return new Set();
  let Queue;
  let getConnectionOptions;
  let QUEUE_NAME;
  try {
    ({ Queue } = require('bullmq'));
    ({ getConnectionOptions, QUEUE_NAME } = require('../workers/uploadWorker'));
  } catch (error) {
    throw new Error(`queue guard unavailable: ${error.message}`);
  }

  const queue = new Queue(QUEUE_NAME, { connection: getConnectionOptions() });
  const protectedIds = new Set();
  try {
    for (const state of QUEUE_JOB_STATES) {
      // eslint-disable-next-line no-await-in-loop
      const jobs = await queue.getJobs([state], 0, 500);
      for (const job of jobs) {
        const data = job && job.data ? job.data : {};
        const taskId = String(data.taskId || '').trim();
        if (taskId) protectedIds.add(taskId);
        const filePath = String(data.filePath || '').trim();
        if (filePath) {
          const base = path.basename(path.dirname(filePath));
          if (/^[A-Za-z0-9_-]{4,80}$/.test(base)) protectedIds.add(base);
        }
      }
    }
  } finally {
    await queue.close().catch(() => {});
  }
  return protectedIds;
}

async function listLocalCandidates(tasksDir, cutoffMs) {
  let dirents;
  try {
    dirents = await fs.readdir(tasksDir, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }

  const candidates = [];
  for (const dirent of dirents) {
    if (!dirent.isDirectory()) continue;
    const taskId = dirent.name;
    const taskDir = path.join(tasksDir, taskId);
    let files;
    try {
      // eslint-disable-next-line no-await-in-loop
      files = await fs.readdir(taskDir);
    } catch {
      continue;
    }
    const finals = files.filter((f) => /^final-.+\.mp4$/i.test(f)).sort();
    if (finals.length === 0) continue;
    const fileName = finals[0];
    const filePath = path.join(taskDir, fileName);
    let stat;
    try {
      // eslint-disable-next-line no-await-in-loop
      stat = await fs.stat(filePath);
    } catch {
      continue;
    }
    const modifiedMs = stat.mtimeMs || 0;
    if (modifiedMs >= cutoffMs) continue;
    candidates.push({
      taskId,
      fileName,
      filePath,
      taskDir,
      sizeBytes: stat.size || 0,
      modifiedAt: new Date(modifiedMs).toISOString(),
    });
  }
  return candidates.sort((a, b) => a.modifiedAt.localeCompare(b.modifiedAt));
}

async function cleanupLocal({ days, cutoffMs, apply, protectedIds, tasksDir }) {
  const candidates = await listLocalCandidates(tasksDir, cutoffMs);
  const result = { scanned: candidates.length, deleted: 0, skipped: 0, bytes: 0, items: [] };

  for (const item of candidates) {
    if (protectedIds.has(item.taskId)) {
      result.skipped += 1;
      result.items.push({ ...item, action: 'skip-protected' });
      continue;
    }
    result.items.push({ ...item, action: apply ? 'delete' : 'dry-run' });
    result.bytes += item.sizeBytes;
    if (apply) {
      // eslint-disable-next-line no-await-in-loop
      await fs.rm(item.taskDir, { recursive: true, force: true });
      result.deleted += 1;
    }
  }

  console.log(`[cleanup] local tasksDir=${tasksDir} days=${days} candidates=${candidates.length} ${apply ? 'deleted' : 'dry-run'}=${apply ? result.deleted : result.items.filter(i => i.action === 'dry-run').length} skipped=${result.skipped} bytes=${formatBytes(result.bytes)}`);
  for (const item of result.items) {
    console.log(`  - ${item.action} local ${item.taskId} ${item.modifiedAt} ${formatBytes(item.sizeBytes)} ${item.filePath}`);
  }
  return result;
}

async function cleanupCloud({ days, cutoffIso, apply, protectedIds }) {
  if (!process.env.DATABASE_URL) {
    console.log('[cleanup] cloud skipped (DATABASE_URL not set)');
    return { scanned: 0, deleted: 0, skipped: 0, bytes: 0, items: [] };
  }

  const { createCloudStore } = require('../lib/cloudStore');
  const store = createCloudStore();
  await store.init();

  const result = { scanned: 0, deleted: 0, skipped: 0, bytes: 0, items: [] };
  try {
    const candidates = await store.listOldVideos({ cutoff: cutoffIso, limit: 2000 });
    result.scanned = candidates.length;

    for (const video of candidates) {
      if (protectedIds.has(video.taskId)) {
        result.skipped += 1;
        result.items.push({ ...video, action: 'skip-protected' });
        continue;
      }

      result.items.push({ ...video, action: apply ? 'delete' : 'dry-run' });
      result.bytes += Number(video.sizeBytes) || 0;

      if (apply) {
        if (video.url && process.env.BLOB_READ_WRITE_TOKEN) {
          try {
            // eslint-disable-next-line global-require
            const { del } = require('@vercel/blob');
            // eslint-disable-next-line no-await-in-loop
            await del(video.url, { token: process.env.BLOB_READ_WRITE_TOKEN });
          } catch (error) {
            console.warn(`[cleanup] blob delete failed for ${video.taskId}: ${error.message}`);
          }
        }
        // eslint-disable-next-line no-await-in-loop
        await store.deleteVideo(video.taskId);
        result.deleted += 1;
      }
    }
  } finally {
    await store.close().catch(() => {});
  }

  console.log(`[cleanup] cloud days=${days} candidates=${result.scanned} ${apply ? 'deleted' : 'dry-run'}=${apply ? result.deleted : result.items.filter(i => i.action === 'dry-run').length} skipped=${result.skipped} bytes=${formatBytes(result.bytes)}`);
  for (const item of result.items) {
    console.log(`  - ${item.action} cloud ${item.taskId} ${item.modifiedAt || 'unknown'} ${formatBytes(item.sizeBytes)} ${item.url || ''}`);
  }
  return result;
}

async function main() {
  const days = parseDays();
  const apply = hasFlag('apply');
  const dryRun = hasFlag('dry-run') || !apply;
  const skipQueueGuard = hasFlag('no-queue-guard');
  const localOnly = hasFlag('local-only');
  const cloudOnly = hasFlag('cloud-only');

  if (localOnly && cloudOnly) {
    throw new Error('use only one of --local-only or --cloud-only');
  }

  const cutoffMs = Date.now() - days * 24 * 60 * 60 * 1000;
  const cutoffIso = new Date(cutoffMs).toISOString();
  const tasksDir = path.resolve(process.env.MPT_TASKS_DIR || DEFAULT_TASKS_DIR);

  console.log(`[cleanup] mode=${apply ? 'APPLY' : 'DRY-RUN'} days=${days} cutoff=${cutoffIso}`);
  if (!apply) {
    console.log('[cleanup] dry-run only; pass --apply to delete');
  }

  const protectedIds = await getProtectedTaskIds({ skipQueueGuard });
  console.log(`[cleanup] protected taskIds from queue=${protectedIds.size}`);

  if (!cloudOnly) {
    await cleanupLocal({ days, cutoffMs, apply, protectedIds, tasksDir });
  } else {
    console.log('[cleanup] local skipped (--cloud-only)');
  }

  if (!localOnly) {
    await cleanupCloud({ days, cutoffIso, apply, protectedIds });
  } else {
    console.log('[cleanup] cloud skipped (--local-only)');
  }
}

main().catch((error) => {
  console.error(`[cleanup] failed: ${error.message}`);
  process.exit(1);
});
