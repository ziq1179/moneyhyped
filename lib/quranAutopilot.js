'use strict';

/**
 * Quran Tafheem autopilot.
 *
 * Three grounded Urdu posts per day, one ayah each, rotating through Surah
 * Fussilat 41:19-25. Content is grounded in a curated local summary of known
 * Urdu tafseer sources (see config/quran-fussilat-19-35.json); Groq only
 * phrases the posts, it is not asked to invent religious claims.
 *
 * config.postType chooses the Facebook endpoint:
 *   - "reel" (default): 9:16 Urdu narrated Reels with a fixed, source-grounded
 *     video_script and an Urdu Edge TTS voice.
 *   - "text": plain /feed posts (kept for backward compatibility and tests).
 *
 * Both go through the same BullMQ worker, so retries, scheduling and publish
 * history work exactly like the rest of the pipeline.
 */

const fs = require('fs');
const path = require('path');
const {
  buildSlots,
  dateKey,
  readConfig: readJsonConfig,
} = require('./autopilotScheduler');
const { cleanHook, buildHookScript } = require('./reelHook');
const { subtitleStyleFrom } = require('./reelStyle');

const ROOT_DIR = path.resolve(__dirname, '..');
const DEFAULT_CONFIG_PATH = path.join(ROOT_DIR, 'config', 'quranAutopilot.json');
const DEFAULT_STATE_PATH = path.join(ROOT_DIR, 'data', 'quran-autopilot-state.json');

function loadState(statePath = DEFAULT_STATE_PATH) {
  try {
    return {
      lastDate: null,
      generatedAt: null,
      nextAyah: null,
      entries: [],
      ...JSON.parse(fs.readFileSync(statePath, 'utf8')),
    };
  } catch (error) {
    if (error.code !== 'ENOENT') {
      console.warn(`[quranAutopilot] ignoring unreadable state: ${error.message}`);
    }
    return { lastDate: null, generatedAt: null, nextAyah: null, entries: [] };
  }
}

function saveState(statePath, state) {
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}

