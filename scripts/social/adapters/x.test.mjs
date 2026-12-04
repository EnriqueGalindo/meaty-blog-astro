// Tests for the X adapter and X's length rule (SOCIAL-27). X and Secret Manager
// are faked; nothing reaches the network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createXAdapter, postUrl } from './x.mjs';
import { createCredentials } from '../credentials.mjs';
import { X_LIMIT, xPostLength, xPostText, xWeightedLength } from '../x-text.mjs';
import { measureText } from '../platforms.mjs';
import { parseDraft } from '../draft.mjs';

const OLD = 'x-refresh-old';
const NEW = 'x-refresh-new';
const ACCESS = 'x-access-token';
const POST = { slug: 'my-post', text: 'Two 2-bit models for a 16 GB Mac.', url: 'https://meaty.blog/posts/my-post/' };
const json = (body, status = 200) => new Response(JSON.stringify(body), { status });

test('X length: Latin weighs 1, wide characters and emoji 2, every URL 23', () => {
  assert.equal(xWeightedLength('hello'), 5);
  assert.equal(xWeightedLength('see https://example.com/a/very/long/path/indeed ok'), 4 + 23 + 3);
  assert.equal(xWeightedLength('日本語'), 6);
  assert.equal(xWeightedLength('👍🏽'), 2);
  assert.equal(xWeightedLength('👨‍👩‍👧'), 2);
  assert.equal(xWeightedLength('café — “quoted”'), 15);
  assert.equal(xPostText('Text  \n', POST.url), `Text\n\n${POST.url}`);
  assert.equal(xPostLength('a'.repeat(255)), X_LIMIT); // 255 + blank line + 23-character link
});

test('the draft check measures X text with its link, and names the unit', () => {
  assert.equal(measureText('x', 'abc'), 3 + 2 + 23);
  assert.equal(measureText('bluesky', 'abc'), 3);
  const yaml = (text) => `approved: true\nplatforms:\n  x:\n    text: "${text}"\n`;
  assert.equal(parseDraft(yaml('a'.repeat(255)), { slug: 'p' }).platforms.x.length, 280);
  assert.throws(() => parseDraft(yaml('a'.repeat(256)), { slug: 'p' }), /is 281 X characters, with the link, 1 over X's limit of 280/);
  assert.throws(() => parseDraft(yaml('日'.repeat(128)), { slug: 'p' }), /is 281 X characters/);
});

/** Fake X: token refresh and post creation. */
function fakeX({ refreshTo = NEW, fail = {} } = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    calls.push({ path: u.pathname, url, headers: init.headers ?? {}, body: init.body });
    if (u.pathname === '/2/oauth2/token') {
      if (fail.token) return fail.token();
      return json({ token_type: 'bearer', expires_in: 7200, access_token: ACCESS, refresh_token: refreshTo, scope: 'tweet.read tweet.write users.read offline.access' });
    }
    if (u.pathname === '/2/tweets') return fail.post ? fail.post() : json({ data: { id: '1864000000000000000', text: 'x' } }, 201);
    return json({ title: 'Not Found' }, 404);
  };
  return { fetchImpl, calls, step: (p) => calls.filter((c) => c.path === p) };
}

/** Fake Secret Manager for the refresh token, recording the order of events. */
function fakeSecrets(log, { failStore = false } = {}) {
  const state = { versions: ['1'], values: {} };
  return {
    state,
    annotations: async () => ({}),
    create: async () => assert.fail('the secret exists'),
    async addVersion(id, value) {
      if (failStore) throw new Error('HTTP 403: Permission denied');
      log.push(`store ${value}`);
      const v = String(state.versions.length + 1);
      state.versions.push(v);
      state.values[v] = value;
    },
    setAnnotations: async () => assert.fail('no expiry is recorded'),
    enabledVersions: async () => [...state.versions].reverse(),
    destroyVersion: async (id, v) => (state.versions = state.versions.filter((x) => x !== v)),
  };
}

function adapterOn(net, { env = { X_CLIENT_ID: 'cid' }, appSecret = 'app-secret', secrets, log = [] } = {}) {
  const readSecret = async (id) => (id === 'social-x-refresh-token' ? `${OLD}\n` : id === 'social-x-app-secret' ? appSecret : null);
  const loggingFetch = async (url, init) => {
    if (new URL(url).pathname === '/2/tweets') log.push('post');
    return net.fetchImpl(url, init);
  };
  return createXAdapter({ env, fetchImpl: loggingFetch, readSecret, credentials: createCredentials({ env, readSecret }), secrets: secrets ?? fakeSecrets(log) });
}

