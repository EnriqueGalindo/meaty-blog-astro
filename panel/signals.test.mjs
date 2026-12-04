// Tests for the panel's lists, actions and storage client (SOCIAL-41). No network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyAction, loadPanel } from './signals.mjs';
import { gcs, GcsConflict, metadataToken } from './gcs.mjs';
import { handle, page, sameOrigin } from './server.mjs';

const NOW = new Date('2026-12-04T12:00:00Z');
const id = (n) => String(n).padStart(16, '0');
const item = (n, extra) => ({ id: id(n), source: 'arXiv', title: `Item ${n}`, url: `https://example.com/${n}`, collectedAt: '2026-12-04T11:17:00Z', ...extra });

/** In-memory store with generations, like the GCS client. */
function memStore(objects = {}) {
  const data = new Map(Object.entries(objects).map(([k, v]) => [k, { value: v, generation: '1' }]));
  return {
    data,
    read: async (name) => (data.has(name) ? structuredClone(data.get(name)) : { value: null, generation: '0' }),
    write: async (name, value, generation) => {
      const cur = data.get(name)?.generation ?? '0';
      if (cur !== generation) throw new GcsConflict(name);
      data.set(name, { value: structuredClone(value), generation: String(Number(cur) + 1) });
    },
  };
}

const DAY = {
  'signals/items/2026-12-04.json': [
    item(1, { kind: 'experiment', score: 80, reason: 'Qwen4 on a Mac.' }),
    item(2, { kind: 'experiment', score: 40 }),
    item(3, { kind: 'reply', score: 60, type: 'conversation', source: 'X' }),
    item(4, { kind: 'reply', score: 20, own: true, type: 'conversation', source: 'Bluesky' }),
    item(5, { kind: 'neither', score: 90 }),
    item(6, {}), // not scored yet
  ],
  'signals/items/2026-12-01.json': [item(7, { kind: 'experiment', score: 70 })],
  'signals/items/2026-11-20.json': [item(8, { kind: 'experiment', score: 99 })], // outside the week
};

test('the lists: ideas and replies above the bar, own replies first, unscored and old items left out', async () => {
  const data = await loadPanel({ store: memStore(DAY), now: NOW });
  assert.deepEqual(data.ideas.map((i) => i.title), ['Item 1', 'Item 7']);
  assert.deepEqual(data.replies.map((i) => i.title), ['Item 4', 'Item 3']); // own reply first, even below the bar
  assert.deepEqual(data.saved, []);
});

test('dismiss hides an item for good; save moves it to saved ideas with a copy; unsave removes it', async () => {
  const store = memStore(DAY);
  await applyAction({ store, id: id(1), action: 'dismiss', now: NOW });
  await applyAction({ store, id: id(7), action: 'save', now: NOW });
  let data = await loadPanel({ store, now: NOW });
  assert.deepEqual(data.ideas, []);
  assert.deepEqual(data.saved.map((s) => s.item.title), ['Item 7']);
  // The copy survives the day file being deleted.
  store.data.delete('signals/items/2026-12-01.json');
  data = await loadPanel({ store, now: NOW });
  assert.equal(data.saved[0].item.title, 'Item 7');
  await applyAction({ store, id: id(7), action: 'unsave', now: NOW });
  assert.deepEqual((await loadPanel({ store, now: NOW })).saved, []);
  await assert.rejects(applyAction({ store, id: 'nope', action: 'dismiss' }), /bad id/);
  await assert.rejects(applyAction({ store, id: id(1), action: 'delete' }), /bad action/);
  await assert.rejects(applyAction({ store, id: id(99), action: 'save', now: NOW }), /not found/);
});

test('a write that loses a race is retried on the new state, keeping both changes', async () => {
  const store = memStore(DAY);
  const write = store.write;
  let first = true;
  store.write = async (name, value, generation) => {
    if (first) {
      first = false;
      await write(name, { dismissed: { [id(3)]: 'x' }, saved: {} }, generation); // someone else wrote first
    }
    return write(name, value, generation);
  };
  await applyAction({ store, id: id(1), action: 'dismiss', now: NOW });
  const state = (await store.read('signals/state.json')).value;
  assert.deepEqual(Object.keys(state.dismissed).sort(), [id(1), id(3)]);
});