function createQuranAutopilot(options = {}) {
  const rootDir = options.rootDir || ROOT_DIR;
  const configPath = options.configPath || DEFAULT_CONFIG_PATH;
  const statePath = options.statePath || DEFAULT_STATE_PATH;
  const configStore = options.configStore || null;
  const stateStore = options.stateStore || null;
  const config = options.config || (configStore && configStore.get()) || readJsonConfig(configPath);

  const clock = options.clock || (() => new Date());
  const random = options.random || Math.random;
  const generator = options.generator;
  const enqueue = options.enqueue;
  const pages = options.pages;
  const logger = options.logger || console;

  if (!generator || !enqueue || !pages) {
    throw new Error('quran autopilot needs generator, enqueue and page resolver');
  }

  const postType = config.postType === 'text' ? 'text' : 'reel';
  const voiceName = String(config.voiceName || 'ur-PK-AsadNeural');
  const videoLanguage = String(config.videoLanguage || 'ur');
  const count = Math.max(1, Number(config.postsPerDay) || 3);
  const subtitleStyle = subtitleStyleFrom(config);
  const startAyah = Number(config.startAyah) || 19;
  const endAyah = Number(config.endAyah) || 25;
  const range = endAyah - startAyah + 1;
  if (range < 1) throw new Error('endAyah must be >= startAyah');

  function isEnabled() {
    return configStore ? configStore.get().enabled !== false : config.enabled !== false;
  }

  async function currentState() {
    return stateStore ? stateStore.load() : loadState(statePath);
  }

  async function persistState(state) {
    if (stateStore) await stateStore.save(state);
    else saveState(statePath, state);
  }

  function wrap(ayah) {
    return startAyah + ((((ayah - startAyah) % range) + range) % range);
  }

  function sourceForAyat(ayat) {
    const sourcePath = path.resolve(
      rootDir,
      config.sourceFile || 'config/quran-fussilat-19-25.json'
    );
    const source = JSON.parse(fs.readFileSync(sourcePath, 'utf8'));
    const lookup = new Map((source.ayahs || []).map((item) => [Number(item.ayah), item]));
    return ayat.map((ayah) => {
      const item = lookup.get(ayah);
      if (!item) throw new Error(`no tafseer source found for ayah ${ayah}`);
      return (
        `آیت ${ayah}\n` +
        `اردو ترجمہ: ${item.urduTranslation}\n` +
        `مختصر تفسیر: ${item.tafseerPoint}`
      );
    });
  }

  function buildStatus(now, state) {
    const today = dateKey(now);
    const textPostsPerDay = Math.max(0, Number(config.textPostsPerDay) || 0);
    return {
      enabled: isEnabled(),
      pageId: config.pageId,
      postType,
      voiceName: postType === 'reel' ? voiceName : null,
      postsPerDay: count,
      textPostsPerDay: postType === 'reel' ? textPostsPerDay : 0,
      ayahRange: [startAyah, endAyah],
      nextAyah: state.nextAyah || startAyah,
      generateAtLocal: config.generateAtLocal,
      window: [config.windowStartLocal, config.windowEndLocal],
      today,
      doneToday: state.lastDate === today,
      generatedAt: state.generatedAt,
      entries: state.lastDate === today ? state.entries : [],
      statePath: stateStore ? 'postgres:quran-autopilot-state' : statePath,
    };
  }

  function status() {
    const now = clock();
    if (!stateStore) return buildStatus(now, loadState(statePath));
    return currentState().then((state) => buildStatus(now, state));
  }

  async function runOnce({ force = false, dryRun = false } = {}) {
    if (!isEnabled()) return { skipped: 'disabled' };

    const now = clock();
    const today = dateKey(now);
    const state = await currentState();
    if (!force && state.lastDate === today) {
      return { skipped: 'already-ran', today, entries: state.entries };
    }

    const page = await pages.resolve(config.pageId);
    const textPostsPerDay = postType === 'reel' ? Math.max(0, Number(config.textPostsPerDay) || 0) : 0;
    const reelCount = postType === 'reel' ? count : 0;
    const textCount = postType === 'text' ? count : textPostsPerDay;
    const batches = [];
    if (reelCount > 0) batches.push({ kind: 'reel', count: reelCount, postType: 'reel' });
    if (textCount > 0) batches.push({ kind: 'text', count: textCount, postType: 'text' });
    const total = batches.reduce((n, b) => n + b.count, 0);
    if (total < 1) return { skipped: 'nothing-to-generate', today };

    const baseAyah = state.nextAyah || startAyah;
    const ayat = Array.from({ length: total }, (_, index) => wrap(baseAyah + index));

    // Rotation already guarantees a fresh ayah for every post. Feeding past
    // labels back as "avoid" would block an ayah from ever repeating after the
    // 19-35 range wraps (and would reject the exact label format it asks for).
    const avoid = [];
    const mappedBatches = [];
    let offset = 0;
    for (const batch of batches) {
      const batchAyat = ayat.slice(offset, offset + batch.count);
      offset += batch.count;
      const sourceText = sourceForAyat(batchAyat).join('\n\n');
      const promptTemplate = batch.kind === 'text'
        ? String(config.textTopicPrompt || config.topicPrompt || '')
        : String(config.topicPrompt || '');
      const prompt = promptTemplate.replace('{source}', sourceText);
      // eslint-disable-next-line no-await-in-loop
      const posts = await generator.generate({ count: batch.count, prompt, avoid });
      const mapped = posts.map((post, index) => {
        const found = batchAyat.find((ayah) =>
          new RegExp(`\\b${ayah}\\b`).test(String(post.topic || ''))
        );
        const ayah = found || batchAyat[index] || batchAyat[0];
        const hook =
          cleanHook(post.hook) ||
          cleanHook(post.title, 100) ||
          `???? ????: ??? ${ayah}?`;
        const groundedScript = buildHookScript(hook, post.script || post.caption);
        return { ...post, ayah, hook, groundedScript, kind: batch.kind, postType: batch.postType };
      });
      mappedBatches.push(...mapped);
    }

    const slots = buildSlots({
      date: now,
      count: mappedBatches.length,
      startLocal: config.windowStartLocal || '08:00',
      endLocal: config.windowEndLocal || '20:00',
      minGapMinutes: Number(config.minGapMinutes) || 180,
      leadMinutes: Number(config.leadMinutes) || 45,
      random,
      now,
    });

    if (dryRun) {
      return {
        ran: false,
        dryRun: true,
        today,
        page: { id: page.id, name: page.name },
        entries: mappedBatches.map((post, index) => ({
          ayah: post.ayah,
          label: post.topic,
          title: post.title,
          hook: post.hook,
          text: post.caption,
          script: post.postType === 'reel' ? post.groundedScript : null,
          postType: post.postType,
          scheduledPublishTime: slots[index].unixSeconds,
          localTime: slots[index].localTime,
        })),
      };
    }

    logger.log(
      `[quranAutopilot] ${today}: ${mappedBatches.length} Urdu posts for ${page.name} (` +
        `reel ${reelCount}, text ${textCount}), ` +
        `ayah ${mappedBatches.map((post) => post.ayah).join(', ')} at ` +
        `${slots.map((slot) => slot.localTime).join(', ')}`
    );

    const entries = [];
    for (let index = 0; index < mappedBatches.length; index += 1) {
      const post = mappedBatches[index];
      const slot = slots[index];
      const payload = {
        topic: post.topic,
        pageId: page.id,
        pageName: page.name,
        pageAccessToken: page.token,
        postType: post.postType,
        title: post.title,
        description: post.caption,
        taskId: `fussilat-41:${post.ayah}:${post.postType}`,
        scheduledPublishTime: slot.unixSeconds,
      };
      if (post.postType === 'reel') {
        payload.videoScript = post.groundedScript;
        payload.hook = post.hook;
        payload.voiceName = voiceName;
        payload.videoLanguage = videoLanguage;
        payload.videoSource = config.videoSource || 'pexels';
        payload.bgmType = ''; // Quran Tafheem: narration only, no background music.
        if (config.videoTerms) payload.videoTerms = config.videoTerms;
        if (config.fontName) payload.fontName = config.fontName;
        Object.assign(payload, subtitleStyle);
      }
      // eslint-disable-next-line no-await-in-loop
      const job = await enqueue(payload);
      const entry = {
        jobId: String(job.id),
        ayah: post.ayah,
        label: post.topic,
        title: post.title,
        hook: post.hook,
        text: post.caption,
        postType: post.postType,
        scheduledPublishTime: slot.unixSeconds,
        localTime: slot.localTime,
      };
      entries.push(entry);
      state.lastDate = today;
      state.generatedAt = now.toISOString();
      state.nextAyah = wrap(post.ayah + 1);
      state.entries = entries;
      await persistState(state);
      logger.log(`[quranAutopilot] queued job ${entry.jobId}: ${post.postType} ayah ${entry.ayah} -> ${entry.localTime}`);
    }

    return { ran: true, today, page: { id: page.id, name: page.name }, entries };
  }

  function setEnabled(enabled) {
    if (configStore) {
      const updated = { ...configStore.get(), enabled: Boolean(enabled) };
      return configStore.set(updated).then(() => {
        config.enabled = updated.enabled;
        return config.enabled;
      });
    }
    const updated = { ...readJsonConfig(configPath), enabled: Boolean(enabled) };
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, `${JSON.stringify(updated, null, 2)}\n`, 'utf8');
    config.enabled = updated.enabled;
    return config.enabled;
  }

  return { config, status, runOnce, setEnabled, wrap, sourceForAyat };
}

module.exports = {
  DEFAULT_CONFIG_PATH,
  DEFAULT_STATE_PATH,
  loadState,
  saveState,
  createQuranAutopilot,
};
