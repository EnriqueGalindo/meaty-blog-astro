// Report social tokens that expire soon, and keep a GitHub issue open for each
// (SOCIAL-15). Logic and docs: token-expiry.mjs.
//
//   node scripts/social/check-expiry.mjs [--dry-run]
//
// Reads secret metadata only, never a value. Issues are opened, updated and
// closed only when GITHUB_TOKEN and GITHUB_REPOSITORY are set (as in the
// workflow) and --dry-run is not given; otherwise it just reports.
// Exits 1 if a secret's metadata could not be read or its expiry is malformed.
import { assess, githubIssues, secretAnnotationsReader, syncIssues, SOCIAL_SECRETS, WARN_DAYS } from './token-expiry.mjs';

const dryRun = process.argv.includes('--dry-run');
const { GITHUB_TOKEN, GITHUB_REPOSITORY } = process.env;
const day = (d) => d.toISOString().slice(0, 10);

const read = secretAnnotationsReader();
const secrets = [];
const readErrors = [];
for (const secretId of SOCIAL_SECRETS) {
  try {
    secrets.push({ secretId, annotations: await read(secretId) });
  } catch (e) {
    readErrors.push({ secretId, message: `could not read its metadata: ${e.message}` });
  }
}

const result = assess(secrets);
result.errors.push(...readErrors);

for (const f of result.due) {
  console.log(
    f.expired
      ? `✗ ${f.secretId} (${f.platform}) expired on ${day(f.expiresAt)}`
      : `! ${f.secretId} (${f.platform}) expires on ${day(f.expiresAt)}, in ${f.daysLeft} day(s)`
  );
}
for (const s of result.fine) {
  console.log(
    s.expiresAt
      ? `✓ ${s.secretId} expires on ${day(s.expiresAt)}, more than ${WARN_DAYS} days away`
      : `✓ ${s.secretId} records no expiry; not checked`
  );
}
for (const id of result.missing) console.log(`- ${id} does not exist; skipped`);
for (const e of result.errors) console.error(`✗ ${e.secretId}: ${e.message}`);

if (GITHUB_TOKEN && GITHUB_REPOSITORY && !dryRun) {
  const actions = await syncIssues(result, githubIssues({ repo: GITHUB_REPOSITORY, token: GITHUB_TOKEN }));
  for (const a of actions) {
    console.log(`  issue #${a.number} ${a.action} for ${a.secretId}: https://github.com/${GITHUB_REPOSITORY}/issues/${a.number}`);
  }
  if (actions.length === 0) console.log('No token-expiry issues to open or close.');
} else {
  console.log('(report only: GitHub issues are managed when GITHUB_TOKEN and GITHUB_REPOSITORY are set)');
}

if (result.errors.length > 0) process.exit(1);
