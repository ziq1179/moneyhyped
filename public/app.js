'use strict';

/* Local Video Bot — publishing UI (no build step, no framework). */

const $ = (selector) => document.querySelector(selector);

const state = {
  pages: [],
  videos: [],
  pageId: null,
  taskId: null,
  platform: 'facebook',
  postType: 'reel',
  when: 'now',
  generatePlatform: 'facebook',
  generateMode: 'topic',
  generateWhen: 'now',
  jobId: null,
  pollTimer: null,
  publishing: false,
  generating: false,
  lastJobKey: 'lvb.lastJobId',
};

/* ── tiny DOM helpers ─────────────────────────────────────────────────────── */

function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key === 'dataset') Object.assign(node.dataset, value);
    else if (key.startsWith('on') && typeof value === 'function') {
      node.addEventListener(key.slice(2).toLowerCase(), value);
    } else node.setAttribute(key, value === true ? '' : value);
  }
  for (const child of [].concat(children)) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child.nodeType ? child : document.createTextNode(String(child)));
  }
  return node;
}

function clear(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return '—';
  const mb = bytes / (1024 * 1024);
  return mb >= 1024 ? `${(mb / 1024).toFixed(2)} GB` : `${mb.toFixed(2)} MB`;
}

function formatDuration(seconds) {
  if (!Number.isFinite(seconds)) return null;
  const total = Math.round(seconds);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function formatWhen(iso) {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return String(iso);
  return date.toLocaleString(undefined, {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function initials(name) {
  return String(name || '?')
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((word) => word[0].toUpperCase())
    .join('');
}

let toastTimer;
function toast(message, kind = 'info') {
  const node = $('#toast');
  node.textContent = message;
  node.classList.toggle('err', kind === 'error');
  node.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => node.classList.add('hidden'), 4200);
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
  });
  const text = await response.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = { error: text };
  }
  if (!response.ok) {
    const error = new Error((body && body.error) || `request failed (${response.status})`);
    error.status = response.status;
    error.body = body;
    throw error;
  }
  return body;
}

/* ── pages ────────────────────────────────────────────────────────────────── */

function renderPages() {
  const list = $('#pages-list');
  clear(list);

  if (state.pages.length === 0) {
    list.append(el('p', { class: 'empty', text: 'No pages in config/pages.json.' }));
    return;
  }

  for (const page of state.pages) {
    const pill = el('button', {
      class: `pill ${page.hasToken ? 'ok' : 'missing'}`,
      type: 'button',
      title: page.hasToken ? 'Replace this page token' : 'Add this page token',
      text: page.hasToken ? 'connected' : 'add token',
      onclick: (event) => {
        event.stopPropagation();
        openTokenDialog(page);
      },
    });

    const row = el(
      'div',
      {
        class: `page${state.pageId === page.id ? ' active' : ''}`,
        role: 'button',
        tabindex: '0',
        'aria-pressed': state.pageId === page.id ? 'true' : 'false',
        onclick: () => {
          if (!page.hasToken) return openTokenDialog(page);
          selectPage(page.id);
        },
        onkeydown: (event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            if (!page.hasToken) openTokenDialog(page);
            else selectPage(page.id);
          }
        },
      },
      [
        el('span', { class: 'page-avatar', text: initials(page.name) }),
        el('span', { class: 'page-meta' }, [
          el('strong', { text: page.name }),
          el('small', { text: page.id }),
        ]),
        pill,
      ]
    );
    list.append(row);
  }
}

function selectPage(pageId) {
  state.pageId = pageId;
  renderPages();
  updateSummary();
  updateGenerateButton();
}

/* ── video library ────────────────────────────────────────────────────────── */

