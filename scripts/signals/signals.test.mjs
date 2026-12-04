// Tests for the open-source signal collectors and their store (SOCIAL-38).
// Sources are faked with recorded-shape samples; nothing reaches the network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { arxiv, collectors, feeds, githubReleases, hackerNews, huggingFacePapers, huggingFaceTrending, parseFeed } from './sources.mjs';
import { itemId, memorySignalsStore, recordSignals } from './store.mjs';

const SINCE = new Date('2026-12-02T00:00:00Z');
const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
const text = (body) => new Response(body, { status: 200 });

const RSS = `<?xml version="1.0"?><rss><channel>
<item><title><![CDATA[Gold layers &amp; dbt]]></title><link>https://example.com/a</link><pubDate>Thu, 03 Dec 2026 10:00:00 GMT</pubDate><description>&lt;p&gt;Hello &amp; welcome&lt;/p&gt;</description></item>
<item><title>Old post</title><link>https://example.com/old</link><pubDate>Mon, 01 Jan 2024 10:00:00 GMT</pubDate></item>
</channel></rss>`;
const ATOM = `<feed><entry><title>Quantizing MoE models</title><id>http://arxiv.org/abs/2612.01234v2</id><link rel="alternate" href="http://arxiv.org/abs/2612.01234v2"/><published>2026-12-03T08:00:00Z</published><summary>  We study   low-bit quantization. </summary></entry>
<entry><title>Older</title><id>http://arxiv.org/abs/2601.00001v1</id><published>2026-01-01T00:00:00Z</published><summary>x</summary></entry></feed>`;

test('RSS and Atom entries are read: CDATA, entities, links and dates', () => {
  const [a, old] = parseFeed(RSS);
  assert.deepEqual(a, { title: 'Gold layers & dbt', url: 'https://example.com/a', published: '2026-12-03T10:00:00.000Z', summary: ' Hello & welcome ' });
  assert.equal(old.published, '2024-01-01T10:00:00.000Z');
  const [e] = parseFeed(ATOM);
  assert.equal(e.url, 'http://arxiv.org/abs/2612.01234v2');
  assert.equal(e.title, 'Quantizing MoE models');
});

test('Hacker News asks for recent stories with enough points, matched in title or link', async () => {
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(new URL(url));
    return json({ hits: [{ objectID: '1', title: 'llama.cpp on a PS3', url: 'https://x.example/ps3', points: 40, num_comments: 9, created_at: '2026-12-03T00:00:00Z' }, { objectID: '2', title: 'Ask HN: MLX?', url: null, points: 12, num_comments: 3, created_at: '2026-12-03T01:00:00Z' }] });
  };
  const items = await hackerNews({ min_points: 10, queries: ['llama.cpp', 'MLX'] }, { since: SINCE, fetchImpl });
  assert.equal(items.length, 2); // the same stories from two queries are kept once
  const u = urls[0];
  assert.equal(u.searchParams.get('numericFilters'), `created_at_i>${SINCE.getTime() / 1000},points>=10`);
  assert.equal(u.searchParams.get('restrictSearchableAttributes'), 'title,url');
  assert.equal(u.searchParams.get('typoTolerance'), 'false');
  assert.equal(items[1].url, 'https://news.ycombinator.com/item?id=2'); // a text post links to its discussion
  assert.equal(items[0].meta.points, 40);
});

test('Hugging Face papers are filtered by keyword and date; trending models are listed', async () => {
  const papers = [
    { title: 'Low-bit quantization of MoE', summary: 'We quantize…', publishedAt: '2026-12-03T00:00:00Z', paper: { id: '2612.1', upvotes: 30 }, numComments: 2 },
    { title: 'Video diffusion', summary: 'Pixels.', publishedAt: '2026-12-03T00:00:00Z', paper: { id: '2612.2' } },
    { title: 'Old quantization', summary: '', publishedAt: '2025-01-01T00:00:00Z', paper: { id: '2501.1' } },
  ];
  const p = await huggingFacePapers({ paper_keywords: ['quantiz'] }, { since: SINCE, fetchImpl: async () => json(papers) });
  assert.deepEqual(p.map((x) => x.url), ['https://huggingface.co/papers/2612.1']);
  const t = await huggingFaceTrending({ trending_models: 2 }, { fetchImpl: async (url) => (assert.match(url, /sort=trendingScore&limit=2/), json([{ id: 'Qwen/Qwen4-35B-A3B', likes: 10, trendingScore: 99, pipeline_tag: 'text-generation' }])) });
  assert.equal(t[0].url, 'https://huggingface.co/Qwen/Qwen4-35B-A3B');
});

