// Tests for ranking signals (SOCIAL-40). Claude is faked; nothing is billed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isConversation, pillars, rankBatch, rankStore, rankSystem, rankUser, RANK_SCHEMA, RANK_MODEL } from './rank.mjs';
import { memorySignalsStore } from './store.mjs';

const NOW = new Date('2026-12-04T11:20:00Z');
const item = (n, extra = {}) => ({ id: `id${n}`, source: 'arXiv', title: `Paper ${n}`, url: `https://arxiv.org/abs/${n}`, excerpt: `About ${n}`, meta: { points: n, query: 'q' }, ...extra });

/** Fake client: scores every item it is sent by index, recording requests. */
function fakeClient({ costEach = { input_tokens: 10000, output_tokens: 2000 }, skip = [], refuse = false } = {}) {
  const requests = [];
  return {
    requests,
    beta: {
      messages: {
        create: async (req) => {
          requests.push(req);
          if (refuse) return { stop_reason: 'refusal', stop_details: { category: 'cyber' }, content: [], usage: {} };
          const n = (req.messages[0].content.match(/<item i=/g) ?? []).length;
          const results = Array.from({ length: n }, (_, i) => ({ i, kind: i % 2 ? 'reply' : 'experiment', score: 50 + i, reason: `Reason ${i}.` })).filter((r) => !skip.includes(r.i));
          return { stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify({ results }) }], usage: costEach };
        },
      },
    },
  };
}

test('the pillars come from the voice guide\'s "Who is talking" section', async () => {
  const guide = '# Voice\n\n## Who is talking\n\nA data architect.\n\n1. Lakehouses.\n2. Local LLMs.\n\n## How it sounds\n\nPlain.';
  assert.equal(await pillars({ read: async () => guide }), 'A data architect.\n\n1. Lakehouses.\n2. Local LLMs.');
  await assert.rejects(pillars({ read: async () => '# nothing' }), /no "## Who is talking" section/);
  assert.match(rankSystem('ABOUT'), /<author>\nABOUT\n<\/author>/);
});

test('a batch lists each item with its index, source, title, excerpt and a few numbers', () => {
  const u = rankUser([item(1), item(2, { meta: { repo: 'ml-explore/mlx', query: 'ignored' } })]);
  assert.match(u, /Score these 2 items\./);
  assert.match(u, /<item i="0">\nsource: arXiv\ntitle: Paper 1\nexcerpt: About 1\nnumbers: points 1\n<\/item>/);
  assert.match(u, /numbers: repo ml-explore\/mlx/);
  assert.doesNotMatch(u, /ignored/);
});

test('a batch request uses the ranking model at low effort, structured output and the cached system prompt', async () => {
  const client = fakeClient();
  const { scores, cost } = await rankBatch({ client, items: [item(1), item(2)], system: 'SYS' });
  assert.deepEqual(scores.get(1), { kind: 'reply', score: 51, reason: 'Reason 1.' });
  assert.equal(cost.toFixed(2), '0.08');
  const [req] = client.requests;
  assert.equal(req.model, RANK_MODEL);
  assert.equal(req.output_config.effort, 'low');
  assert.deepEqual(req.output_config.format, { type: 'json_schema', schema: RANK_SCHEMA });
  assert.equal(req.fallbacks, 'default');
  assert.deepEqual(req.system, [{ type: 'text', text: 'SYS', cache_control: { type: 'ephemeral' } }]);
  await assert.rejects(rankBatch({ client: fakeClient({ refuse: true }), items: [item(1)], system: 'S' }), /declined to score a batch \(cyber\)/);
});

test('the store is scored in batches, written after each, items scored once, own replies kept as replies', async () => {
  const store = memorySignalsStore({
    'items/2026-12-04.json': [item(1), item(2, { own: true }), item(3, { score: 90, kind: 'experiment', reason: 'done' })],
    'items/2026-12-03.json': [item(4)],
    'items/2026-12-01.json': [item(5)], // older than two days: left alone
  });
  const client = fakeClient();
  const r = await rankStore({ store, client, system: 'S', now: NOW, batch: 2 });
  assert.deepEqual({ scored: r.scored, left: r.left }, { scored: 3, left: 0 });
  assert.equal(client.requests.length, 2);
  const today = await store.read('items/2026-12-04.json');
  assert.equal(today[0].kind, 'experiment');
  assert.equal(today[1].kind, 'reply'); // own reply
  assert.equal(today[1].scoredAt, NOW.toISOString());
  assert.equal(today[2].reason, 'done'); // already scored: untouched
  assert.equal((await store.read('items/2026-12-03.json'))[0].score, 50);
  assert.equal((await store.read('items/2026-12-01.json'))[0].score, undefined);
});

test('the cost cap stops a run; what it did not reach, or the model skipped, stays unscored', async () => {
  const store = memorySignalsStore({ 'items/2026-12-04.json': [item(1), item(2), item(3), item(4)] });
  const logs = [];
  const r = await rankStore({ store, client: fakeClient({ skip: [1] }), system: 'S', now: NOW, batch: 2, cap: 0.05, log: (m) => logs.push(m) });
  assert.equal(r.scored, 1); // first batch: item 1 scored, item 2 skipped by the model
  assert.equal(r.left, 3);
  assert.match(logs[0], /cost cap of \$0\.05 reached; 2 item\(s\) left/);
  const items = await store.read('items/2026-12-04.json');
  assert.deepEqual(items.map((i) => i.score), [50, undefined, undefined, undefined]);
});

test('reply means a conversation on X, Threads or Bluesky: the prompt says so and the ranker enforces it', async () => {
  assert.match(rankSystem('A'), /"reply" only for items marked `conversation: yes` \(posts and mentions on X, Threads or Bluesky\)/);
  assert.match(rankSystem('A'), /an article he could answer with a post of his own/);
  const convo = item(1, { type: 'conversation', source: 'Bluesky', own: true });
  assert.match(rankUser([convo]), /source: Bluesky\nconversation: yes \(a reply to his own post\)/);
  assert.doesNotMatch(rankUser([item(2, { source: 'Databricks blog' })]), /conversation:/);
  assert.equal(isConversation({ type: 'conversation', source: 'X' }), true);
  assert.equal(isConversation({ type: 'conversation', source: 'Mastodon' }), false);
  assert.equal(isConversation({ source: 'Bluesky' }), false);

  // The fake model answers "reply" for odd indexes: a blog post becomes an idea, a Threads post stays a reply.
  const store = memorySignalsStore({
    'items/2026-12-04.json': [item(3, { source: 'arXiv' }), item(4, { source: 'Databricks blog' }), item(5, { source: 'Threads', type: 'conversation' }), item(6, { source: 'Threads', type: 'conversation' })],
  });
  await rankStore({ store, client: fakeClient(), system: 'S', now: NOW });
  const kinds = (await store.read('items/2026-12-04.json')).map((i) => i.kind);
  assert.deepEqual(kinds, ['experiment', 'experiment', 'experiment', 'reply']);
});