function renderVideos() {
  const list = $('#videos-list');
  clear(list);
  $('#video-count').textContent = state.videos.length
    ? `${state.videos.length} video${state.videos.length === 1 ? '' : 's'}`
    : '';

  if (state.videos.length === 0) {
    list.append(
      el('p', {
        class: 'empty',
        text: 'No rendered videos found. Render one with MoneyPrinterTurbo first.',
      })
    );
    return;
  }

  for (const video of state.videos) {
    const duration = formatDuration(video.durationSec);
    const metaParts = [duration, formatBytes(video.sizeBytes), formatWhen(video.modifiedAt)].filter(Boolean);
    const isReel = video.aspect === '9:16';

    list.append(
      el(
        'button',
        {
          class: `video${state.taskId === video.taskId ? ' active' : ''}`,
          type: 'button',
          onclick: () => selectVideo(video),
        },
        [
          el('span', { class: 'video-thumb', text: '▶' }),
          el('span', { class: 'video-meta' }, [
            el('span', { class: 'video-title', text: video.title }),
            el('span', { class: 'video-sub', text: metaParts.join(' · ') }),
          ]),
          el('span', {
            class: `badge ${isReel ? 'reel' : 'video'}`,
            text: video.aspect || '?',
          }),
        ]
      )
    );
  }
}

function selectVideo(video) {
  state.taskId = video.taskId;

  const player = $('#preview');
  player.src = `/api/videos/${encodeURIComponent(video.taskId)}/preview#t=0.1`;
  player.load();
  $('#preview-wrap').classList.add('has-video');

  // All generated videos are 9:16; keep the chosen Reel/Video format.

  const titleInput = $('#title-input');
  if (!titleInput.value.trim()) titleInput.value = video.title || '';

  renderVideos();
  updateSummary();
}

/* ── composer ─────────────────────────────────────────────────────────────── */

function setPostType(type) {
  state.postType = type === 'video' ? 'video' : 'reel';
  document.querySelectorAll('#post-type button').forEach((button) => {
    button.classList.toggle('active', button.dataset.type === state.postType);
  });
  updateAspectWarning();
  updateSummary();
}

function updatePageCardDim() {
  // The page selector is shared by both composers; dim it only when neither
  // composer needs a Facebook page.
  const usingYoutube = state.platform === 'youtube' && state.generatePlatform === 'youtube';
  $('#pages-card').classList.toggle('dimmed', usingYoutube);
}

function setPlatform(platform) {
  state.platform = platform === 'youtube' ? 'youtube' : 'facebook';
  document.querySelectorAll('#post-platform button').forEach((button) => {
    button.classList.toggle('active', button.dataset.platform === state.platform);
  });
  $('#format-field').classList.toggle('hidden', state.platform === 'youtube');
  updatePageCardDim();
  updateSummary();
}

function setWhen(when) {
  state.when = when === 'schedule' ? 'schedule' : 'now';
  document.querySelectorAll('#when-toggle button').forEach((button) => {
    button.classList.toggle('active', button.dataset.when === state.when);
  });
  $('#schedule-field').classList.toggle('hidden', state.when !== 'schedule');
  updateSummary();
}

function currentVideo() {
  return state.videos.find((video) => video.taskId === state.taskId) || null;
}

function updateAspectWarning() {
  const video = currentVideo();
  const warn = $('#aspect-warn');
  if (!video || !video.aspect) return warn.classList.add('hidden');
  const mismatch = video.aspect !== '9:16';
  warn.classList.toggle('hidden', !mismatch);
  if (mismatch) {
    warn.textContent =
      `This file is ${video.aspect}, but this bot publishes 9:16 videos — ` +
      'Facebook may crop or letterbox it.';
  }
}

function updateSummary() {
  const page = state.pages.find((candidate) => candidate.id === state.pageId);
  const video = currentVideo();
  const youtube = state.platform === 'youtube';

  $('#sum-page').textContent = youtube ? 'YouTube Shorts' : (page ? page.name : '—');
  $('#sum-video').textContent = video ? video.title : '—';
  $('#sum-format').textContent = youtube
    ? 'Short · 9:16'
    : (state.postType === 'reel' ? 'Reel · 9:16' : 'Video · 9:16');
  $('#sum-when').textContent =
    state.when === 'schedule' && $('#schedule-input').value
      ? formatWhen(new Date($('#schedule-input').value).toISOString())
      : (youtube && state.when === 'schedule' ? 'Private until publish time' : 'Publish now');

  const destinationReady = youtube || Boolean(page && page.hasToken);
  const ready = destinationReady && Boolean(video) && !state.publishing;
  const button = $('#publish-btn');
  button.disabled = !ready;
  button.querySelector('.btn-label').textContent =
    state.when === 'schedule' ? 'Schedule post' : 'Publish now';
}

