'use strict';

/**
 * Read-only view of MoneyPrinterTurbo's rendered videos, so the publishing UI
 * can offer "use an existing MP4" without touching the render pipeline.
 *
 * A task directory looks like:
 *   storage/tasks/<task-id>/
 *     final-1.mp4      <- the finished 9:16 video
 *     script.json      <- params.video_subject / params.video_aspect
 *
 * Durations come from ffprobe and are cached per file+mtime, because probing
 * every video on every page load would be slow.
 */

const fs = require('fs').promises;
const fsSync = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const ROOT_DIR = path.resolve(__dirname, '..');
const DEFAULT_TASKS_DIR = path.join(
  ROOT_DIR,
  'vendor',
  'MoneyPrinterTurbo',
  'storage',
  'tasks'
);

function defaultFfprobePath() {
  if (process.env.FFPROBE_PATH) return process.env.FFPROBE_PATH;
  const bundled = path.join(ROOT_DIR, 'vendor', 'ffmpeg', 'bin', 'ffprobe.exe');
  return fsSync.existsSync(bundled) ? bundled : 'ffprobe';
}

function probeDuration(ffprobePath, file) {
  return new Promise((resolve) => {
    execFile(
      ffprobePath,
      [
        '-v', 'error',
        '-show_entries', 'format=duration',
        '-of', 'default=noprint_wrappers=1:nokey=1',
        file,
      ],
      { timeout: 15000, windowsHide: true },
      (error, stdout) => {
        if (error) return resolve(null);
        const seconds = Number(String(stdout).trim());
        resolve(Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 10) / 10 : null);
      }
    );
  });
}

function readTaskMeta(taskDir) {
  try {
    const raw = fsSync.readFileSync(path.join(taskDir, 'script.json'), 'utf8');
    const parsed = JSON.parse(raw);
    const params = parsed.params || {};
    return {
      title: params.video_subject ? String(params.video_subject) : null,
      aspect: params.video_aspect ? String(params.video_aspect) : null,
      script: params.video_script ? String(params.video_script) : null,
    };
  } catch {
    return { title: null, aspect: null, script: null };
  }
}

async function newestFinalVideo(taskDir) {
  let entries;
  try {
    entries = await fs.readdir(taskDir);
  } catch {
    return null;
  }
  const candidates = entries
    .filter((name) => /^final-.*\.mp4$/i.test(name))
    .sort();
  return candidates.length > 0 ? candidates[candidates.length - 1] : null;
}

function createVideoLibrary(options = {}) {
  const tasksDir = path.resolve(options.tasksDir || process.env.MPT_TASKS_DIR || DEFAULT_TASKS_DIR);
  const ffprobePath = options.ffprobePath || defaultFfprobePath();
  const durationCache = new Map();

  async function durationOf(file, mtimeMs) {
    const key = `${file}:${mtimeMs}`;
    if (durationCache.has(key)) return durationCache.get(key);
    const value = await probeDuration(ffprobePath, file);
    durationCache.set(key, value);
    return value;
  }

  /** @returns {Promise<Array<object>>} newest first. */
  async function list() {
    let dirents;
    try {
      dirents = await fs.readdir(tasksDir, { withFileTypes: true });
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }

    const videos = [];
    for (const dirent of dirents) {
      if (!dirent.isDirectory()) continue;
      const taskDir = path.join(tasksDir, dirent.name);
      const fileName = await newestFinalVideo(taskDir);
      if (!fileName) continue;

      const file = path.join(taskDir, fileName);
      let stat;
      try {
        stat = await fs.stat(file);
      } catch {
        continue;
      }
      if (!stat.size) continue;

      const meta = readTaskMeta(taskDir);
      videos.push({
        taskId: dirent.name,
        fileName,
        title: meta.title || dirent.name,
        aspect: meta.aspect,
        sizeBytes: stat.size,
        modifiedAt: stat.mtime.toISOString(),
        durationSec: await durationOf(file, stat.mtimeMs),
      });
    }

    videos.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));
    return videos;
  }

  /** Resolve a task id to its MP4 path, refusing anything outside tasksDir. */
  async function resolve(taskId) {
    const id = String(taskId || '').trim();
    if (!/^[A-Za-z0-9_-]{4,80}$/.test(id)) {
      const error = new Error(`invalid task id "${id}"`);
      error.statusCode = 400;
      throw error;
    }
    const taskDir = path.resolve(tasksDir, id);
    if (!taskDir.startsWith(path.resolve(tasksDir) + path.sep)) {
      const error = new Error('invalid task id');
      error.statusCode = 400;
      throw error;
    }
    const fileName = await newestFinalVideo(taskDir);
    if (!fileName) {
      const error = new Error(`no rendered video found for task "${id}"`);
      error.statusCode = 404;
      throw error;
    }
    const file = path.join(taskDir, fileName);
    const stat = await fs.stat(file);
    const meta = readTaskMeta(taskDir);
    return {
      taskId: id,
      filePath: file,
      fileName,
      sizeBytes: stat.size,
      modifiedAt: stat.mtime.toISOString(),
      title: meta.title,
      aspect: meta.aspect,
    };
  }

  return { tasksDir, ffprobePath, list, resolve };
}

module.exports = { createVideoLibrary, DEFAULT_TASKS_DIR, probeDuration };
