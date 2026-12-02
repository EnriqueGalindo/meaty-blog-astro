// Check that this environment can do what posting needs (SOCIAL-14).
//
//   node scripts/social/check-access.mjs [--expect-denied]
//
// 1. Reads every social secret in CREDENTIALS straight from Secret Manager
//    (the environment is ignored, so a local .env cannot mask a problem).
//    Values are never printed; in GitHub Actions each one is masked first.
// 2. Writes a test object under the ledger prefix, reads it back, deletes it.
// 3. With --expect-denied (what the workflow runs), also checks the grant stops
//    where it should: a non-social secret cannot be read and an object outside
//    the ledger prefix cannot be written. Run locally as a project owner, these
//    would succeed, which is why they are opt-in.
//
// Exits 1 at the first failed check. Run on a branch other than main, the
// first secret read is refused, by design.
import { Storage } from '@google-cloud/storage';
import { CREDENTIALS, secretManagerReader } from './credentials.mjs';
import { gcsStore, LEDGER_PREFIX } from './ledger.mjs';

const BUCKET = process.env.GCS_CONTENT_BUCKET ?? 'meatyblog-content';
const PROJECT_ID = process.env.GCS_PROJECT_ID ?? 'meatyblog';
// A secret CI must not read: the Contentful delivery token used by the old site.
const OFF_LIMITS_SECRET = 'content-delivery-api';

const expectDenied = process.argv.includes('--expect-denied');
const inActions = process.env.GITHUB_ACTIONS === 'true';
const runId = process.env.GITHUB_RUN_ID ?? `local-${Date.now()}`;

const ok = (msg) => console.log(`✓ ${msg}`);
function fail(msg) {
  console.error(`✗ ${msg}`);
  process.exit(1);
}
const isDenied = (e) => /HTTP 403\b/.test(e.message) || e.code === 403;

const readSecret = secretManagerReader();

// 1. Secrets
for (const [name, secretId] of Object.entries(CREDENTIALS)) {
  let value;
  try {
    value = (await readSecret(secretId))?.replace(/\r?\n$/, '');
  } catch (e) {
    fail(`could not read secret ${secretId} (${name}): ${e.message}`);
  }
  if (!value) fail(`secret ${secretId} (${name}) does not exist or is empty`);
  // The runner hides the ::add-mask:: line itself and every later occurrence.
  if (inActions) console.log(`::add-mask::${value}`);
  ok(`read secret ${secretId} (${name})`);
}

if (inActions) {
  if (!process.env.BLUESKY_HANDLE) fail('repository variable BLUESKY_HANDLE is not set');
  ok(`repository variable BLUESKY_HANDLE is set (${process.env.BLUESKY_HANDLE})`);
}

// 2. Ledger round trip. The name cannot collide with a post's record: slugs
// have no slash.
const store = gcsStore({ bucket: BUCKET, projectId: PROJECT_ID });
const testName = `_access-check/${runId}.json`;
const body = JSON.stringify({ check: 'SOCIAL-14 access check', run: runId, at: new Date().toISOString() });
const bucket = new Storage({ projectId: PROJECT_ID }).bucket(BUCKET);
try {
  await store.write(testName, body, null);
} catch (e) {
  fail(`could not write ${store.describe(testName)}: ${e.message}`);
}
// Read back, then always delete, before reporting either.
const readBack = await store.read(testName).then(
  (back) => (back?.body === body ? null : 'read back differently'),
  (e) => `could not be read back: ${e.message}`
);
try {
  await bucket.file(LEDGER_PREFIX + testName).delete();
} catch (e) {
  fail(`could not delete ${store.describe(testName)}: ${e.message}`);
}
if (readBack) fail(`${store.describe(testName)} ${readBack}`);
ok(`wrote, read back and deleted ${store.describe(testName)}`);

// 3. Limits of the grant
if (expectDenied) {
  try {
    await readSecret(OFF_LIMITS_SECRET);
    fail(`secret ${OFF_LIMITS_SECRET} was readable; the grant is too wide`);
  } catch (e) {
    if (!isDenied(e)) fail(`reading ${OFF_LIMITS_SECRET} failed, but not with a refusal: ${e.message}`);
    ok(`secret ${OFF_LIMITS_SECRET} is refused`);
  }

  const outside = bucket.file(`social-access-check/${runId}.json`);
  try {
    await outside.save(body, { resumable: false, preconditionOpts: { ifGenerationMatch: 0 } });
    await outside.delete().catch(() => {});
    fail(`gs://${BUCKET}/${outside.name} was writable; the grant is too wide`);
  } catch (e) {
    if (!isDenied(e)) fail(`writing gs://${BUCKET}/${outside.name} failed, but not with a refusal: ${e.message}`);
    ok(`writing outside ${LEDGER_PREFIX} is refused`);
  }
}

console.log('All access checks passed.');
