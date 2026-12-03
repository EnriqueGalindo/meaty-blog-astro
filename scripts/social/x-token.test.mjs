// Tests for the X sign-in (SOCIAL-26). X is faked behind fetch.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  authorizeUrl,
  checkGrant,
  codeFromRedirect,
  codeToTokens,
  pkce,
  refreshTokens,
  waitForRedirect,
  whoAmI,
  XAuthError,
  SCOPES,
} from './x-token.mjs';
import { storeToken } from './token-store.mjs';

const CLIENT_ID = 'Y2xpZW50LWlk';
const CLIENT_SECRET = 'client-secret-value';
const REDIRECT = 'http://127.0.0.1:8765/callback';
const ACCESS = 'x-access-token-value';
const REFRESH = 'x-refresh-token-value';
const json = (body, status = 200) => new Response(JSON.stringify(body), { status });

function fakeX({ token = {}, me = { data: { id: '42', username: 'meatlo4f' } }, fail = {} } = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    calls.push({ path: u.pathname, url, headers: init.headers ?? {}, form: init.body ? Object.fromEntries(init.body) : undefined });
    if (u.pathname === '/2/oauth2/token') {
      if (fail.token) return fail.token();
      return json({ token_type: 'bearer', expires_in: 7200, access_token: ACCESS, scope: SCOPES.join(' '), refresh_token: REFRESH, ...token });
    }
    if (u.pathname === '/2/users/me') return fail.me ? fail.me() : json(me);
    return json({ title: 'Not Found' }, 404);
  };
  return { fetchImpl, calls };
}