test('arXiv keeps recent abs links, without the version, and waits between queries', async () => {
  const waits = [];
  const items = await arxiv({ queries: ['a', 'b'] }, { since: SINCE, fetchImpl: async () => text(ATOM), sleep: async (ms) => waits.push(ms) });
  assert.deepEqual(items.map((i) => i.url), ['https://arxiv.org/abs/2612.01234']);
  assert.equal(items[0].excerpt, 'We study low-bit quantization.');
  assert.deepEqual(waits, [3000]);
});

test('GitHub releases since the cutoff, skipping drafts; feeds skip old entries', async () => {
  const releases = [
    { name: 'v1.2', tag_name: 'v1.2', published_at: '2026-12-03T00:00:00Z', html_url: 'https://github.com/o/r/releases/tag/v1.2', body: 'Notes' },
    { tag_name: 'v1.1', published_at: '2026-11-01T00:00:00Z', html_url: 'https://github.com/o/r/releases/tag/v1.1' },
    { tag_name: 'v1.3', draft: true, published_at: null },
  ];
  let auth;
  const r = await githubReleases(['o/r'], { since: SINCE, token: 'tok', fetchImpl: async (url, init) => ((auth = init.headers.authorization), json(releases)) });
  assert.deepEqual(r.map((x) => x.title), ['o/r v1.2']);
  assert.equal(auth, 'Bearer tok');
  const f = await feeds([{ name: 'Blog', url: 'https://example.com/feed' }], { since: SINCE, fetchImpl: async () => text(RSS) });
  assert.deepEqual(f.map((x) => [x.source, x.url]), [['Blog', 'https://example.com/a']]);
});

test('a failing source throws its own error and the others still run', async () => {
  const fetchImpl = async (url) => (url.includes('algolia') ? new Response('down', { status: 503 }) : json([]));
  const results = [];
  for (const [name, run] of collectors({ hacker_news: { queries: ['x'] }, hugging_face: {} }, { since: SINCE, fetchImpl })) {
    try {
      results.push([name, (await run()).length]);
    } catch (e) {
      results.push([name, e.message]);
    }
  }
  assert.deepEqual(results[0], ['Hacker News', 'hn.algolia.com answered HTTP 503']);
  assert.deepEqual(results[2], ['Hugging Face trending', 0]);
});

test('ids ignore tracking parameters, fragments and a trailing slash', () => {
  assert.equal(itemId('https://example.com/a/?utm_source=x#top'), itemId('https://example.com/a'));
  assert.notEqual(itemId('https://example.com/a'), itemId('https://example.com/b'));
});

test('the store keeps each link once, by day, and forgets old days', async () => {
  const store = memorySignalsStore({ 'items/2026-10-01.json': [{ id: 'old' }], 'seen.json': { old: '2026-10-01', ancient: '2026-09-01' } });
  const now = new Date('2026-12-04T11:17:00Z');
  const items = [
    { source: 'A', title: 'One', url: 'https://example.com/one' },
    { source: 'B', title: 'One again', url: 'https://example.com/one?utm_medium=feed' },
    { source: 'A', title: 'No link', url: '' },
  ];
  const first = await recordSignals({ items, store, now });
  assert.deepEqual(first.added.map((a) => a.title), ['One']);
  assert.equal(first.skipped, 1);
  assert.deepEqual(first.removed, ['items/2026-10-01.json']);
  const day = await store.read('items/2026-12-04.json');
  assert.equal(day[0].collectedAt, now.toISOString());
  const seen = await store.read('seen.json');
  assert.equal(seen[itemId('https://example.com/one')], '2026-12-04');
  assert.equal(seen.ancient, undefined);

  const second = await recordSignals({ items, store, now: new Date('2026-12-04T23:17:00Z') });
  assert.equal(second.added.length, 0);
  assert.equal((await store.read('items/2026-12-04.json')).length, 1);
});
