// `pnpm social:token-refresh [--check]` (SOCIAL-22, SOCIAL-28): refresh the
// tokens that need it, weekly. Threads: ./threads-refresh.mjs (keeps a 60-day
// token alive). X: ./x-refresh.mjs (keeps the refresh token in use).
//
// Each platform is refreshed on its own: one failing does not stop the other.
// In CI (GITHUB_TOKEN and GITHUB_REPOSITORY set, not --check), a failure opens
// one GitHub issue per platform, closed by the next good run. Tokens are masked
// in CI logs and never printed. Exits 1 if any platform failed.
import { secretManagerReader } from './credentials.mjs';
import { githubIssues } from './github-issues.mjs';
import { secretManagerWriter } from './token-store.mjs';
import { TOKEN_SECRET as THREADS_SECRET } from './threads-token.mjs';
import { refreshThreadsToken, syncRefreshIssue } from './threads-refresh.mjs';
import { APP_SECRET_SECRET as X_APP_SECRET, TOKEN_SECRET as X_SECRET } from './x-token.mjs';
import { X_FIX, refreshXToken } from './x-refresh.mjs';

const args = process.argv.slice(2);
const checkOnly = args.includes('--check');
if (args.some((a) => a !== '--check')) {
  console.error('usage: pnpm social:token-refresh [--check]');
  process.exit(2);
}

const { GITHUB_ACTIONS, GITHUB_TOKEN, GITHUB_REPOSITORY, GITHUB_SERVER_URL = 'https://github.com', GITHUB_RUN_ID, X_CLIENT_ID } = process.env;
// The runner hides an ::add-mask:: line itself, and every later occurrence.
const mask = (value) => {
  if (GITHUB_ACTIONS === 'true') console.log(`::add-mask::${value}`);
};
const day = (d) => (d ? d.toISOString().slice(0, 10) : 'unknown');
const read = secretManagerReader();
const secrets = secretManagerWriter();

const platforms = [
  {
    platform: 'Threads',
    secretId: THREADS_SECRET,
    run: async () => {
      const o = await refreshThreadsToken({ readToken: () => read(THREADS_SECRET), secrets, mask, checkOnly });
      if (o.action === 'skipped') return `skipped, ${o.reason}. It expires on ${day(o.expiresAt)}.`;
      if (o.action === 'would-refresh') return `would refresh (check only). It expires on ${day(o.expiresAt)}.`;
      return `refreshed; the new token expires on ${day(o.expiresAt)}.${o.pruned.length ? ` Destroyed old version(s) ${o.pruned.join(', ')}.` : ''}`;
    },
  },
  {
    platform: 'X',
    secretId: X_SECRET,
    fix: X_FIX,
    run: async () => {
      const clientSecret = (await read(X_APP_SECRET))?.replace(/\r?\n$/, '') || undefined;
      const o = await refreshXToken({ readToken: () => read(X_SECRET), clientId: X_CLIENT_ID, clientSecret, secrets, mask, checkOnly });
      if (o.action === 'would-refresh') return 'would refresh (check only; a refresh replaces the token, so nothing was called).';
      return `refreshed; the new refresh token is stored.${o.pruned.length ? ` Destroyed old version(s) ${o.pruned.join(', ')}.` : ''}`;
    },
  },
];

const github = GITHUB_TOKEN && GITHUB_REPOSITORY && !checkOnly ? githubIssues({ repo: GITHUB_REPOSITORY, token: GITHUB_TOKEN }) : null;
const runUrl = GITHUB_RUN_ID ? `${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}` : '(run link unavailable)';
let failed = 0;
for (const p of platforms) {
  let error;
  try {
    console.log(`social:token-refresh: ${p.platform}: ${await p.run()}`);
  } catch (e) {
    error = e;
    failed += 1;
    console.error(`social:token-refresh: ${p.platform}: FAILED — ${e.message}`);
  }
  if (github) {
    const issue = await syncRefreshIssue({ error, github, runUrl, secretId: p.secretId, platform: p.platform, ...(p.fix ? { fix: p.fix } : {}) });
    if (issue) console.log(`social:token-refresh: ${p.platform}: issue #${issue.number} ${issue.action}.`);
  }
}
if (failed > 0) process.exit(1);
