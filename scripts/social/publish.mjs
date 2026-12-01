// Publish one blog post's approved social draft (SOCIAL-11).
//
// This is the decision-making half of `pnpm social:publish` (the CLI wrapper is
// ./publish-cli.mjs). For one slug it works out what should go out and where,
// and refuses when it shouldn't publish:
//   - the draft is missing or invalid   (loader throws)
//   - the draft is not approved
//   - the post is not live yet
//   - the platform already has it       (ledger)
// A platform that fails does not stop the others, and a dry run shows exactly
// what would be sent without publishing or recording anything.
//
// Everything it talks to is passed in (draft loader, ledger, adapters, the
// liveness check), so the whole flow is tested with fakes and no real account.
import { PLATFORMS } from './platforms.mjs';

/** Public URL of a post. Hosting is configured with trailing slashes. */
export const postUrl = (siteUrl, slug) => new URL(`/posts/${slug}/`, siteUrl).href;

/**
 * Is the post publicly reachable? Only a plain 200 counts: a redirect or an
 * error page means the link we are about to share does not work yet.
 *
 * @returns {Promise<{ live: boolean, detail: string }>}
 */
export async function isLive(url, { fetchImpl = fetch, timeoutMs = 15000 } = {}) {
  try {
    const res = await fetchImpl(url, { redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
    return { live: res.status === 200, detail: `HTTP ${res.status}` };
  } catch (e) {
    return { live: false, detail: e.message };
  }
}

/**
 * @typedef {object} Outcome
 * @property {string} platform
 * @property {'published'|'already-published'|'no-adapter'|'would-publish'|'failed'|'unrecorded'} status
 *   `unrecorded` = the post went out but could not be written to the ledger.
 * @property {string} [text]    Text sent, or that would be sent.
 * @property {string} [url]     The platform's post URL, when known.
 * @property {string} [id]      The platform's post ID, when known.
 * @property {Record<string, string>} [preview] Adapter's extra dry-run fields.
 * @property {string} [error]
 */

/**
 * @param {object} opts
 * @param {string} opts.slug
 * @param {boolean} [opts.dryRun]
 * @param {string} opts.siteUrl                  e.g. https://meaty.blog
 * @param {Record<string, import('./adapters/index.mjs').Adapter>} opts.adapters
 * @param {{ get: Function, record: Function }} opts.ledger
 * @param {(slug: string) => Promise<object>} opts.loadDraft
 * @param {(url: string) => Promise<{ live: boolean, detail: string }>} [opts.checkLive]
 * @returns {Promise<{ slug: string, url: string, dryRun: boolean, ok: boolean,
 *                     blockers: string[], outcomes: Outcome[] }>}
 *   `blockers` are reasons a real run publishes nothing at all. `ok` is false if
 *   there is any blocker or any platform failed.
 * @throws DraftError (missing/invalid draft) or LedgerError (ledger unreadable)
 *   — in both cases before anything is published.
 */
export async function publish({ slug, dryRun = false, siteUrl, adapters, ledger, loadDraft, checkLive = isLive }) {
  const draft = await loadDraft(slug);
  const url = postUrl(siteUrl, slug);
  const result = { slug, url, dryRun, ok: false, blockers: [], outcomes: [] };

  // A real run stops at the first blocker. A dry run carries on so the author
  // sees the full picture (it is most useful *before* approving and deploying).
  if (!draft.publishable) {
    result.blockers.push('the draft is not approved (approved: false)');
    if (!dryRun) return result;
  }
  const { live, detail } = await checkLive(url);
  if (!live) {
    result.blockers.push(`the post is not live at ${url} (${detail})`);
    if (!dryRun) return result;
  }

  // Read the ledger once, up front: if it cannot be read, nothing is published.
  const record = await ledger.get(slug);

  for (const platform of Object.keys(PLATFORMS)) {
    if (!Object.hasOwn(draft.platforms, platform)) continue;
    const { text } = draft.platforms[platform];
    const post = { slug, text, url };

    if (Object.hasOwn(record.posts, platform)) {
      const { url: postedUrl, id } = record.posts[platform];
      result.outcomes.push({ platform, status: 'already-published', url: postedUrl, id });
      continue;
    }
    const adapter = Object.hasOwn(adapters, platform) ? adapters[platform] : undefined;
    if (!adapter) {
      result.outcomes.push({ platform, status: 'no-adapter' });
      continue;
    }

    if (dryRun) {
      try {
        const preview = adapter.preview ? await adapter.preview(post) : undefined;
        result.outcomes.push({ platform, status: 'would-publish', text, preview });
      } catch (e) {
        result.outcomes.push({ platform, status: 'failed', text, error: `preview failed: ${e.message}` });
      }
      continue;
    }

    let posted;
    try {
      posted = await adapter.publish(post);
    } catch (e) {
      // One platform failing must not stop the others.
      result.outcomes.push({ platform, status: 'failed', text, error: e.message });
      continue;
    }
    try {
      await ledger.record(slug, platform, { url: posted?.url, id: posted?.id });
      result.outcomes.push({ platform, status: 'published', text, url: posted.url, id: posted.id });
    } catch (e) {
      // The post is public but the ledger does not know. Say so loudly: the
      // next run would otherwise post it again.
      result.outcomes.push({
        platform,
        status: 'unrecorded',
        text,
        url: posted?.url,
        id: posted?.id,
        error: e.message,
      });
    }
  }

  const failed = result.outcomes.some((o) => o.status === 'failed' || o.status === 'unrecorded');
  result.ok = result.blockers.length === 0 && !failed;
  return result;
}
