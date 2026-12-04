// What the panel shows (SOCIAL-41): the last WINDOW_DAYS of ranked signals
// (SOCIAL-38, SOCIAL-40), split into reply opportunities and experiment ideas,
// minus what Enrique dismissed, plus what he saved. His choices live in
// signals/state.json:
//   { dismissed: { <id>: <iso> }, saved: { <id>: { savedAt, item } } }
// A saved item keeps a copy, because day files are deleted after 30 days.
import { GcsConflict } from './gcs.mjs';

export const WINDOW_DAYS = 7;
export const MIN_SCORE = 50;
export const LIST_MAX = 20;
const STATE = 'signals/state.json';

// Reply opportunities are posts and mentions on X, Threads and Bluesky only
// (SOCIAL-43; the same rule as scripts/signals/rank.mjs). Anything else ranked
// "reply", such as an article, is shown as an idea: it may prompt a post.
const CONVERSATION_SOURCES = ['X', 'Threads', 'Bluesky'];
const isConversation = (i) => i.type === 'conversation' && CONVERSATION_SOURCES.includes(i.source);

const days = (now, n) => Array.from({ length: n }, (_, d) => new Date(now.getTime() - d * 864e5).toISOString().slice(0, 10));

/** Read the window's day files and the state; build the two lists and the saved ideas. */
export async function loadPanel({ store, now = new Date() }) {
  const files = await Promise.all(days(now, WINDOW_DAYS).map((d) => store.read(`signals/items/${d}.json`)));
  const { value: state } = await store.read(STATE);
  const dismissed = state?.dismissed ?? {};
  const saved = state?.saved ?? {};
  const items = files.flatMap((f) => f.value ?? []).filter((i) => i.score !== undefined && !dismissed[i.id] && !saved[i.id]);
  const byScore = (a, b) => b.score - a.score || String(b.collectedAt).localeCompare(String(a.collectedAt));
  const replies = items
    .filter((i) => i.kind === 'reply' && isConversation(i) && (i.own || i.score >= MIN_SCORE))
    .sort((a, b) => Number(Boolean(b.own)) - Number(Boolean(a.own)) || byScore(a, b))
    .slice(0, LIST_MAX);
  const isIdea = (i) => i.kind === 'experiment' || (i.kind === 'reply' && !isConversation(i));
  const ideas = items.filter((i) => isIdea(i) && i.score >= MIN_SCORE).sort(byScore).slice(0, LIST_MAX);
  const savedList = Object.values(saved).sort((a, b) => b.savedAt.localeCompare(a.savedAt));
  return { replies, ideas, saved: savedList, scored: items.length };
}

/**
 * Apply one action to the state: dismiss, save (with a copy of the item from
 * the window) or unsave. Retries if the state changed between read and write.
 */
export async function applyAction({ store, id, action, now = new Date() }) {
  if (!/^[0-9a-f]{16}$/.test(String(id))) throw new Error('bad id');
  if (!['dismiss', 'save', 'unsave'].includes(action)) throw new Error('bad action');
  let copy = null;
  if (action === 'save') {
    const files = await Promise.all(days(now, WINDOW_DAYS).map((d) => store.read(`signals/items/${d}.json`)));
    copy = files.flatMap((f) => f.value ?? []).find((i) => i.id === id);
    if (!copy) throw new Error('item not found in the last week');
  }
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const { value, generation } = await store.read(STATE);
    const state = { dismissed: {}, saved: {}, ...(value ?? {}) };
    if (action === 'dismiss') state.dismissed[id] = now.toISOString();
    if (action === 'save') state.saved[id] = { savedAt: now.toISOString(), item: copy };
    if (action === 'unsave') delete state.saved[id];
    try {
      await store.write(STATE, state, generation);
      return;
    } catch (e) {
      if (!(e instanceof GcsConflict)) throw e;
    }
  }
  throw new Error('the state kept changing; try again');
}
