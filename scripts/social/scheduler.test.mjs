// Tests for the Cloud Scheduler setup (SOCIAL-29). GitHub and Google are faked.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JOBS, REPO, checkGithubToken, cloudScheduler, dispatchWorkflow, jobResource } from './scheduler.mjs';
import { SOCIAL_SECRETS, issueContent, assess, platformOf } from './token-expiry.mjs';
import { CREDENTIALS, GITHUB_DISPATCH_SECRET } from './credentials.mjs';

const TOKEN = 'github_pat_test_value';

const githubAnswer = (status, headers = {}) => async (url, init) => {
  githubAnswer.last = { url, init };
  return new Response(status === 204 ? null : '{}', { status, headers });
};

test('a token GitHub accepts comes back with its expiry from the response header', async () => {
  const r = await checkGithubToken({ token: TOKEN, fetchImpl: githubAnswer(200, { 'github-authentication-token-expiration': '2027-12-03 05:00:00 UTC' }) });
  assert.equal(r.expiresAt.toISOString(), '2027-12-03T05:00:00.000Z');
  assert.equal(githubAnswer.last.url, `https://api.github.com/repos/${REPO}/actions/workflows`);
  assert.equal(githubAnswer.last.init.headers.authorization, `Bearer ${TOKEN}`);
  assert.deepEqual(await checkGithubToken({ token: TOKEN, fetchImpl: githubAnswer(200) }), { expiresAt: null });
});

test('a refused token, or one without access to the repository, is reported without the token', async () => {
  await assert.rejects(checkGithubToken({ token: TOKEN, fetchImpl: githubAnswer(401) }), /does not accept this token/);
  await assert.rejects(checkGithubToken({ token: TOKEN, fetchImpl: githubAnswer(404) }), (e) => {
    assert.match(e.message, /cannot see EnriqueGalindo\/meaty-blog-astro's workflows: give it access .* Actions read and write/);
    assert.doesNotMatch(e.message, new RegExp(TOKEN));
    return true;
  });
});

test('each job dispatches its workflow on main, in UTC, matching the workflow files', async () => {
  const { readFile } = await import('node:fs/promises');
  for (const job of JOBS) {
    const r = jobResource(job, { token: TOKEN, project: 'demo' });
    assert.equal(r.name, `projects/demo/locations/us-central1/jobs/${job.id}`);
    assert.equal(r.timeZone, 'Etc/UTC');
    assert.equal(r.httpTarget.httpMethod, 'POST');
    assert.equal(r.httpTarget.uri, `https://api.github.com/repos/${REPO}/actions/workflows/${job.workflow}/dispatches`);
    assert.equal(r.httpTarget.headers.Authorization, `Bearer ${TOKEN}`);
    assert.deepEqual(JSON.parse(Buffer.from(r.httpTarget.body, 'base64').toString()), { ref: 'main' });
    // The timer is the workflow's own schedule, so both agree if GitHub's ever fires.
    const yml = await readFile(new URL(`../../.github/workflows/${job.workflow}`, import.meta.url), 'utf8');
    assert.match(yml, new RegExp(`cron: '${job.schedule.replace(/\*/g, '\\*')}'`));
  }
  assert.deepEqual(JOBS.map((j) => j.id), ['social-publish', 'social-token-expiry', 'social-token-refresh', 'signals-collect']);
});

/** A fake Google API client recording calls; `jobs` holds existing job IDs. */
function fakeGoogle({ jobs = [], opDoneAfter = 1 } = {}) {
  const calls = [];
  let polls = 0;
  const client = {
    async request({ url, method, data }) {
      calls.push({ method, url, data });
      if (url.includes('serviceusage')) {
        if (method === 'POST') return { data: { name: 'operations/op1', done: false } };
        polls += 1;
        return { data: { name: 'operations/op1', done: polls >= opDoneAfter } };
      }
      if (method === 'GET') {
        const id = url.split('/').pop();
        if (jobs.includes(id)) return { data: { name: id } };
        const e = new Error('not found');
        e.response = { status: 404, data: { error: { message: 'Job not found.' } } };
        throw e;
      }
      return { data: {} };
    },
  };
  return { calls, auth: { getClient: async () => client } };
}

test('setup enables the API, creates missing jobs, updates existing ones, and can run one', async () => {
  const g = fakeGoogle({ jobs: ['social-publish'] });
  const s = cloudScheduler({ project: 'demo', auth: g.auth, sleep: async () => {} });
  await s.enable();
  assert.equal(g.calls[0].url, 'https://serviceusage.googleapis.com/v1/projects/demo/services/cloudscheduler.googleapis.com:enable');
  assert.equal(g.calls[1].url, 'https://serviceusage.googleapis.com/v1/operations/op1');

  assert.equal(await s.upsert(jobResource(JOBS[0], { token: TOKEN, project: 'demo' })), 'updated');
  assert.equal(await s.upsert(jobResource(JOBS[1], { token: TOKEN, project: 'demo' })), 'created');
  const base = 'https://cloudscheduler.googleapis.com/v1/projects/demo/locations/us-central1/jobs';
  assert.ok(g.calls.some((c) => c.method === 'PATCH' && c.url.startsWith(`${base}/social-publish?updateMask=`)));
  assert.ok(g.calls.some((c) => c.method === 'POST' && c.url === base && c.data.name.endsWith('/social-token-expiry')));

  await s.run('social-publish');
  assert.equal(g.calls.at(-1).url, `${base}/social-publish:run`);
});

test('the GitHub token is checked for expiry but is not a credential CI reads', () => {
  assert.ok(SOCIAL_SECRETS.includes(GITHUB_DISPATCH_SECRET));
  assert.equal(Object.values(CREDENTIALS).includes(GITHUB_DISPATCH_SECRET), false);
  assert.equal(platformOf(GITHUB_DISPATCH_SECRET), 'GitHub');
  const [due] = assess([{ secretId: GITHUB_DISPATCH_SECRET, annotations: { 'expires-at': '2027-03-02' } }], { now: new Date('2027-03-01T00:00:00Z') }).due;
  const { title, body } = issueContent(due);
  assert.match(title, /Token expiring: GitHub \(social-github-dispatch-token\)/);
  assert.match(body, /```bash\npnpm social:scheduler-setup\n```/);
  assert.match(body, /README\.md#cloud-scheduler/);
});

test('the setup proves the token can start a workflow, and names the fix when it cannot', async () => {
  await dispatchWorkflow({ token: TOKEN, fetchImpl: githubAnswer(204) });
  assert.equal(githubAnswer.last.url, `https://api.github.com/repos/${REPO}/actions/workflows/social-access-check.yml/dispatches`);
  assert.equal(githubAnswer.last.init.method, 'POST');
  assert.deepEqual(JSON.parse(githubAnswer.last.init.body), { ref: 'main' });
  await assert.rejects(dispatchWorkflow({ token: TOKEN, fetchImpl: githubAnswer(403) }), /can read the workflows but not start them: set its Actions permission to "Read and write"/);
});
