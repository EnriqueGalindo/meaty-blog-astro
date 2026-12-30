// GitHub issues for social publishing that keeps failing (SOCIAL-18).
//
// The scheduled publisher (SOCIAL-17) retries every run, so a one-off failure
// fixes itself and should not wake anyone. This keeps a count of consecutive
// failing runs per subject and opens one issue when a failure persists:
//
//   post:<slug>:<platform>  a platform failing for a post (THRESHOLD runs), or a
//                           post published but not recorded (at once: the next
//                           run would post it twice)
//   post:<slug>             a post that cannot be handled at all: invalid draft,
//                           unreadable ledger record (THRESHOLD runs)
//   run                     runs that end before producing a result (THRESHOLD
//                           runs), or at once if the counts cannot be read
//
// An open issue gets at most one update a day while the failure continues, and
// is closed with a note once the subject succeeds. Counts live in the ledger
// prefix as social-ledger/_alerts.json (a slug cannot start with "_").
//
// `planAlerts` is pure: run result + counts + open issues + clock in, new counts
// + issue actions out. The CLI (alerts-cli.mjs) does the I/O.
import { issueMarker } from './github-issues.mjs';
import { PLATFORMS } from './platforms.mjs';

export const ALERT_LABEL = 'social-publish';
export const THRESHOLD = 3;
export const NOTIFY_EVERY_MS = 24 * 60 * 60 * 1000;
export const STATE_NAME = '_alerts.json';
const RERUN = 'gh workflow run social-publish.yml --ref main';
const README = 'https://github.com/EnriqueGalindo/meaty-blog-astro/blob/main/scripts/social/README.md';

const label = (p) => PLATFORMS[p]?.label ?? p;
const fence = (text) => ['~~~', String(text ?? '(no error message)').replace(/~~~/g, '~ ~ ~'), '~~~'].join('\n');

/**
 * What one run says about each subject.
 * @param {object | null} run  The --json result (SOCIAL-16), or null if the run
 *   ended before writing it.
 * @param {{ runError?: string }} [opts]  A problem outside the result, such as
 *   unreadable alert counts. It fails the `run` subject and alerts at once.
 * @returns {{ results: Map<string, object>, settled: Set<string> }}
 *   `results`: key -> { ok, slug?, platform?, error?, urgent?, url?, postUrl?, recordedNow? }.
 *   `settled`: slugs that are up to date, so every subject under them is fine.
 */
export function observe(run, { runError } = {}) {
  const results = new Map();
  const settled = new Set();
  if (runError) results.set('run', { ok: false, error: runError, urgent: true });
  else if (!run) results.set('run', { ok: false, error: 'the run ended before it produced a result (see the run log)' });
  else results.set('run', { ok: true });

  for (const p of run?.posts ?? []) {
    const postKey = `post:${p.slug}`;
    if (p.state === 'invalid' || p.state === 'failed') {
      results.set(postKey, { ok: false, slug: p.slug, error: p.state === 'invalid' ? `invalid draft: ${p.error}` : p.error });
      continue;
    }
    results.set(postKey, { ok: true, slug: p.slug });
    if (p.state === 'up-to-date') settled.add(p.slug);
    for (const o of p.outcomes ?? []) {
      const key = `post:${p.slug}:${o.platform}`;
      const base = { slug: p.slug, platform: o.platform, postUrl: o.link ?? p.url };
      if (o.status === 'published' || o.status === 'already-published') {
        results.set(key, { ...base, ok: true, url: o.url ?? o.id });
      } else if (o.status === 'failed') {
        results.set(key, { ...base, ok: false, error: o.error });
      } else if (o.status === 'unrecorded') {
        results.set(key, {
          ...base,
          ok: false,
          urgent: true,
          unrecorded: true,
          url: o.url ?? o.id,
          id: o.id,
          error: o.error,
          recordedNow: o.recordedNow === true,
        });
      }
    }
  }
  return { results, settled };
}

function titleFor(key, o) {
  if (key === 'run') return 'Social publish runs are failing';
  if (!o.platform) return `Social post failing: ${o.slug}`;
  if (o.unrecorded) return `Social post published but not recorded: ${o.slug} on ${label(o.platform)}`;
  return `Social post failing: ${o.slug} on ${label(o.platform)}`;
}

