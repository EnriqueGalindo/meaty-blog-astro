// Tests for the Threads adapter (SOCIAL-21). Everything is faked: a fake
// Threads API behind fetch, credentials from a fake env or secret reader.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createThreadsAdapter, linksIn, MAX_LINKS } from './threads.mjs';
import { createCredentials } from '../credentials.mjs';

const TOKEN = 'THtest-token-value';
const POST = { slug: 'my-post', text: 'New post: how much model fits on a 16 GB Mac?', url: 'https://meaty.blog/posts/my-post/' };
const json = (body, status = 200) => new Response(JSON.stringify(body), { status });

/**
 * A fake Threads API. `statuses` is the sequence of container statuses the
 * poll returns. `fail` maps a step name to an error response.
 */
function fakeThreads({ statuses = ['FINISHED'], fail = {}, permalink = 'https://www.threads.com/@meat.lo4f/post/ABC' } = {}) {
  const calls = [];
  let polls = 0;
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const call = { method: init.method, path: u.pathname, query: u.search, auth: init.headers?.authorization, form: init.body ? Object.fromEntries(init.body) : undefined };
    calls.push(call);
    const step =
      u.pathname === '/v1.0/me' ? 'me'
      : u.pathname === '/v1.0/42/threads' ? 'create'
      : u.pathname === '/v1.0/c1' ? 'status'
      : u.pathname === '/v1.0/42/threads_publish' ? 'publish'
      : u.pathname === '/v1.0/m1' ? 'permalink'
      : 'unknown';
    if (fail[step]) return fail[step]();
    switch (step) {
      case 'me':
        return json({ id: '42', username: 'meat.lo4f' });
      case 'create':
        return json({ id: 'c1' });
      case 'status':
        return json({ status: statuses[Math.min(polls++, statuses.length - 1)] });
      case 'publish':
        return json({ id: 'm1' });
      case 'permalink':
        return json({ permalink, id: 'm1' });
      default:
        return json({ error: { message: `no route ${u.pathname}` } }, 404);
    }
  };
  return { fetchImpl, calls };
}

const adapterOn = (net, { env = { THREADS_ACCESS_TOKEN: TOKEN }, readSecret = async () => null, ...rest } = {}) =>
  createThreadsAdapter({
    env,
    fetchImpl: net.fetchImpl,
    credentials: createCredentials({ env, readSecret }),
    sleep: async () => {},
    ...rest,
  });

test('publishes the text with the post as its link attachment, and returns the permalink and id', async () => {
  const net = fakeThreads();
  const result = await adapterOn(net).publish(POST);
  assert.deepEqual(result, { url: 'https://www.threads.com/@meat.lo4f/post/ABC', id: 'm1' });
  assert.deepEqual(
    net.calls.map((c) => `${c.method} ${c.path}`),
    ['GET /v1.0/me', 'POST /v1.0/42/threads', 'GET /v1.0/c1', 'POST /v1.0/42/threads_publish', 'GET /v1.0/m1']
  );
  assert.deepEqual(net.calls[1].form, { media_type: 'TEXT', text: POST.text, link_attachment: POST.url });
  assert.deepEqual(net.calls[3].form, { creation_id: 'c1' });
});

test('the token goes in the Authorization header, never in a URL', async () => {
  const net = fakeThreads();
  await adapterOn(net).publish(POST);
  for (const c of net.calls) {
    assert.equal(c.auth, `Bearer ${TOKEN}`);
    assert.doesNotMatch(c.query + c.path, new RegExp(TOKEN));
  }
});

