import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planAlerts, retryUnrecorded, observe, ALERT_LABEL } from './publish-alerts.mjs';
import { issueMarker } from './github-issues.mjs';
import { createLedger } from './ledger.mjs';
import { memoryStore } from './testing.mjs';

const POST = 'https://meaty.blog/posts/post-a/';
const RUN = 'https://github.com/o/r/actions/runs/1';
const T0 = Date.parse('2027-01-01T00:00:00Z');
const MIN = 60 * 1000;

/** A --json result with one post whose bluesky outcome has `status`. */
const runWith = (status, extra = {}) => ({
  dryRun: false,
  ok: status !== 'failed',
  posts: [{ slug: 'post-a', state: 'published', url: POST, outcomes: [{ platform: 'bluesky', status, ...extra }] }],
});
const failed = (error = 'HTTP 502 from bsky.social') => runWith('failed', { error });
const published = () => runWith('published', { url: 'https://bsky.app/profile/me/post/1' });

/**
 * Drive planAlerts over several runs like the workflow does: counts carry over,
 * and actions are applied to an in-memory set of open issues.
 */
function simulator() {
  let state = { failures: {} };
  const issues = new Map(); // key -> { number, comments, closed }
  let next = 1;
  return {
    issues,
    get state() {
      return state;
    },
    step(run, at, opts = {}) {
      const openIssues = new Map([...issues].filter(([, i]) => !i.closed));
      const plan = planAlerts({ run, state, openIssues, now: new Date(at), runUrl: RUN, ...opts });
      for (const a of plan.actions) {
        if (a.kind === 'open') issues.set(a.key, { number: next++, title: a.title, body: a.body, comments: [], closed: false });
        else if (a.kind === 'comment') issues.get(a.key).comments.push(a.body);
        else Object.assign(issues.get(a.key), { closed: true, closeNote: a.body });
      }
      state = plan.state;
      return plan.actions.map((a) => `${a.kind} ${a.key}`);
    },
  };
}

test('one failure followed by success opens nothing', () => {
  const s = simulator();
  assert.deepEqual(s.step(failed(), T0), []);
  assert.equal(s.state.failures['post:post-a:bluesky'].count, 1);
  assert.deepEqual(s.step(published(), T0 + 30 * MIN), []);
  assert.deepEqual(s.state.failures, {});
  assert.equal(s.issues.size, 0);
});

