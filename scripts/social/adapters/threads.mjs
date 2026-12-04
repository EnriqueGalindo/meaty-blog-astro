// Threads adapter (SOCIAL-21).
//
// Posts the draft's Threads text with the blog post as its link attachment.
// Threads builds the link preview itself from the page's Open Graph tags, so,
// unlike Bluesky, nothing is uploaded.
//
// Publishing is two steps (Meta, "Publish with the Threads API"), on
// graph.threads.com:
//   GET  /v1.0/me?fields=id,username                       who is posting
//   POST /v1.0/{user-id}/threads                           create a TEXT container
//   GET  /v1.0/{container-id}?fields=status,error_message  wait until FINISHED
//   POST /v1.0/{user-id}/threads_publish                   publish it
//   GET  /v1.0/{media-id}?fields=permalink                 its public URL
//
// The token (THREADS_ACCESS_TOKEN: the environment, or Secret Manager secret
// social-threads-access-token, stored by `pnpm social:threads-auth`) is sent
// in the Authorization header, never in a URL, and never printed.
import { createCredentials } from '../credentials.mjs';
import { THREADS_API } from '../threads-token.mjs';

// Threads refuses a post with more than 5 links at container creation
// (THREADS_API__LINK_LIMIT_EXCEEDED); checked here first so nothing is sent.
export const MAX_LINKS = 5;
const URL_IN_TEXT = /https?:\/\/[^\s<>"'`]+[^\s<>"'`.,;:!?)\]}]/g;

class ThreadsError extends Error {}

/** Distinct links a post would carry: those in the text plus the attachment. */
export function linksIn(text, attachment) {
  const links = new Set(text.match(URL_IN_TEXT) ?? []);
  if (attachment) links.add(attachment);
  return [...links];
}

/**
 * @param {{ env?: NodeJS.ProcessEnv, fetchImpl?: typeof fetch,
 *           credentials?: ReturnType<typeof createCredentials>,
 *           sleep?: (ms: number) => Promise<void>, pollEveryMs?: number, pollForMs?: number }} [opts]
 * @returns {import('./index.mjs').Adapter}
 */
export function createThreadsAdapter({
  env = process.env,
  fetchImpl = fetch,
  credentials: creds = createCredentials({ env }),
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  pollEveryMs = 1000,
  pollForMs = 30000,
} = {}) {
  async function call(step, method, path, { token, form } = {}) {
    let res;
    try {
      res = await fetchImpl(`${THREADS_API}/v1.0${path}`, {
        method,
        headers: { authorization: `Bearer ${token}` },
        body: form ? new URLSearchParams(form) : undefined,
        signal: AbortSignal.timeout(30000),
      });
    } catch (e) {
      throw new ThreadsError(`${step} failed: ${e.message}`);
    }
    const text = await res.text();
    let data = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      /* not JSON */
    }
    if (!res.ok) {
      // Graph errors are { error: { message, error_user_msg?, code } }. Never
      // include the request: it carries the token header and the post body.
      const err = data.error ?? {};
      const why = [err.message, err.error_user_msg].filter(Boolean).join(' — ') || text.slice(0, 200);
      throw new ThreadsError(`${step} failed (HTTP ${res.status}${why ? `: ${why}` : ''})`);
    }
    return data;
  }

  async function token() {
    const found = await creds.find('THREADS_ACCESS_TOKEN');
    if (found.source === 'missing') {
      throw new ThreadsError(
        `Threads credentials missing: set THREADS_ACCESS_TOKEN in .env, or store Secret Manager secret ${found.secretId} ` +
          'with `pnpm social:threads-auth`. See scripts/social/README.md'
      );
    }
    return found.value;
  }

  function checkLinks(text, url) {
    const links = linksIn(text, url);
    if (links.length > MAX_LINKS) {
      throw new ThreadsError(`the post would carry ${links.length} links; Threads allows ${MAX_LINKS}`);
    }
    return links;
  }

  return {
    platform: 'threads',

    async publish({ text, url, tag }) {
      checkLinks(text, url);
      const t = await token();
      const me = await call('checking the Threads account (GET /me)', 'GET', '/me?fields=id,username', { token: t });

      const container = await call('creating the post (POST /threads)', 'POST', `/${me.id}/threads`, {
        token: t,
        // topic_tag files the post under a topic (SOCIAL-30); one per post.
        form: { media_type: 'TEXT', text, link_attachment: url, ...(tag ? { topic_tag: tag } : {}) },
      });
      if (!container.id) throw new ThreadsError('creating the post gave no container id');

      // Wait for the container to be ready. Text posts usually are at once.
      const deadline = Date.now() + pollForMs;
      for (;;) {
        const { status, error_message: why } = await call(
          'checking the post container',
          'GET',
          `/${container.id}?fields=status,error_message`,
          { token: t }
        );
        if (status === 'FINISHED') break;
        if (status === 'ERROR' || status === 'EXPIRED') {
          throw new ThreadsError(`Threads could not prepare the post (${status}${why ? `: ${why}` : ''})`);
        }
        if (Date.now() >= deadline) {
          throw new ThreadsError(`the post container was not ready after ${Math.round(pollForMs / 1000)} s (status ${status ?? 'unknown'})`);
        }
        await sleep(pollEveryMs);
      }

      const published = await call('publishing the post (POST /threads_publish)', 'POST', `/${me.id}/threads_publish`, {
        token: t,
        form: { creation_id: container.id },
      });
      if (!published.id) throw new ThreadsError('publishing gave no post id');

      // The post is up. A failure from here on must not throw, or the ledger
      // would not record it and the next run would post it twice.
      let permalink;
      try {
        ({ permalink } = await call('reading the post link', 'GET', `/${published.id}?fields=permalink`, { token: t }));
      } catch {
        /* fall back below */
      }
      return { url: permalink ?? `https://www.threads.com/@${me.username}`, id: published.id };
    },

    // Dry run: reads the account (GET /me) and posts nothing.
    async preview({ text, url, tag }) {
      const links = checkLinks(text, url);
      const fields = { token: await creds.describe('THREADS_ACCESS_TOKEN') };
      try {
        const me = await call('checking the Threads account (GET /me)', 'GET', '/me?fields=id,username', { token: await token() });
        fields.account = `@${me.username}`;
      } catch (e) {
        fields.account = `could not check: ${e.message}`;
      }
      fields['link attachment'] = `${url} (Threads builds the preview from its Open Graph tags)`;
      fields.links = `${links.length} of ${MAX_LINKS} allowed`;
      fields['topic tag'] = tag ?? '(none; add `tag:` to the draft to file it under a topic)';
      return fields;
    },
  };
}