function appendHashtag(tag) {
  const input = $('#caption-input');
  const value = input.value;
  if (new RegExp(`(^|\\s)${tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\s|$)`).test(value)) return;
  const needsSpace = value.length > 0 && !/\s$/.test(value);
  input.value = `${value}${needsSpace ? ' ' : ''}${tag} `;
  input.focus();
  updateCounter();
}

function updateCounter() {
  const length = $('#caption-input').value.length;
  $('#caption-count').textContent = `${length} / 10000`;
}

/* ── publish + polling ────────────────────────────────────────────────────── */

function setSteps({ active, failed, complete } = {}) {
  const items = document.querySelectorAll('#steps li');
  const order = ['queued', 'upload', 'done'];
  const activeIndex = order.indexOf(active);
  items.forEach((item, index) => {
    item.classList.remove('active', 'done', 'failed');
    if (complete) item.classList.add('done');
    else if (failed && index === activeIndex) item.classList.add('failed');
    else if (index < activeIndex) item.classList.add('done');
    else if (index === activeIndex) item.classList.add('active');
  });
}

function showStatus() {
  $('#status').classList.remove('hidden');
  $('#error-box').classList.add('hidden');
}

/* ── generate + publish ───────────────────────────────────────────────────── */

function setGeneratePlatform(platform) {
  state.generatePlatform = platform === 'youtube' ? 'youtube' : 'facebook';
  document.querySelectorAll('#generate-platform button').forEach((button) => {
    button.classList.toggle('active', button.dataset.platform === state.generatePlatform);
  });
  updatePageCardDim();
  updateGenerateButton();
}

function setGenerateMode(mode) {
  state.generateMode = mode === 'quran' ? 'quran' : 'topic';
  document.querySelectorAll('#generate-mode button').forEach((button) => {
    button.classList.toggle('active', button.dataset.mode === state.generateMode);
  });

  const quran = state.generateMode === 'quran';
  $('#gen-topic-field').classList.toggle('hidden', quran);
  $('#gen-ayah-field').classList.toggle('hidden', !quran);
  $('#gen-title-row').classList.toggle('hidden', quran);
  $('#gen-caption-field').classList.toggle('hidden', quran);
  $('#gen-quran-note').classList.toggle('hidden', !quran);
  updateGenerateButton();
}

function setGenerateWhen(when) {
  state.generateWhen = when === 'schedule' ? 'schedule' : 'now';
  document.querySelectorAll('#generate-when button').forEach((button) => {
    button.classList.toggle('active', button.dataset.when === state.generateWhen);
  });
  $('#generate-schedule-field').classList.toggle('hidden', state.generateWhen !== 'schedule');
  updateGenerateButton();
}

function updateGenerateButton() {
  const button = $('#generate-btn');
  if (!button) return;
  const page = state.pages.find((candidate) => candidate.id === state.pageId);
  const youtube = state.generatePlatform === 'youtube';
  button.disabled = (!youtube && (!page || !page.hasToken)) || state.generating;
  button.querySelector('.btn-label').textContent =
    state.generateWhen === 'schedule' ? 'Generate & schedule' : 'Generate & publish';
  $('#gen-page-name').textContent = youtube ? 'YouTube Shorts' : (page ? page.name : '—');
}