test('the storage client reads with its generation and writes conditionally, with the service identity', async () => {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, method: init.method ?? 'GET', auth: init.headers?.authorization, flavor: init.headers?.['metadata-flavor'] });
    if (url.startsWith('http://metadata')) return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }));
    if (url.includes('/o/missing')) return new Response('', { status: 404 });
    if (url.includes('alt=media')) return new Response(JSON.stringify({ a: 1 }));
    if (url.includes('/upload/')) return new Response('{}', { status: url.includes('ifGenerationMatch=7') ? 412 : 200 });
    return new Response(JSON.stringify({ generation: '5' }));
  };
  const store = gcs({ bucket: 'b', token: metadataToken({ fetchImpl }), fetchImpl });
  assert.deepEqual(await store.read('signals/state.json'), { value: { a: 1 }, generation: '5' });
  assert.deepEqual(await store.read('missing'), { value: null, generation: '0' });
  await store.write('signals/state.json', { a: 2 }, '5');
  await assert.rejects(store.write('signals/state.json', { a: 3 }, '7'), GcsConflict);
  assert.equal(calls[0].flavor, 'Google');
  assert.equal(calls.filter((c) => c.url.startsWith('http://metadata')).length, 1); // token cached
  assert.ok(calls.filter((c) => !c.url.startsWith('http://metadata')).every((c) => c.auth === 'Bearer tok'));
  assert.match(calls.find((c) => c.url.includes('/upload/')).url, /name=signals%2Fstate\.json&ifGenerationMatch=5$/);
});

test('actions are accepted only from the panel\'s own pages', () => {
  const req = (headers) => ({ headers: { host: 'panel.example', ...headers } });
  assert.equal(sameOrigin(req({ origin: 'https://panel.example', 'sec-fetch-site': 'same-origin' })), true);
  assert.equal(sameOrigin(req({ origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' })), false);
  assert.equal(sameOrigin(req({ origin: 'https://evil.example' })), false);
  assert.equal(sameOrigin(req({})), false);
});

test('the page shows the lists with links and buttons, escaped, and posting an action redirects home', async () => {
  const data = await loadPanel({ store: memStore(DAY), now: NOW });
  const html = page({ email: 'me@example.com', data: { ...data, ideas: [{ ...data.ideas[0], title: '<b>x</b>', url: 'javascript:alert(1)' }] } });
  assert.match(html, /Reply opportunities <span class="n">2<\/span>/);
  assert.doesNotMatch(html, /<b>x<\/b>|javascript:/);
  assert.match(html, /name="action" value="dismiss"/);

  const store = memStore(DAY);
  const opts = { audience: 'aud', allowed: 'me@example.com', verifyToken: async () => ({ email: 'me@example.com' }), store, now: () => NOW };
  const post = (headers, body) => handle({ method: 'POST', url: '/action', headers: { 'x-goog-iap-jwt-assertion': 't', host: 'p.example', ...headers } }, { ...opts, readBody: async () => body });
  const ok = await post({ origin: 'https://p.example', 'sec-fetch-site': 'same-origin' }, { id: id(1), action: 'dismiss' });
  assert.deepEqual([ok.status, ok.headers.location], [303, '/']);
  assert.equal((await post({ origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' }, { id: id(3), action: 'dismiss' })).status, 403);
  const home = await handle({ method: 'GET', url: '/', headers: { 'x-goog-iap-jwt-assertion': 't' } }, opts);
  assert.doesNotMatch(home.body, /Item 1</);
  assert.match(home.body, /Item 7/);
});

test('only X, Threads and Bluesky conversations are reply opportunities; a "reply" article shows as an idea', async () => {
  const store = memStore({
    'signals/items/2026-12-04.json': [
      item(11, { kind: 'reply', score: 60, source: 'Databricks blog', title: 'Composable metrics' }),
      item(12, { kind: 'reply', score: 70, type: 'conversation', source: 'Threads' }),
      item(13, { kind: 'reply', score: 70, type: 'conversation', source: 'Mastodon' }),
    ],
  });
  const data = await loadPanel({ store, now: NOW });
  assert.deepEqual(data.replies.map((i) => i.id), [id(12)]);
  assert.deepEqual(data.ideas.map((i) => i.title).sort(), ['Composable metrics', 'Item 13']);
});
