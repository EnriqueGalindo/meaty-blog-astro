import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  authorizeUrl,
  checkLongLived,
  cleanCode,
  codeToShortLived,
  secretManagerWriter,
  shortToLongLived,
  storeToken,
  whoAmI,
  ThreadsAuthError,
  TOKEN_SECRET,
} from './threads-token.mjs';

const SECRET = 'app-secret-value';
const SHORT = 'THshort-token-value';
const LONG = 'THlong-token-value';
const json = (body, status = 200) => new Response(JSON.stringify(body), { status });

/** A fake fetch that records requests and answers by path. */
function fakeThreads(routes) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    calls.push({ url: u, method: init.method ?? 'GET', body: init.body });
    const handler = routes[u.pathname];
    if (!handler) return json({ error: { message: `no route ${u.pathname}` } }, 404);
    return handler(u, init);
  };
  return { fetchImpl, calls };
}

test('the sign-in URL asks for the basic and publish scopes and a code', () => {
  const u = new URL(authorizeUrl({ appId: '123', redirectUri: 'https://meaty.blog/' }));
  assert.equal(u.origin + u.pathname, 'https://threads.com/oauth/authorize');
  assert.equal(u.searchParams.get('client_id'), '123');
  assert.equal(u.searchParams.get('redirect_uri'), 'https://meaty.blog/');
  assert.equal(u.searchParams.get('scope'), 'threads_basic,threads_content_publish');
  assert.equal(u.searchParams.get('response_type'), 'code');
});

test('cleanCode takes the code or the whole redirect address, and drops #_', () => {
  assert.equal(cleanCode('AQBx-abc#_'), 'AQBx-abc');
  assert.equal(cleanCode('  AQBx-abc  '), 'AQBx-abc');
  assert.equal(cleanCode('https://meaty.blog/?code=AQBx-abc#_'), 'AQBx-abc');
  assert.throws(() => cleanCode('https://meaty.blog/?error=access_denied&error_description=The+user+denied+your+request'), /user denied/);
  assert.throws(() => cleanCode(''), ThreadsAuthError);
  assert.throws(() => cleanCode('https://meaty.blog/'), /no authorization code/);
});

test('the code is traded for a short-lived token with a form POST', async () => {
  const { fetchImpl, calls } = fakeThreads({
    '/oauth/access_token': () => json({ access_token: SHORT, token_type: 'bearer', user_id: 17841405793187218 }),
  });
  const r = await codeToShortLived({ code: 'AQBx', appId: '123', appSecret: SECRET, redirectUri: 'https://meaty.blog/', fetchImpl });
  assert.deepEqual(r, { accessToken: SHORT, userId: '17841405793187218' });
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].url.href, 'https://graph.threads.com/oauth/access_token');
  assert.deepEqual(Object.fromEntries(calls[0].body), {
    client_id: '123',
    client_secret: SECRET,
    code: 'AQBx',
    grant_type: 'authorization_code',
    redirect_uri: 'https://meaty.blog/',
  });
});

test('the long-lived exchange computes the expiry, and errors never carry secrets', async () => {
  const { fetchImpl, calls } = fakeThreads({
    '/access_token': () => json({ access_token: LONG, token_type: 'bearer', expires_in: 5183944 }),
  });
  const now = () => new Date('2027-01-01T00:00:00Z');
  const r = await shortToLongLived({ shortToken: SHORT, appSecret: SECRET, fetchImpl, now });
  assert.equal(r.accessToken, LONG);
  assert.equal(r.expiresAt.toISOString(), new Date(Date.parse('2027-01-01T00:00:00Z') + 5183944 * 1000).toISOString());
  assert.equal(calls[0].url.searchParams.get('grant_type'), 'th_exchange_token');

  const failing = fakeThreads({
    '/access_token': () => json({ error: { message: 'Error validating access token', type: 'OAuthException' } }, 400),
  });
  await assert.rejects(shortToLongLived({ shortToken: SHORT, appSecret: SECRET, fetchImpl: failing.fetchImpl }), (e) => {
    assert.match(e.message, /exchanging for a long-lived token failed \(HTTP 400\): Error validating access token/);
    assert.doesNotMatch(e.message, new RegExp(`${SHORT}|${SECRET}`));
    return true;
  });
  const network = async () => {
    throw new TypeError('fetch failed');
  };
  await assert.rejects(codeToShortLived({ code: 'c', appId: '1', appSecret: SECRET, redirectUri: 'r', fetchImpl: network }), (e) => {
    assert.doesNotMatch(e.message, new RegExp(SECRET));
    return true;
  });
});