async function generateReel() {
  const youtube = state.generatePlatform === 'youtube';
  const page = state.pages.find((candidate) => candidate.id === state.pageId);
  if (!youtube && (!page || !page.hasToken)) {
    return showError('Connect a Facebook page first.');
  }
  if (state.generateWhen === 'schedule' && !$('#generate-schedule-input').value) {
    return showError('Pick a date and time for the scheduled Reel.');
  }

  const body = {
    mode: state.generateMode,
    platform: state.generatePlatform,
    scheduleAt:
      state.generateWhen === 'schedule'
        ? new Date($('#generate-schedule-input').value).toISOString()
        : undefined,
  };
  if (!youtube) body.pageId = page.id;
  if (state.generateMode === 'quran') {
    body.ayah = Number($('#gen-ayah-input').value);
  } else {
    body.topic = $('#gen-topic-input').value.trim();
    body.title = $('#gen-title-input').value.trim() || undefined;
    body.description = $('#gen-caption-input').value.trim() || undefined;
  }

  state.generating = true;
  updateGenerateButton();
  $('#generate-btn').querySelector('.spinner').classList.remove('hidden');
  $('#generate-error').classList.add('hidden');
  document.querySelector('#steps li[data-step="upload"]').textContent = youtube
    ? 'Rendering & uploading to YouTube'
    : 'Rendering & uploading to Facebook';
  showStatus();
  setSteps({ active: 'queued' });
  $('#status-line').textContent = 'Render job queued — MoneyPrinterTurbo will start shortly…';
  $('#post-link').classList.add('hidden');

  try {
    const result = await api('/api/generate', {
      method: 'POST',
      body: JSON.stringify(body),
    });
    state.jobId = result.jobId;
    localStorage.setItem(state.lastJobKey, result.jobId);
    $('#status-line').textContent = result.scheduledPublishTime
      ? `Job ${result.jobId} queued — scheduled for ${formatWhen(
          new Date(result.scheduledPublishTime * 1000).toISOString()
        )}.`
      : `Job ${result.jobId} queued — rendering now.`;
    pollJob(result.jobId);
  } catch (error) {
    finishPublish();
    if (error.status && error.status < 500) {
      $('#status').classList.add('hidden');
    } else {
      setSteps({ active: 'queued', failed: true });
    }
    $('#generate-error').textContent = error.message;
    $('#generate-error').classList.remove('hidden');
    showError(error.message);
  }
}

async function publish() {
  const youtube = state.platform === 'youtube';
  const page = state.pages.find((candidate) => candidate.id === state.pageId);
  const video = currentVideo();
  if (!video || (!youtube && (!page || !page.hasToken))) return;

  if (state.when === 'schedule' && !$('#schedule-input').value) {
    return showError('Pick a date and time for the scheduled post.');
  }

  state.publishing = true;
  $('#publish-btn').disabled = true;
  $('#publish-btn').querySelector('.spinner').classList.remove('hidden');
  document.querySelector('#steps li[data-step="upload"]').textContent = youtube
    ? 'Uploading to YouTube'
    : 'Uploading to Facebook';
  showStatus();
  setSteps({ active: 'queued' });
  $('#status-line').textContent = 'Sending the job to the queue…';
  $('#post-link').classList.add('hidden');

  const body = {
    taskId: video.taskId,
    platform: state.platform,
    postType: youtube ? 'shorts' : state.postType,
    title: $('#title-input').value.trim() || video.title || undefined,
    description: $('#caption-input').value.trim() || undefined,
    scheduleAt:
      state.when === 'schedule'
        ? new Date($('#schedule-input').value).toISOString()
        : undefined,
  };
  if (!youtube) body.pageId = page.id;

  try {
    const result = await api('/api/publish', {
      method: 'POST',
      body: JSON.stringify(body),
    });
    state.jobId = result.jobId;
    localStorage.setItem(state.lastJobKey, result.jobId);
    $('#status-line').textContent = result.scheduledPublishTime
      ? `Job ${result.jobId} queued — scheduled for ${formatWhen(
          new Date(result.scheduledPublishTime * 1000).toISOString()
        )}.`
      : `Job ${result.jobId} queued.`;
    pollJob(result.jobId);
  } catch (error) {
    finishPublish();
    if (error.status && error.status < 500) {
      // Rejected before it reached the queue: the stepper would be misleading.
      $('#status').classList.add('hidden');
    } else {
      setSteps({ active: 'queued', failed: true });
    }
    showError(error.message);
  }
}

