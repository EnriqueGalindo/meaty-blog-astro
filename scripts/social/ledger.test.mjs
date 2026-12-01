// Tests for the social ledger (SOCIAL-10). Run with `pnpm test`.
//
// Unit tests use an in-memory store with the same conditional-write rule as
// Cloud Storage. The last test talks to the real bucket and is skipped unless
// SOCIAL_LEDGER_GCS_TEST=1 (it needs ADC with write access, which CI lacks):
//   SOCIAL_LEDGER_GCS_TEST=1 pnpm test
// It writes under a throwaway prefix and deletes what it wrote.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Storage } from '@google-cloud/storage';
import { createLedger, gcsStore, LedgerError, LedgerConflict } from './ledger.mjs';

const SLUG = 'my-post';
const FIXED = new Date('2026-12-01T12:00:00.000Z');

/** In-memory store: generation bumps on every write; stale writes conflict. */
function memoryStore() {
  const objects = new Map(); // name -> { body, generation }
  let counter = 0;
  const store = {
    objects,
    /** Called once before the next write lands — lets a test interleave a rival. */
    beforeNextWrite: null,
    describe: (name) => `memory://${name}`,
    async read(name) {
      const o = objects.get(name);
      return o ? { ...o } : null;
    },
    async write(name, body, generation) {
      if (store.beforeNextWrite) {
        const hook = store.beforeNextWrite;
        store.beforeNextWrite = null;
        await hook();
      }
      const current = objects.get(name)?.generation ?? null;
      if (current !== generation) throw new LedgerConflict();
      counter += 1;
      objects.set(name, { body, generation: String(counter) });
    },
  };
  return store;
}

const ledgerOn = (store, opts = {}) => createLedger({ store, now: () => FIXED, ...opts });

async function assertLedgerError(promise, ...needles) {
  await assert.rejects(promise, (e) => {
    assert.ok(e instanceof LedgerError, `expected LedgerError, got ${e}`);
    for (const needle of needles) {
      assert.ok(e.message.includes(needle), `expected message to include "${needle}":\n${e.message}`);
    }
    return true;
  });
}

test('a post with no entry is reported as not yet published', async () => {
  const ledger = ledgerOn(memoryStore());
  assert.equal(await ledger.getEntry(SLUG, 'bluesky'), null);
  assert.deepEqual(await ledger.get(SLUG), { slug: SLUG, posts: {} });
});

test('a recorded entry is returned by a fresh ledger on the same storage', async () => {
  const store = memoryStore();
  const entry = await ledgerOn(store).record(SLUG, 'bluesky', {
    url: 'https://bsky.app/profile/example/post/abc',
    id: 'at://did:plc:example/app.bsky.feed.post/abc',
  });
  assert.deepEqual(entry, {
    publishedAt: '2026-12-01T12:00:00.000Z',
    url: 'https://bsky.app/profile/example/post/abc',
    id: 'at://did:plc:example/app.bsky.feed.post/abc',
  });
  // A new ledger instance shares nothing but the storage, as a new process would.
  assert.deepEqual(await ledgerOn(store).getEntry(SLUG, 'bluesky'), entry);
});

test('an entry needs a url or an id, and either alone is enough', async () => {
  const ledger = ledgerOn(memoryStore());
  await assertLedgerError(ledger.record(SLUG, 'x', {}), "needs the post's url or id");
  await assertLedgerError(ledger.record(SLUG, 'x', { url: '  ' }), "needs the post's url or id");
  assert.deepEqual(await ledger.record(SLUG, 'x', { id: '123' }), {
    publishedAt: FIXED.toISOString(),
    id: '123',
  });
  assert.deepEqual(await ledger.record(SLUG, 'threads', { url: 'https://threads.net/t/1' }), {
    publishedAt: FIXED.toISOString(),
    url: 'https://threads.net/t/1',
  });
});

test('recording one platform leaves the others unchanged', async () => {
  const ledger = ledgerOn(memoryStore());
  const bluesky = await ledger.record(SLUG, 'bluesky', { url: 'https://bsky.app/1' });
  await ledger.record(SLUG, 'linkedin', { url: 'https://linkedin.com/1' });
  const record = await ledger.get(SLUG);
  assert.deepEqual(Object.keys(record.posts), ['bluesky', 'linkedin']);
  assert.deepEqual(record.posts.bluesky, bluesky);
});

test('posts are kept apart by slug', async () => {
  const ledger = ledgerOn(memoryStore());
  await ledger.record(SLUG, 'bluesky', { url: 'https://bsky.app/1' });
  assert.equal(await ledger.getEntry('another-post', 'bluesky'), null);
});

test('two runs recording different platforms at the same moment both survive', async () => {
  const store = memoryStore();
  // Run A has read the (empty) record and is about to write when run B lands.
  store.beforeNextWrite = () => ledgerOn(store).record(SLUG, 'x', { id: 'from-b' });
  await ledgerOn(store).record(SLUG, 'bluesky', { url: 'https://bsky.app/from-a' });

  const record = await ledgerOn(store).get(SLUG);
  assert.equal(record.posts.x.id, 'from-b');
  assert.equal(record.posts.bluesky.url, 'https://bsky.app/from-a');
});

test('a second record for the same post and platform is refused, not overwritten', async () => {
  const ledger = ledgerOn(memoryStore());
  await ledger.record(SLUG, 'bluesky', { url: 'https://bsky.app/first' });
  await assertLedgerError(
    ledger.record(SLUG, 'bluesky', { url: 'https://bsky.app/second' }),
    'already recorded',
    'https://bsky.app/first'
  );
  assert.equal((await ledger.getEntry(SLUG, 'bluesky')).url, 'https://bsky.app/first');
});

