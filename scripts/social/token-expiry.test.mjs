import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  assess,
  githubIssues,
  issueContent,
  marker,
  parseExpiry,
  platformOf,
  secretAnnotationsReader,
  syncIssues,
  ISSUE_LABEL,
} from './token-expiry.mjs';

const NOW = new Date('2027-03-01T12:00:00Z');
const LI = 'social-linkedin-access-token';
const TH = 'social-threads-access-token';
const BS = 'social-bluesky-app-password';
const expiring = (id, date) => ({ secretId: id, annotations: { 'expires-at': date } });

/** An in-memory GitHub with just the calls syncIssues makes. */
function fakeGithub(issues = []) {
  let next = 100;
  const calls = [];
  return {
    issues,
    calls,
    async listOpenIssues() {
      return issues.filter((i) => i.state === 'open');
    },
    async createIssue({ title, body, labels }) {
      calls.push('create');
      const issue = { number: next++, title, body, labels, state: 'open', comments: [] };
      issues.push(issue);
      return issue;
    },
    async updateIssue(n, fields) {
      calls.push(`update #${n}`);
      Object.assign(issues.find((i) => i.number === n), fields);
    },
    async comment(n, body) {
      calls.push(`comment #${n}`);
      issues.find((i) => i.number === n).comments.push(body);
    },
  };
}

test('parseExpiry takes an ISO date or a zoned timestamp and nothing else', () => {
  assert.equal(parseExpiry('2027-03-10').toISOString(), '2027-03-10T00:00:00.000Z');
  assert.equal(parseExpiry('2027-03-10T08:30:00+02:00').toISOString(), '2027-03-10T06:30:00.000Z');
  assert.equal(parseExpiry(' 2027-03-10 ').toISOString(), '2027-03-10T00:00:00.000Z');
  for (const bad of ['', 'soon', '03/10/2027', '2027-02-30', '2027-03-10T08:30:00', '1712345678']) {
    assert.throws(() => parseExpiry(bad), /expires-at must be an ISO 8601 date/, bad);
  }
});

test('platformOf names the platform from the secret ID', () => {
  assert.equal(platformOf(LI), 'LinkedIn');
  assert.equal(platformOf(BS), 'Bluesky');
  assert.equal(platformOf('social-mastodon-token'), 'mastodon');
});

test('assess: within 14 days is due, expired is due and says so, later or unset is fine', () => {
  const r = assess(
    [
      expiring(LI, '2027-03-10'), // 9 days
      expiring(TH, '2027-02-20'), // expired
      expiring('social-x-api-key', '2027-04-30'), // far away
      { secretId: BS, annotations: {} }, // no expiry recorded
      { secretId: 'social-gone-token', annotations: null }, // does not exist
      expiring('social-bad-token', 'next week'),
    ],
    { now: NOW }
  );
  assert.deepEqual(
    r.due.map(({ secretId, platform, expired, daysLeft }) => ({ secretId, platform, expired, daysLeft })),
    [
      { secretId: LI, platform: 'LinkedIn', expired: false, daysLeft: 9 },
      { secretId: TH, platform: 'Threads', expired: true, daysLeft: 0 },
    ]
  );
  assert.deepEqual(r.fine.map((s) => [s.secretId, s.expiresAt && s.expiresAt.toISOString().slice(0, 10)]), [
    ['social-x-api-key', '2027-04-30'],
    [BS, null],
  ]);
  assert.deepEqual(r.missing, ['social-gone-token']);
  assert.equal(r.errors.length, 1);
  assert.match(r.errors[0].message, /next week/);
});

test('assess: the window edge is exactly 14 days', () => {
  const at = (ms) => [{ secretId: LI, annotations: { 'expires-at': new Date(NOW.getTime() + ms).toISOString() } }];
  const DAY = 24 * 60 * 60 * 1000;
  assert.equal(assess(at(14 * DAY), { now: NOW }).due.length, 1);
  assert.equal(assess(at(14 * DAY + 1000), { now: NOW }).due.length, 0);
  assert.equal(assess(at(0), { now: NOW }).due[0].expired, true);
});