test('PKCE: the challenge is the S256 of the verifier, and the sign-in address asks for every scope', () => {
  const p = pkce();
  assert.match(p.verifier, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(p.challenge, createHash('sha256').update(p.verifier).digest('base64url'));
  assert.notEqual(pkce().state, p.state);

  const u = new URL(authorizeUrl({ clientId: CLIENT_ID, redirectUri: REDIRECT, state: p.state, challenge: p.challenge }));
  assert.equal(u.origin + u.pathname, 'https://x.com/i/oauth2/authorize');
  assert.equal(u.searchParams.get('response_type'), 'code');
  assert.equal(u.searchParams.get('client_id'), CLIENT_ID);
  assert.equal(u.searchParams.get('redirect_uri'), REDIRECT);
  assert.equal(u.searchParams.get('scope'), 'tweet.read tweet.write users.read offline.access');
  assert.equal(u.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(u.searchParams.get('state'), p.state);
});

test('the code is read from the redirect only when the state matches', () => {
  assert.equal(codeFromRedirect(`${REDIRECT}?state=s1&code=abc`, 's1'), 'abc');
  assert.equal(codeFromRedirect('/callback?code=abc&state=s1', 's1'), 'abc');
  assert.throws(() => codeFromRedirect(`${REDIRECT}?state=other&code=abc`, 's1'), /state does not match/);
  assert.throws(() => codeFromRedirect(`${REDIRECT}?error=access_denied&state=s1`, 's1'), /sign-in was not completed: access_denied/);
  assert.throws(() => codeFromRedirect(`${REDIRECT}?state=s1`, 's1'), /no authorization code/);
});

test('a public client sends its client ID in the body; a confidential one uses Basic auth', async () => {
  const pub = fakeX();
  const t = await codeToTokens({ code: 'abc', verifier: 'v', redirectUri: REDIRECT, clientId: CLIENT_ID, fetchImpl: pub.fetchImpl });
  assert.deepEqual(t, { accessToken: ACCESS, refreshToken: REFRESH, scopes: SCOPES, expiresIn: 7200 });
  assert.deepEqual(pub.calls[0].form, { grant_type: 'authorization_code', code: 'abc', redirect_uri: REDIRECT, code_verifier: 'v', client_id: CLIENT_ID });
  assert.equal(pub.calls[0].headers.authorization, undefined);
  assert.equal(pub.calls[0].url, 'https://api.x.com/2/oauth2/token');

  const conf = fakeX();
  await refreshTokens({ refreshToken: REFRESH, clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, fetchImpl: conf.fetchImpl });
  assert.deepEqual(conf.calls[0].form, { grant_type: 'refresh_token', refresh_token: REFRESH });
  assert.equal(conf.calls[0].headers.authorization, `Basic ${Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString('base64')}`);
});

test('a grant with no refresh token, or a missing scope, is refused', () => {
  assert.throws(() => checkGrant({ accessToken: ACCESS, scopes: SCOPES }), /no refresh token; the app must request offline\.access/);
  assert.throws(() => checkGrant({ accessToken: ACCESS, refreshToken: REFRESH, scopes: ['tweet.read', 'users.read', 'offline.access'] }), /no tweet\.write permission/);
  assert.ok(checkGrant({ accessToken: ACCESS, refreshToken: REFRESH, scopes: SCOPES }));
});

test('X errors are reported with its own text, never a token, code or secret', async () => {
  const expired = fakeX({ fail: { token: () => json({ error: 'invalid_request', error_description: 'Value passed for the authorization code was invalid.' }, 400) } });
  await assert.rejects(codeToTokens({ code: 'abc', verifier: 'v', redirectUri: REDIRECT, clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, fetchImpl: expired.fetchImpl }), (e) => {
    assert.ok(e instanceof XAuthError);
    assert.match(e.message, /trading the authorization code for tokens \(POST \/2\/oauth2\/token\) failed \(HTTP 400\): Value passed for the authorization code was invalid\./);
    assert.doesNotMatch(e.message, new RegExp(`abc|${CLIENT_SECRET}|${REFRESH}`));
    return true;
  });
  const noRead = fakeX({ fail: { me: () => json({ title: 'Unauthorized', detail: 'Unauthorized', status: 401 }, 401) } });
  await assert.rejects(whoAmI({ accessToken: ACCESS, fetchImpl: noRead.fetchImpl }), /GET \/2\/users\/me\) failed \(HTTP 401\): Unauthorized/);
});

test('whoAmI reads the username with the access token as Bearer', async () => {
  const net = fakeX();
  assert.deepEqual(await whoAmI({ accessToken: ACCESS, fetchImpl: net.fetchImpl }), { id: '42', username: 'meatlo4f' });
  assert.equal(net.calls[0].headers.authorization, `Bearer ${ACCESS}`);
});

test('a token with no expiry is stored without an expires-at annotation', async () => {
  const state = { created: null, versions: 0, setAnnotations: 0 };
  const secrets = {
    annotations: async () => (state.created ? {} : null),
    create: async (id, a) => (state.created = a),
    addVersion: async () => (state.versions += 1),
    setAnnotations: async () => (state.setAnnotations += 1),
  };
  assert.deepEqual(await storeToken({ token: REFRESH, expiresAt: null, secrets, secretId: 'social-x-refresh-token' }), { created: true });
  assert.deepEqual(state.created, {});
  assert.deepEqual(await storeToken({ token: REFRESH, expiresAt: null, secrets, secretId: 'social-x-refresh-token' }), { created: false });
  assert.equal(state.versions, 2);
  assert.equal(state.setAnnotations, 0);
});

test('the loopback listener catches the redirect, answers the browser, and stops', async () => {
  const uri = 'http://127.0.0.1:18765/callback';
  const waiting = waitForRedirect(uri);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal((await fetch('http://127.0.0.1:18765/favicon.ico')).status, 404); // other paths are ignored
  const res = await fetch(`${uri}?state=s1&code=abc`);
  assert.equal(res.status, 200);
  assert.match(await res.text(), /Signed in/);
  assert.equal(codeFromRedirect(await waiting, 's1'), 'abc');
  await assert.rejects(fetch(uri), /fetch failed/); // closed

  await assert.rejects(waitForRedirect('http://127.0.0.1:18766/callback', { waitMs: 20 }), /no answer from X within 5 minutes/);
});
