'use strict';

/**
 * Cloud versions of the local file-backed adapters.
 *
 * The HTTP surface and schedulers depend on small interfaces (pages.list,
 * history.append, videos.resolve...). These factories return the same
 * interfaces backed by Postgres/Vercel Blob instead of disk.
 */

const path = require('path');
const {
  readConfig,
  TOKEN_PATTERN,
} = require('./pageRegistry');

class CloudError extends Error {
  constructor(statusCode, message, code) {
    super(message);
    this.statusCode = statusCode;
    if (code) this.code = code;
  }
}

/** Page catalogue with tokens in Postgres instead of .env. */
function createCloudPageRegistry({ rootDir, store, env = process.env }) {
  const pages = readConfig(rootDir);

  async function findPage(pageId) {
    const page = pages.find((candidate) => String(candidate.id) === String(pageId));
    if (!page) {
      const known = pages.map((p) => `${p.name} (${p.id})`).join(', ');
      throw new CloudError(404, `unknown page "${pageId}". Known pages: ${known}`);
    }
    return page;
  }

  async function tokenFor(page) {
    const stored = await store.getPageToken(page.id);
    return stored || env[page.tokenEnv] || null;
  }

  return {
    async list() {
      const result = [];
      for (const page of pages) {
        // eslint-disable-next-line no-await-in-loop
        const token = await tokenFor(page);
        result.push({
          id: String(page.id),
          name: String(page.name),
          tokenEnv: String(page.tokenEnv),
          hasToken: Boolean(token),
        });
      }
      return result;
    },

    async resolve(pageId) {
      const page = await findPage(pageId);
      const token = await tokenFor(page);
      if (!token) {
        throw new CloudError(
          409,
          `page "${page.name}" is not connected yet — add its page access token in the UI`,
          'PAGE_NO_TOKEN'
        );
      }
      return {
        id: String(page.id),
        name: String(page.name),
        tokenEnv: String(page.tokenEnv),
        token: String(token),
      };
    },

    async saveToken(pageId, token) {
      const value = String(token || '').trim().replace(/^["'`]+|["'`]+$/g, '');
      if (!TOKEN_PATTERN.test(value)) {
        throw new CloudError(
          400,
          'that does not look like a page access token (expected a long "EAA..." string)'
        );
      }
      const page = await findPage(pageId);
      await store.savePageToken({
        pageId: String(page.id),
        tokenEnv: String(page.tokenEnv),
        name: String(page.name),
        token: value,
      });
      env[page.tokenEnv] = value;
      return { id: String(page.id), name: String(page.name), tokenEnv: String(page.tokenEnv) };
    },
  };
}

/** Append-only publish log backed by Postgres. */
function createCloudPublishHistory(store) {
  return {
    async append(entry) {
      return store.appendHistory(entry);
    },
    async read({ limit = 50 } = {}) {
      return store.readHistory({ limit });
    },
  };
}

/** Video library backed by Postgres metadata; files live in Vercel Blob. */
function createCloudVideoLibrary(store) {
  const tasksDir = process.env.MPT_TASKS_DIR
    ? path.resolve(process.env.MPT_TASKS_DIR)
    : null;

  function toVideo(row) {
    if (!row) return null;
    const filePath =
      row.url ||
      (row.metadata && row.metadata.filePath) ||
      (tasksDir ? path.join(tasksDir, row.taskId, row.fileName) : null);
    return {
      taskId: row.taskId,
      fileName: row.fileName,
      filePath,
      url: row.url || null,
      title: row.title || row.taskId,
      aspect: row.aspect || null,
      sizeBytes: row.sizeBytes,
      modifiedAt: row.modifiedAt,
      durationSec: row.durationSec,
    };
  }

  return {
    async list() {
      return (await store.listVideos()).map(toVideo);
    },

    async resolve(taskId) {
      const id = String(taskId || '').trim();
      if (!/^[A-Za-z0-9_-]{4,80}$/.test(id)) {
        throw new CloudError(400, `invalid task id "${id}"`);
      }
      const video = toVideo(await store.getVideo(id));
      if (!video) throw new CloudError(404, `no rendered video found for task "${id}"`);
      return video;
    },
  };
}

module.exports = {
  CloudError,
  createCloudPageRegistry,
  createCloudPublishHistory,
  createCloudVideoLibrary,
};
