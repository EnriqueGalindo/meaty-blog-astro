// Tests for the publish flow (SOCIAL-11). Run with `pnpm test`.
// Everything is faked: a fake adapter, an in-memory ledger, a stubbed liveness
// check. Nothing here reaches a platform, the bucket or the network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { publish, publishPending, oldestFirst, toJson, isLive, postUrl } from './publish.mjs';
import { parseDraft, DraftError } from './draft.mjs';
import { createLedger, LedgerError } from './ledger.mjs';
import { ADAPTERS } from './adapters/index.mjs';
import { PLATFORMS } from './platforms.mjs';
import { memoryStore, fakeAdapter } from './testing.mjs';

// The flow tests post as soon as a post is live; posting windows have their own tests.
const IMMEDIATE = Object.fromEntries(Object.entries(PLATFORMS).map(([k, v]) => [k, { ...v, when: {} }]));

const SLUG = 'my-post';
const SITE = 'https://example.blog';
const URL_ = 'https://example.blog/posts/my-post/';

const draftYaml = ({ approved = true } = {}) => `
approved: ${approved}
platforms:
  bluesky:
    text: Hello Bluesky.
  x:
    text: Hello X.
  linkedin:
    text: Hello LinkedIn.
`;

/** A world for one test: fakes plus a `run` that publishes with them. */
function world({ approved = true, live = true, adapters, store = memoryStore() } = {}) {
  const w = {
    store,
    ledger: createLedger({ store }),
    adapters: adapters ?? { bluesky: fakeAdapter('bluesky'), x: fakeAdapter('x') },
    liveChecks: [],
  };
  w.run = (opts = {}) =>
    publish({
      slug: SLUG,
      siteUrl: SITE,
      rules: IMMEDIATE,
      adapters: w.adapters,
      ledger: w.ledger,
      loadDraft: async (slug) => parseDraft(draftYaml({ approved }), { slug }),
      checkLive: async (url) => {
        w.liveChecks.push(url);
        return live ? { live: true, detail: 'HTTP 200' } : { live: false, detail: 'HTTP 404' };
      },
      ...opts,
    });
  return w;
}

const statuses = (result) => Object.fromEntries(result.outcomes.map((o) => [o.platform, o.status]));
const sentBy = (w) => Object.values(w.adapters).flatMap((a) => a.published);

test('the post URL has a trailing slash', () => {
  assert.equal(postUrl('https://meaty.blog', 'my-post'), 'https://meaty.blog/posts/my-post/');
  assert.equal(postUrl('https://meaty.blog/', 'my-post'), 'https://meaty.blog/posts/my-post/');
});

test('an unapproved draft publishes nothing and is not ok', async () => {
  const w = world({ approved: false });
  const result = await w.run();
  assert.equal(result.ok, false);
  assert.match(result.blockers[0], /not approved/);
  assert.deepEqual(result.outcomes, []);
  assert.deepEqual(sentBy(w), []);
  assert.equal(w.store.objects.size, 0);
  assert.deepEqual(w.liveChecks, []); // refused before any network call
});

test('a post that is not live publishes nothing and says so', async () => {
  const w = world({ live: false });
  const result = await w.run();
  assert.equal(result.ok, false);
  assert.match(result.blockers[0], /not live at https:\/\/example\.blog\/posts\/my-post\/ \(HTTP 404\)/);
  assert.deepEqual(sentBy(w), []);
  assert.equal(w.store.objects.size, 0);
});

test('an approved, live draft is published once per adapter and recorded', async () => {
  const w = world();
  const result = await w.run();
  assert.equal(result.ok, true);
  assert.deepEqual(statuses(result), { bluesky: 'published', x: 'published', linkedin: 'no-adapter' });

  // Each adapter got the slug, the exact draft text and the post's link.
  assert.deepEqual(w.adapters.bluesky.published, [{ slug: SLUG, text: 'Hello Bluesky.', url: URL_ }]);
  assert.deepEqual(w.adapters.x.published, [{ slug: SLUG, text: 'Hello X.', url: URL_ }]);

  const record = await w.ledger.get(SLUG);
  assert.deepEqual(Object.keys(record.posts), ['bluesky', 'x']);
  assert.equal(record.posts.bluesky.url, 'https://bluesky.example/my-post/1');
  assert.equal(record.posts.bluesky.id, 'bluesky-1');
});

