'use strict';

/**
 * Destination normalization shared by the UI API and the BullMQ worker.
 *
 * `platform` defaults to Facebook so every existing job payload keeps working.
 * YouTube jobs are manual-only and always use the `shorts` post type.
 */

function httpError(message) {
  const error = new Error(message);
  error.statusCode = 400;
  return error;
}

function normalizePlatform(value) {
  const raw =
    value === undefined || value === null || value === ''
      ? 'facebook'
      : String(value).trim().toLowerCase();
  if (raw === 'facebook' || raw === 'youtube') return raw;
  throw httpError(`platform must be "facebook" or "youtube" (got "${value}")`);
}

function normalizeYouTubePostType(value) {
  const key = String(value === undefined || value === null || value === '' ? 'shorts' : value)
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_');
  if (key === 'shorts' || key === 'short') return 'shorts';
  throw httpError(`YouTube postType must be "shorts" (got "${value}")`);
}

module.exports = {
  normalizePlatform,
  normalizeYouTubePostType,
};
