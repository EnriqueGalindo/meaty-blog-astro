// Tests for sharing videos. Run with `pnpm test`. Everything is faked: Buffer,
// the bucket, the ledger's store and the platforms. Nothing reaches the network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLedger } from './ledger.mjs';
import { createBlueskyAdapter } from './adapters/bluesky.mjs';
import { createCredentials } from './credentials.mjs';
import { issueContent } from './token-expiry.mjs';
import { observe } from './publish-alerts.mjs';
import { renderSummary } from './run-summary.mjs';
import { toJson } from './publish.mjs';
import { fakeAdapter, memoryStore } from './testing.mjs';
import { SITES, bufferLookUp, parseVideo, publishVideos } from './videos.mjs';

const ID = 'video-shadow-box-d6fc28386701';
const TIKTOK = 'https://www.tiktok.com/@meatyvids/video/7000000000000000001';
const REEL = 'https://www.instagram.com/reel/AbC-123_x/';
const file = (over = {}) => ({
  version: 1,
  id: ID,
  title: 'I built a shadow box',
  videos: { instagram: { buffer: 'ig1', due: '2026-12-31T15:26:47.195Z' }, tiktok: { buffer: 'tt1', due: '2027-01-03T14:35:47.195Z' } },
  platforms: {
    threads: { text: 'I built a box.', tag: '3D Printing', link: 'instagram' },
    bluesky: { text: 'I built a box. #3DPrinting', link: 'tiktok' },
    x: { text: 'I built a box.', link: 'tiktok' },
  },
  ...over,
});
const ig = { status: 'sent', sentAt: '2026-12-31T15:26:50.000Z', externalLink: REEL };
const tt = { status: 'sent', sentAt: '2027-01-03T14:35:50.000Z', externalLink: TIKTOK };

/** A world for one test. `at` runs the job at a moment and returns that run's posts. */
function world({ files = { [ID]: file() }, buffer = { ig1: ig, tt1: tt }, adapters, ...opts } = {}) {
  const w = {
    asked: [],
    buffer,
    files,
    store: memoryStore(),
    adapters: adapters ?? { bluesky: fakeAdapter('bluesky'), threads: fakeAdapter('threads'), x: fakeAdapter('x') },
  };
  w.ledger = createLedger({ store: w.store });
  w.at = (time, more = {}) =>
    publishVideos({
      store: {
        list: async () => Object.keys(w.files),
        read: async (id) => (typeof w.files[id] === 'string' ? w.files[id] : JSON.stringify(w.files[id])),
        image: async () => ({ bytes: Buffer.from('jpg'), type: 'image/jpeg' }),
      },
      lookUp: async (id) => {
        w.asked.push(id);
        const a = w.buffer[id];
        if (a instanceof Error) throw a;
        return a;
      },
      adapters: w.adapters,
      ledger: w.ledger,
      now: () => new Date(time),
      ...opts,
      ...more,
    });
  w.sent = () => Object.fromEntries(Object.entries(w.adapters).map(([k, a]) => [k, a.published.length]));
  return w;
}
const statuses = (posts, i = 0) => Object.fromEntries((posts[i].result?.outcomes ?? []).map((o) => [o.platform, o.status]));

test('each platform shares its own link, once, in its own window after its video is up', async () => {
  const w = world();
  assert.equal((await w.at('2026-12-31T15:41:00Z'))[0].state, 'waiting'); // Threads waits an hour
  assert.deepEqual(w.asked, [], 'Buffer is not asked before a slot opens');

  const threads = await w.at('2026-12-31T16:41:00Z'); // Thursday 11:41
  assert.deepEqual(statuses(threads), { threads: 'published', bluesky: 'scheduled', x: 'scheduled' });
  assert.deepEqual(w.asked, ['ig1']);
  const [t] = w.adapters.threads.published;
  assert.equal(t.url, REEL);
  assert.equal(t.tag, '3D Printing');
  assert.equal(t.card.title, 'I built a shadow box');

  assert.equal((await w.at('2027-01-03T14:11:00Z'))[0].state, 'waiting'); // before TikTok
  assert.deepEqual(statuses(await w.at('2027-01-03T14:41:00Z')), { bluesky: 'published', x: 'scheduled' }); // Sunday 9:41
  assert.equal(w.adapters.bluesky.published[0].url, TIKTOK);
  assert.match((await w.at('2027-01-04T15:11:00Z'))[0].reason, /X: Tue 5 Jan, 09:30/);
  assert.deepEqual(statuses(await w.at('2027-01-05T14:41:00Z')), { x: 'published' }); // Tuesday 9:41
  assert.equal((await w.at('2027-01-05T15:11:00Z'))[0].state, 'up-to-date');
  assert.deepEqual(w.sent(), { bluesky: 1, threads: 1, x: 1 });
  assert.equal(w.asked.length, 3, 'one question per post that was due');
});