test('a second run skips what is already published and reports its URL', async () => {
  const w = world();
  await w.run();
  const again = await w.run();
  assert.equal(again.ok, true);
  assert.deepEqual(statuses(again), { bluesky: 'already-published', x: 'already-published', linkedin: 'no-adapter' });
  assert.equal(again.outcomes[0].url, 'https://bluesky.example/my-post/1');
  assert.equal(sentBy(w).length, 2); // still one each — nothing sent twice
});

test('one platform failing does not stop the others, and a rerun finishes the job', async () => {
  let blueskyDown = true;
  const w = world({
    adapters: {
      bluesky: fakeAdapter('bluesky', { fail: () => (blueskyDown ? 'Bluesky is down' : undefined) }),
      x: fakeAdapter('x'),
    },
  });
  const first = await w.run();
  assert.equal(first.ok, false);
  assert.deepEqual(statuses(first), { bluesky: 'failed', x: 'published', linkedin: 'no-adapter' });
  assert.equal(first.outcomes[0].error, 'Bluesky is down');
  assert.deepEqual(Object.keys((await w.ledger.get(SLUG)).posts), ['x']);

  blueskyDown = false;
  const second = await w.run();
  assert.equal(second.ok, true);
  assert.deepEqual(statuses(second), { bluesky: 'published', x: 'already-published', linkedin: 'no-adapter' });
  assert.equal(w.adapters.x.published.length, 1);
});

test('a dry run shows the exact text and link, and publishes and records nothing', async () => {
  const w = world({
    adapters: { bluesky: fakeAdapter('bluesky', { preview: { 'card title': 'My Post' } }), x: fakeAdapter('x') },
  });
  const result = await w.run({ dryRun: true });
  assert.equal(result.ok, true);
  assert.equal(result.url, URL_);
  assert.deepEqual(statuses(result), { bluesky: 'would-publish', x: 'would-publish', linkedin: 'no-adapter' });
  assert.equal(result.outcomes[0].text, 'Hello Bluesky.');
  assert.deepEqual(result.outcomes[0].preview, { 'card title': 'My Post' });
  assert.deepEqual(w.adapters.bluesky.previewed, [{ slug: SLUG, text: 'Hello Bluesky.', url: URL_ }]);
  assert.equal(result.outcomes[1].preview, undefined); // preview is optional

  assert.deepEqual(sentBy(w), []);
  assert.equal(w.store.objects.size, 0);
});

test('a dry run reflects the ledger: already-published platforms are not previewed', async () => {
  const w = world();
  await w.ledger.record(SLUG, 'x', { url: 'https://x.example/earlier' });
  const result = await w.run({ dryRun: true });
  assert.deepEqual(statuses(result), { bluesky: 'would-publish', x: 'already-published', linkedin: 'no-adapter' });
});

test('a dry run on an unapproved, not-live draft still previews, but is not ok', async () => {
  const w = world({ approved: false, live: false });
  const result = await w.run({ dryRun: true });
  assert.equal(result.ok, false);
  assert.equal(result.blockers.length, 2);
  assert.match(result.blockers[0], /not approved/);
  assert.match(result.blockers[1], /not live/);
  assert.equal(statuses(result).bluesky, 'would-publish');
  assert.deepEqual(sentBy(w), []);
  assert.equal(w.store.objects.size, 0);
});

test('platforms without an adapter are skipped, not errors', async () => {
  const w = world({ adapters: {} });
  const result = await w.run();
  assert.equal(result.ok, true);
  assert.deepEqual(statuses(result), { bluesky: 'no-adapter', x: 'no-adapter', linkedin: 'no-adapter' });
});

test('an unreadable ledger stops everything before anything is published', async () => {
  const store = memoryStore();
  store.read = async () => {
    throw new Error('network down');
  };
  const w = world({ store });
  await assert.rejects(w.run(), LedgerError);
  assert.deepEqual(sentBy(w), []);
});

