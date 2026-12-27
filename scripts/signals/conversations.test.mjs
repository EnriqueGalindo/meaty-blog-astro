// Tests for collecting platform conversations (SOCIAL-39). Platforms are faked.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bluesky, threads, x, xBudget } from './conversations.mjs';
import { memorySignalsStore } from './store.mjs';

const SINCE = new Date('2026-12-02T00:00:00Z');
const NOW = new Date('2026-12-04T12:00:00Z');
const json = (body, status = 200) => new Response(JSON.stringify(body), { status });

test('Bluesky: replies and mentions of him are own conversations; search skips his own posts', async () => {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, auth: init.headers?.authorization });
    if (url.includes('createSession')) return json({ did: 'did:me', accessJwt: 'jwt' });
    if (url.includes('listNotifications')) {
      return json({ notifications: [
        { reason: 'reply', uri: 'at://did:a/app.bsky.feed.post/r1', indexedAt: '2026-12-03T00:00:00Z', author: { handle: 'ann.bsky.social' }, record: { text: 'Tried Jima on my M2 Air!' } },
        { reason: 'like', uri: 'at://x/y/z', indexedAt: '2026-12-03T00:00:00Z', author: { handle: 'b' }, record: {} },
        { reason: 'mention', uri: 'at://x/y/old', indexedAt: '2026-11-01T00:00:00Z', author: { handle: 'c' }, record: { text: 'old' } },
      ] });
    }
    return json({ posts: [
      { uri: 'at://did:z/app.bsky.feed.post/s1', author: { did: 'did:z', handle: 'zed.dev' }, record: { text: 'llama.cpp on 16GB?', createdAt: '2026-12-03T05:00:00Z' }, likeCount: 3, replyCount: 1 },
      { uri: 'at://did:me/app.bsky.feed.post/mine', author: { did: 'did:me', handle: 'meaty.blog' }, record: { text: 'my own post' } },
    ] });
  };
  const items = await bluesky({ keywords: ['llama.cpp'], per_keyword: 5 }, { since: SINCE, fetchImpl, handle: '@meaty.blog', password: 'pw' });
  assert.deepEqual(items.map((i) => [i.source, i.type, i.own, i.url]), [
    ['Bluesky', 'conversation', true, 'https://bsky.app/profile/ann.bsky.social/post/r1'],
    ['Bluesky', 'conversation', false, 'https://bsky.app/profile/zed.dev/post/s1'],
  ]);
  assert.match(items[0].title, /^@ann\.bsky\.social: Tried Jima/);
  assert.equal(calls[1].auth, 'Bearer jwt');
  assert.match(calls[2].url, /^https:\/\/api\.bsky\.app\/xrpc\/app\.bsky\.feed\.searchPosts\?q=llama\.cpp&sort=latest&since=2026-12-02/);
  assert.equal(calls[2].auth, undefined); // public search, no credentials sent
});

test('Threads: replies on his recent posts, not his own replies; a missing permission says how to fix it', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW }); // the 14-day window counts back from today
  const fetchImpl = async (url) => {
    if (url.includes('/me?')) return json({ id: '42', username: 'meaty.blog' });
    if (url.includes('/me/threads')) return json({ data: [{ id: 'p1', timestamp: '2026-12-02T08:00:00Z' }, { id: 'old', timestamp: '2026-10-01T00:00:00Z' }] });
    assert.match(url, /\/p1\/conversation\?/);
    return json({ data: [
      { id: 'r1', text: 'Does it run on an M1?', username: 'ana', permalink: 'https://www.threads.com/@ana/post/R1', timestamp: '2026-12-03T00:00:00Z' },
      { id: 'r2', text: 'Yes, see the model card', username: 'meaty.blog', timestamp: '2026-12-03T01:00:00Z' },
    ] });
  };
  const items = await threads({}, { since: SINCE, fetchImpl, token: 'tok' });
  assert.deepEqual(items.map((i) => [i.source, i.own, i.url]), [['Threads', true, 'https://www.threads.com/@ana/post/R1']]);

  const denied = async (url) =>
    url.includes('/conversation') ? json({ error: { message: '(#10) Application does not have permission for this action' } }, 403)
      : url.includes('/me?') ? json({ id: '42', username: 'meaty.blog' }) : json({ data: [{ id: 'p1', timestamp: '2026-12-03T00:00:00Z' }] });
  await assert.rejects(threads({}, { since: SINCE, fetchImpl: denied, token: 'tok' }), /Add the threads_read_replies permission/);
});

test('X: mentions and one combined search, no billed author lookups, within the daily cap', async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(new URL(url));
    if (url.includes('/users/me')) return json({ data: { id: 'U1', username: 'meatyblog' } });
    if (url.includes('/mentions')) return json({ data: [{ id: 't1', text: '@meatyblog does Jima fit 16GB?', author_id: 'A', created_at: '2026-12-03T00:00:00Z' }] });
    return json({ data: Array.from({ length: 10 }, (_, i) => ({ id: `s${i}`, text: `MLX ${i}`, author_id: i === 0 ? 'U1' : 'B' })) });
  };
  const store = memorySignalsStore();
  const items = await x({ keywords: ['local LLM', 'MLX'], max_reads_per_day: 40, mentions_per_run: 20, search_per_run: 10 }, { since: SINCE, fetchImpl, accessToken: async () => 'tok', store, now: NOW });
  assert.equal(items.filter((i) => i.own).length, 1);
  assert.equal(items.length, 10); // his own post in the search is dropped
  assert.equal(items[0].url, 'https://x.com/i/status/t1');
  const search = calls.find((u) => u.pathname === '/2/tweets/search/recent');
  assert.equal(search.searchParams.get('query'), '("local LLM" OR MLX) -is:retweet lang:en -from:meatyblog');
  assert.ok(calls.every((u) => !u.searchParams.has('expansions')));
  assert.deepEqual(await store.read('x-usage.json'), { date: '2026-12-04', reads: 11 });
  assert.deepEqual(await store.read('x-user.json'), { id: 'U1', username: 'meatyblog' });

  // Second run the same day: the user id is cached; the cap leaves 29 reads.
  calls.length = 0;
  await x({ keywords: ['MLX'], max_reads_per_day: 40 }, { since: SINCE, fetchImpl, accessToken: async () => 'tok', store, now: NOW });
  assert.equal(calls.some((u) => u.pathname === '/2/users/me'), false);
  // A spent budget makes no call at all.
  const spent = memorySignalsStore({ 'x-usage.json': { date: '2026-12-04', reads: 38 }, 'x-user.json': { id: 'U1', username: 'm' } });
  calls.length = 0;
  assert.deepEqual(await x({ keywords: ['MLX'], max_reads_per_day: 40 }, { since: SINCE, fetchImpl, accessToken: async () => assert.fail('no token needed'), store: spent, now: NOW }), []);
  assert.equal(calls.length, 0);
});

test('the X budget starts afresh each UTC day', async () => {
  const store = memorySignalsStore({ 'x-usage.json': { date: '2026-12-03', reads: 40 } });
  assert.equal((await xBudget({ store, cap: 40, now: NOW })).left, 40);
});
