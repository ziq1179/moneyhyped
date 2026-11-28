'use strict';

/**
 * Publish a text-only Page post through Meta's /{page-id}/feed endpoint.
 *
 * Scheduling uses the same fields as scheduled video posts:
 *   published=false & scheduled_publish_time=<unix seconds>
 *
 * Errors are normalised with the same FacebookUploadError class and the same
 * non-retryable code set (100/102/190/200) as the video uploader.
 */

const {
  FacebookUploadError,
  getGraphConfig,
  graphRequest,
  normalizeScheduledPublishTime,
} = require('./facebookUploader');

const MAX_MESSAGE_LENGTH = 63206;

/** Best-effort permalink for a feed post (scheduled posts often have none yet). */
async function fetchTextPermalink(postId, pageAccessToken, timeoutMs) {
  try {
    const body = await graphRequest('GET', postId, {
      params: { fields: 'permalink_url', access_token: pageAccessToken },
      timeoutMs,
      phase: 'status',
    });
    const url = body && body.permalink_url;
    if (!url) return null;
    return url.startsWith('http') ? url : `https://www.facebook.com${url}`;
  } catch {
    return null;
  }
}

/**
 * @param {{pageId:string, pageAccessToken:string, message:string,
 *          scheduledPublishTime?:number|string}} options
 * @returns {Promise<{postId:string|null, permalink:string|null,
 *                    scheduledPublishTime:number|null, raw:object}>}
 */
async function publishTextToFacebook(options = {}) {
  const message = String(options.message || '').trim();
  if (!message) {
    throw new FacebookUploadError('a text post needs a message', {
      phase: 'pre-start',
      code: 'FB_EMPTY_MESSAGE',
      retryable: false,
    });
  }
  if (message.length > MAX_MESSAGE_LENGTH) {
    throw new FacebookUploadError(
      `message is too long (${message.length} > ${MAX_MESSAGE_LENGTH} characters)`,
      { phase: 'pre-start', code: 'FB_MESSAGE_TOO_LONG', retryable: false }
    );
  }

  const scheduledPublishTime = normalizeScheduledPublishTime(
    options.scheduledPublishTime
  );
  const timeoutMs = getGraphConfig().timeoutMs;
  const params = { message, access_token: options.pageAccessToken };
  if (scheduledPublishTime) {
    params.published = false;
    params.scheduled_publish_time = scheduledPublishTime;
  }

  const result = await graphRequest('POST', `${options.pageId}/feed`, {
    params,
    timeoutMs,
    phase: 'publish',
  });
  const postId = result.id || result.post_id || null;
  const permalink = postId ? await fetchTextPermalink(postId, options.pageAccessToken, timeoutMs) : null;

  console.log(
    `[facebookTextPublisher] ${new Date().toISOString()} ` +
      `${scheduledPublishTime ? 'scheduled' : 'published'} post ${postId || '(no id)'}`
  );

  return { postId, permalink, scheduledPublishTime, raw: result };
}

module.exports = { publishTextToFacebook, MAX_MESSAGE_LENGTH };