test('a missing or invalid draft is reported as a DraftError', async () => {
  const w = world();
  await assert.rejects(
    w.run({
      loadDraft: async (slug) => {
        throw new DraftError(`social/${slug}.yaml`, ['no draft file found for this slug']);
      },
    }),
    DraftError
  );
  assert.deepEqual(w.liveChecks, []);
});

test('a post that went out but could not be recorded is flagged, with its URL', async () => {
  const w = world({ adapters: { bluesky: fakeAdapter('bluesky') } });
  // The first write (recording when the post went live) works; the record after posting fails.
  const write = w.store.write.bind(w.store);
  let writes = 0;
  w.store.write = async (...a) => {
    writes += 1;
    if (writes === 1) return write(...a);
    throw new Error('permission denied');
  };
  const result = await w.run();
  assert.equal(result.ok, false);
  const [bluesky] = result.outcomes;
  assert.equal(bluesky.status, 'unrecorded');
  assert.equal(bluesky.url, 'https://bluesky.example/my-post/1');
  assert.match(bluesky.error, /permission denied/);
});

test('an adapter that returns no url or id is flagged as unrecorded', async () => {
  const w = world({ adapters: { bluesky: fakeAdapter('bluesky', { result: {} }) } });
  const result = await w.run();
  assert.equal(result.ok, false);
  assert.equal(result.outcomes[0].status, 'unrecorded');
});

test('isLive: only a plain 200 counts', async () => {
  const respond = (status) => ({ fetchImpl: async () => ({ status }) });
  assert.deepEqual(await isLive(URL_, respond(200)), { live: true, detail: 'HTTP 200' });
  assert.deepEqual(await isLive(URL_, respond(404)), { live: false, detail: 'HTTP 404' });
  assert.deepEqual(await isLive(URL_, respond(301)), { live: false, detail: 'HTTP 301' });
  const down = await isLive(URL_, {
    fetchImpl: async () => {
      throw new Error('getaddrinfo ENOTFOUND');
    },
  });
  assert.deepEqual(down, { live: false, detail: 'getaddrinfo ENOTFOUND' });
});

test('isLive asks for the URL without following redirects', async () => {
  let seen;
  await isLive(URL_, {
    fetchImpl: async (url, init) => {
      seen = { url, redirect: init.redirect };
      return { status: 200 };
    },
  });
  assert.deepEqual(seen, { url: URL_, redirect: 'manual' });
});

test('every registered adapter is keyed by a known platform and names itself', () => {
  for (const [key, adapter] of Object.entries(ADAPTERS)) {
    assert.ok(Object.hasOwn(PLATFORMS, key), `unknown platform key "${key}"`);
    assert.equal(adapter.platform, key);
    assert.equal(typeof adapter.publish, 'function');
  }
});

// The command itself, for the paths that need no network or credentials.
const CLI = fileURLToPath(new URL('./publish-cli.mjs', import.meta.url));
const cli = (...args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });

test('the command exits 1 with a clear message when the slug has no draft', () => {
  const r = cli('no-such-post');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /social\/no-such-post\.yaml/);
  assert.match(r.stderr, /no draft file found/);
  assert.match(r.stderr, /nothing was published/);
});

test('the command exits 2 with usage when given no slug, two slugs or an unknown flag', () => {
  for (const args of [[], ['one', 'two'], ['my-post', '--force']]) {
    const r = cli(...args);
    assert.equal(r.status, 2, `args: ${args.join(' ')}`);
    assert.match(r.stderr, /usage: pnpm social:publish <slug>/);
  }
});

// --- publishPending (SOCIAL-16) ---------------------------------------------

/**
 * Several posts at once. `drafts` maps slug -> YAML (or an Error to throw);
 * `live` maps slug -> true/false. Liveness checks are recorded per URL.
 */
