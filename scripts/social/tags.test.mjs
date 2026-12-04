// Tests for topic tags and hashtags (SOCIAL-30).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseDraft } from './draft.mjs';
import { tagFacets, linkFacets } from './adapters/bluesky.mjs';
import { createThreadsAdapter } from './adapters/threads.mjs';
import { createCredentials } from './credentials.mjs';

const draftWith = (platform, tag) => `approved: true\nplatforms:\n  ${platform}:\n    text: Hello.\n    tag: ${JSON.stringify(tag)}\n`;

test('a Threads draft takes one topic tag, checked against Threads\' rules', () => {
  assert.equal(parseDraft(draftWith('threads', ' Data Engineering '), { slug: 'p' }).platforms.threads.tag, 'Data Engineering');
  assert.equal(parseDraft('approved: true\nplatforms:\n  threads:\n    text: Hi.\n', { slug: 'p' }).platforms.threads.tag, undefined);
  assert.throws(() => parseDraft(draftWith('threads', '#LocalLLM'), { slug: 'p' }), /`platforms\.threads\.tag` is the topic itself, without `#`/);
  assert.throws(() => parseDraft(draftWith('threads', 'R&D'), { slug: 'p' }), /cannot contain `\.` or `&`/);
  assert.throws(() => parseDraft(draftWith('threads', 'Node.js'), { slug: 'p' }), /cannot contain `\.` or `&`/);
  assert.throws(() => parseDraft(draftWith('threads', 'x'.repeat(51)), { slug: 'p' }), /is 51 characters; Threads allows 50/);
  assert.throws(() => parseDraft(draftWith('threads', ''), { slug: 'p' }), /must be non-empty text/);
});

test('other platforms refuse a tag field and say to use hashtags', () => {
  assert.throws(() => parseDraft(draftWith('bluesky', 'dbt'), { slug: 'p' }), /`platforms\.bluesky\.tag` is only for threads; on bluesky, write hashtags in the text/);
});

test('Bluesky hashtags become tag facets covering the #, without it in the tag', () => {
  const text = 'New post on #LocalLLM and #dbt! Not #123, (#paren) or x#no. ＃日本語 café #données.';
  const facets = tagFacets(text);
  const bytes = Buffer.from(text);
  assert.deepEqual(
    facets.map((f) => [f.features[0].tag, bytes.subarray(f.index.byteStart, f.index.byteEnd).toString()]),
    [['LocalLLM', '#LocalLLM'], ['dbt', '#dbt'], ['日本語', '＃日本語'], ['données', '#données']]
  );
  assert.ok(facets.every((f) => f.features[0].$type === 'app.bsky.richtext.facet#tag'));
  assert.deepEqual(tagFacets(`#${'a'.repeat(65)}`), []); // over 64 graphemes
  assert.deepEqual(tagFacets('#2026x')[0].features[0].tag, '2026x'); // digits plus a letter is a tag
  // A # inside a URL is not a hashtag; the link facet still covers the URL.
  const withLink = 'See https://meaty.blog/posts/x/#notes now';
  assert.deepEqual(tagFacets(withLink), []);
  assert.equal(linkFacets(withLink).length, 1);
});

const json = (body, status = 200) => new Response(JSON.stringify(body), { status });

test('the Threads adapter sends the topic tag, and shows it in a dry run', async () => {
  const forms = [];
  const fetchImpl = async (url, init = {}) => {
    const p = new URL(url).pathname;
    if (init.body) forms.push({ p, form: Object.fromEntries(init.body) });
    if (p === '/v1.0/me') return json({ id: '42', username: 'meaty.blog' });
    if (p === '/v1.0/42/threads') return json({ id: 'c1' });
    if (p === '/v1.0/c1') return json({ status: 'FINISHED' });
    if (p === '/v1.0/42/threads_publish') return json({ id: 'm1' });
    return json({ permalink: 'https://www.threads.com/@meaty.blog/post/X' });
  };
  const env = { THREADS_ACCESS_TOKEN: 'tok' };
  const adapter = createThreadsAdapter({ env, fetchImpl, credentials: createCredentials({ env, readSecret: async () => null }), sleep: async () => {} });
  const post = { slug: 'p', text: 'Hello.', url: 'https://meaty.blog/posts/p/' };
  await adapter.publish({ ...post, tag: 'Local LLMs' });
  assert.equal(forms.find((f) => f.p === '/v1.0/42/threads').form.topic_tag, 'Local LLMs');
  forms.length = 0;
  await adapter.publish(post);
  assert.equal('topic_tag' in forms.find((f) => f.p === '/v1.0/42/threads').form, false);
  assert.equal((await adapter.preview({ ...post, tag: 'Local LLMs' }))['topic tag'], 'Local LLMs');
});
