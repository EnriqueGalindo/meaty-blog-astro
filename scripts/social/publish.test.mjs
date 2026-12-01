// Tests for the publish flow (SOCIAL-11). Run with `pnpm test`.
// Everything is faked: a fake adapter, an in-memory ledger, a stubbed liveness
// check. Nothing here reaches a platform, the bucket or the network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { publish, isLive, postUrl } from './publish.mjs';
import { parseDraft, DraftError } from './draft.mjs';
import { createLedger, LedgerError } from './ledger.mjs';
import { ADAPTERS } from './adapters/index.mjs';
import { PLATFORMS } from './platforms.mjs';
import { memoryStore, fakeAdapter } from './testing.mjs';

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
  w.store.write = async () => {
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