function pendingWorld({ drafts, live = {}, adapters, store = memoryStore() }) {
  const w = {
    store,
    ledger: createLedger({ store }),
    adapters: adapters ?? { bluesky: fakeAdapter('bluesky'), x: fakeAdapter('x') },
    liveChecks: [],
  };
  w.run = (opts = {}) =>
    publishPending({
      slugs: Object.keys(drafts),
      siteUrl: SITE,
      rules: IMMEDIATE,
      adapters: w.adapters,
      ledger: w.ledger,
      loadDraft: async (slug) => {
        const d = drafts[slug];
        if (d instanceof Error) throw d;
        return parseDraft(d, { slug });
      },
      checkLive: async (url) => {
        w.liveChecks.push(url);
        const slug = url.split('/').at(-2);
        return live[slug] ? { live: true, detail: 'HTTP 200' } : { live: false, detail: 'HTTP 404' };
      },
      ...opts,
    });
  return w;
}
const states = (run) => Object.fromEntries(run.posts.map((p) => [p.slug, p.state]));

test('--pending publishes due posts and reports the rest as waiting, not as errors', async () => {
  const w = pendingWorld({
    drafts: { 'post-a': draftYaml(), 'post-b': draftYaml({ approved: false }), 'post-c': draftYaml() },
    live: { 'post-a': true, 'post-b': true, 'post-c': false },
  });
  const run = await w.run();
  assert.equal(run.ok, true);
  assert.deepEqual(states(run), { 'post-a': 'published', 'post-b': 'waiting', 'post-c': 'waiting' });
  assert.match(run.posts[1].reason, /not approved/);
  assert.match(run.posts[2].reason, /not live at https:\/\/example\.blog\/posts\/post-c\/ \(HTTP 404\)/);
  assert.deepEqual(sentBy(w).map((p) => p.slug), ['post-a', 'post-a']); // bluesky and x
  // Each post's liveness is checked once, even though publish() runs for post-a.
  assert.deepEqual(w.liveChecks, ['https://example.blog/posts/post-a/', 'https://example.blog/posts/post-c/']);
});

test('--pending leaves finished posts alone: no liveness check, no adapter call', async () => {
  const w = pendingWorld({ drafts: { 'post-a': draftYaml() }, live: { 'post-a': true } });
  await w.run();
  w.liveChecks.length = 0;
  const again = await w.run();
  assert.deepEqual(states(again), { 'post-a': 'up-to-date' });
  assert.deepEqual(w.liveChecks, []);
  assert.equal(sentBy(w).length, 2); // still only the first run's posts
});

test('--pending counts only platforms that have an adapter as missing', async () => {
  // linkedin has text but no adapter: once bluesky and x are done, it is up to date.
  const w = pendingWorld({ drafts: { 'post-a': draftYaml() }, live: { 'post-a': true } });
  await w.run();
  assert.deepEqual(states(await w.run()), { 'post-a': 'up-to-date' });
});

test('--pending retries only the platform that failed last time', async () => {
  let xDown = true;
  const w = pendingWorld({
    drafts: { 'post-a': draftYaml() },
    live: { 'post-a': true },
    adapters: { bluesky: fakeAdapter('bluesky'), x: fakeAdapter('x', { fail: () => (xDown ? 'x is down' : undefined) }) },
  });
  const first = await w.run();
  assert.equal(first.ok, false);
  assert.deepEqual(statuses(first.posts[0].result), { bluesky: 'published', x: 'failed', linkedin: 'no-adapter' });

  xDown = false;
  const second = await w.run();
  assert.equal(second.ok, true);
  assert.deepEqual(statuses(second.posts[0].result), { bluesky: 'already-published', x: 'published', linkedin: 'no-adapter' });
  assert.equal(w.adapters.bluesky.published.length, 1);
});

test('--pending keeps going past an invalid draft, a broken ledger and a failed platform', async () => {
  const store = memoryStore();
  const realRead = store.read;
  store.read = async (name) => {
    if (name === 'post-b.json') throw new Error('bucket unreachable');
    return realRead(name);
  };
  const w = pendingWorld({
    store,
    drafts: {
      'post-a': new DraftError('social/post-a.yaml', ['`approved` must be true or false']),
      'post-b': draftYaml(),
      'post-c': draftYaml(),
    },
    live: { 'post-b': true, 'post-c': true },
  });
  const run = await w.run();
  assert.equal(run.ok, false);
  assert.deepEqual(states(run), { 'post-a': 'invalid', 'post-b': 'failed', 'post-c': 'published' });
  assert.match(run.posts[0].error, /social\/post-a\.yaml/);
  assert.match(run.posts[1].error, /could not read the ledger.*bucket unreachable/);
  assert.deepEqual(sentBy(w).map((p) => p.slug), ['post-c', 'post-c']);
});

