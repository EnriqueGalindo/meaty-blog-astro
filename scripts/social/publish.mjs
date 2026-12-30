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
import { describeTime, whenDue } from './schedule.mjs';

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
 * When the post went live, as the ledger has it. A real run that finds the post
 * live with nothing recorded records `now`; a dry run, or a post that is not
 * live, only assumes `now` and records nothing.
 */
async function liveSinceOf({ slug, record, live, dryRun, ledger, now }) {
  if (record.liveSince) return new Date(record.liveSince);
  if (dryRun || !live) return now;
  return ledger.markLive(slug, now);
}

/**
 * @typedef {object} Outcome
 * @property {string} platform
 * @property {'published'|'already-published'|'no-adapter'|'would-publish'|'scheduled'|'failed'|'unrecorded'} status
 *   `unrecorded` = the post went out but could not be written to the ledger.
 *   `scheduled` = not this platform's time yet (SOCIAL-19); see `at`. Not an error.
 * @property {string} [at]      ISO time the platform posts, or would post.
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
 * @param {() => Date} [opts.now]
 * @param {typeof PLATFORMS} [opts.rules]  posting rules (`when`); tests pass their own
 * @returns {Promise<{ slug: string, url: string, dryRun: boolean, ok: boolean,
 *                     blockers: string[], outcomes: Outcome[] }>}
 *   `blockers` are reasons a real run publishes nothing at all. `ok` is false if
 *   there is any blocker or any platform failed.
 * @throws DraftError (missing/invalid draft) or LedgerError (ledger unreadable)
 *   — in both cases before anything is published.
 */
