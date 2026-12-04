// Tests for the private panel's IAP check and page (SOCIAL-37). No network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { verifyIapJwt, iapKeys, IAP_ISSUER } from './iap.mjs';
import { handle, page } from './server.mjs';

const AUD = '/projects/123/locations/us-central1/services/meatyblog-panel';
const NOW = Date.parse('2026-12-04T12:00:00Z');
const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const other = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');

function token(claims = {}, { key = privateKey, kid = 'k1', alg = 'ES256' } = {}) {
  const h = b64({ alg, kid, typ: 'JWT' });
  const t = Math.floor(NOW / 1000);
  const p = b64({ iss: IAP_ISSUER, aud: AUD, iat: t - 10, exp: t + 600, email: 'me@example.com', sub: 'accounts.google.com:1', ...claims });
  const s = sign('sha256', Buffer.from(`${h}.${p}`), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url');
  return `${h}.${p}.${s}`;
}
const keyFor = async (kid) => (kid === 'k1' ? publicKey : undefined);
const check = (t) => verifyIapJwt(t, { audience: AUD, keyFor, now: () => NOW });

test('a valid IAP token gives the email and subject', async () => {
  assert.deepEqual(await check(token()), { email: 'me@example.com', sub: 'accounts.google.com:1' });
});

test('a forged, foreign, stale or misaddressed token is refused', async () => {
  await assert.rejects(check(undefined), /no IAP token/);
  await assert.rejects(check(token({}, { key: other.privateKey })), /bad signature/);
  await assert.rejects(check(token({}, { kid: 'nope' })), /unknown signing key/);
  await assert.rejects(check(token({}, { alg: 'HS256' })), /unexpected algorithm/);
  await assert.rejects(check(token({ aud: '/projects/999/locations/us-central1/services/x' })), /wrong audience/);
  await assert.rejects(check(token({ iss: 'https://evil.example' })), /wrong issuer/);
  await assert.rejects(check(token({ exp: Math.floor(NOW / 1000) - 120 })), /expired/);
  await assert.rejects(check(token({ email: undefined })), /no email/);
});

test('IAP keys are fetched once and cached by kid', async () => {
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'ES256' };
  let fetches = 0;
  const keys = iapKeys({ fetchImpl: async () => (fetches++, new Response(JSON.stringify({ keys: [jwk] }))) });
  assert.ok(await keys('k1'));
  assert.ok(await keys('k1'));
  assert.equal(fetches, 1);
});

const req = (url = '/', headers = { 'x-goog-iap-jwt-assertion': 'tok' }) => ({ method: 'GET', url, headers });
const opts = (email) => ({ audience: AUD, allowed: 'Me@Example.com', verifyToken: async () => ({ email, sub: 's' }) });

test('only the allowed account sees the page; everyone else gets nothing', async () => {
  const ok = await handle(req(), { ...opts('me@example.com'), store: { read: async () => ({ value: null, generation: '0' }) } });
  assert.equal(ok.status, 200);
  assert.match(ok.body, /Signed in as me@example\.com/);
  assert.equal((await handle(req(), opts('someone@else.com'))).status, 403);
  assert.equal((await handle(req(), { ...opts('x'), verifyToken: async () => { throw new Error('bad'); } })).status, 401);
  assert.equal((await handle(req('/admin'), opts('me@example.com'))).status, 404);
  assert.equal((await handle(req(), { audience: undefined, allowed: undefined })).status, 500);
});

test('the page escapes what it shows and asks not to be indexed', () => {
  const html = page({ email: '<script>x</script>', data: { replies: [], ideas: [], saved: [] } });
  assert.doesNotMatch(html, /<script>x/);
  assert.match(html, /noindex/);
});
