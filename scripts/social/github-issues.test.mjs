import { test } from 'node:test';
import assert from 'node:assert/strict';
import { githubIssues, issueMarker, markerKey, openIssuesByKey } from './github-issues.mjs';

test('markers round-trip, and only for their own kind', () => {
  const body = `Some text\n\n${issueMarker('social-publish', 'post:my-post:bluesky')}`;
  assert.equal(markerKey('social-publish', body), 'post:my-post:bluesky');
  assert.equal(markerKey('token-expiry', body), undefined);
  assert.equal(markerKey('social-publish', undefined), undefined);
});

test('openIssuesByKey keys open issues by marker and ignores unmarked ones', async () => {
  const issues = [
    { number: 1, title: 'a', body: issueMarker('k', 'x') },
    { number: 2, title: 'b', body: 'no marker' },
    { number: 3, title: 'c', body: issueMarker('k', 'x') }, // a duplicate: the first wins
    { number: 4, title: 'd', body: issueMarker('k', 'y') },
  ];
  const seen = [];
  const byKey = await openIssuesByKey({ listOpenIssues: async (label) => (seen.push(label), issues) }, 'lbl', 'k');
  assert.deepEqual(seen, ['lbl']);
  assert.deepEqual([...byKey].map(([k, i]) => [k, i.number]), [['x', 1], ['y', 4]]);
});

test('githubIssues lists labelled open issues without pull requests, authenticated', async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({ url, init });
    return new Response(JSON.stringify([{ number: 1, title: 'a', body: '' }, { number: 2, title: 'pr', pull_request: {} }]));
  };
  const gh = githubIssues({ repo: 'o/r', token: 'tok', fetchImpl });
  assert.deepEqual((await gh.listOpenIssues('token-expiry')).map((i) => i.number), [1]);
  assert.equal(seen[0].url, 'https://api.github.com/repos/o/r/issues?state=open&labels=token-expiry&per_page=100');
  assert.equal(seen[0].init.headers.authorization, 'Bearer tok');

  const failing = githubIssues({ repo: 'o/r', token: 'tok', fetchImpl: async () => new Response('nope', { status: 403 }) });
  await assert.rejects(failing.createIssue({ title: 't', body: 'b', labels: [] }), /GitHub POST \/issues failed \(HTTP 403\)/);
});