test('three failing runs in a row open one issue naming the post, platform, error and rerun', () => {
  const s = simulator();
  s.step(failed(), T0);
  s.step(failed(), T0 + 30 * MIN);
  assert.deepEqual(s.step(failed('rate limited'), T0 + 60 * MIN), ['open post:post-a:bluesky']);
  const issue = s.issues.get('post:post-a:bluesky');
  assert.equal(issue.title, 'Social post failing: post-a on Bluesky');
  assert.match(issue.body, /`post-a` has failed to publish to Bluesky 3 runs in a row, since 2027-01-01T00:00:00\.000Z\. Post: https:\/\/meaty\.blog\/posts\/post-a\//);
  assert.match(issue.body, /~~~\nrate limited\n~~~/);
  assert.match(issue.body, /gh workflow run social-publish\.yml --ref main/);
  assert.match(issue.body, new RegExp(`Latest run: ${RUN}`));
  assert.ok(issue.body.endsWith(issueMarker(ALERT_LABEL, 'post:post-a:bluesky')));
});

test('a failure that goes on adds no duplicate, and at most one update a day', () => {
  const s = simulator();
  for (let i = 0; i < 3; i += 1) s.step(failed(), T0 + i * 30 * MIN);
  // The rest of the first day: nothing new.
  for (let i = 3; i < 48; i += 1) assert.deepEqual(s.step(failed(), T0 + i * 30 * MIN), []);
  // A day after the issue was opened: one update.
  assert.deepEqual(s.step(failed('still down'), T0 + 60 * MIN + 24 * 60 * MIN), ['comment post:post-a:bluesky']);
  assert.deepEqual(s.step(failed(), T0 + 90 * MIN + 24 * 60 * MIN), []);
  assert.equal(s.issues.size, 1);
  assert.match(s.issues.get('post:post-a:bluesky').comments[0], /Still failing: \d+ runs in a row since 2027-01-01T00:00:00\.000Z[\s\S]*still down/);
});

test('the issue closes, with the post link, once it publishes', () => {
  const s = simulator();
  for (let i = 0; i < 3; i += 1) s.step(failed(), T0 + i * 30 * MIN);
  assert.deepEqual(s.step(published(), T0 + 2 * 60 * MIN), ['close post:post-a:bluesky']);
  assert.equal(s.issues.get('post:post-a:bluesky').closeNote, 'Published and recorded: https://bsky.app/profile/me/post/1. Closing.');
  assert.deepEqual(s.state.failures, {});
});

test('an up-to-date post closes any issue left open under it', () => {
  const s = simulator();
  for (let i = 0; i < 3; i += 1) s.step(failed(), T0 + i * 30 * MIN);
  const upToDate = { dryRun: false, ok: true, posts: [{ slug: 'post-a', state: 'up-to-date' }] };
  assert.deepEqual(s.step(upToDate, T0 + 2 * 60 * MIN), ['close post:post-a:bluesky']);
  assert.equal(s.issues.get('post:post-a:bluesky').closeNote, 'Recorded in the ledger as published. Closing.');
});

test('a post published but not recorded opens an issue on that run, saying how to record it', () => {
  const s = simulator();
  const run = runWith('unrecorded', { url: 'https://bsky.app/x', id: 'at://did/x', error: 'conflict', recordedNow: false });
  assert.deepEqual(s.step(run, T0), ['open post:post-a:bluesky']);
  const issue = s.issues.get('post:post-a:bluesky');
  assert.equal(issue.title, 'Social post published but not recorded: post-a on Bluesky');
  assert.match(issue.body, /Record it before the next run/);
  assert.match(issue.body, /gh workflow disable social-publish\.yml/);
  assert.match(issue.body, /pnpm social:record post-a bluesky https:\/\/bsky\.app\/x at:\/\/did\/x/);

  // Recorded automatically instead: the issue says so, and the next run closes it.
  const s2 = simulator();
  s2.step(runWith('unrecorded', { url: 'https://bsky.app/x', error: 'conflict', recordedNow: true }), T0);
  assert.match(s2.issues.get('post:post-a:bluesky').body, /retried the write and it worked/);
  assert.deepEqual(s2.step(runWith('already-published', { url: 'https://bsky.app/x' }), T0 + 30 * MIN), ['close post:post-a:bluesky']);
});

test('an invalid draft is a post-level subject with the same threshold', () => {
  const s = simulator();
  const bad = { dryRun: false, ok: false, posts: [{ slug: 'post-b', state: 'invalid', error: 'social/post-b.yaml: invalid' }] };
  s.step(bad, T0);
  s.step(bad, T0 + 30 * MIN);
  assert.deepEqual(s.step(bad, T0 + 60 * MIN), ['open post:post-b']);
  assert.equal(s.issues.get('post:post-b').title, 'Social post failing: post-b');
  assert.match(s.issues.get('post:post-b').body, /invalid draft: social\/post-b\.yaml/);
  const fixed = { dryRun: false, ok: true, posts: [{ slug: 'post-b', state: 'waiting', reason: 'not live' }] };
  assert.deepEqual(s.step(fixed, T0 + 90 * MIN), ['close post:post-b']);
});

test('runs that end without a result open a run issue after three, closed by the next good run', () => {
  const s = simulator();
  s.step(null, T0);
  s.step(null, T0 + 30 * MIN);
  assert.deepEqual(s.step(null, T0 + 60 * MIN), ['open run']);
  assert.equal(s.issues.get('run').title, 'Social publish runs are failing');
  assert.match(s.issues.get('run').body, /Social access check/);
  assert.deepEqual(s.step({ dryRun: false, ok: true, posts: [] }, T0 + 90 * MIN), ['close run']);
  assert.match(s.issues.get('run').closeNote, /Runs are completing again/);
});

test('unreadable alert counts open a run issue at once', () => {
  const s = simulator();
  assert.deepEqual(s.step(published(), T0, { runError: 'could not read the alert counts: HTTP 403' }), ['open run']);
  assert.match(s.issues.get('run').body, /HTTP 403/);
});

test('waiting and up-to-date posts are not failures, and subjects nobody mentions are left alone', () => {
  const { results } = observe({
    dryRun: false,
    ok: true,
    posts: [
      { slug: 'a', state: 'waiting', reason: 'cap' },
      { slug: 'b', state: 'published', url: POST, outcomes: [{ platform: 'linkedin', status: 'no-adapter' }] },
    ],
  });
  assert.deepEqual([...results].filter(([, o]) => !o.ok), []);
  assert.equal(results.has('post:b:linkedin'), false);
});

test('retryUnrecorded records a post the run could not, and spots one already recorded', async () => {
  const store = memoryStore();
  const ledger = createLedger({ store });
  await ledger.record('post-b', 'bluesky', { url: 'https://bsky.app/b' }); // the first write landed after all
  const run = {
    dryRun: false,
    ok: false,
    posts: [
      { slug: 'post-a', state: 'published', outcomes: [{ platform: 'bluesky', status: 'unrecorded', url: 'https://bsky.app/a' }] },
      { slug: 'post-b', state: 'published', outcomes: [{ platform: 'bluesky', status: 'unrecorded', url: 'https://bsky.app/b' }] },
    ],
  };
  await retryUnrecorded(run, ledger);
  assert.equal(run.posts[0].outcomes[0].recordedNow, true);
  assert.equal(run.posts[1].outcomes[0].recordedNow, true);
  assert.equal((await ledger.getEntry('post-a', 'bluesky')).url, 'https://bsky.app/a');

  const broken = { record: async () => { throw new Error('down'); }, getEntry: async () => { throw new Error('down'); } };
  const run2 = { posts: [{ slug: 'post-c', outcomes: [{ platform: 'x', status: 'unrecorded', url: 'u' }] }] };
  await retryUnrecorded(run2, broken);
  assert.equal(run2.posts[0].outcomes[0].recordedNow, false);
});
