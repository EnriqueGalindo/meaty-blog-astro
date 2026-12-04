// Keep the Threads token alive by refreshing it (SOCIAL-22).
//
// A long-lived Threads token dies 60 days after it was issued or last refreshed,
// and then cannot be refreshed, only replaced (`pnpm social:threads-auth`).
// Refreshing it weekly keeps it alive indefinitely: the new token goes in as the
// latest version of social-threads-access-token and its `expires-at` annotation
// moves forward, so the weekly expiry check (SOCIAL-15) only fires if refreshing
// stops working.
//
// Each refresh adds a secret version, and Secret Manager bills every version not
// destroyed, so after a successful refresh only the newest KEEP_VERSIONS stay.
//
// A failed refresh keeps one GitHub issue open (label social-token-refresh),
// closed by the next run that finds the token healthy.
import { issueMarker, openIssuesByKey } from './github-issues.mjs';
import { TOKEN_SECRET, inspectToken, refreshLongLived, storeToken } from './threads-token.mjs';
import { pruneVersions } from './token-store.mjs';

export const REFRESH_LABEL = 'social-token-refresh';
export const MIN_AGE_MS = 24 * 60 * 60 * 1000;
export const KEEP_VERSIONS = 2;
const README = 'https://github.com/EnriqueGalindo/meaty-blog-astro/blob/main/scripts/social/README.md#getting-a-token';
const THREADS_FIX = [
  "Posting to Threads keeps working until the current token expires (its date is the secret's `expires-at` annotation; the weekly token-expiry check warns 14 days ahead). If the token was revoked or has expired, get a new one:",
  '',
  '```bash',
  'pnpm social:threads-auth --long-lived',
  '```',
  '',
  `([README](${README}).)`,
].join('\n');

/**
 * Refresh the Threads token if it is old enough.
 *
 * @param {object} opts
 * @param {() => Promise<string | null>} opts.readToken  current token (latest version)
 * @param {ReturnType<typeof import('./threads-token.mjs').secretManagerWriter>} opts.secrets
 * @param {(value: string) => void} [opts.mask]  hide a value from CI logs before use
 * @param {boolean} [opts.checkOnly]  report what would happen; change nothing
 * @param {typeof fetch} [opts.fetchImpl]
 * @param {() => Date} [opts.now]
 * @returns {Promise<{ action: 'skipped' | 'would-refresh' | 'refreshed', reason?: string,
 *   expiresAt: Date | null, pruned?: string[] }>}
 * @throws {Error} with a message fit for the issue, never containing a token.
 */
export async function refreshThreadsToken({ readToken, secrets, mask = () => {}, checkOnly = false, fetchImpl = fetch, now = () => new Date() }) {
  const token = (await readToken())?.replace(/\r?\n$/, '');
  if (!token) throw new Error(`Secret Manager secret ${TOKEN_SECRET} does not exist or is empty`);
  mask(token);

  const info = await inspectToken({ token, fetchImpl });
  if (!info.isValid) {
    throw new Error('Threads says the stored token is no longer valid (expired or revoked), so it cannot be refreshed');
  }
  if (info.issuedAt && now().getTime() - info.issuedAt.getTime() < MIN_AGE_MS) {
    return { action: 'skipped', reason: 'the token is less than a day old', expiresAt: info.expiresAt };
  }
  if (checkOnly) return { action: 'would-refresh', expiresAt: info.expiresAt };

  const fresh = await refreshLongLived({ token, fetchImpl, now });
  mask(fresh.accessToken);
  await storeToken({ token: fresh.accessToken, expiresAt: fresh.expiresAt, secrets });

  // Only after the new token is stored: keep the newest versions, destroy the rest.
  const pruned = await pruneVersions({ secrets, secretId: TOKEN_SECRET, keep: KEEP_VERSIONS });
  return { action: 'refreshed', expiresAt: fresh.expiresAt, pruned };
}

/**
 * Open an issue for a failed refresh, or close it once the token is healthy.
 * One issue per secret, found by its marker. Defaults are for Threads.
 * @param {{ error?: Error, github: object, runUrl: string, now?: () => Date,
 *           secretId?: string, platform?: string, fix?: string }} opts
 *   `fix`: Markdown saying how to get a new token when refreshing cannot work.
 * @returns {Promise<{ action: 'opened' | 'updated' | 'closed', number: number } | null>}
 */
export async function syncRefreshIssue({
  error,
  github,
  runUrl,
  now = () => new Date(),
  secretId = TOKEN_SECRET,
  platform = 'Threads',
  fix = THREADS_FIX,
}) {
  const open = (await openIssuesByKey(github, REFRESH_LABEL, REFRESH_LABEL)).get(secretId);
  if (!error) {
    if (!open) return null;
    await github.comment(open.number, `The ${platform} token refreshed (or was healthy) on ${now().toISOString().slice(0, 10)}: ${runUrl}. Closing.`);
    await github.updateIssue(open.number, { state: 'closed', state_reason: 'completed' });
    return { action: 'closed', number: open.number };
  }
  const why = ['~~~', String(error.message ?? error).replace(/~~~/g, '~ ~ ~'), '~~~'].join('\n');
  if (open) {
    await github.comment(open.number, `Refresh failed again (${runUrl}):\n${why}`);
    return { action: 'updated', number: open.number };
  }
  const body = [
    `The weekly refresh of the ${platform} token (Secret Manager secret \`${secretId}\`) failed:`,
    '',
    why,
    '',
    `Run: ${runUrl}`,
    '',
    fix,
    '',
    'Otherwise rerun the refresh: `gh workflow run social-token-refresh.yml --ref main`. The next good run closes this issue.',
    '',
    issueMarker(REFRESH_LABEL, secretId),
  ].join('\n');
  const issue = await github.createIssue({ title: `${platform} token refresh failed`, body, labels: [REFRESH_LABEL] });
  return { action: 'opened', number: issue.number };
}
