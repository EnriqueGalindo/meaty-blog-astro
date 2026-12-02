// `pnpm social:threads-refresh [--check]` (SOCIAL-22): refresh the Threads
// token in Secret Manager. Logic: ./threads-refresh.mjs.
//
// Run weekly by the Social token refresh workflow; also safe to run by hand
// with a current `gcloud auth application-default login`. --check reports what
// would happen and changes nothing. Tokens are masked in CI logs and never
// printed. In CI (GITHUB_TOKEN and GITHUB_REPOSITORY set, not --check), a failure
// opens a GitHub issue and the next good run closes it. Exits 1 on failure.
import { secretManagerReader } from './credentials.mjs';
import { githubIssues } from './github-issues.mjs';
import { TOKEN_SECRET, secretManagerWriter } from './threads-token.mjs';
import { refreshThreadsToken, syncRefreshIssue } from './threads-refresh.mjs';

const args = process.argv.slice(2);
const checkOnly = args.includes('--check');
if (args.some((a) => a !== '--check')) {
  console.error('usage: pnpm social:threads-refresh [--check]');
  process.exit(2);
}

const { GITHUB_ACTIONS, GITHUB_TOKEN, GITHUB_REPOSITORY, GITHUB_SERVER_URL = 'https://github.com', GITHUB_RUN_ID } = process.env;
// The runner hides an ::add-mask:: line itself, and every later occurrence.
const mask = (value) => {
  if (GITHUB_ACTIONS === 'true') console.log(`::add-mask::${value}`);
};
const day = (d) => (d ? d.toISOString().slice(0, 10) : 'unknown');

let outcome;
let error;
try {
  outcome = await refreshThreadsToken({
    readToken: () => secretManagerReader()(TOKEN_SECRET),
    secrets: secretManagerWriter(),
    mask,
    checkOnly,
  });
  if (outcome.action === 'skipped') console.log(`social:threads-refresh: skipped, ${outcome.reason}. It expires on ${day(outcome.expiresAt)}.`);
  else if (outcome.action === 'would-refresh') console.log(`social:threads-refresh: would refresh (check only). It expires on ${day(outcome.expiresAt)}.`);
  else {
    console.log(`social:threads-refresh: refreshed; the new token expires on ${day(outcome.expiresAt)}.`);
    if (outcome.pruned.length > 0) console.log(`social:threads-refresh: destroyed old version(s) ${outcome.pruned.join(', ')}.`);
  }
} catch (e) {
  error = e;
  console.error(`social:threads-refresh: FAILED — ${e.message}`);
}

if (GITHUB_TOKEN && GITHUB_REPOSITORY && !checkOnly) {
  const runUrl = GITHUB_RUN_ID ? `${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}` : '(run link unavailable)';
  const issue = await syncRefreshIssue({ error, github: githubIssues({ repo: GITHUB_REPOSITORY, token: GITHUB_TOKEN }), runUrl });
  if (issue) console.log(`social:threads-refresh: issue #${issue.number} ${issue.action}.`);
}
if (error) process.exit(1);
