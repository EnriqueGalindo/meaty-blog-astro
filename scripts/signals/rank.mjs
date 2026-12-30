// Rank collected signals with Claude (SOCIAL-40).
//
// Each new item gets a relevance score (0-100), a kind (an experiment idea, a
// reply opportunity on X, Threads or Bluesky, or neither) and a one-line reason, judged against the
// blog's two pillars as the voice guide (social/VOICE.md, "Who is talking")
// describes them. Items are scored once, in batches, and the result is written
// back into the day file the item lives in. A run stops at its cost cap; what
// it did not reach stays unscored and is picked up by the next run.
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const VOICE_FILE = join(ROOT, 'social', 'VOICE.md');

/** The model and effort ranking uses. Classification needs little thinking. */
export const RANK_MODEL = 'claude-opus-5-5';
export const RANK_EFFORT = 'low';
export const BATCH = 40;
/** Most a single run may spend, in dollars. */
export const RUN_CAP = 0.5;
const PRICE = { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 }; // Opus 5.5, $ per M tokens
export const KINDS = ['experiment', 'reply', 'neither'];

// Reply opportunities are posts and mentions on the platforms Enrique posts to
// (SOCIAL-43). The conversation collectors (SOCIAL-39) mark those items with
// type "conversation"; anything else, however discussable, is at most an idea.
export const CONVERSATION_SOURCES = ['X', 'Threads', 'Bluesky'];
export const isConversation = (item) => item.type === 'conversation' && CONVERSATION_SOURCES.includes(item.source);

export class RankError extends Error {}

/** The "Who is talking" section of the voice guide: who the blog is for and about. */
export async function pillars({ read = readFile, file = VOICE_FILE } = {}) {
  const guide = await read(file, 'utf8');
  const m = guide.match(/## Who is talking\n([\s\S]*?)\n## /);
  if (!m) throw new RankError('social/VOICE.md has no "## Who is talking" section to rank against');
  return m[1].trim();
}

export const RANK_SCHEMA = {
  type: 'object',
  properties: {
    results: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          i: { type: 'integer' },
          kind: { type: 'string', enum: KINDS },
          score: { type: 'integer' },
          reason: { type: 'string' },
        },
        required: ['i', 'kind', 'score', 'reason'],
        additionalProperties: false,
      },
    },
  },
  required: ['results'],
  additionalProperties: false,
};

/** The system prompt (stable, cached): who the reader is and how to judge. */
export function rankSystem(about) {
  return [
    'You triage a daily feed of links for one reader: the author of meaty.blog. Score how worth his time each item is.',
    '',
    '<author>',
    about,
    '</author>',
    '',
    'For each item give:',
    '- kind: "experiment" if it could spark an experiment or a blog post of his own: a new model, method, release, benchmark or practice he could test or apply on his own hardware or lakehouse, or an article he could answer with a post of his own; "reply" only for items marked `conversation: yes` (posts and mentions on X, Threads or Bluesky) where a reply from him, drawing on what he has built or measured, would add something; otherwise "neither". Never use "reply" for an item without `conversation: yes`.',
    '- score: 0 to 100, how much he would want to see it today. Above 70 only for items squarely on one of his two pillars; below 30 for general tech news.',
    '- reason: one plain sentence saying why, naming the connection to his work. No hype.',
    'Judge only from what the item says. Return one result per item, using its index i.',
  ].join('\n');
}

/** One batch as the user message: index, source, title, excerpt and a few numbers. */
export function rankUser(items) {
  const lines = items.map((it, i) => {
    const meta = Object.entries(it.meta ?? {})
      .filter(([k, v]) => v !== undefined && v !== null && ['points', 'comments', 'likes', 'upvotes', 'repo', 'tag'].includes(k))
      .map(([k, v]) => `${k} ${v}`)
      .join(', ');
    return [
      `<item i="${i}">`,
      `source: ${it.source}`,
      isConversation(it) ? `conversation: yes${it.own ? ' (a reply to his own post)' : ''}` : '',
      `title: ${it.title}`,
      it.excerpt ? `excerpt: ${it.excerpt}` : '',
      meta ? `numbers: ${meta}` : '',
      '</item>',
    ]
      .filter(Boolean)
      .join('\n');
  });
  // One item with half an emoji in it would make the API reject the whole batch.
  return `Score these ${items.length} items.\n\n${lines.join('\n')}`.toWellFormed();
}