async function pollJob(jobId) {
  clearTimeout(state.pollTimer);
  try {
    const job = await api(`/api/jobs/${encodeURIComponent(jobId)}`);
    const stateName = job.state;

    if (stateName === 'completed') {
      setSteps({ active: 'done', complete: true });
      const result = job.result || {};
      const isYoutube = (job.platform || result.platform) === 'youtube';
      const noun = isYoutube ? 'Short' : 'video';
      $('#status-line').textContent = result.scheduledPublishTime
        ? `Scheduled · ${noun} ${result.videoId || '—'}`
        : `Published · ${noun} ${result.videoId || '—'}`;
      if (result.permalink) {
        const link = $('#post-link');
        link.href = result.permalink;
        link.textContent = isYoutube ? 'Open the Short ↗' : 'Open the post ↗';
        link.classList.remove('hidden');
      }
      toast(result.scheduledPublishTime
        ? (isYoutube ? 'Short scheduled (private until then)' : 'Post scheduled')
        : (isYoutube ? 'Short published' : 'Post published'));
      finishPublish();
      loadHistory();
      loadQueue();
      return;
    }

    if (stateName === 'failed') {
      setSteps({ active: 'upload', failed: true });
      $('#status-line').textContent = 'Publishing failed.';
      showError(job.failedReason || 'the worker reported a failure');
      finishPublish();
      loadHistory();
      loadQueue();
      return;
    }

    if (stateName === 'active') {
      setSteps({ active: 'upload' });
      const destination = job.platform === 'youtube' ? 'YouTube' : 'Facebook';
      $('#status-line').textContent = job.mode
        ? `Rendering and uploading to ${destination}… this can take 5–15 minutes.`
        : `Uploading to ${destination}… this can take a minute.`;
    } else {
      setSteps({ active: 'queued' });
      $('#status-line').textContent =
        stateName === 'delayed'
          ? 'Waiting for the retry backoff…'
          : 'Queued — waiting for the worker…';
    }

    state.pollTimer = setTimeout(() => pollJob(jobId), 2500);
  } catch (error) {
    if (error.status === 404) {
      localStorage.removeItem(state.lastJobKey);
      finishPublish();
      return;
    }
    state.pollTimer = setTimeout(() => pollJob(jobId), 5000);
  }
}

function finishPublish() {
  state.publishing = false;
  state.generating = false;
  $('#publish-btn').querySelector('.spinner').classList.add('hidden');
  $('#generate-btn').querySelector('.spinner').classList.add('hidden');
  updateSummary();
  updateGenerateButton();
}

function showError(message) {
  const box = $('#error-box');
  box.textContent = message;
  box.classList.remove('hidden');
}

/* ── history ──────────────────────────────────────────────────────────────── */

async function loadHistory() {
  try {
    const { entries } = await api('/api/history?limit=50');
    renderHistory(entries);
  } catch (error) {
    toast(`History unavailable: ${error.message}`, 'error');
  }
}

function renderHistory(entries) {
  const body = $('#history-body');
  clear(body);
  $('#history-empty').classList.toggle('hidden', entries.length > 0);

  for (const entry of entries) {
    const status = entry.status || 'published';
    const youtube = entry.platform === 'youtube';
    const postId = entry.postId || entry.videoId || '—';
    const details = [];

    if (entry.title) details.push(el('div', { text: entry.title }));
    if (entry.permalink) {
      details.push(
        el('div', {}, [
          el('a', {
            href: entry.permalink,
            target: '_blank',
            rel: 'noopener',
            text: entry.permalink,
          }),
        ])
      );
    } else if (postId !== '—') {
      details.push(el('div', { text: `ID ${postId}` }));
    }
    if (status === 'failed' && entry.error) {
      details.push(el('div', { text: entry.error }));
    }
    if (entry.scheduledPublishTime && status !== 'failed') {
      const when = formatWhen(new Date(entry.scheduledPublishTime * 1000).toISOString());
      const due = Number(entry.scheduledPublishTime) * 1000 <= Date.now();
      details.push(
        el('div', {
          text: due ? `Published at scheduled slot ${when}` : `Scheduled for ${when}`,
        })
      );
    }

    body.append(
      el('tr', {}, [
        el('td', { class: 'when', text: formatWhen(entry.at) }),
        el('td', { text: youtube ? 'YouTube Shorts' : (entry.pageName || entry.pageId || '—') }),
        el('td', {
          text: youtube
            ? 'Short · 9:16'
            : (entry.postType === 'video' ? 'Video · 9:16' : 'Reel · 9:16'),
        }),
        el('td', { text: postId }),
        el('td', {}, [el('span', { class: `status-pill ${status}`, text: status })]),
        el('td', { class: 'details' }, details.length ? details : '—'),
      ])
    );
  }
}

