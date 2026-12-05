'use strict';

/**
 * Local autopilot: plan five Groq-written posts per day, render them once, and
 * hand them to the existing BullMQ worker with a scheduled publish time.
 *
 * Design notes
 *  - One batch per local calendar day, recorded in data/autopilot-state.json.
 *    Restarting the daemon cannot create a second batch for the same day.
 *  - Rendering happens immediately at 04:00; Facebook only publishes at the
 *    scheduled slot, so an 11-minute CPU render never makes a post late.
 *  - Slot times are random within each fifth of the 09:00-21:00 window, with a
 *    minimum gap so the five posts stay spread out.
 *  - All I/O is injected, so this can be smoke-tested without Groq, Redis or FB.
 */

const fs = require('fs');
const path = require('path');
const { buildHookScript } = require('./reelHook');
const { subtitleStyleFrom } = require('./reelStyle');

const ROOT_DIR = path.resolve(__dirname, '..');
const DEFAULT_CONFIG_PATH = path.join(ROOT_DIR, 'config', 'autopilot.json');
const DEFAULT_STATE_PATH = path.join(ROOT_DIR, 'data', 'autopilot-state.json');

function readConfig(configPath = DEFAULT_CONFIG_PATH) {
  return JSON.parse(fs.readFileSync(configPath, 'utf8'));
}

function writeConfig(configPath, config) {
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
}

function loadState(statePath = DEFAULT_STATE_PATH) {
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    return {
      lastDate: null,
      generatedAt: null,
      entries: [],
      topics: [],
      ...parsed,
    };
  } catch (error) {
    if (error.code !== 'ENOENT') {
      // A truncated state file is not worth losing a day's posts over.
      console.warn(`[autopilot] ignoring unreadable state: ${error.message}`);
    }
    return { lastDate: null, generatedAt: null, entries: [], topics: [] };
  }
}

function saveState(statePath, state) {
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}

function dateKey(date) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function timeToMinutes(hhmm) {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || '').trim());
  if (!match) throw new Error(`invalid local time "${hhmm}" (expected HH:MM)`);
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours > 23 || minutes > 59) throw new Error(`invalid local time "${hhmm}"`);
  return hours * 60 + minutes;
}

function minutesToLocal(date, minutes) {
  const result = new Date(date.getTime());
  result.setHours(0, 0, 0, 0);
  result.setMinutes(minutes);
  return result;
}

function formatLocalTime(date) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** Five increasing, rounded-to-5-minute timestamps inside the window. */
function buildSlots({
  date,
  count,
  startLocal,
  endLocal,
  minGapMinutes,
  leadMinutes,
  random,
  now,
}) {
  const start = timeToMinutes(startLocal);
  const end = timeToMinutes(endLocal);
  if (end <= start) throw new Error('windowEndLocal must be after windowStartLocal');

  const segment = (end - start) / count;
  const gap = Math.max(10, Number(minGapMinutes) || 90);
  // Meta needs 10 minutes, but the worker also has to render and upload the
  // first video before its slot. A late-started batch needs a real lead time or
  // it fails with FB_INVALID_SCHEDULE after a wasted render.
  const lead = Math.max(10, Number(leadMinutes) || 45);
  const nowMinutes = now.getHours() * 60 + now.getMinutes();
  const firstAllowed = Math.max(start, nowMinutes + lead);

  // Leave room for every remaining gap so no slot spills past the window end.
  let effectiveGap = gap;
  const latestFirst = end - (count - 1) * gap;
  if (firstAllowed > latestFirst) {
    // Starting late: compress the gaps only as far as Meta's 10-minute minimum
    // allows. If even that does not fit, fail instead of scheduling past end.
    const compressed = Math.floor(
      (end - firstAllowed) / Math.max(1, count - 1)
    );
    if (count > 1 && compressed < 10) {
      throw new Error(
        `not enough time left in the ${startLocal}-${endLocal} window to schedule ` +
          `${count} posts with at least 10 minutes between them`
      );
    }
    effectiveGap = Math.max(10, compressed);
  }

  const slots = [];
  let previous = -Infinity;
  for (let index = 0; index < count; index += 1) {
    const lower = Math.floor(start + index * segment);
    const upper = Math.floor(start + (index + 1) * segment);
    const span = Math.max(1, upper - lower);
    let minutes = lower + Math.floor(random() * span);
    const latestForIndex = end - (count - 1 - index) * effectiveGap;
    minutes = Math.max(minutes, previous + effectiveGap, firstAllowed, start);
    minutes = Math.round(minutes / 5) * 5;
    minutes = Math.min(minutes, latestForIndex);
    const at = minutesToLocal(date, minutes);
    slots.push({
      at,
      localTime: formatLocalTime(at),
      unixSeconds: Math.floor(at.getTime() / 1000),
    });
    previous = minutes;
  }
  return slots;
}