test('whoAmI returns the id and username', async () => {
  const { fetchImpl, calls } = fakeThreads({ '/v1.0/me': () => json({ id: '123', username: 'meatlo4f' }) });
  assert.deepEqual(await whoAmI({ token: LONG, fetchImpl }), { id: '123', username: 'meatlo4f' });
  assert.equal(calls[0].url.searchParams.get('fields'), 'id,username');
});

/** An in-memory Secret Manager with the writer's interface. */
function fakeSecrets(initial = {}) {
  const secrets = new Map(Object.entries(initial).map(([id, a]) => [id, { annotations: { ...a }, versions: [] }]));
  return {
    secrets,
    async annotations(id) {
      return secrets.get(id)?.annotations ?? null;
    },
    async create(id, annotations) {
      secrets.set(id, { annotations: { ...annotations }, versions: [] });
    },
    async addVersion(id, value) {
      secrets.get(id).versions.push(value);
    },
    async setAnnotations(id, annotations) {
      secrets.get(id).annotations = { ...annotations };
    },
  };
}

test('storeToken creates the secret with its expiry, or adds a version and keeps other annotations', async () => {
  const fresh = fakeSecrets();
  assert.deepEqual(await storeToken({ token: LONG, expiresAt: new Date('2027-03-02T10:20:30.456Z'), secrets: fresh }), { created: true });
  assert.deepEqual(fresh.secrets.get(TOKEN_SECRET), { annotations: { 'expires-at': '2027-03-02T10:20:30Z' }, versions: [LONG] });

  const existing = fakeSecrets({ [TOKEN_SECRET]: { 'expires-at': '2027-01-01', owner: 'enrique' } });
  assert.deepEqual(await storeToken({ token: 'THnewer', expiresAt: new Date('2027-05-01T00:00:00Z'), secrets: existing }), { created: false });
  assert.deepEqual(existing.secrets.get(TOKEN_SECRET), {
    annotations: { 'expires-at': '2027-05-01T00:00:00Z', owner: 'enrique' },
    versions: ['THnewer'],
  });
});

test('the Secret Manager writer makes the documented REST calls', async () => {
  const calls = [];
  const auth = {
    getClient: async () => ({
      request: async ({ url, method, data }) => {
        calls.push({ url, method, data });
        if (method === 'GET') throw Object.assign(new Error('404'), { response: { status: 404, data: {} } });
        return { data: {} };
      },
    }),
  };
  const w = secretManagerWriter({ project: 'demo', auth });
  assert.equal(await w.annotations('s'), null);
  await w.create('s', { 'expires-at': 'x' });
  await w.addVersion('s', 'value');
  await w.setAnnotations('s', { 'expires-at': 'y' });
  const base = 'https://secretmanager.googleapis.com/v1/projects/demo/secrets';
  assert.deepEqual(
    calls.map(({ url, method }) => `${method} ${url}`),
    [`GET ${base}/s`, `POST ${base}?secretId=s`, `POST ${base}/s:addVersion`, `PATCH ${base}/s?updateMask=annotations`]
  );
  assert.deepEqual(calls[1].data, { replication: { automatic: {} }, annotations: { 'expires-at': 'x' } });
  assert.equal(Buffer.from(calls[2].data.payload.data, 'base64').toString(), 'value');
});

test('a long-lived token is checked with debug_token: valid, can post, real expiry', async () => {
  const now = () => new Date('2027-01-01T00:00:00Z');
  const in60Days = Date.parse('2027-03-02T00:00:00Z') / 1000;
  const debug = (data) => fakeThreads({ '/v1.0/debug_token': () => json({ data }) });
  const good = { type: 'USER', is_valid: true, expires_at: in60Days, scopes: ['threads_basic', 'threads_content_publish'], user_id: '42' };

  const { fetchImpl, calls } = debug(good);
  const r = await checkLongLived({ token: LONG, fetchImpl, now });
  assert.equal(r.expiresAt.toISOString(), '2027-03-02T00:00:00.000Z');
  assert.equal(calls[0].url.searchParams.get('input_token'), LONG);
  assert.equal(calls[0].url.searchParams.get('access_token'), LONG);

  await assert.rejects(checkLongLived({ token: LONG, fetchImpl: debug({ ...good, is_valid: false }).fetchImpl, now }), /not valid/);
  await assert.rejects(
    checkLongLived({ token: LONG, fetchImpl: debug({ ...good, scopes: ['threads_basic'] }).fetchImpl, now }),
    /lacks the threads_content_publish permission/
  );
  await assert.rejects(checkLongLived({ token: LONG, fetchImpl: debug({ ...good, expires_at: 0 }).fetchImpl, now }), /no expiry/);
  const inAnHour = Date.parse('2027-01-01T01:00:00Z') / 1000;
  await assert.rejects(
    checkLongLived({ token: LONG, fetchImpl: debug({ ...good, expires_at: inAnHour }).fetchImpl, now }),
    /short-lived; use --token/
  );
});
