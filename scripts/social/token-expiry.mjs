// Warn before a platform token expires (SOCIAL-15).
//
// A social secret records when its token expires in an `expires-at` annotation
// (ISO 8601: a date like 2027-02-01, or a full timestamp). Annotations are
// metadata: reading them never touches the secret's value, and the weekly
// workflow's identity is allowed metadata only. Secret Manager's own
// `expireTime` would delete the secret, so it is not used.
//
// For each secret expiring within WARN_DAYS, or already expired, one GitHub
// issue is kept open. An issue is found again by a hidden marker in its body,
// so no duplicates are opened; when the token expires, its title and body are
// updated; once a renewal records a later date (or the annotation is removed),
// the issue is closed with a note.
import { PLATFORMS } from './platforms.mjs';
import { CREDENTIALS, GITHUB_DISPATCH_SECRET, SECRETS_PROJECT, secretManagerGet } from './credentials.mjs';
import { issueMarker, openIssuesByKey } from './github-issues.mjs';

export { githubIssues } from './github-issues.mjs';

export const EXPIRY_ANNOTATION = 'expires-at';
export const WARN_DAYS = 14;
export const ISSUE_LABEL = 'token-expiry';
const DAY_MS = 24 * 60 * 60 * 1000;
const README = 'https://github.com/EnriqueGalindo/meaty-blog-astro/blob/main/scripts/social/README.md';
const RENEW_DOCS = `${README}#token-expiry`;

/**
 * Secrets with their own renewal command, which stores the token and records
 * its expiry in one step. Others get the generic gcloud steps.
 */
const RENEW_COMMANDS = {
  'social-threads-access-token': { command: 'pnpm social:threads-auth --long-lived', docs: `${README}#getting-a-token` },
  'social-linkedin-access-token': { command: 'pnpm social:linkedin-auth', docs: `${README}#renewing-it` },
  'social-github-dispatch-token': { command: 'pnpm social:scheduler-setup', docs: `${README}#cloud-scheduler` },
};

/** Every secret the adapters use, and the scheduler's GitHub token; the ones with an expiry are checked. */
export const SOCIAL_SECRETS = [...Object.values(CREDENTIALS), GITHUB_DISPATCH_SECRET];

/**
 * Parse an `expires-at` annotation. A bare date means the start of that day,
 * UTC: the token is treated as gone from that morning.
 * @returns {Date}
 * @throws {Error} on anything that is not an ISO 8601 date or timestamp.
 */
export function parseExpiry(value) {
  const v = String(value).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(v)) {
    const d = new Date(`${v}T00:00:00Z`);
    if (!Number.isNaN(d.getTime()) && d.toISOString().startsWith(v)) return d;
  } else if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(v)) {
    const d = new Date(v);
    if (!Number.isNaN(d.getTime())) return d;
  }
  throw new Error(`${EXPIRY_ANNOTATION} must be an ISO 8601 date (2027-02-01) or timestamp with a zone, not "${v}"`);
}

/** social-linkedin-access-token -> LinkedIn */
export function platformOf(secretId) {
  const key = secretId.replace(/^social-/, '').split('-')[0];
  return PLATFORMS[key]?.label ?? ({ github: 'GitHub', buffer: 'Buffer' }[key] ?? key);
}

const day = (d) => d.toISOString().slice(0, 10);

/**
 * Sort secrets by what their expiry means today.
 * @param {{ secretId: string, annotations?: Record<string, string> | null }[]} secrets
 *   `annotations: null` means the secret does not exist.
 * @returns {{
 *   due: { secretId: string, platform: string, expiresAt: Date, expired: boolean, daysLeft: number }[],
 *   fine: { secretId: string, expiresAt: Date | null }[],
 *   missing: string[],
 *   errors: { secretId: string, message: string }[],
 * }}
 *   `due`: expiring within warnDays or expired. `fine`: read successfully and
 *   not due (later expiry, or none recorded). Only `fine` issues get closed.
 */
export function assess(secrets, { now = new Date(), warnDays = WARN_DAYS } = {}) {
  const out = { due: [], fine: [], missing: [], errors: [] };
  for (const { secretId, annotations } of secrets) {
    if (annotations === null) {
      out.missing.push(secretId);
      continue;
    }
    const raw = annotations?.[EXPIRY_ANNOTATION];
    if (raw === undefined) {
      out.fine.push({ secretId, expiresAt: null });
      continue;
    }
    let expiresAt;
    try {
      expiresAt = parseExpiry(raw);
    } catch (e) {
      out.errors.push({ secretId, message: e.message });
      continue;
    }
    const left = expiresAt.getTime() - now.getTime();
    if (left > warnDays * DAY_MS) {
      out.fine.push({ secretId, expiresAt });
    } else {
      out.due.push({
        secretId,
        platform: platformOf(secretId),
        expiresAt,
        expired: left <= 0,
        daysLeft: Math.max(0, Math.ceil(left / DAY_MS)),
      });
    }
  }
  return out;
}

