'use strict';

/**
 * Build on-demand Reel render payloads.
 *
 * Topic Reels use the topic as MPT's subject and let MPT write the narration.
 * Quran Reels never ask the model to invent religious claims: the narration is
 * copied verbatim from the curated Urdu tafseer file, with the same voice and
 * visual settings the Quran autopilot uses.
 */

const fs = require('fs');
const path = require('path');
const { normalizePlatform } = require('./platform');
const { cleanHook, buildHookScript } = require('./reelHook');
const { subtitleStyleFrom } = require('./reelStyle');

const ROOT_DIR = path.resolve(__dirname, '..');
const QURAN_SOURCE = 'config/quran-fussilat-19-25.json';
const QURAN_CONFIG = 'config/quranAutopilot.json';
const TOPIC_CONFIG = 'config/autopilot.json';

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function cleanText(value, maxLength) {
  if (value === undefined || value === null) return undefined;
  const text = String(value).trim().replace(/\s+/g, ' ');
  if (!text) return undefined;
  return text.slice(0, maxLength);
}

function createReelGenerator(options = {}) {
  const rootDir = options.rootDir || ROOT_DIR;
  const sourcePath = path.resolve(rootDir, options.sourceFile || QURAN_SOURCE);
  const configPath = path.resolve(rootDir, options.configFile || QURAN_CONFIG);

  function quranSettings() {
    try {
      return readJson(configPath);
    } catch {
      return {};
    }
  }

  function topicSettings() {
    try {
      return readJson(path.resolve(rootDir, TOPIC_CONFIG));
    } catch {
      return {};
    }
  }

  function topicPayload(input = {}) {
    const topic = cleanText(input.topic, 160);
    if (!topic) throw new Error('Enter a topic for the Reel.');
    if (topic.length < 8) throw new Error('The topic needs at least 8 characters.');
    const title = cleanText(input.title, 80) || topic.slice(0, 80);
    const description = cleanText(input.description, 10000) || title;
    const platform = normalizePlatform(input.platform);
    const hook = cleanHook(input.hook, 100);
    return {
      platform,
      postType: platform === 'youtube' ? 'shorts' : 'reel',
      topic,
      title,
      description,
      ...(hook ? { hook } : {}),
      ...subtitleStyleFrom(topicSettings()),
      taskId: null,
    };
  }

  function quranPayload(input = {}) {
    const ayah = Number(input.ayah);
    if (!Number.isInteger(ayah) || ayah < 19 || ayah > 25) {
      throw new Error('Choose an ayah between 19 and 25.');
    }

    const sourceFile = readJson(sourcePath);
    const entry = (sourceFile.ayahs || []).find((item) => Number(item.ayah) === ayah);
    if (!entry) throw new Error(`No curated tafseer source for ayah ${ayah}.`);

    const settings = quranSettings();
    const voiceName = String(settings.voiceName || 'ur-PK-AsadNeural');
    const videoLanguage = String(settings.videoLanguage || 'ur');
    const videoSource = String(settings.videoSource || 'pexels');
    const videoTerms = String(
      settings.videoTerms || 'calm nature, night sky, quiet landscape, soft light'
    );

    // Verbatim curated text only. No model rewriting or user text for Quran.
    const hook = cleanHook(input.hook, 100) || `سورۃ فصلت کی آیت ${ayah}۔`;
    const videoScript = buildHookScript(
      hook,
      [entry.urduTranslation, entry.tafseerPoint].filter(Boolean).join(' ')
    );

    const platform = normalizePlatform(input.platform);
    return {
      platform,
      postType: platform === 'youtube' ? 'shorts' : 'reel',
      topic: `سورۃ فصلت: آیت ${ayah}`,
      title: `سورۃ فصلت: آیت ${ayah}`,
      description: entry.urduTranslation,
      taskId: `fussilat-41:${ayah}`,
      hook,
      videoScript,
      subtitleEnabled: true,
      voiceName,
      videoLanguage,
      videoSource,
      videoTerms,
      ...subtitleStyleFrom(settings),
      grounded: true,
    };
  }

  return {
    async buildPayload(input = {}) {
      const mode = String(input.mode || 'topic').trim().toLowerCase();
      if (mode === 'topic') return topicPayload(input);
      if (mode === 'quran' || mode === 'quran-ayah') return quranPayload(input);
      throw new Error('Reel mode must be "topic" or "quran".');
    },
  };
}

module.exports = {
  createReelGenerator,
  QURAN_SOURCE,
  QURAN_CONFIG,
};