/* ── queue chip ───────────────────────────────────────────────────────────── */

async function loadQueue() {
  try {
    const counts = await api('/api/queue');
    const waiting = (counts.waiting || 0) + (counts.delayed || 0);
    const active = counts.active || 0;
    $('#queue-chip').textContent = `queue · ${waiting} waiting · ${active} active`;
  } catch {
    $('#queue-chip').textContent = 'queue · offline';
  }
}

/* ── autopilot ────────────────────────────────────────────────────────────── */

let autopilotStatus = null;

function renderAutopilot(status) {
  const body = $('#autopilot-body');
  clear(body);

  body.append(
    el('div', { class: 'auto-line' }, [
      el('span', { text: 'Status' }),
      el('span', {
        class: `auto-state ${status.enabled ? 'on' : 'off'}`,
        text: status.enabled ? 'running' : 'paused',
      }),
    ])
  );
  body.append(
    el('div', { class: 'auto-line' }, [
      el('span', { text: 'Today' }),
      el('span', {
        text: status.doneToday
          ? `${status.entries.length} posts planned`
          : 'not planned yet',
      }),
    ])
  );
  body.append(
    el('div', { class: 'auto-line' }, [
      el('span', { text: 'Plans at' }),
      el('span', { text: `${status.generateAtLocal} · ${status.window[0]}–${status.window[1]}` }),
    ])
  );

  if (status.entries && status.entries.length) {
    body.append(
      el(
        'div',
        { class: 'auto-slots' },
        status.entries.map((entry) => el('span', { class: 'auto-slot', text: entry.localTime }))
      )
    );
    body.append(
      el(
        'ul',
        { class: 'auto-topics' },
        status.entries.map((entry) => el('li', { text: entry.topic }))
      )
    );
  }

  $('#autopilot-toggle').textContent = status.enabled ? 'Pause' : 'Resume';
}

async function loadAutopilot() {
  try {
    autopilotStatus = await api('/api/autopilot');
    renderAutopilot(autopilotStatus);
  } catch (error) {
    const body = $('#autopilot-body');
    clear(body);
    body.append(el('p', { class: 'muted', text: `Autopilot status unavailable: ${error.message}` }));
  }
}

async function toggleAutopilot() {
  if (!autopilotStatus) return;
  try {
    await api('/api/autopilot', {
      method: 'POST',
      body: JSON.stringify({ enabled: !autopilotStatus.enabled }),
    });
    await loadAutopilot();
    toast(autopilotStatus.enabled ? 'Autopilot resumed' : 'Autopilot paused');
  } catch (error) {
    toast(`Could not toggle autopilot: ${error.message}`, 'error');
  }
}

/* ── Quran Tafheem autopilot ──────────────────────────────────────────────── */

let quranAutopilotStatus = null;

