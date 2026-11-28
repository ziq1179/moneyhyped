'use strict';

/**
 * Append-only publishing log (`data/publish-history.jsonl`), one JSON object per
 * line. The worker writes here after a publish succeeds or finally fails, and
 * the UI reads the newest entries for its history table.
 *
 * JSONL keeps appends cheap and crash-safe: a truncated last line is skipped
 * instead of corrupting the whole file.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT_DIR = path.resolve(__dirname, '..');
const DEFAULT_HISTORY_FILE = path.join(ROOT_DIR, 'data', 'publish-history.jsonl');
const MAX_LINES = 5000;
const KEEP_LINES = 2000;

function createPublishHistory(options = {}) {
  const filePath = path.resolve(options.filePath || process.env.PUBLISH_HISTORY_FILE || DEFAULT_HISTORY_FILE);
  const dir = path.dirname(filePath);

  function ensureDir() {
    fs.mkdirSync(dir, { recursive: true });
  }

  /**
   * @param {object} entry
   * @returns {object} the stored entry (with id + at filled in)
   */
  function append(entry = {}) {
    ensureDir();
    const stored = {
      id: crypto.randomUUID(),
      at: new Date().toISOString(),
      status: 'published',
      ...entry,
    };
    fs.appendFileSync(filePath, `${JSON.stringify(stored)}\n`, 'utf8');
    trimIfNeeded();
    return stored;
  }

  function trimIfNeeded() {
    try {
      const lines = fs.readFileSync(filePath, 'utf8').split('\n').filter(Boolean);
      if (lines.length <= MAX_LINES) return;
      const kept = lines.slice(-KEEP_LINES);
      fs.writeFileSync(filePath, `${kept.join('\n')}\n`, 'utf8');
    } catch {
      // Trimming is best-effort; never fail a publish because of it.
    }
  }

  /** @returns {Array<object>} newest first. */
  function read({ limit = 50 } = {}) {
    let text;
    try {
      text = fs.readFileSync(filePath, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
    const entries = [];
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        entries.push(JSON.parse(line));
      } catch {
        // Skip a half-written line.
      }
    }
    return entries.reverse().slice(0, Math.max(1, Math.min(Number(limit) || 50, 500)));
  }

  return { filePath, append, read };
}

module.exports = { createPublishHistory, DEFAULT_HISTORY_FILE };