export const marker = (secretId) => issueMarker(ISSUE_LABEL, secretId);
const EXPIRED_PREFIX = 'Token expired';

/** The title and body of the issue for one due secret. */
export function issueContent(f) {
  const when = day(f.expiresAt);
  const title = f.expired
    ? `${EXPIRED_PREFIX}: ${f.platform} (${f.secretId}) on ${when}`
    : `Token expiring: ${f.platform} (${f.secretId}) on ${when}`;
  const status = f.expired
    ? `The ${f.platform} token in Secret Manager secret \`${f.secretId}\` **expired on ${when}**. Posts to ${f.platform} fail until it is renewed.`
    : `The ${f.platform} token in Secret Manager secret \`${f.secretId}\` **expires on ${when}**, in ${f.daysLeft} day${f.daysLeft === 1 ? '' : 's'}.`;
  const own = RENEW_COMMANDS[f.secretId];
  const steps = f.secretId === CREDENTIALS.BUFFER_API_KEY
    ? [
        '**To renew**, make a new key in [Buffer](https://publish.buffer.com/settings/api), and paste it in Recipe Cut under **Share > Buffer settings**. Then set its expiry date and click **Update the key** there, so this job gets it too.',
      ]
    : own
    ? [
        `**To renew**, follow the ${f.platform} [renewal steps](${own.docs}): get a new token, then run`,
        '',
        '```bash',
        own.command,
        '```',
        '',
        'and paste it at the prompt. It checks the token and records its new expiry; the weekly token check then closes this issue.',
      ]
    : [
        '**To renew** (needs a current `gcloud auth login`; details per platform in the [README](' + RENEW_DOCS + ')):',
        '',
        `1. Get a new token from ${f.platform}.`,
        '2. Store it as a new version. Paste it at the prompt, then press Ctrl-D:',
        '',
        '   ```bash',
        `   gcloud secrets versions add ${f.secretId} --project ${SECRETS_PROJECT} --data-file -`,
        '   ```',
        '',
        '3. Record its new expiry date:',
        '',
        '   ```bash',
        `   gcloud secrets update ${f.secretId} --project ${SECRETS_PROJECT} --update-annotations ${EXPIRY_ANNOTATION}=YYYY-MM-DD`,
        '   ```',
        '',
        'The weekly token check closes this issue once the new date is recorded.',
      ];
  const body = [
    status,
    '',
    ...steps,
    '',
    marker(f.secretId),
  ].join('\n');
  return { title, body };
}

/**
 * Bring the open issues in line with an assessment.
 * @param {ReturnType<typeof assess>} assessment
 * @param {{ listOpenIssues: (label: string) => Promise<{ number: number, title: string, body: string }[]>,
 *           createIssue: (i: { title: string, body: string, labels: string[] }) => Promise<{ number: number }>,
 *           updateIssue: (n: number, fields: object) => Promise<void>,
 *           comment: (n: number, body: string) => Promise<void> }} github
 * @returns {Promise<{ action: 'opened' | 'marked expired' | 'kept' | 'closed', secretId: string, number: number }[]>}
 */
export async function syncIssues({ due, fine }, github) {
  const open = await openIssuesByKey(github, ISSUE_LABEL, ISSUE_LABEL);

  const actions = [];
  for (const f of due) {
    const issue = open.get(f.secretId);
    const { title, body } = issueContent(f);
    if (!issue) {
      const created = await github.createIssue({ title, body, labels: [ISSUE_LABEL] });
      actions.push({ action: 'opened', secretId: f.secretId, number: created.number });
    } else if (f.expired && !issue.title.startsWith(EXPIRED_PREFIX)) {
      await github.updateIssue(issue.number, { title, body });
      await github.comment(issue.number, `This token has now expired (${day(f.expiresAt)}).`);
      actions.push({ action: 'marked expired', secretId: f.secretId, number: issue.number });
    } else {
      actions.push({ action: 'kept', secretId: f.secretId, number: issue.number });
    }
  }
  for (const s of fine) {
    const issue = open.get(s.secretId);
    if (!issue) continue;
    const note = s.expiresAt
      ? `Renewed: \`${s.secretId}\` now expires on ${day(s.expiresAt)}. Closing.`
      : `\`${s.secretId}\` no longer records an expiry date. Closing.`;
    await github.comment(issue.number, note);
    await github.updateIssue(issue.number, { state: 'closed', state_reason: 'completed' });
    actions.push({ action: 'closed', secretId: s.secretId, number: issue.number });
  }
  return actions;
}

/** Read a secret's annotations (metadata only). Resolves null if it does not exist. */
export function secretAnnotationsReader({ project = SECRETS_PROJECT, auth } = {}) {
  const get = secretManagerGet({ auth });
  return async (secretId) => {
    const data = await get(`projects/${project}/secrets/${secretId}`);
    return data === null ? null : (data.annotations ?? {});
  };
}