test('nothing is shared until the video is really up', async () => {
  for (const [answer, want] of [
    [{ status: 'sending', dueAt: '2026-12-31T15:26:47Z' }, /not up yet/],
    [{ status: 'sent', sentAt: '2026-12-31T15:30:00Z', externalLink: null }, /no link/],
    [{ status: 'sent', sentAt: '2026-12-31T15:30:00Z', externalLink: 'https://www.instagram.com/meaty.vids/' }, /no link/],
    [{ status: 'gone' }, /deleted/],
    [{ status: 'scheduled', dueAt: '2027-01-05T17:00:00.000Z' }, /Wed 6 Jan, 11:00/], // moved in Buffer
  ]) {
    const w = world({ buffer: { ig1: answer, tt1: tt } });
    const [p] = await w.at('2026-12-31T16:41:00Z');
    assert.equal(p.state, 'waiting');
    assert.match(p.reason, want);
    assert.deepEqual(w.sent(), { bluesky: 0, threads: 0, x: 0 });
  }
});

test('the windows count from when the video went up, not from when it was due', async () => {
  const w = world({ buffer: { ig1: { ...ig, sentAt: '2026-12-31T16:30:00Z' }, tt1: tt } });
  assert.match((await w.at('2026-12-31T16:41:00Z'))[0].reason, /Threads: Thu 31 Dec, 12:30/);
  assert.equal(statuses(await w.at('2026-12-31T17:41:00Z')).threads, 'published');
});

test('a refused video, a missing link and an unreachable Buffer fail loudly and are retried', async () => {
  const late = '2027-01-05T16:41:00Z';
  for (const [answer, want] of [
    [{ status: 'error', error: { message: 'Too long.' } }, /Instagram did not take the video: Too long\./],
    [{ ...ig, externalLink: 'https://www.instagram.com/meaty.vids/' }, /not to a video/],
    [{ ...ig, externalLink: null }, /no link to it/],
    [{ status: 'sending', dueAt: '2026-12-31T15:26:47Z' }, /still says "sending"/],
    [new Error('Buffer refused the key'), /refused the key/],
  ]) {
    const w = world({ buffer: { ig1: answer, tt1: tt } });
    const [p] = await w.at(late);
    const o = p.result.outcomes.find((x) => x.platform === 'threads');
    assert.equal(o.status, 'failed');
    assert.match(o.error, want);
    assert.equal(p.result.ok, false);
    assert.equal(w.sent().threads, 0);
    assert.equal(statuses([p]).bluesky, 'published', 'the other video is not held back');
    w.buffer.ig1 = ig;
    assert.equal(statuses(await w.at(late)).threads, 'published');
  }
});

test('a platform failing, or the ledger refusing the write, is reported as for blog posts', async () => {
  const w = world({ adapters: { threads: fakeAdapter('threads', { fail: 'Threads is down' }) } });
  assert.match((await w.at('2026-12-31T16:41:00Z'))[0].result.outcomes[0].error, /Threads is down/);
  const v = world({ adapters: { threads: fakeAdapter('threads') } });
  v.ledger.record = async () => { throw new Error('no write'); };
  const [p] = await v.at('2026-12-31T16:41:00Z');
  assert.equal(p.result.outcomes[0].status, 'unrecorded');
  const { results } = observe(toJson({ posts: [p] }));
  assert.equal(results.get(`post:${ID}:threads`).urgent, true);
  assert.equal(results.get(`post:${ID}:threads`).postUrl, REEL);
});

