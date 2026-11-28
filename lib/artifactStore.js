'use strict';

/**
 * Artifact bridge between the render container and the web service.
 *
 * Rendering and the web UI are separate Vercel workloads with ephemeral disks.
 * The worker uploads each finished MP4 to Vercel Blob, records its metadata in
 * Postgres, and the UI lists/streams it from there. When publishing an existing
 * video, a Blob URL is downloaded into the worker's local /tmp first.
 */

const fs = require('fs').promises;
const fss = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');

function isRemoteReference(reference) {
  return /^https?:\/\//i.test(String(reference || ''));
}

function safeTaskId(taskId) {
  return String(taskId || 'video')
    .replace(/[^A-Za-z0-9_-]/g, '-')
    .slice(0, 80);
}

function createArtifactStore(options = {}) {
  const store = options.store || null;
  const blobToken = options.blobToken || process.env.BLOB_READ_WRITE_TOKEN || null;
  const downloadDir = path.resolve(
    options.downloadDir || process.env.ARTIFACT_TMP_DIR || path.join(os.tmpdir(), 'moneyprinter-artifacts')
  );

  const downloaded = new Set();

  async function localize(reference) {
    const value = String(reference || '').trim();
    if (!isRemoteReference(value)) return value;

    await fs.mkdir(downloadDir, { recursive: true });
    const target = path.join(downloadDir, `${crypto.randomUUID()}.mp4`);
    const response = await fetch(value);
    if (!response.ok) {
      throw new Error(`could not download video artifact: HTTP ${response.status}`);
    }
    if (!response.body) {
      throw new Error('could not download video artifact: empty response body');
    }
    await pipeline(Readable.fromWeb(response.body), fss.createWriteStream(target));
    downloaded.add(target);
    return target;
  }

  async function release(localPath) {
    if (!localPath || !downloaded.has(localPath)) return;
    downloaded.delete(localPath);
    await fs.unlink(localPath).catch(() => {});
  }

  async function publishRenderedVideo({ taskId, filePath, title, aspect = '9:16', metadata = {} }) {
    const localPath = await localize(filePath);
    const stat = await fs.stat(localPath);
    let url = null;

    if (blobToken) {
      // eslint-disable-next-line global-require
      const { put } = require('@vercel/blob');
      const blob = await put(
        `videos/${safeTaskId(taskId || crypto.randomUUID())}/${path.basename(localPath)}`,
        fss.createReadStream(localPath),
        {
          access: 'public',
          token: blobToken,
          contentType: 'video/mp4',
          addRandomSuffix: false,
        }
      );
      url = blob.url;
    }

    const video = {
      taskId: safeTaskId(taskId || crypto.randomUUID()),
      fileName: path.basename(localPath),
      title: title || null,
      aspect,
      sizeBytes: stat.size,
      durationSec: metadata.durationSec || null,
      modifiedAt: new Date().toISOString(),
      url,
      metadata: { ...metadata, originalFilePath: filePath, blobPathname: url ? new URL(url).pathname : null },
    };

    if (store && url) {
      await store.upsertVideo(video);
    }
    return video;
  }

  return {
    enabled: Boolean(blobToken && store),
    blobToken,
    downloadDir,
    localize,
    release,
    publishRenderedVideo,
  };
}

module.exports = { createArtifactStore, isRemoteReference };