function renderQuranAutopilot(status) {
  const body = $('#quran-autopilot-body');
  clear(body);

  body.append(
    el('div', { class: 'auto-line' }, [
      el('span', { text: 'Status' }),
      el('span', {
        class: `auto-state ${status.enabled ? 'on' : 'off'}`,
        text: status.enabled ? 'running' : 'paused',
      }),
    ])
  );
  body.append(
    el('div', { class: 'auto-line' }, [
      el('span', { text: 'Today' }),
      el('span', {
        text: status.doneToday
          ? `${status.entries.length} ayat planned`
          : 'not planned yet',
      }),
    ])
  );
  body.append(
    el('div', { class: 'auto-line' }, [
      el('span', { text: 'Next' }),
      el('span', { text: `آیت ${status.nextAyah} · ${status.generateAtLocal}` }),
    ])
  );

  if (status.entries && status.entries.length) {
    body.append(
      el(
        'div',
        { class: 'auto-slots' },
        status.entries.map((entry) => el('span', { class: 'auto-slot', text: entry.localTime }))
      )
    );
    body.append(
      el(
        'ul',
        { class: 'auto-topics' },
        status.entries.map((entry) => el('li', { text: `آیت ${entry.ayah}: ${entry.title}` }))
      )
    );
  }

  $('#quran-autopilot-toggle').textContent = status.enabled ? 'Pause' : 'Resume';
}

async function loadQuranAutopilot() {
  try {
    quranAutopilotStatus = await api('/api/quran-autopilot');
    renderQuranAutopilot(quranAutopilotStatus);
  } catch (error) {
    const body = $('#quran-autopilot-body');
    clear(body);
    body.append(el('p', { class: 'muted', text: `Status unavailable: ${error.message}` }));
  }
}

async function toggleQuranAutopilot() {
  if (!quranAutopilotStatus) return;
  try {
    await api('/api/quran-autopilot', {
      method: 'POST',
      body: JSON.stringify({ enabled: !quranAutopilotStatus.enabled }),
    });
    await loadQuranAutopilot();
    toast(quranAutopilotStatus.enabled ? 'Quran autopilot resumed' : 'Quran autopilot paused');
  } catch (error) {
    toast(`Could not toggle Quran autopilot: ${error.message}`, 'error');
  }
}

/* ── token dialog ─────────────────────────────────────────────────────────── */

let tokenPage = null;

function openTokenDialog(page) {
  tokenPage = page;
  $('#token-page-name').textContent = page.name;
  $('#token-input').value = '';
  $('#token-error').classList.add('hidden');
  const dialog = $('#token-dialog');
  if (typeof dialog.showModal === 'function') dialog.showModal();
  else dialog.setAttribute('open', '');
  setTimeout(() => $('#token-input').focus(), 50);
}

function closeTokenDialog() {
  const dialog = $('#token-dialog');
  if (typeof dialog.close === 'function') dialog.close();
  else dialog.removeAttribute('open');
}

async function saveToken(event) {
  event.preventDefault();
  if (!tokenPage) return;
  const token = $('#token-input').value.trim();
  const errorBox = $('#token-error');
  const saveButton = $('#token-save');

  errorBox.classList.add('hidden');
  saveButton.disabled = true;
  saveButton.textContent = 'Verifying…';

  try {
    await api(`/api/pages/${encodeURIComponent(tokenPage.id)}/token`, {
      method: 'POST',
      body: JSON.stringify({ token }),
    });
    closeTokenDialog();
    toast(`${tokenPage.name} connected`);
    await loadPages();
    selectPage(tokenPage.id);
  } catch (error) {
    errorBox.textContent = error.message;
    errorBox.classList.remove('hidden');
  } finally {
    saveButton.disabled = false;
    saveButton.textContent = 'Verify & save';
  }
}

/* ── loading ──────────────────────────────────────────────────────────────── */

async function loadPages() {
  try {
    const { pages } = await api('/api/pages');
    state.pages = pages;
    if (!state.pageId) {
      const firstConnected = pages.find((page) => page.hasToken);
      if (firstConnected) state.pageId = firstConnected.id;
    }
    renderPages();
    updateSummary();
    updateGenerateButton();
  } catch (error) {
    toast(`Pages unavailable: ${error.message}`, 'error');
  }
}

async function loadVideos() {
  try {
    const { videos } = await api('/api/videos');
    state.videos = videos;
    renderVideos();
    updateSummary();
  } catch (error) {
    toast(`Video library unavailable: ${error.message}`, 'error');
  }
}

