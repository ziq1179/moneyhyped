'use strict';

/**
 * Render one grounded Urdu Quran Tafheem Reel now (no Facebook upload).
 *
 * Usage:
 *   node scripts/renderQuranAyah.js --ayah 22
 *
 * The narration is copied only from config/quran-fussilat-19-25.json. Nothing
 * is invented by the model. Output is the standard 9:16 MPT task artifact.
 */

const fs = require('fs');
const path = require('path');
const { loadEnv } = require('../lib/loadEnv');

loadEnv();

const { requestVideoGeneration, pollTaskCompletion } = require('../lib/moneyPrinterClient');

const ROOT_DIR = path.resolve(__dirname, '..');
const SOURCE_PATH = path.join(ROOT_DIR, 'config', 'quran-fussilat-19-25.json');
const CONFIG_PATH = path.join(ROOT_DIR, 'config', 'quranAutopilot.json');
const STATE_PATH = path.join(ROOT_DIR, 'data', 'quran-autopilot-state.json');

function readArg(name) {
  const marker = `--${name}`;
  const index = process.argv.indexOf(marker);
  return index >= 0 ? process.argv[index + 1] : null;
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

async function main() {
  let ayah = Number(readArg('ayah'));
  if (!Number.isInteger(ayah)) {
    try {
      ayah = Number(readJson(STATE_PATH).nextAyah) || 22;
    } catch {
      ayah = 22;
    }
  }

  const source = readJson(SOURCE_PATH).ayahs.find((item) => Number(item.ayah) === ayah);
  if (!source) {
    throw new Error(`No curated source for ayah ${ayah}; choose 19-25.`);
  }

  const config = readJson(CONFIG_PATH);
  const voiceName = String(config.voiceName || 'ur-PK-AsadNeural');
  const videoLanguage = String(config.videoLanguage || 'ur');
  const videoSource = String(config.videoSource || 'pexels');
  const videoTerms = String(
    config.videoTerms || 'calm nature, night sky, quiet landscape, soft light'
  );

  // Copy the curated Urdu source verbatim. No model rewriting for religious text.
  const videoScript = [
    `سورۃ فصلت کی آیت ${ayah}۔`,
    source.urduTranslation,
    source.tafseerPoint,
  ]
    .filter(Boolean)
    .join(' ');

  if (!process.env.MPT_TASKS_DIR) {
    process.env.MPT_TASKS_DIR = path.join(
      ROOT_DIR,
      'vendor',
      'MoneyPrinterTurbo',
      'storage',
      'tasks'
    );
  }

  const pollIntervalMs = Math.max(1000, Number(process.env.MPT_POLL_INTERVAL_MS) || 5000);
  const pollMaxAttempts = Math.max(1, Number(process.env.MPT_POLL_MAX_ATTEMPTS) || 360);

  console.log(`[renderQuranAyah] ayah ${ayah}, voice ${voiceName}, aspect 9:16`);
  const taskId = await requestVideoGeneration({
    video_subject: `سورۃ فصلت: آیت ${ayah}`,
    video_script: videoScript,
    video_aspect: '9:16',
    subtitle_enabled: true,
    voice_name: voiceName,
    video_language: videoLanguage,
    video_source: videoSource,
    video_terms: videoTerms,
    font_name: config.fontName || 'MicrosoftYaHeiBold.ttc',
  });

  console.log(`[renderQuranAyah] task ${taskId} submitted; rendering...`);
  const videoPath = await pollTaskCompletion(taskId, pollIntervalMs, pollMaxAttempts);
  const stat = fs.statSync(videoPath);
  console.log(
    JSON.stringify(
      { ok: true, ayah, taskId, videoPath, bytes: stat.size, voiceName, aspect: '9:16' },
      null,
      2
    )
  );
}

main().catch((error) => {
  console.error(`[renderQuranAyah] failed: ${error && error.message ? error.message : error}`);
  process.exitCode = 1;
});
