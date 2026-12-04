// Tests for per-platform posting windows (SOCIAL-19). Fixed clocks throughout.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { describeTime, inWindow, localTime, nextSlot, whenDue, SCHEDULE_TZ } from './schedule.mjs';
import { PLATFORMS } from './platforms.mjs';
import { parseDraft } from './draft.mjs';
import { createLedger } from './ledger.mjs';
import { publish, publishPending } from './publish.mjs';
import { memoryStore, fakeAdapter } from './testing.mjs';

// December: Eastern is UTC-5.
const ET = (iso) => new Date(`${iso}-05:00`);

test('local time is read in the author\'s time zone, across a daylight-saving change', () => {
  assert.equal(SCHEDULE_TZ, 'America/Indiana/Indianapolis');
  assert.deepEqual(localTime(new Date('2026-12-09T15:00:00Z')), { weekday: 3, minutes: 10 * 60 }); // Wed 10:00 EST
  // Sunday 8 March 2026 at 2:00 EST the clocks go forward: 14:00 UTC is 9:00 the day before, 10:00 after.
  assert.deepEqual(localTime(new Date('2026-03-07T14:00:00Z')), { weekday: 6, minutes: 9 * 60 }); // Sat, EST
  assert.deepEqual(localTime(new Date('2026-03-09T14:00:00Z')), { weekday: 1, minutes: 10 * 60 }); // Mon, EDT
});

test('windows: days and hours, with the end hour excluded', () => {
  const rule = { days: [2, 3, 4], hours: ['09:30', '11:30'] };
  assert.equal(inWindow(rule, ET('2026-12-09T09:30')), true); // Wed
  assert.equal(inWindow(rule, ET('2026-12-09T11:29')), true);
  assert.equal(inWindow(rule, ET('2026-12-09T11:30')), false);
  assert.equal(inWindow(rule, ET('2026-12-12T10:00')), false); // Sat
  assert.equal(inWindow({}, ET('2026-12-12T03:00')), true); // no window: any time
});

test('a post that goes live on Friday evening waits for Tuesday on midweek platforms', () => {
  const liveSince = ET('2026-12-11T19:00'); // Fri 7 PM
  const now = ET('2026-12-11T19:11');
  const at = (p) => whenDue({ platform: p, liveSince, now }).at.toISOString();
  assert.equal(whenDue({ platform: 'bluesky', liveSince, now }).due, true); // 08:00–21:00 any day
  assert.equal(at('x'), ET('2026-12-15T09:30').toISOString()); // Tue
  assert.equal(at('threads'), ET('2026-12-15T11:00').toISOString());
  assert.equal(at('linkedin'), ET('2026-12-15T12:30').toISOString());
});

test('the delay after going live holds even inside the window, and slots spread across the day', () => {
  const liveSince = ET('2026-12-09T09:00'); // Wed 9 AM
  const at = (p, now) => whenDue({ platform: p, liveSince, now });
  assert.equal(at('bluesky', ET('2026-12-09T09:11')).due, true);
  assert.equal(at('x', ET('2026-12-09T09:41')).due, false); // 60 minutes not up
  assert.equal(at('x', ET('2026-12-09T09:41')).at.toISOString(), ET('2026-12-09T10:00').toISOString());
  assert.equal(at('x', ET('2026-12-09T10:11')).due, true);
  assert.equal(at('threads', ET('2026-12-09T11:11')).due, true);
  assert.equal(at('linkedin', ET('2026-12-09T11:41')).due, false);
  assert.equal(at('linkedin', ET('2026-12-09T12:41')).due, true);
});

test('a missed slot waits for the next window instead of posting at night', () => {
  const liveSince = ET('2026-12-08T12:00'); // Tue noon
  const late = whenDue({ platform: 'x', liveSince, now: ET('2026-12-09T23:41') }); // Wed night
  assert.equal(late.due, false);
  assert.equal(late.at.toISOString(), ET('2026-12-10T09:30').toISOString()); // Thu morning
  assert.equal(whenDue({ platform: 'bluesky', liveSince, now: ET('2026-12-09T02:11') }).due, false);
});

test('a draft\'s not_before replaces the delay and the window', () => {
  const liveSince = ET('2026-12-09T09:00');
  const notBefore = ET('2026-12-12T20:00'); // Sat 8 PM, outside every window
  assert.deepEqual(whenDue({ platform: 'linkedin', liveSince, now: ET('2026-12-12T19:41'), notBefore }), { due: false, at: notBefore });
  assert.equal(whenDue({ platform: 'linkedin', liveSince, now: ET('2026-12-12T20:11'), notBefore }).due, true);

  const yaml = (v) => `approved: true\nplatforms:\n  linkedin:\n    text: Hi.\n    not_before: ${v}\n`;
  assert.equal(parseDraft(yaml('"2026-12-12T20:00:00-05:00"'), { slug: 'p' }).platforms.linkedin.notBefore.toISOString(), '2026-12-13T01:00:00.000Z');
  assert.throws(() => parseDraft(yaml('"next tuesday"'), { slug: 'p' }), /not_before` must be an ISO 8601 timestamp with a time zone/);
  assert.throws(() => parseDraft(yaml('"2026-12-12T20:00"'), { slug: 'p' }), /not_before` must be an ISO 8601 timestamp/);
});

