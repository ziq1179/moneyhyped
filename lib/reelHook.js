'use strict';

/**
 * Shared opening-caption helpers for narrated Reels.
 *
 * The first spoken sentence doubles as the first visible subtitle, so we keep
 * the hook and the narration in one small utility. This never invents content:
 * callers decide where the hook text came from.
 */

const END_PUNCTUATION = /[.!?۔؟…]$/;

function cleanHook(value, maxLength = 100) {
  if (value === undefined || value === null) return '';
  return String(value)
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/^[•\-–—]\s*/, '')
    .slice(0, maxLength);
}

function buildHookScript(hook, script) {
  const h = cleanHook(hook);
  const s = String(script || '')
    .trim()
    .replace(/\s+/g, ' ');

  if (!h) return s;
  if (!s) return h;

  const hLower = h.toLocaleLowerCase();
  const sLower = s.toLocaleLowerCase();
  const bareHook = h.replace(END_PUNCTUATION, '').toLocaleLowerCase();
  if (sLower.startsWith(hLower) || sLower.startsWith(bareHook)) return s;

  return `${h}${END_PUNCTUATION.test(h) ? ' ' : '. '}${s}`;
}

module.exports = { cleanHook, buildHookScript };
