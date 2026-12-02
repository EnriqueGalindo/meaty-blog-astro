import { test } from 'node:test';
import assert from 'node:assert/strict';
import { refreshThreadsToken, syncRefreshIssue, REFRESH_LABEL, KEEP_VERSIONS } from './threads-refresh.mjs';
import { TOKEN_SECRET, secretManagerWriter, refreshLongLived } from './threads-token.mjs';
import { issueMarker } from './github-issues.mjs';

const OLD = 'THold-token-value';
const NEW = 'THnew-token-value';
const NOW = new Date('2027-01-10T12:00:00Z');
const sec = (iso) => Date.parse(iso) / 1000;
const json = (body, status = 200) => new Response(JSON.stringify(body), { status });

/** Fake Threads: debug_token answers `debug`, refresh answers `refresh`. */
function fakeThreads({ debug = {}, refresh } = {}) {
  const calls = [];
  const fetchImpl = async (url) => {
    const u = new URL(url);
    calls.push(u);
    if (u.pathname === '/v1.0/debug_token') {
      return json({ data: { is_valid: true, issued_at: sec('2027-01-01T00:00:00Z'), expires_at: sec('2027-03-02T00:00:00Z'), ...debug } });
    }
    if (u.pathname === '/refresh_access_token') return refresh ? refresh() : json({ access_token: NEW, token_type: 'bearer', expires_in: 5184000 });
    return json({ error: { message: 'no route' } }, 404);
  };
  return { fetchImpl, calls };
}

/** Fake Secret Manager for the one token secret, with versions. */
function fakeSecrets(versions = ['1']) {
  const state = { annotations: { 'expires-at': '2027-03-02T00:00:00Z' }, versions: [...versions], values: {}, destroyed: [] };
  return {
    state,
    async annotations() {
      return state.annotations;
    },
    async create() {
      throw new Error('should not create');
    },
    async addVersion(id, value) {
      const v = String(Math.max(0, ...state.versions.map(Number)) + 1);
      state.versions.push(v);
      state.values[v] = value;
    },
    async setAnnotations(id, a) {
      state.annotations = a;
    },
    async enabledVersions() {
      return [...state.versions].sort((a, b) => Number(b) - Number(a));
    },
    async destroyVersion(id, v) {
      state.destroyed.push(v);
      state.versions = state.versions.filter((x) => x !== v);
    },
  };
}

const run = (net, secrets, opts = {}) =>
  refreshThreadsToken({ readToken: async () => `${OLD}\n`, secrets, fetchImpl: net.fetchImpl, now: () => NOW, ...opts });

test('refreshes, stores the new token with its expiry, and keeps only the newest versions', async () => {
  const net = fakeThreads();
  const secrets = fakeSecrets(['1', '2', '3']);
  const masked = [];
  const r = await run(net, secrets, { mask: (v) => masked.push(v) });
  assert.equal(r.action, 'refreshed');
  assert.equal(r.expiresAt.toISOString(), '2027-03-11T12:00:00.000Z'); // now + 60 days
  assert.equal(secrets.state.values['4'], NEW);
  assert.equal(secrets.state.annotations['expires-at'], '2027-03-11T12:00:00Z');
  assert.deepEqual(r.pruned, ['2', '1']);
  assert.deepEqual(secrets.state.versions.sort(), ['3', '4']);
  assert.equal(secrets.state.versions.length, KEEP_VERSIONS);
  assert.deepEqual(masked, [OLD, NEW]); // both masked, old first
  const refreshCall = net.calls.find((u) => u.pathname === '/refresh_access_token');
  assert.equal(refreshCall.searchParams.get('grant_type'), 'th_refresh_token');
});

test('a token less than a day old is skipped, and --check changes nothing', async () => {
  const young = fakeThreads({ debug: { issued_at: sec('2027-01-10T01:00:00Z') } });
  const s1 = fakeSecrets();
  const r1 = await run(young, s1);
  assert.equal(r1.action, 'skipped');
  assert.match(r1.reason, /less than a day old/);
  assert.equal(young.calls.some((u) => u.pathname === '/refresh_access_token'), false);

  const check = fakeThreads();
  const s2 = fakeSecrets();
  const r2 = await run(check, s2, { checkOnly: true });
  assert.equal(r2.action, 'would-refresh');
  assert.equal(check.calls.some((u) => u.pathname === '/refresh_access_token'), false);
  assert.deepEqual(s2.state.versions, ['1']);
});