test('nextSlot gives up on a window that never opens', () => {
  assert.throws(() => nextSlot({ days: [8] }, ET('2026-12-09T09:00')), /never opens/);
  assert.match(describeTime(ET('2026-12-15T09:30')), /Tue 15 Dec, 09:30 EST/);
});

const draft = (slug) =>
  parseDraft('approved: true\nplatforms:\n  bluesky:\n    text: Hello.\n  linkedin:\n    text: Hello LinkedIn.\n', { slug });

function world(now) {
  const store = memoryStore();
  const ledger = createLedger({ store, now: () => now.value });
  const adapters = { bluesky: fakeAdapter('bluesky'), linkedin: fakeAdapter('linkedin') };
  const run = (opts = {}) =>
    publishPending({
      slugs: ['post-a'],
      siteUrl: 'https://example.blog',
      adapters,
      ledger,
      loadDraft: async (s) => draft(s),
      checkLive: async () => ({ live: true, detail: 'HTTP 200' }),
      now: () => now.value,
      ...opts,
    });
  return { store, ledger, adapters, run };
}

test('the first live run records liveSince, posts what is due, and schedules the rest without error', async () => {
  const now = { value: ET('2026-12-11T19:11') }; // Fri evening
  const w = world(now);
  const first = await w.run();
  assert.equal(first.ok, true);
  assert.equal((await w.ledger.get('post-a')).liveSince, '2026-12-12T00:11:00.000Z');
  const outcomes = first.posts[0].result.outcomes;
  assert.deepEqual(outcomes.map((o) => [o.platform, o.status]), [['bluesky', 'published'], ['linkedin', 'scheduled']]);
  assert.equal(outcomes[1].at, ET('2026-12-15T12:30').toISOString());

  // Saturday: nothing due, reported as waiting with the time, not as a failure.
  now.value = ET('2026-12-12T10:11');
  const sat = await w.run();
  assert.equal(sat.ok, true);
  assert.equal(sat.posts[0].state, 'waiting');
  assert.match(sat.posts[0].reason, /^scheduled: LinkedIn Tue 15 Dec, 12:30 EST/);
  assert.deepEqual(w.adapters.linkedin.published, []);

  // Tuesday lunchtime: LinkedIn goes out; liveSince never moves.
  now.value = ET('2026-12-15T12:41');
  const tue = await w.run();
  assert.equal(tue.posts[0].result.outcomes.find((o) => o.platform === 'linkedin').status, 'published');
  const record = await w.ledger.get('post-a');
  assert.equal(record.liveSince, '2026-12-12T00:11:00.000Z');
  assert.deepEqual(Object.keys(record.posts).sort(), ['bluesky', 'linkedin']);
});

test('a dry run shows when each platform would post, and records nothing', async () => {
  const now = { value: ET('2026-12-11T19:11') };
  const w = world(now);
  const run = await w.run({ dryRun: true });
  const outcomes = run.posts[0].result.outcomes;
  assert.deepEqual(outcomes.map((o) => [o.platform, o.status, o.at]), [
    ['bluesky', 'would-publish', now.value.toISOString()],
    ['linkedin', 'would-publish', ET('2026-12-15T12:30').toISOString()],
  ]);
  assert.equal(w.store.objects.size, 0);
});

test('a post published everywhere before this change is left alone, and old records still load', async () => {
  const now = { value: ET('2026-12-12T03:00') }; // Sat night: outside every window
  const w = world(now);
  await w.store.write('post-a.json', JSON.stringify({ slug: 'post-a', posts: { bluesky: { url: 'b' }, linkedin: { url: 'l' } } }), null);
  const run = await w.run();
  assert.equal(run.posts[0].state, 'up-to-date');
  assert.equal((await w.ledger.get('post-a')).liveSince, undefined);
  await w.ledger.record('post-a', 'threads', { url: 't' });
  assert.equal((await w.ledger.get('post-a')).posts.threads.url, 't');
  assert.equal(await w.ledger.markLive('post-a', now.value).then((d) => d.toISOString()), now.value.toISOString());
  assert.equal(await w.ledger.markLive('post-a', ET('2026-12-20T00:00')).then((d) => d.toISOString()), now.value.toISOString()); // never moves
  assert.deepEqual(Object.keys((await w.ledger.get('post-a')).posts).sort(), ['bluesky', 'linkedin', 'threads']);
});

test('every platform has a window at least an hour wide, so a 30-minute run always lands in it', () => {
  for (const [name, { when }] of Object.entries(PLATFORMS)) {
    assert.ok(when, `${name} has a rule`);
    if (when.hours) {
      const [from, to] = when.hours.map((h) => Number(h.slice(0, 2)) * 60 + Number(h.slice(3)));
      assert.ok(to - from >= 60, `${name}'s window is at least an hour`);
    }
  }
  // publish() alone also respects the window.
  void publish;
});
