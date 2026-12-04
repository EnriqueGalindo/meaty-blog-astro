// Tests for the weekly X token refresh (SOCIAL-28). X and Secret Manager are faked.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { refreshXToken, X_FIX } from './x-refresh.mjs';
import { syncRefreshIssue, REFRESH_LABEL } from './threads-refresh.mjs';
import { issueMarker } from './github-issues.mjs';

const OLD = 'x-refresh-old';
const NEW = 'x-refresh-new';
const json = (body, status = 200) => new Response(JSON.stringify(body), { status });

function fakeX({ fail } = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, body: Object.fromEntries(init.body), auth: init.headers?.authorization });
    if (fail) return fail();
    return json({ token_type: 'bearer', expires_in: 7200, access_token: 'acc', refresh_token: NEW, scope: 'tweet.read tweet.write users.read offline.access' });
  };
  return { fetchImpl, calls };
}

function fakeSecrets() {
  const state = { versions: ['1', '2'], values: {} };
  return {
    state,
    annotations: async () => ({}),
    create: async () => assert.fail('exists'),
    async addVersion(id, value) {
      const v = String(Math.max(...state.versions.map(Number)) + 1);
      state.versions.push(v);
      state.values[v] = value;
    },
    setAnnotations: async () => assert.fail('no expiry'),
    enabledVersions: async () => [...state.versions].sort((a, b) => b - a),
    destroyVersion: async (id, v) => (state.versions = state.versions.filter((x) => x !== v)),
  };
}

const run = (net, secrets, opts = {}) =>
  refreshXToken({ readToken: async () => `${OLD}\n`, clientId: 'cid', clientSecret: 'sec', secrets, fetchImpl: net.fetchImpl, ...opts });

test('refreshes, stores the new refresh token, keeps the two newest versions, and masks every token', async () => {
  const net = fakeX();
  const secrets = fakeSecrets();
  const masked = [];
  assert.deepEqual(await run(net, secrets, { mask: (v) => masked.push(v) }), { action: 'refreshed', pruned: ['1'] });
  assert.equal(secrets.state.values['3'], NEW);
  assert.deepEqual(secrets.state.versions, ['2', '3']);
  assert.deepEqual(masked, [OLD, 'acc', NEW]);
  assert.deepEqual(net.calls[0].body, { grant_type: 'refresh_token', refresh_token: OLD });
  assert.equal(net.calls[0].auth, `Basic ${Buffer.from('cid:sec').toString('base64')}`);
});

test('--check calls X not at all and changes nothing', async () => {
  const net = fakeX();
  const secrets = fakeSecrets();
  assert.deepEqual(await run(net, secrets, { checkOnly: true }), { action: 'would-refresh' });
  assert.deepEqual(net.calls, []);
  assert.deepEqual(secrets.state.versions, ['1', '2']);
});

test('a refused refresh, a missing token or client ID fails without touching the secret or naming a token', async () => {
  const secrets = fakeSecrets();
  const refused = fakeX({ fail: () => json({ error: 'invalid_request', error_description: 'Value passed for the token was invalid.' }, 400) });
  await assert.rejects(run(refused, secrets), (e) => {
    assert.match(e.message, /refreshing the X token \(POST \/2\/oauth2\/token\) failed \(HTTP 400\): Value passed for the token was invalid\./);
    assert.doesNotMatch(e.message, new RegExp(`${OLD}|${NEW}|sec`));
    return true;
  });
  assert.deepEqual(secrets.state.versions, ['1', '2']);
  await assert.rejects(run(fakeX(), secrets, { readToken: async () => null }), /social-x-refresh-token does not exist or is empty/);
  await assert.rejects(run(fakeX(), secrets, { clientId: undefined }), /X_CLIENT_ID is not set/);
});

test('an X failure opens its own issue, separate from Threads, with the sign-in fix', async () => {
  const issues = [];
  const github = {
    listOpenIssues: async (label) => issues.filter((i) => i.state === 'open' && i.labels.includes(label)),
    createIssue: async ({ title, body, labels }) => {
      const i = { number: issues.length + 1, title, body, labels, state: 'open' };
      issues.push(i);
      return i;
    },
    updateIssue: async (n, f) => Object.assign(issues.find((i) => i.number === n), f),
    comment: async () => {},
  };
  const runUrl = 'https://github.com/o/r/actions/runs/1';
  await syncRefreshIssue({ error: new Error('Threads broke'), github, runUrl });
  const x = await syncRefreshIssue({ error: new Error('X broke'), github, runUrl, secretId: 'social-x-refresh-token', platform: 'X', fix: X_FIX });
  assert.deepEqual(x, { action: 'opened', number: 2 });
  assert.equal(issues[1].title, 'X token refresh failed');
  assert.match(issues[1].body, /pnpm social:x-auth/);
  assert.ok(issues[1].body.endsWith(issueMarker(REFRESH_LABEL, 'social-x-refresh-token')));
  assert.equal(issues[0].title, 'Threads token refresh failed');

  // A good X run closes only the X issue.
  assert.deepEqual(await syncRefreshIssue({ github, runUrl, secretId: 'social-x-refresh-token', platform: 'X' }), { action: 'closed', number: 2 });
  assert.equal(issues[0].state, 'open');
});
