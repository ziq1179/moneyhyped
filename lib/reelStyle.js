'use strict';

/**
 * Per-page subtitle styling for generated Reels.
 *
 * These values map to MoneyPrinterTurbo's VideoParams fields in
 * workers/uploadWorker.js. They are deliberately payload-only: no vendored MPT
 * changes, no new secrets, and no change to existing page/topic IDs.
 */

const DEFAULT_SUBTITLE_STYLE = Object.freeze({
  fontName: 'BeVietnamPro-Bold.ttf',
  fontSize: 72,
  textForeColor: '#FFFFFF',
  strokeColor: '#000000',
  strokeWidth: 2.5,
  textBackgroundColor: '#000000',
  roundedSubtitleBackground: true,
  subtitlePosition: 'two_thirds_bottom',
});

function subtitleStyleFrom(config = {}) {
  const explicit = config.subtitleStyle || {};
  const style = { ...DEFAULT_SUBTITLE_STYLE, ...explicit };
  // Older Quran configs carried a top-level fontName. Keep that working.
  if (!explicit.fontName && config.fontName) style.fontName = String(config.fontName);
  return style;
}

module.exports = { DEFAULT_SUBTITLE_STYLE, subtitleStyleFrom };