test('posts the text with the link, after storing the new refresh token', async () => {
  const net = fakeX();
  const log = [];
  const secrets = fakeSecrets(log);
  const r = await adapterOn(net, { secrets, log }).publish(POST);
  assert.deepEqual(r, { url: 'https://x.com/i/status/1864000000000000000', id: '1864000000000000000' });
  assert.deepEqual(log, [`store ${NEW}`, 'post']); // stored before posting
  assert.deepEqual(secrets.state.versions, ['1', '2']); // two newest kept

  const [refresh] = net.step('/2/oauth2/token');
  assert.deepEqual(Object.fromEntries(refresh.body), { grant_type: 'refresh_token', refresh_token: OLD });
  assert.equal(refresh.headers.authorization, `Basic ${Buffer.from('cid:app-secret').toString('base64')}`);
  const [created] = net.step('/2/tweets');
  assert.equal(created.headers.authorization, `Bearer ${ACCESS}`);
  assert.deepEqual(JSON.parse(created.body), { text: `${POST.text}\n\n${POST.url}` });
  assert.equal(postUrl('5'), 'https://x.com/i/status/5');
});

test('a public client (no app secret) refreshes with its client ID', async () => {
  const net = fakeX();
  await adapterOn(net, { appSecret: null }).publish(POST);
  const [refresh] = net.step('/2/oauth2/token');
  assert.equal(refresh.headers.authorization, undefined);
  assert.equal(Object.fromEntries(refresh.body).client_id, 'cid');
});

test('if the new refresh token cannot be stored, nothing is posted', async () => {
  const net = fakeX();
  const log = [];
  await assert.rejects(adapterOn(net, { secrets: fakeSecrets(log, { failStore: true }), log }).publish(POST), (e) => {
    assert.match(e.message, /could not store X's new refresh token, so nothing was posted or read \(HTTP 403: Permission denied\).*pnpm social:x-auth/);
    assert.doesNotMatch(e.message, new RegExp(`${OLD}|${NEW}|${ACCESS}`));
    return true;
  });
  assert.deepEqual(net.step('/2/tweets'), []);
});

test('a refused refresh or post names the step and X\'s error, never a token or the text', async () => {
  const revoked = fakeX({ fail: { token: () => json({ error: 'invalid_request', error_description: 'Value passed for the token was invalid.' }, 400) } });
  await assert.rejects(adapterOn(revoked).publish(POST), /refreshing the X token \(POST \/2\/oauth2\/token\) failed \(HTTP 400\): Value passed for the token was invalid\.\. If X refuses the stored token, sign in again: pnpm social:x-auth/);
  assert.deepEqual(revoked.step('/2/tweets'), []);

  const refused = fakeX({ fail: { post: () => json({ title: 'Forbidden', detail: 'You are not allowed to create a Tweet with duplicate content.' }, 403) } });
  await assert.rejects(adapterOn(refused).publish(POST), (e) => {
    assert.match(e.message, /creating the post \(POST \/2\/tweets\) failed \(HTTP 403: You are not allowed to create a Tweet with duplicate content\.\)/);
    assert.doesNotMatch(e.message, /Two 2-bit models/);
    assert.doesNotMatch(e.message, new RegExp(ACCESS));
    return true;
  });
});

test('too long, missing client ID or missing token fail before any call to X', async () => {
  const net = fakeX();
  await assert.rejects(adapterOn(net).publish({ ...POST, text: 'a'.repeat(256) }), /is 281 X characters; X allows 280/);
  await assert.rejects(adapterOn(net, { env: {} }).publish(POST), /X_CLIENT_ID is not set/);
  const noToken = createXAdapter({ env: { X_CLIENT_ID: 'cid' }, fetchImpl: net.fetchImpl, readSecret: async () => null, credentials: createCredentials({ env: {}, readSecret: async () => null }) });
  await assert.rejects(noToken.publish(POST), /X credentials missing: sign in with `pnpm social:x-auth`/);
  assert.deepEqual(net.calls, []);
});

test('the dry-run preview calls X not at all, and shows length and cost', async () => {
  const net = fakeX();
  const fields = await adapterOn(net).preview(POST);
  assert.deepEqual(net.calls, []);
  assert.equal(fields['client ID'], 'set (X_CLIENT_ID)');
  assert.match(fields['refresh token'], /Secret Manager/);
  assert.equal(fields['X length'], `${POST.text.length + 25} of 280, the link counted as 23`);
  assert.equal(fields.cost, '$0.20 (a post with a link)');
});

test('two posts in one run refresh the token once and reuse the access token', async () => {
  const net = fakeX();
  const adapter = adapterOn(net);
  await adapter.publish(POST);
  await adapter.publish({ ...POST, slug: 'other', url: 'https://meaty.blog/posts/other/' });
  assert.equal(net.step('/2/oauth2/token').length, 1);
  assert.equal(net.step('/2/tweets').length, 2);
});