test('an invalid token or a refused refresh fails without touching the secret, and never names the token', async () => {
  const s1 = fakeSecrets();
  await assert.rejects(run(fakeThreads({ debug: { is_valid: false } }), s1), /no longer valid/);
  assert.deepEqual(s1.state.versions, ['1']);

  const s2 = fakeSecrets();
  const refused = fakeThreads({ refresh: () => json({ error: { message: 'Session has expired', code: 190 } }, 400) });
  await assert.rejects(run(refused, s2), (e) => {
    assert.match(e.message, /refreshing the token \(GET \/refresh_access_token\) failed \(HTTP 400\): Session has expired/);
    assert.doesNotMatch(e.message, new RegExp(`${OLD}|${NEW}`));
    return true;
  });
  assert.deepEqual(s2.state.versions, ['1']);

  await assert.rejects(
    refreshThreadsToken({ readToken: async () => null, secrets: fakeSecrets(), fetchImpl: fakeThreads().fetchImpl }),
    /social-threads-access-token does not exist or is empty/
  );
});

test('refreshLongLived returns a new token and its expiry', async () => {
  const r = await refreshLongLived({ token: OLD, fetchImpl: fakeThreads().fetchImpl, now: () => NOW });
  assert.equal(r.accessToken, NEW);
  assert.equal(r.expiresAt.toISOString(), '2027-03-11T12:00:00.000Z');
});

function fakeGithub(issues = []) {
  let next = 10;
  return {
    issues,
    async listOpenIssues(label) {
      return issues.filter((i) => i.state === 'open' && i.labels.includes(label));
    },
    async createIssue({ title, body, labels }) {
      const i = { number: next++, title, body, labels, state: 'open', comments: [] };
      issues.push(i);
      return i;
    },
    async updateIssue(n, f) {
      Object.assign(issues.find((i) => i.number === n), f);
    },
    async comment(n, body) {
      issues.find((i) => i.number === n).comments.push(body);
    },
  };
}

test('a failure opens one issue with how to fix it, a repeat comments, and a good run closes it', async () => {
  const gh = fakeGithub();
  const runUrl = 'https://github.com/o/r/actions/runs/1';
  assert.deepEqual(await syncRefreshIssue({ error: new Error('Session has expired'), github: gh, runUrl }), { action: 'opened', number: 10 });
  const issue = gh.issues[0];
  assert.equal(issue.title, 'Threads token refresh failed');
  assert.deepEqual(issue.labels, [REFRESH_LABEL]);
  assert.match(issue.body, /~~~\nSession has expired\n~~~/);
  assert.match(issue.body, /pnpm social:threads-auth --long-lived/);
  assert.ok(issue.body.endsWith(issueMarker(REFRESH_LABEL, TOKEN_SECRET)));

  assert.deepEqual(await syncRefreshIssue({ error: new Error('still broken'), github: gh, runUrl }), { action: 'updated', number: 10 });
  assert.equal(gh.issues.length, 1);

  assert.deepEqual(await syncRefreshIssue({ github: gh, runUrl, now: () => NOW }), { action: 'closed', number: 10 });
  assert.equal(issue.state, 'closed');
  assert.equal(await syncRefreshIssue({ github: gh, runUrl }), null);
});

test('the writer lists enabled versions newest first and destroys by version', async () => {
  const calls = [];
  const auth = {
    getClient: async () => ({
      request: async ({ url, method }) => {
        calls.push(`${method} ${url}`);
        if (method === 'GET') {
          return url.includes('pageToken=p2')
            ? { data: { versions: [{ name: 'projects/p/secrets/s/versions/2' }] } }
            : { data: { versions: [{ name: 'projects/p/secrets/s/versions/10' }, { name: 'projects/p/secrets/s/versions/3' }], nextPageToken: 'p2' } };
        }
        return { data: {} };
      },
    }),
  };
  const w = secretManagerWriter({ project: 'demo', auth });
  assert.deepEqual(await w.enabledVersions('s'), ['10', '3', '2']);
  await w.destroyVersion('s', '2');
  assert.match(calls[0], /^GET https:\/\/secretmanager\.googleapis\.com\/v1\/projects\/demo\/secrets\/s\/versions\?filter=state%3AENABLED&pageSize=100$/);
  assert.equal(calls.at(-1), 'POST https://secretmanager.googleapis.com/v1/projects/demo/secrets/s/versions/2:destroy');
});