function createAutopilotScheduler(options = {}) {
  const configPath = options.configPath || DEFAULT_CONFIG_PATH;
  const statePath = options.statePath || DEFAULT_STATE_PATH;
  const configStore = options.configStore || null;
  const stateStore = options.stateStore || null;
  const config = options.config || (configStore && configStore.get()) || readConfig(configPath);
  const clock = options.clock || (() => new Date());
  const random = options.random || Math.random;
  const generator = options.generator;
  const enqueue = options.enqueue;
  const pages = options.pages;
  const logger = options.logger || console;

  if (!generator || !enqueue || !pages) {
    throw new Error('autopilot needs generator, enqueue and page resolver');
  }

  const count = Math.max(1, Number(config.postsPerDay) || 5);
  const minGapMinutes = Number(config.minGapMinutes) || 90;
  const subtitleStyle = subtitleStyleFrom(config);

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

  function buildStatus(now, state) {
    const today = dateKey(now);
    return {
      enabled: isEnabled(),
      pageId: config.pageId,
      postType: config.postType || 'reel',
      postsPerDay: count,
      generateAtLocal: config.generateAtLocal,
      window: [config.windowStartLocal, config.windowEndLocal],
      today,
      doneToday: state.lastDate === today,
      lastDate: state.lastDate,
      generatedAt: state.generatedAt,
      entries: state.lastDate === today ? state.entries : [],
      knownTopics: (state.topics || []).length,
      statePath: stateStore ? 'postgres:autopilot-state' : statePath,
    };
  }

  function status() {
    const now = clock();
    if (!stateStore) return buildStatus(now, loadState(statePath));
    return currentState().then((state) => buildStatus(now, state));
  }

  /**
   * Generate and enqueue today's batch. Safe to call repeatedly: a completed
   * day is skipped unless `force` is set. `dryRun` previews the plan without
   * enqueueing anything or marking the day as done.
   */
  async function runOnce({ force = false, dryRun = false } = {}) {
    if (!isEnabled()) return { skipped: 'disabled' };

    const now = clock();
    const today = dateKey(now);
    const state = await currentState();
    if (!force && state.lastDate === today) {
      return { skipped: 'already-ran', today, entries: state.entries };
    }

    const page = await pages.resolve(config.pageId);
    const avoidRepeatDays = Number(config.avoidRepeatDays) || 30;
    const recentTopics = (state.topics || [])
      .slice(-avoidRepeatDays * count)
      .map((entry) => (typeof entry === 'string' ? entry : entry && entry.topic))
      .filter(Boolean);

    const posts = await generator.generate({
      count,
      prompt: config.topicPrompt,
      avoid: recentTopics,
    });

    const slots = buildSlots({
      date: now,
      count: posts.length,
      startLocal: config.windowStartLocal || '09:00',
      endLocal: config.windowEndLocal || '21:00',
      minGapMinutes,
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
        entries: posts.map((post, index) => ({
          topic: post.topic,
          title: post.title,
          hook: post.hook,
          script: buildHookScript(post.hook, post.script),
          caption: post.caption,
          scheduledPublishTime: slots[index].unixSeconds,
          localTime: slots[index].localTime,
        })),
      };
    }

    const entries = [];
    state.topics = [...recentTopics, ...posts.map((post) => post.topic)].slice(
      -avoidRepeatDays * count
    );

    logger.log(
      `[autopilot] ${today}: ${posts.length} topics for ${page.name}, ` +
        `publishing ${slots.map((slot) => slot.localTime).join(', ')}`
    );

    for (let index = 0; index < posts.length; index += 1) {
      const post = posts[index];
      const slot = slots[index];
      const payload = {
        topic: post.topic,
        title: post.title,
        description: post.caption,
        pageId: page.id,
        pageName: page.name,
        pageAccessToken: page.token,
        postType: config.postType || 'reel',
        scheduledPublishTime: slot.unixSeconds,
        hook: post.hook,
        // The hook is spoken first, so it also becomes the first burned-in
        // subtitle / cover frame. The rest of the script continues after it.
        videoScript: buildHookScript(post.hook, post.script),
        ...subtitleStyle,
      };
      if (config.crossPostToYoutube === true) payload.crossPostToYoutube = true;
      // eslint-disable-next-line no-await-in-loop
      const job = await enqueue(payload);
      const entry = {
        jobId: String(job.id),
        topic: post.topic,
        title: post.title,
        hook: post.hook,
        caption: post.caption,
        scheduledPublishTime: slot.unixSeconds,
        localTime: slot.localTime,
      };
      entries.push(entry);
      // Persist after each enqueue so a crash mid-batch never double-posts.
      state.lastDate = today;
      state.generatedAt = now.toISOString();
      state.entries = entries;
      await persistState(state);
      logger.log(
        `[autopilot] queued job ${entry.jobId}: "${post.topic}" -> ${entry.localTime}`
      );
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
    const updated = { ...readConfig(configPath), enabled: Boolean(enabled) };
    writeConfig(configPath, updated);
    config.enabled = updated.enabled;
    return config.enabled;
  }

  return { config, status, runOnce, setEnabled, buildSlots, dateKey };
}

module.exports = {
  DEFAULT_CONFIG_PATH,
  DEFAULT_STATE_PATH,
  readConfig,
  writeConfig,
  loadState,
  saveState,
  dateKey,
  timeToMinutes,
  buildSlots,
  createAutopilotScheduler,
};