test('two posts never land on a platform in one run', async () => {
  const two = 'video-second-aaaaaaaaaaaa';
  const w = world({ files: { [ID]: file(), [two]: file({ id: two }) } });
  const now = '2027-01-05T16:41:00Z';
  const first = await w.at(now, { taken: ['threads'] });
  assert.match(first[0].result.outcomes.find((o) => o.platform === 'threads').reason, /next run/);
  assert.deepEqual(w.sent(), { bluesky: 1, threads: 0, x: 0 }); // X's window has closed
  await w.at(now);
  await w.at(now);
  assert.deepEqual(w.sent(), { bluesky: 2, threads: 2, x: 0 });
  const all = w.adapters.threads.published.map((p) => p.slug);
  assert.deepEqual(all, [ID, two]);
});

test('an old video is dropped instead of shared weeks late', async () => {
  const w = world();
  assert.equal((await w.at('2027-02-02T15:41:00Z'))[0].state, 'up-to-date');
  assert.deepEqual(w.asked, []);
});

test('a dry run shows the link and text, and changes nothing', async () => {
  const w = world({ adapters: { threads: fakeAdapter('threads', { preview: { account: '@me' } }) } });
  const [p] = await w.at('2026-12-31T16:41:00Z', { dryRun: true });
  assert.equal(p.state, 'would-publish');
  assert.equal(p.result.outcomes[0].link, REEL);
  assert.deepEqual(p.result.outcomes[0].preview, { account: '@me' });
  assert.equal(w.adapters.threads.published.length, 0);
  assert.equal(w.store.objects.size, 0);
});

test('a time chosen for one platform still waits for the video', async () => {
  const f = file();
  f.platforms.x.not_before = '2027-01-01T12:00:00Z';
  const w = world({ files: { [ID]: f }, buffer: { ig1: ig, tt1: { status: 'scheduled', dueAt: '2027-01-03T14:35:47Z' } } });
  assert.match((await w.at('2027-01-02T14:41:00Z'))[0].reason, /X: Sun 3 Jan/);
  assert.equal(w.sent().x, 0);
  w.buffer.tt1 = tt;
  assert.equal(statuses(await w.at('2027-01-03T14:41:00Z')).x, 'published');
});