test('--pending publishes at most the cap per run, oldest first, and the rest wait without failing', async () => {
  const drafts = { 'post-a': draftYaml(), 'post-b': draftYaml(), 'post-c': draftYaml(), 'post-d': draftYaml() };
  const live = { 'post-a': true, 'post-b': true, 'post-c': true, 'post-d': true };
  const w = pendingWorld({ drafts, live });
  const first = await w.run({ cap: 2 });
  assert.equal(first.ok, true);
  assert.deepEqual(states(first), { 'post-a': 'published', 'post-b': 'published', 'post-c': 'waiting', 'post-d': 'waiting' });
  assert.match(first.posts[2].reason, /over this run's cap of 2 posts; the next run takes it/);

  const second = await w.run({ cap: 2 });
  assert.deepEqual(states(second), { 'post-a': 'up-to-date', 'post-b': 'up-to-date', 'post-c': 'published', 'post-d': 'published' });
});

test('--pending --dry-run shows what a real run would do and changes nothing', async () => {
  const w = pendingWorld({
    drafts: { 'post-a': draftYaml(), 'post-b': draftYaml(), 'post-c': draftYaml({ approved: false }) },
    live: { 'post-a': true, 'post-b': true },
    adapters: { bluesky: fakeAdapter('bluesky', { preview: { account: '@me' } }) },
  });
  const run = await w.run({ dryRun: true, cap: 1 });
  assert.equal(run.dryRun, true);
  assert.deepEqual(states(run), { 'post-a': 'would-publish', 'post-b': 'waiting', 'post-c': 'waiting' });
  assert.deepEqual(statuses(run.posts[0].result), { bluesky: 'would-publish', x: 'no-adapter', linkedin: 'no-adapter' });
  assert.deepEqual(sentBy(w), []);
  assert.equal(w.store.objects.size, 0);
});

test('oldestFirst orders by first commit, unknown drafts last, ties by slug', () => {
  assert.deepEqual(oldestFirst(['c', 'a', 'b', 'd'], { b: 100, c: 50, d: 100 }), ['c', 'b', 'd', 'a']);
  assert.deepEqual(oldestFirst(['b', 'a']), ['a', 'b']);
});

test('the --json result has outcomes only: no post text or previews', async () => {
  const w = pendingWorld({
    drafts: { 'post-a': draftYaml(), 'post-b': draftYaml({ approved: false }) },
    live: { 'post-a': true },
    adapters: { bluesky: fakeAdapter('bluesky', { preview: { 'app password': 'found in Secret Manager' } }) },
  });
  const json = toJson(await w.run());
  assert.deepEqual(json.posts[0].outcomes[0], {
    platform: 'bluesky',
    status: 'published',
    url: 'https://bluesky.example/post-a/1',
    id: 'bluesky-1',
    error: undefined,
    at: undefined,
  });
  assert.equal(json.posts[0].url, 'https://example.blog/posts/post-a/');
  assert.equal(json.posts[1].state, 'waiting');
  assert.doesNotMatch(JSON.stringify(json), /Hello|Secret Manager/);
  assert.doesNotMatch(JSON.stringify(toJson(await w.run({ dryRun: true }))), /Hello|Secret Manager/);
});

test('the command takes --pending without a slug, and --json only with --pending', () => {
  for (const args of [['--pending', 'my-post'], ['my-post', '--json', 'out.json'], ['--pending', '--json']]) {
    const r = cli(...args);
    assert.equal(r.status, 2, `args: ${args.join(' ')}`);
    assert.match(r.stderr, /usage: pnpm social:publish <slug>/);
  }
});
