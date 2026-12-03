// Tests for the LinkedIn token check (SOCIAL-23). LinkedIn is faked behind fetch.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkToken, introspect, whoAmI, LinkedInAuthError, SCOPES } from './linkedin-token.mjs';
import { pruneVersions, storeToken } from './token-store.mjs';

const TOKEN = 'AQVlinkedin-token-value';
const CLIENT_ID = '86abcdef';
const CLIENT_SECRET = 'client-secret-value';
const NOW = new Date('2026-12-02T12:00:00Z');
const sec = (iso) => Date.parse(iso) / 1000;
const json = (body, status = 200) => new Response(JSON.stringify(body), { status });

/** A fake LinkedIn: introspection answers `token`, userinfo answers `me`. */
function fakeLinkedIn({ token = {}, me = { sub: 'abc123', name: 'Enrique Galindo' }, fail = {} } = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    calls.push({ url: u, method: init.method, auth: init.headers?.authorization, form: init.body ? Object.fromEntries(init.body) : undefined });
    if (u.pathname === '/oauth/v2/introspectToken') {
      if (fail.introspect) return fail.introspect();
      return json({
        active: true,
        client_id: CLIENT_ID,
        status: 'active',
        scope: 'openid,profile,w_member_social',
        created_at: sec('2026-12-02T11:00:00Z'),
        expires_at: sec('2027-01-31T11:00:00Z'),
        auth_type: '3L',
        ...token,
      });
    }
    if (u.pathname === '/v2/userinfo') return fail.userinfo ? fail.userinfo() : json(me);
    return json({ message: `no route ${u.pathname}` }, 404);
  };
  return { fetchImpl, calls };
}

const check = (net) => checkToken({ token: TOKEN, clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, fetchImpl: net.fetchImpl, now: () => NOW });

test('a good token comes back with its expiry, member id and name', async () => {
  const net = fakeLinkedIn();
  assert.deepEqual(await check(net), { expiresAt: new Date('2027-01-31T11:00:00Z'), id: 'abc123', name: 'Enrique Galindo' });
  const [inspect, me] = net.calls;
  assert.equal(inspect.url.href, 'https://www.linkedin.com/oauth/v2/introspectToken');
  assert.equal(inspect.method, 'POST');
  assert.deepEqual(inspect.form, { client_id: CLIENT_ID, client_secret: CLIENT_SECRET, token: TOKEN });
  assert.equal(me.url.href, 'https://api.linkedin.com/v2/userinfo');
  assert.equal(me.auth, `Bearer ${TOKEN}`);
  for (const c of net.calls) assert.doesNotMatch(c.url.href, new RegExp(`${TOKEN}|${CLIENT_SECRET}`));
});

test('scopes may be comma- or space-separated', async () => {
  const t = await introspect({ token: TOKEN, clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, fetchImpl: fakeLinkedIn({ token: { scope: 'openid profile w_member_social' } }).fetchImpl });
  assert.deepEqual(t.scopes, SCOPES);
});

test('a token missing a scope is refused, naming what is missing', async () => {
  await assert.rejects(check(fakeLinkedIn({ token: { scope: 'openid,profile' } })), /lacks the w_member_social scope; tick openid, profile, w_member_social/);
  await assert.rejects(check(fakeLinkedIn({ token: { scope: 'w_member_social' } })), /lacks the openid and profile scopes/);
});

test('an expired, revoked or foreign token is refused', async () => {
  await assert.rejects(check(fakeLinkedIn({ token: { active: false, status: 'expired' } })), /will not accept this token: it is expired/);
  await assert.rejects(check(fakeLinkedIn({ token: { active: false, status: 'revoked' } })), /it is revoked/);
  await assert.rejects(check(fakeLinkedIn({ token: { active: false, status: undefined } })), /not active, or was issued by another app/);
});

test('a token with no expiry, or one expiring within a day, is refused', async () => {
  await assert.rejects(check(fakeLinkedIn({ token: { expires_at: undefined } })), /reports no expiry/);
  await assert.rejects(check(fakeLinkedIn({ token: { expires_at: sec('2026-12-03T06:00:00Z') } })), /within a day/);
});

test('LinkedIn errors are reported with its own text, never the token or the secret', async () => {
  const badSecret = fakeLinkedIn({ fail: { introspect: () => json({ error: 'invalid_client', error_description: 'Client authentication failed' }, 401) } });
  await assert.rejects(check(badSecret), (e) => {
    assert.ok(e instanceof LinkedInAuthError);
    assert.match(e.message, /inspecting the token \(POST \/oauth\/v2\/introspectToken\) failed \(HTTP 401\): Client authentication failed/);
    assert.doesNotMatch(e.message, new RegExp(`${TOKEN}|${CLIENT_SECRET}`));
    return true;
  });
  const noProfile = fakeLinkedIn({ fail: { userinfo: () => json({ message: 'Not enough permissions to access: userinfo.GET.NO_VERSION', status: 403 }, 403) } });
  await assert.rejects(check(noProfile), /checking the token \(GET \/v2\/userinfo\) failed \(HTTP 403\): Not enough permissions/);
});

test('whoAmI falls back to given and family name', async () => {
  const net = fakeLinkedIn({ me: { sub: 'x9', given_name: 'Enrique', family_name: 'Galindo' } });
  assert.deepEqual(await whoAmI({ token: TOKEN, fetchImpl: net.fetchImpl }), { id: 'x9', name: 'Enrique Galindo' });
  await assert.rejects(whoAmI({ token: TOKEN, fetchImpl: fakeLinkedIn({ me: { name: 'x' } }).fetchImpl }), /gave no member id/);
});

test('storing a renewal keeps the two newest versions', async () => {
  const state = { annotations: { 'expires-at': '2026-12-01T00:00:00Z', owner: 'me' }, versions: ['1', '2'], destroyed: [] };
  const secrets = {
    annotations: async () => state.annotations,
    create: async () => assert.fail('should not create'),
    addVersion: async () => state.versions.push(String(state.versions.length + 1)),
    setAnnotations: async (id, a) => (state.annotations = a),
    enabledVersions: async () => [...state.versions].reverse(),
    destroyVersion: async (id, v) => state.destroyed.push(v),
  };
  const secretId = 'social-linkedin-access-token';
  assert.deepEqual(await storeToken({ token: TOKEN, expiresAt: new Date('2027-01-31T11:00:00.500Z'), secrets, secretId }), { created: false });
  assert.deepEqual(state.annotations, { 'expires-at': '2027-01-31T11:00:00Z', owner: 'me' });
  assert.deepEqual(await pruneVersions({ secrets, secretId }), ['1']);
});