function openBody(key, o, cur, runUrl) {
  const runs = `${cur.count} run${cur.count === 1 ? '' : 's'} in a row, since ${cur.since}`;
  const lines = [];
  if (key === 'run') {
    lines.push(
      `The **Social publish** workflow has failed ${runs}, before it could say what was published.`,
      '',
      'Latest error:',
      fence(o.error),
      '',
      `Latest run: ${runUrl}`,
      '',
      `Nothing is posted while this lasts. If credentials are the problem, the **Social access check** workflow shows which part is broken (see the [README](${README}#ci-access)). Rerun with \`${RERUN}\`.`
    );
  } else if (o.unrecorded) {
    lines.push(
      `\`${o.slug}\` went out on ${label(o.platform)} (${o.url ?? 'no url returned'}), but the ledger write failed:`,
      '',
      fence(o.error),
      '',
      o.recordedNow
        ? 'The alert step retried the write and it worked, so the post will not go out twice. The next run confirms it and closes this issue.'
        : [
            '**Record it before the next run (within 30 minutes), or it will be posted twice.** Either pause the publisher first:',
            '',
            '```bash',
            'gh workflow disable social-publish.yml',
            '```',
            '',
            'or record it straight away:',
            '',
            '```bash',
            `pnpm social:record ${o.slug} ${o.platform} ${o.url ?? '<post-url>'}${o.id && o.id !== o.url ? ` ${o.id}` : ''}`,
            '```',
            '',
            'Then re-enable the workflow if you paused it (`gh workflow enable social-publish.yml`). The next run closes this issue.',
          ].join('\n'),
      '',
      `Run: ${runUrl}`
    );
  } else {
    const what = o.platform ? `\`${o.slug}\` has failed to publish to ${label(o.platform)}` : `\`${o.slug}\` could not be handled`;
    lines.push(
      `${what} ${runs}.${o.postUrl ? ` Post: ${o.postUrl}` : ''}`,
      '',
      'Latest error:',
      fence(o.error),
      '',
      `Latest run: ${runUrl}`,
      '',
      `Every run retries it, so once the cause is fixed it goes out on its own and this issue closes. To retry now: \`${RERUN}\`.`
    );
  }
  lines.push('', issueMarker(ALERT_LABEL, key));
  return lines.join('\n');
}

function closeNote(key, o, runUrl) {
  if (key === 'run') return `Runs are completing again (${runUrl}). Closing.`;
  if (!o.platform) return `\`${o.slug}\` is being handled again. Closing.`;
  return o.url ? `Published and recorded: ${o.url}. Closing.` : 'Recorded in the ledger as published. Closing.';
}

/**
 * @param {object} opts
 * @param {object | null} opts.run
 * @param {{ failures?: Record<string, { count: number, since: string, lastError?: string, notifiedAt?: string | null }> }} opts.state
 * @param {Map<string, { number: number }>} opts.openIssues  key -> open issue
 * @param {Date} opts.now
 * @param {string} opts.runUrl
 * @param {string} [opts.runError]
 * @param {number} [opts.threshold]
 * @returns {{ state: { failures: object }, actions: (
 *   { kind: 'open', key: string, title: string, body: string } |
 *   { kind: 'comment', key: string, number: number, body: string } |
 *   { kind: 'close', key: string, number: number, body: string })[] }}
 */
export function planAlerts({ run, state, openIssues, now, runUrl, runError, threshold = THRESHOLD }) {
  const failures = structuredClone(state?.failures ?? {});
  const { results, settled } = observe(run, { runError });

  // Subjects under an up-to-date post are fine, even if this run did not
  // mention them.
  for (const key of new Set([...Object.keys(failures), ...openIssues.keys()])) {
    const [kind, slug, platform] = key.split(':');
    if (kind === 'post' && settled.has(slug) && !results.has(key)) {
      results.set(key, { ok: true, slug, platform });
    }
  }

  const actions = [];
  const iso = now.toISOString();
  for (const [key, o] of results) {
    const issue = openIssues.get(key);
    if (o.ok) {
      delete failures[key];
      if (issue) actions.push({ kind: 'close', key, number: issue.number, body: closeNote(key, o, runUrl) });
      continue;
    }
    const prev = failures[key];
    const cur = {
      count: (prev?.count ?? 0) + 1,
      since: prev?.since ?? iso,
      lastError: String(o.error ?? '').slice(0, 2000),
      notifiedAt: prev?.notifiedAt ?? null,
    };
    if (!issue) {
      if (o.urgent || cur.count >= threshold) {
        actions.push({ kind: 'open', key, title: titleFor(key, o), body: openBody(key, o, cur, runUrl) });
        cur.notifiedAt = iso;
      }
    } else if (!cur.notifiedAt || now.getTime() - Date.parse(cur.notifiedAt) >= NOTIFY_EVERY_MS) {
      actions.push({
        kind: 'comment',
        key,
        number: issue.number,
        body: [`Still failing: ${cur.count} runs in a row since ${cur.since}. Latest error:`, fence(o.error), `Run: ${runUrl}`].join('\n'),
      });
      cur.notifiedAt = iso;
    }
    failures[key] = cur;
  }
  return { state: { failures }, actions };
}

/**
 * Retry the ledger write for every post published but not recorded, marking
 * each outcome with `recordedNow`. An entry that turns out to exist already
 * (the first write landed after all) counts as recorded.
 */
export async function retryUnrecorded(run, ledger) {
  for (const p of run?.posts ?? []) {
    for (const o of p.outcomes ?? []) {
      if (o.status !== 'unrecorded') continue;
      try {
        await ledger.record(p.slug, o.platform, { url: o.url, id: o.id });
        o.recordedNow = true;
      } catch {
        try {
          o.recordedNow = (await ledger.getEntry(p.slug, o.platform)) !== null;
        } catch {
          o.recordedNow = false;
        }
      }
    }
  }
}