test('waits for the container to finish, and gives up on ERROR or after the time limit', async () => {
  const slow = fakeThreads({ statuses: ['IN_PROGRESS', 'IN_PROGRESS', 'FINISHED'] });
  await adapterOn(slow).publish(POST);
  assert.equal(slow.calls.filter((c) => c.path === '/v1.0/c1').length, 3);

  const broken = fakeThreads({ statuses: ['IN_PROGRESS', 'ERROR'] });
  await assert.rejects(adapterOn(broken).publish(POST), /could not prepare the post \(ERROR\)/);
  assert.equal(broken.calls.some((c) => c.path === '/v1.0/42/threads_publish'), false);

  const stuck = fakeThreads({ statuses: ['IN_PROGRESS'] });
  await assert.rejects(adapterOn(stuck, { pollForMs: 0 }).publish(POST), /not ready after 0 s \(status IN_PROGRESS\)/);
  assert.equal(stuck.calls.some((c) => c.path === '/v1.0/42/threads_publish'), false);
});

test('a failure names the step and the Threads error, never the token or the text', async () => {
  const expired = fakeThreads({
    fail: { me: () => json({ error: { message: 'Error validating access token: Session has expired', code: 190 } }, 400) },
  });
  await assert.rejects(adapterOn(expired).publish(POST), (e) => {
    assert.match(e.message, /checking the Threads account \(GET \/me\) failed \(HTTP 400: Error validating access token: Session has expired\)/);
    assert.doesNotMatch(e.message, new RegExp(TOKEN));
    return true;
  });

  const refused = fakeThreads({
    fail: { create: () => json({ error: { message: 'Invalid parameter', error_user_msg: 'The post has too many links.' } }, 400) },
  });
  await assert.rejects(adapterOn(refused).publish(POST), (e) => {
    assert.match(e.message, /creating the post \(POST \/threads\) failed \(HTTP 400: Invalid parameter — The post has too many links\.\)/);
    assert.doesNotMatch(e.message, /how much model/);
    return true;
  });
});

test('once published, a failed permalink read still returns success', async () => {
  const net = fakeThreads({ fail: { permalink: () => json({ error: { message: 'temporarily unavailable' } }, 500) } });
  assert.deepEqual(await adapterOn(net).publish(POST), { url: 'https://www.threads.com/@meat.lo4f', id: 'm1' });
});

test('more than 5 links is refused before any call to Threads', async () => {
  const text = Array.from({ length: MAX_LINKS }, (_, i) => `https://example.com/${i}`).join(' ');
  assert.equal(linksIn(text, POST.url).length, 6);
  assert.equal(linksIn(`see ${POST.url}`, POST.url).length, 1); // the attachment counts once
  const net = fakeThreads();
  await assert.rejects(adapterOn(net).publish({ ...POST, text }), /would carry 6 links; Threads allows 5/);
  assert.deepEqual(net.calls, []);
});

test('missing credentials fail before any call, naming where to put them', async () => {
  const net = fakeThreads();
  await assert.rejects(adapterOn(net, { env: {} }).publish(POST), /set THREADS_ACCESS_TOKEN in \.env, or store Secret Manager secret social-threads-access-token/);
  assert.deepEqual(net.calls, []);
});

test('the token can come from Secret Manager', async () => {
  const net = fakeThreads();
  const adapter = adapterOn(net, { env: {}, readSecret: async (id) => (id === 'social-threads-access-token' ? `${TOKEN}\n` : null) });
  await adapter.publish(POST);
  assert.equal(net.calls[0].auth, `Bearer ${TOKEN}`);
});

test('the dry-run preview shows the account and link, and posts nothing', async () => {
  const net = fakeThreads();
  const fields = await adapterOn(net).preview(POST);
  assert.deepEqual(fields, {
    token: 'found in the environment (.env)',
    account: '@meat.lo4f',
    'link attachment': `${POST.url} (Threads builds the preview from its Open Graph tags)`,
    links: '1 of 5 allowed',
    'topic tag': '(none; add `tag:` to the draft to file it under a topic)',
  });
  assert.deepEqual(net.calls.map((c) => `${c.method} ${c.path}`), ['GET /v1.0/me']);

  const none = await adapterOn(fakeThreads(), { env: {} }).preview(POST);
  assert.match(none.token, /^MISSING/);
  assert.match(none.account, /^could not check: Threads credentials missing/);
});