test('losing the race to record the same platform is refused too', async () => {
  const store = memoryStore();
  store.beforeNextWrite = () => ledgerOn(store).record(SLUG, 'bluesky', { url: 'https://bsky.app/rival' });
  await assertLedgerError(ledgerOn(store).record(SLUG, 'bluesky', { url: 'https://bsky.app/mine' }), 'already recorded');
  assert.equal((await ledgerOn(store).getEntry(SLUG, 'bluesky')).url, 'https://bsky.app/rival');
});

test('a ledger that cannot be read is an error, never "not yet published"', async () => {
  const store = memoryStore();
  store.read = async () => {
    throw new Error('network down');
  };
  const ledger = ledgerOn(store);
  await assertLedgerError(ledger.getEntry(SLUG, 'bluesky'), 'could not read the ledger', 'network down');
  await assertLedgerError(ledger.get(SLUG), 'could not read the ledger');
  await assertLedgerError(ledger.record(SLUG, 'bluesky', { url: 'https://bsky.app/1' }), 'could not read the ledger');
});

test('a corrupt or mis-shaped record is an error, never "not yet published"', async () => {
  const store = memoryStore();
  const ledger = ledgerOn(store);
  store.objects.set(`${SLUG}.json`, { body: '{ not json', generation: '1' });
  await assertLedgerError(ledger.getEntry(SLUG, 'bluesky'), 'not valid JSON');
  store.objects.set(`${SLUG}.json`, { body: '{"slug":"other-post","posts":{}}', generation: '2' });
  await assertLedgerError(ledger.getEntry(SLUG, 'bluesky'), 'expected shape');
  store.objects.set(`${SLUG}.json`, { body: '[]', generation: '3' });
  await assertLedgerError(ledger.getEntry(SLUG, 'bluesky'), 'expected shape');
});

test('a write failure is reported and nothing is recorded', async () => {
  const store = memoryStore();
  store.write = async () => {
    throw new Error('permission denied');
  };
  await assertLedgerError(
    ledgerOn(store).record(SLUG, 'bluesky', { url: 'https://bsky.app/1' }),
    'could not write the ledger',
    'permission denied'
  );
  assert.equal(store.objects.size, 0);
});

test('a record that never stops changing gives up with an error', async () => {
  const store = memoryStore();
  store.write = async () => {
    throw new LedgerConflict();
  };
  await assertLedgerError(
    ledgerOn(store, { maxAttempts: 3 }).record(SLUG, 'bluesky', { url: 'https://bsky.app/1' }),
    'kept changing',
    '3 attempts'
  );
});

test('unknown platforms and malformed slugs are rejected before any storage call', async () => {
  const store = memoryStore();
  store.read = async () => assert.fail('storage should not be reached');
  const ledger = ledgerOn(store);
  await assertLedgerError(ledger.getEntry(SLUG, 'mastodon'), 'unknown platform "mastodon"');
  await assertLedgerError(ledger.record(SLUG, 'mastodon', { id: '1' }), 'unknown platform');
  await assertLedgerError(ledger.getEntry('../escape', 'bluesky'), 'slug');
  await assertLedgerError(ledger.get('My Post'), 'slug');
});

test(
  'against the real bucket: record, read back, concurrent writes, clean up',
  { skip: process.env.SOCIAL_LEDGER_GCS_TEST !== '1' && 'set SOCIAL_LEDGER_GCS_TEST=1 to run' },
  async () => {
    const bucket = process.env.GCS_CONTENT_BUCKET ?? 'meatyblog-content';
    const projectId = process.env.GCS_PROJECT_ID ?? 'meatyblog';
    const prefix = `social-ledger-test/${Date.now()}-${Math.random().toString(36).slice(2, 8)}/`;
    const fresh = () => createLedger({ store: gcsStore({ prefix }) });
    try {
      assert.equal(await fresh().getEntry(SLUG, 'bluesky'), null);

      const entry = await fresh().record(SLUG, 'bluesky', { url: 'https://bsky.app/test' });
      assert.deepEqual(await fresh().getEntry(SLUG, 'bluesky'), entry);

      // Three writers start from the same state; the conditional write must
      // make the losers re-read and merge rather than clobber.
      await Promise.all([
        fresh().record(SLUG, 'x', { id: 'x-1' }),
        fresh().record(SLUG, 'threads', { id: 'threads-1' }),
        fresh().record(SLUG, 'linkedin', { id: 'linkedin-1' }),
      ]);
      const record = await fresh().get(SLUG);
      assert.deepEqual(Object.keys(record.posts).sort(), ['bluesky', 'linkedin', 'threads', 'x']);
      assert.deepEqual(record.posts.bluesky, entry);

      await assertLedgerError(fresh().record(SLUG, 'bluesky', { url: 'https://bsky.app/again' }), 'already recorded');

      // A bucket that does not exist also answers 404. That must be an error,
      // not "not yet published".
      const wrongBucket = createLedger({ store: gcsStore({ bucket: `${bucket}-no-such-bucket`, prefix }) });
      await assertLedgerError(wrongBucket.getEntry(SLUG, 'bluesky'), 'could not read the ledger');
    } finally {
      await new Storage({ projectId }).bucket(bucket).deleteFiles({ prefix });
    }
  }
);