export async function publish({ slug, dryRun = false, siteUrl, adapters, ledger, loadDraft, checkLive = isLive, now = () => new Date(), rules = PLATFORMS }) {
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
  const clock = now();
  const liveSince = await liveSinceOf({ slug, record, live, dryRun, ledger, now: clock });

  for (const platform of Object.keys(PLATFORMS)) {
    if (!Object.hasOwn(draft.platforms, platform)) continue;
    const { text, notBefore, tag } = draft.platforms[platform];
    const post = { slug, text, url, ...(tag ? { tag } : {}) };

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

    // Each platform waits for its own slot (SOCIAL-19).
    const slot = whenDue({ platform, liveSince, now: clock, notBefore, rules });
    const at = slot.at.toISOString();

    if (dryRun) {
      try {
        const preview = adapter.preview ? await adapter.preview(post) : undefined;
        result.outcomes.push({ platform, status: 'would-publish', text, preview, at });
      } catch (e) {
        result.outcomes.push({ platform, status: 'failed', text, error: `preview failed: ${e.message}` });
      }
      continue;
    }

    if (!slot.due) {
      result.outcomes.push({ platform, status: 'scheduled', at });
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

/** Most posts one --pending run publishes; the rest wait for the next run. */
export const PENDING_CAP = 3;

/**
 * @typedef {object} PendingPost
 * @property {string} slug
 * @property {'published'|'would-publish'|'waiting'|'up-to-date'|'invalid'|'failed'} state
 *   `published`/`would-publish`: publish() ran for it (see `result`).
 *   `waiting`: not due yet, or over this run's cap (see `reason`). Not an error.
 *   `up-to-date`: every platform with an adapter already has it.
 *   `invalid`: the draft could not be loaded. `failed`: anything else went wrong.
 * @property {string} [reason]
 * @property {string} [error]
 * @property {Awaited<ReturnType<typeof publish>>} [result]
 */

/**
 * Publish every post that is due (SOCIAL-16): approved draft, post live, and a
 * platform with an adapter still missing from the ledger. One post failing does
 * not stop the others. At most `cap` posts are published per run, taken in the
 * order `slugs` is given (oldest draft first; the CLI decides the order).
 *
 * Finished posts are recognised from the ledger alone, before any liveness
 * check, so a run with nothing due makes one ledger read per draft and nothing
 * else.
 *
 * @param {object} opts
 * @param {string[]} opts.slugs
 * @param {boolean} [opts.dryRun]
 * @param {number} [opts.cap]
 * @param {string} opts.siteUrl
 * @param {Record<string, import('./adapters/index.mjs').Adapter>} opts.adapters
 * @param {{ get: Function, record: Function }} opts.ledger
 * @param {(slug: string) => Promise<object>} opts.loadDraft
 * @param {(url: string) => Promise<{ live: boolean, detail: string }>} [opts.checkLive]
 * @param {() => Date} [opts.now]
 * @param {typeof PLATFORMS} [opts.rules]
 * @returns {Promise<{ dryRun: boolean, ok: boolean, posts: PendingPost[] }>}
 */
export async function publishPending({
  slugs,
  dryRun = false,
  cap = PENDING_CAP,
  siteUrl,
  adapters,
  ledger,
  loadDraft,
  checkLive = isLive,
  now = () => new Date(),
  rules = PLATFORMS,
}) {
  const posts = [];
  let due = 0;

  for (const slug of slugs) {
    let draft;
    try {
      draft = await loadDraft(slug);
    } catch (e) {
      posts.push({ slug, state: 'invalid', error: e.message });
      continue;
    }
    if (!draft.publishable) {
      posts.push({ slug, state: 'waiting', reason: 'the draft is not approved (approved: false)' });
      continue;
    }

    try {
      const record = await ledger.get(slug);
      const missing = Object.keys(draft.platforms).filter(
        (p) => Object.hasOwn(adapters, p) && !Object.hasOwn(record.posts, p)
      );
      if (missing.length === 0) {
        posts.push({ slug, state: 'up-to-date' });
        continue;
      }

      const url = postUrl(siteUrl, slug);
      const live = await checkLive(url);
      if (!live.live) {
        posts.push({ slug, state: 'waiting', reason: `the post is not live at ${url} (${live.detail})` });
        continue;
      }

      // Nothing to do until a platform's slot comes (SOCIAL-19). A real run
      // records when the post went live first, so the slots stay put.
      const clock = now();
      const liveSince = await liveSinceOf({ slug, record, live: true, dryRun, ledger, now: clock });
      const slots = missing.map((p) => ({ p, ...whenDue({ platform: p, liveSince, now: clock, notBefore: draft.platforms[p].notBefore, rules }) }));
      if (!dryRun && !slots.some((x) => x.due)) {
        const next = slots.map((x) => `${PLATFORMS[x.p].label} ${describeTime(x.at)}`).join(', ');
        posts.push({ slug, state: 'waiting', reason: `scheduled: ${next}` });
        continue;
      }
      if (due >= cap) {
        posts.push({ slug, state: 'waiting', reason: `over this run's cap of ${cap} posts; the next run takes it` });
        continue;
      }
      due += 1;

      // Hand publish() what is already known, so nothing is fetched twice.
      const result = await publish({
        slug,
        dryRun,
        siteUrl,
        adapters,
        ledger,
        loadDraft: async () => draft,
        checkLive: async () => live,
        now: () => clock,
        rules,
      });
      posts.push({ slug, state: dryRun ? 'would-publish' : 'published', result });
    } catch (e) {
      posts.push({ slug, state: 'failed', error: e.message });
    }
  }

  const ok = posts.every(
    (p) => p.state !== 'invalid' && p.state !== 'failed' && (p.result === undefined || p.result.ok)
  );
  return { dryRun, ok, posts };
}

/**
 * Order slugs oldest draft first. `addedAt` maps slug -> when its draft was
 * first committed (ms); drafts with no known date (never committed, or no git
 * history) come last. Ties, and the no-history case, fall back to slug order.
 */
export function oldestFirst(slugs, addedAt = {}) {
  const at = (s) => addedAt[s] ?? Infinity;
  return [...slugs].sort((a, b) => at(a) - at(b) || (a < b ? -1 : a > b ? 1 : 0));
}

/** The machine-readable result of a run, for --json: outcomes only, no text or previews. */
export function toJson(run) {
  const outcome = ({ platform, status, url, id, error, at, link, reason }) => ({ platform, status, url, id, error, at, ...(link ? { link } : {}), ...(reason ? { reason } : {}) });
  return {
    dryRun: run.dryRun,
    ok: run.ok,
    posts: run.posts.map(({ slug, state, reason, error, result }) => ({
      slug,
      state,
      reason,
      error,
      url: result?.url,
      blockers: result?.blockers.length ? result.blockers : undefined,
      outcomes: result?.outcomes.map(outcome),
    })),
  };
}