test('the issue names the platform, the date and how to renew, and carries its marker', () => {
  const [soon] = assess([expiring(LI, '2027-03-02')], { now: NOW }).due;
  const a = issueContent(soon);
  assert.equal(a.title, `Token expiring: LinkedIn (${LI}) on 2027-03-02`);
  assert.match(a.body, /expires on 2027-03-02\*\*, in 1 day\./);
  assert.match(a.body, new RegExp(`gcloud secrets versions add ${LI} --project meatyblog --data-file -`));
  assert.match(a.body, new RegExp(`gcloud secrets update ${LI} --project meatyblog --update-annotations expires-at=YYYY-MM-DD`));
  assert.match(a.body, /README\.md#token-expiry/);
  assert.ok(a.body.endsWith(marker(LI)));

  const [gone] = assess([expiring(TH, '2027-02-20')], { now: NOW }).due;
  const b = issueContent(gone);
  assert.equal(b.title, `Token expired: Threads (${TH}) on 2027-02-20`);
  assert.match(b.body, /expired on 2027-02-20\*\*\. Posts to Threads fail until it is renewed\./);
});

test('syncIssues opens one issue per due secret and never a duplicate', async () => {
  const gh = fakeGithub();
  const r = assess([expiring(LI, '2027-03-10'), expiring(TH, '2027-02-20')], { now: NOW });
  const first = await syncIssues(r, gh);
  assert.deepEqual(first.map((a) => [a.action, a.secretId]), [['opened', LI], ['opened', TH]]);
  assert.deepEqual(gh.issues[0].labels, [ISSUE_LABEL]);

  const again = await syncIssues(r, gh);
  assert.deepEqual(again.map((a) => a.action), ['kept', 'kept']);
  assert.equal(gh.issues.length, 2);
  assert.deepEqual(gh.calls, ['create', 'create']);
});

test('syncIssues marks an open warning expired once, when the date passes', async () => {
  const gh = fakeGithub();
  await syncIssues(assess([expiring(LI, '2027-03-10')], { now: NOW }), gh);
  const later = new Date('2027-03-11T00:00:00Z');
  const r = assess([expiring(LI, '2027-03-10')], { now: later });
  assert.deepEqual((await syncIssues(r, gh)).map((a) => a.action), ['marked expired']);
  assert.match(gh.issues[0].title, /^Token expired: LinkedIn/);
  assert.deepEqual(gh.issues[0].comments, ['This token has now expired (2027-03-10).']);
  assert.deepEqual((await syncIssues(r, gh)).map((a) => a.action), ['kept']);
  assert.equal(gh.issues.length, 1);
});

test('syncIssues closes the issue once a renewal records a later date, or the expiry is removed', async () => {
  const gh = fakeGithub();
  await syncIssues(assess([expiring(LI, '2027-03-10'), expiring(TH, '2027-03-05')], { now: NOW }), gh);
  const renewed = assess([expiring(LI, '2027-05-09'), { secretId: TH, annotations: {} }], { now: NOW });
  assert.deepEqual((await syncIssues(renewed, gh)).map((a) => [a.action, a.secretId]), [['closed', LI], ['closed', TH]]);
  assert.deepEqual(gh.issues.map((i) => i.state), ['closed', 'closed']);
  assert.deepEqual(gh.issues[0].comments, [`Renewed: \`${LI}\` now expires on 2027-05-09. Closing.`]);
  assert.match(gh.issues[1].comments[0], /no longer records an expiry date/);
});

test('syncIssues leaves alone issues it cannot vouch for', async () => {
  const unrelated = { number: 1, title: 'Something else', body: 'no marker here', state: 'open', comments: [] };
  const gh = fakeGithub([unrelated]);
  await syncIssues(assess([expiring(LI, '2027-03-10')], { now: NOW }), gh);
  // The secret now cannot be read or is malformed: its issue stays as it is.
  const unreadable = assess([expiring(LI, 'garbage'), { secretId: TH, annotations: null }], { now: NOW });
  assert.deepEqual(await syncIssues(unreadable, gh), []);
  assert.deepEqual(gh.issues.map((i) => i.state), ['open', 'open']);
  assert.deepEqual(unrelated.comments, []);
});

test('the annotations reader asks for secret metadata, never a version', async () => {
  const urls = [];
  const auth = (handler) => ({
    getClient: async () => ({ request: async ({ url }) => (urls.push(url), handler()) }),
  });
  const read = secretAnnotationsReader({ project: 'demo', auth: auth(() => ({ data: { annotations: { 'expires-at': '2027-03-10' } } })) });
  assert.deepEqual(await read(LI), { 'expires-at': '2027-03-10' });
  assert.equal(urls[0], `https://secretmanager.googleapis.com/v1/projects/demo/secrets/${LI}`);
  assert.doesNotMatch(urls[0], /versions|:access/);

  assert.deepEqual(await secretAnnotationsReader({ auth: auth(() => ({ data: {} })) })(BS), {});
  const notFound = () => {
    throw Object.assign(new Error('404'), { response: { status: 404, data: {} } });
  };
  assert.equal(await secretAnnotationsReader({ auth: auth(notFound) })(BS), null);
});

test('githubIssues lists labelled open issues without pull requests, authenticated', async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({ url, init });
    return new Response(JSON.stringify([{ number: 1, title: 'a', body: '' }, { number: 2, title: 'pr', pull_request: {} }]));
  };
  const gh = githubIssues({ repo: 'o/r', token: 'tok', fetchImpl });
  assert.deepEqual((await gh.listOpenIssues()).map((i) => i.number), [1]);
  assert.equal(seen[0].url, `https://api.github.com/repos/o/r/issues?state=open&labels=${ISSUE_LABEL}&per_page=100`);
  assert.equal(seen[0].init.headers.authorization, 'Bearer tok');

  const failing = githubIssues({ repo: 'o/r', token: 'tok', fetchImpl: async () => new Response('nope', { status: 403 }) });
  await assert.rejects(failing.createIssue({ title: 't', body: 'b', labels: [] }), /GitHub POST \/issues failed \(HTTP 403\)/);
});
