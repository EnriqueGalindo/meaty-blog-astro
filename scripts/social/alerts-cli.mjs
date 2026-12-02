// Open, update and close GitHub issues for a `social:publish --pending` run
// (SOCIAL-18). Logic and rules: ./publish-alerts.mjs.
//
//   node scripts/social/alerts-cli.mjs <result.json>
//
// Runs after the publish step in the Social publish workflow, even when that
// step failed. Needs GITHUB_TOKEN (issues: write) and GITHUB_REPOSITORY, and
// write access to the ledger prefix for its counts. A dry run is ignored.
// Exits 1 only if alerting itself could not finish, so the run shows red.
import { readFile } from 'node:fs/promises';
import { createLedger, gcsStore, LedgerConflict } from './ledger.mjs';
import { githubIssues, openIssuesByKey } from './github-issues.mjs';
import { ALERT_LABEL, STATE_NAME, planAlerts, retryUnrecorded } from './publish-alerts.mjs';

const file = process.argv[2];
const { GITHUB_TOKEN, GITHUB_REPOSITORY, GITHUB_SERVER_URL = 'https://github.com', GITHUB_RUN_ID } = process.env;
if (!file || !GITHUB_TOKEN || !GITHUB_REPOSITORY) {
  console.error('usage: GITHUB_TOKEN=… GITHUB_REPOSITORY=owner/repo node scripts/social/alerts-cli.mjs <result.json>');
  process.exit(2);
}
const runUrl = GITHUB_RUN_ID
  ? `${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}`
  : '(run link unavailable)';

let run = null;
try {
  run = JSON.parse(await readFile(file, 'utf8'));
} catch (e) {
  if (e.code !== 'ENOENT') throw e;
}
if (run?.dryRun) {
  console.log('alerts: dry run, nothing to alert on.');
  process.exit(0);
}

// The counts. If they cannot be read, alert at once on the run as a whole.
const store = gcsStore();
let state = { failures: {} };
let generation = null;
let runError;
try {
  const found = await store.read(STATE_NAME);
  if (found) {
    state = JSON.parse(found.body);
    generation = found.generation;
  }
} catch (e) {
  runError = `could not read the alert counts at ${store.describe(STATE_NAME)}: ${e.message}`;
}

if (run) await retryUnrecorded(run, createLedger({ store }));

const github = githubIssues({ repo: GITHUB_REPOSITORY, token: GITHUB_TOKEN });
const openIssues = await openIssuesByKey(github, ALERT_LABEL, ALERT_LABEL);
const plan = planAlerts({ run, state, openIssues, now: new Date(), runUrl, runError });

for (const a of plan.actions) {
  if (a.kind === 'open') {
    const issue = await github.createIssue({ title: a.title, body: a.body, labels: [ALERT_LABEL] });
    console.log(`alerts: opened #${issue.number} for ${a.key}: ${issue.html_url ?? ''}`);
  } else if (a.kind === 'comment') {
    await github.comment(a.number, a.body);
    console.log(`alerts: updated #${a.number} for ${a.key}`);
  } else {
    await github.comment(a.number, a.body);
    await github.updateIssue(a.number, { state: 'closed', state_reason: 'completed' });
    console.log(`alerts: closed #${a.number} for ${a.key}`);
  }
}

const failing = Object.entries(plan.state.failures);
for (const [key, f] of failing) console.log(`alerts: ${key} failing ${f.count} run(s) in a row`);
if (plan.actions.length === 0 && failing.length === 0) console.log('alerts: nothing failing.');

if (!runError) {
  try {
    await store.write(STATE_NAME, `${JSON.stringify(plan.state, null, 2)}\n`, generation);
  } catch (e) {
    // Runs do not overlap, so a conflict means someone edited the counts by
    // hand; theirs wins and this run's counts are dropped.
    if (!(e instanceof LedgerConflict)) throw e;
    console.warn('alerts: the counts changed during this run; keeping the other version.');
  }
}