export function costOf(usage = {}) {
  return (
    ((usage.input_tokens ?? 0) * PRICE.input +
      (usage.output_tokens ?? 0) * PRICE.output +
      (usage.cache_read_input_tokens ?? 0) * PRICE.cacheRead +
      (usage.cache_creation_input_tokens ?? 0) * PRICE.cacheWrite) /
    1e6
  );
}

/** Score one batch. Returns Map(index -> { kind, score, reason }) and the cost. */
export async function rankBatch({ client, items, system, model = RANK_MODEL }) {
  const response = await client.beta.messages.create({
    model,
    max_tokens: 16000,
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
    output_config: { effort: RANK_EFFORT, format: { type: 'json_schema', schema: RANK_SCHEMA } },
    messages: [{ role: 'user', content: rankUser(items) }],
  });
  const cost = costOf(response.usage);
  if (response.stop_reason === 'refusal') throw new RankError(`Claude declined to score a batch (${response.stop_details?.category ?? 'no category'})`);
  if (response.stop_reason === 'max_tokens') throw new RankError('a batch answer was cut off at the token limit');
  let parsed;
  try {
    parsed = JSON.parse(response.content.filter((b) => b.type === 'text').map((b) => b.text).join(''));
  } catch {
    throw new RankError('Claude did not return the expected JSON');
  }
  const scores = new Map();
  for (const r of parsed.results ?? []) {
    if (!Number.isInteger(r.i) || r.i < 0 || r.i >= items.length || !KINDS.includes(r.kind)) continue;
    scores.set(r.i, { kind: r.kind, score: Math.max(0, Math.min(100, Math.round(r.score))), reason: String(r.reason).trim() });
  }
  return { scores, cost };
}

/**
 * Score every unscored item in the recent day files, batch by batch, until done
 * or the cost cap is reached. Replies on Enrique's own posts (`own: true`, from
 * SOCIAL-39) are always kept as reply opportunities.
 * @returns {Promise<{ scored: number, left: number, cost: number, files: string[] }>}
 */
export async function rankStore({ store, client, system, days = 2, now = new Date(), cap = RUN_CAP, batch = BATCH, model = RANK_MODEL, log = () => {} }) {
  const names = [];
  for (let d = 0; d < days; d += 1) names.push(`items/${new Date(now.getTime() - d * 864e5).toISOString().slice(0, 10)}.json`);
  const files = new Map();
  for (const n of names) {
    const items = await store.read(n);
    if (items) files.set(n, items);
  }
  const todo = [];
  for (const [n, items] of files) items.forEach((it, idx) => it.score === undefined && todo.push({ file: n, idx, it }));

  let cost = 0;
  let scored = 0;
  const touched = new Set();
  for (let i = 0; i < todo.length; i += batch) {
    if (cost >= cap) {
      log(`cost cap of $${cap.toFixed(2)} reached; ${todo.length - i} item(s) left for the next run`);
      break;
    }
    const chunk = todo.slice(i, i + batch);
    const { scores, cost: c } = await rankBatch({ client, items: chunk.map((x) => x.it), system, model });
    cost += c;
    chunk.forEach((x, j) => {
      const s = scores.get(j);
      if (!s) return; // not scored this time: stays unscored, retried next run
      if (x.it.own) s.kind = 'reply';
      else if (s.kind === 'reply' && !isConversation(x.it)) s.kind = 'experiment'; // SOCIAL-43
      Object.assign(files.get(x.file)[x.idx], s, { scoredAt: now.toISOString() });
      touched.add(x.file);
      scored += 1;
    });
    // Write after every batch, so a later failure keeps what was scored.
    for (const n of touched) await store.write(n, files.get(n));
  }
  return { scored, left: todo.length - scored, cost, files: [...touched] };
}