async function refreshAll() {
  await Promise.all([
    loadPages(),
    loadVideos(),
    loadQueue(),
    loadHistory(),
    loadAutopilot(),
    loadQuranAutopilot(),
  ]);
}

/* ── init ─────────────────────────────────────────────────────────────────── */

function defaultScheduleValue() {
  const date = new Date(Date.now() + 60 * 60 * 1000);
  date.setSeconds(0, 0);
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(
    date.getHours()
  )}:${pad(date.getMinutes())}`;
}

function defaultGenerateScheduleValue() {
  // Rendering can take 5–15+ minutes; give the worker comfortable headroom.
  const date = new Date(Date.now() + 3 * 60 * 60 * 1000);
  date.setSeconds(0, 0);
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(
    date.getHours()
  )}:${pad(date.getMinutes())}`;
}

function wireEvents() {
  $('#refresh-btn').addEventListener('click', refreshAll);
  $('#history-refresh').addEventListener('click', loadHistory);
  $('#autopilot-toggle').addEventListener('click', toggleAutopilot);
  $('#quran-autopilot-toggle').addEventListener('click', toggleQuranAutopilot);
  $('#publish-btn').addEventListener('click', publish);
  $('#generate-btn').addEventListener('click', generateReel);

  document.querySelectorAll('#generate-platform button').forEach((button) => {
    button.addEventListener('click', () => setGeneratePlatform(button.dataset.platform));
  });
  document.querySelectorAll('#generate-mode button').forEach((button) => {
    button.addEventListener('click', () => setGenerateMode(button.dataset.mode));
  });
  document.querySelectorAll('#generate-when button').forEach((button) => {
    button.addEventListener('click', () => setGenerateWhen(button.dataset.when));
  });
  $('#gen-topic-input').addEventListener('input', updateGenerateButton);
  $('#gen-ayah-input').addEventListener('input', updateGenerateButton);
  $('#generate-schedule-input').addEventListener('input', updateGenerateButton);

  document.querySelectorAll('#post-platform button').forEach((button) => {
    button.addEventListener('click', () => setPlatform(button.dataset.platform));
  });
  document.querySelectorAll('#post-type button').forEach((button) => {
    button.addEventListener('click', () => setPostType(button.dataset.type));
  });
  document.querySelectorAll('#when-toggle button').forEach((button) => {
    button.addEventListener('click', () => setWhen(button.dataset.when));
  });

  document.querySelectorAll('#hashtags .tag').forEach((button) => {
    button.addEventListener('click', () => appendHashtag(button.dataset.tag));
  });

  $('#caption-input').addEventListener('input', updateCounter);
  $('#schedule-input').addEventListener('input', updateSummary);
  $('#title-input').addEventListener('input', updateSummary);

  $('#token-form').addEventListener('submit', saveToken);
  $('#token-cancel').addEventListener('click', closeTokenDialog);
  $('#token-dialog').addEventListener('close', () => {
    tokenPage = null;
  });
}

async function init() {
  $('#schedule-input').value = defaultScheduleValue();
  $('#generate-schedule-input').value = defaultGenerateScheduleValue();
  wireEvents();
  setPlatform('facebook');
  setPostType('reel');
  setWhen('now');
  setGeneratePlatform('facebook');
  setGenerateMode('topic');
  setGenerateWhen('now');
  updateCounter();
  await refreshAll();

  // Resume a job that was still running when the page was reloaded.
  const lastJob = localStorage.getItem(state.lastJobKey);
  if (lastJob) {
    try {
      const job = await api(`/api/jobs/${encodeURIComponent(lastJob)}`);
      if (['waiting', 'active', 'delayed'].includes(job.state)) {
        state.jobId = lastJob;
        showStatus();
        pollJob(lastJob);
      } else {
        localStorage.removeItem(state.lastJobKey);
      }
    } catch {
      localStorage.removeItem(state.lastJobKey);
    }
  }

  setInterval(() => {
    if (!state.publishing) loadQueue();
  }, 20000);
}

init().catch((error) => toast(`Could not load the app: ${error.message}`, 'error'));