test('a bad file is named, and does not stop the others', async () => {
  const w = world({ files: { broken: '{', [ID]: file() } });
  const posts = await w.at('2026-12-31T16:41:00Z');
  assert.equal(posts[0].state, 'invalid');
  assert.equal(statuses(posts, 1).threads, 'published');
  const problems = (over) => { try { parseVideo(JSON.stringify(file(over)), { id: ID }); return ''; } catch (e) { return e.message; } };
  assert.match(problems({ version: 2 }), /version 1/);
  assert.match(problems({ id: 'other' }), /match the file name/);
  assert.match(problems({ videos: { myspace: { buffer: 'x', due: '2027-01-01' } } }), /unknown site/);
  assert.match(problems({ videos: { tiktok: { buffer: 'x', due: 'soon' } } }), /needs `buffer`/);
  assert.match(problems({ platforms: { x: { text: 'hi', link: 'youtube' } } }), /must name a site/);
  assert.match(problems({ platforms: { x: { text: 'a'.repeat(256), link: 'tiktok' } } }), /1 over X's limit/);
  assert.match(problems({ platforms: { x: 'hi' } }), /x/);
  assert.equal(problems({ platforms: {} }), '');
});

test('only links to a video count', () => {
  for (const u of [TIKTOK, 'https://www.tiktok.com/@a.b/photo/12?lang=en', 'https://vm.tiktok.com/ZM123/', 'https://m.tiktok.com/v/12.html']) assert.ok(SITES.tiktok.video.test(u), u);
  for (const u of [REEL, 'https://instagram.com/p/Ab1/', 'https://www.instagram.com/meaty.vids/reel/Ab1/']) assert.ok(SITES.instagram.video.test(u), u);
  for (const u of ['https://www.youtube.com/shorts/abc', 'https://youtu.be/abc', 'https://www.youtube.com/watch?v=abc']) assert.ok(SITES.youtube.video.test(u), u);
  for (const [s, u] of [['tiktok', 'https://www.tiktok.com/@meatyvids'], ['tiktok', 'http://www.tiktok.com/@a/video/1'], ['tiktok', 'https://evil.example/https://www.tiktok.com/@a/video/1'], ['instagram', 'https://www.instagram.com/meaty.vids/'], ['youtube', 'https://www.youtube.com/@meaty']]) assert.ok(!SITES[s].video.test(u), u);
});

test('Buffer is asked with the key in a header, and no error repeats the key', async () => {
  const KEY = 'secret-key-value';
  const calls = [];
  const ask = (status, body) =>
    bufferLookUp({
      credentials: createCredentials({ env: { BUFFER_API_KEY: KEY } }),
      fetchImpl: async (url, init) => { calls.push({ url, init }); return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }); },
    })('tt1');
  assert.deepEqual(await ask(200, { data: { post: tt } }), tt);
  assert.equal(calls[0].url, 'https://api.buffer.com');
  assert.equal(calls[0].init.headers.authorization, `Bearer ${KEY}`);
  assert.ok(!calls[0].init.body.includes(KEY));
  assert.deepEqual(await ask(200, { errors: [{ message: 'x', extensions: { code: 'NOT_FOUND' } }] }), { status: 'gone' });
  for (const [status, body, want] of [[401, {}, /refused the key/], [429, {}, /limiting/], [500, 'oops', /HTTP 500/], [200, { errors: [{ message: 'bad' }] }, /bad/]]) {
    await assert.rejects(ask(status, body), (e) => want.test(e.message) && !e.message.includes(KEY));
  }
  const none = bufferLookUp({ credentials: createCredentials({ env: {}, readSecret: async () => null }) });
  await assert.rejects(none('tt1'), /Turn on link posts in Recipe Cut/);
});

test("Bluesky's card uses the video's title and picture, and never reads the video's page", async () => {
  const seen = [];
  const jpg = await (await import('sharp')).default({ create: { width: 40, height: 20, channels: 3, background: '#123456' } }).jpeg().toBuffer();
  const adapter = createBlueskyAdapter({
    env: { BLUESKY_HANDLE: 'me.example' },
    credentials: createCredentials({ env: { BLUESKY_APP_PASSWORD: 'pw' } }),
    fetchImpl: async (url, init) => {
      seen.push(String(url));
      const body = /createSession/.test(url) ? { accessJwt: 't', did: 'did:x', handle: 'me.example' } : /uploadBlob/.test(url) ? { blob: { ref: 'b' } } : { uri: 'at://did:x/app.bsky.feed.post/1' };
      if (/createRecord/.test(url)) seen.record = JSON.parse(init.body).record;
      return new Response(JSON.stringify(body));
    },
  });
  await adapter.publish({ slug: ID, text: 'Hi', url: TIKTOK, card: { title: 'I built a box', description: 'Watch the video on TikTok.', image: async () => ({ bytes: jpg, type: 'image/jpeg' }) } });
  assert.ok(!seen.some((u) => u.includes('tiktok')));
  assert.deepEqual(seen.record.embed.external, { uri: TIKTOK, title: 'I built a box', description: 'Watch the video on TikTok.', thumb: { ref: 'b' } });
});

test('the run summary links each platform to its own video, and the key’s renewal steps name the app', async () => {
  const w = world();
  const [p] = await w.at('2027-01-05T16:41:00Z', { taken: ['bluesky'] });
  const md = renderSummary(toJson({ posts: [p] }));
  assert.ok(md.includes(`[\`${ID}\`](${REEL}) | Threads |`), md);
  assert.match(md, /on Bluesky: something else just went out/);
  assert.ok(!md.includes('undefined'));
  const { title, body } = issueContent({ secretId: 'social-buffer-api-key', platform: 'Buffer', expiresAt: new Date('2027-01-28'), expired: false, daysLeft: 9 });
  assert.match(title, /Buffer/);
  assert.match(body, /Recipe Cut/);
});
