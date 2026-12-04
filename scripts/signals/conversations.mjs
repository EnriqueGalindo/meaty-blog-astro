// Collect conversations worth joining on the platforms Enrique posts to
// (SOCIAL-39): Bluesky, Threads and X. Each item is marked
//   { type: 'conversation', source: 'Bluesky' | 'Threads' | 'X', own }
// so the ranker and the panel treat it as a reply opportunity (SOCIAL-43);
// `own` means it replies to or mentions Enrique, which always comes first.
//
// Nothing here posts, likes or replies. Other people's posts are kept as short
// excerpts with links, in the private signals store, for 30 days.
//
//   Bluesky  replies, mentions and quotes (listNotifications, signed in with
//            the app password) and keyword search (public, free)
//   Threads  replies on his own recent posts (needs threads_read_replies).
//            Keyword search and mentions are left out: without Meta's App
//            Review they cover only his own posts and other app testers.
//   X        mentions ($0.001 per post, an "owned read") and one combined
//            keyword search ($0.005 per post), under a daily read cap.
const EXCERPT = 300;
const UA = 'meatyblog-signals/1.0 (+https://meaty.blog)';

export class ConversationError extends Error {}

const clip = (s, n = EXCERPT) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t;
};
const titleOf = (handle, text) => `@${handle}: ${clip(text, 110)}`;

async function call(what, url, { fetchImpl, headers = {}, method = 'GET', body }) {
  let res;
  try {
    res = await fetchImpl(url, { method, headers: { 'user-agent': UA, ...headers }, body, signal: AbortSignal.timeout(20000) });
  } catch (e) {
    throw new ConversationError(`${what}: ${e.message}`);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const why = data.error?.message ?? data.message ?? data.detail ?? data.title ?? '';
    throw new ConversationError(`${what} failed (HTTP ${res.status}${why ? `: ${why}` : ''})`);
  }
  return data;
}

// --- Bluesky ----------------------------------------------------------------

const bskyUrl = (handle, uri) => `https://bsky.app/profile/${handle}/post/${uri.split('/').pop()}`;

export async function bluesky(cfg, { since, fetchImpl, handle, password, service = 'https://bsky.social' }) {
  const items = [];
  let me = null;
  if (handle && password) {
    const s = await call('Bluesky sign-in', `${service}/xrpc/com.atproto.server.createSession`, {
      fetchImpl,
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ identifier: handle.replace(/^@/, ''), password }),
    });
    me = s.did;
    const n = await call('Bluesky notifications', `${service}/xrpc/app.bsky.notification.listNotifications?limit=50`, {
      fetchImpl,
      headers: { authorization: `Bearer ${s.accessJwt}` },
    });
    for (const x of n.notifications ?? []) {
      if (!['reply', 'mention', 'quote'].includes(x.reason) || new Date(x.indexedAt) < since) continue;
      items.push({
        type: 'conversation',
        source: 'Bluesky',
        own: true,
        title: titleOf(x.author.handle, x.record?.text),
        url: bskyUrl(x.author.handle, x.uri),
        published: x.record?.createdAt ?? x.indexedAt,
        excerpt: clip(x.record?.text),
        meta: { author: x.author.handle, reason: x.reason },
      });
    }
  }
  for (const q of cfg.keywords ?? []) {
    const u = new URL('https://api.bsky.app/xrpc/app.bsky.feed.searchPosts');
    u.searchParams.set('q', q);
    u.searchParams.set('sort', 'latest');
    u.searchParams.set('since', since.toISOString());
    u.searchParams.set('limit', String(cfg.per_keyword ?? 15));
    const { posts = [] } = await call(`Bluesky search "${q}"`, u.href, { fetchImpl });
    for (const p of posts) {
      if (me && p.author.did === me) continue;
      items.push({
        type: 'conversation',
        source: 'Bluesky',
        own: false,
        title: titleOf(p.author.handle, p.record?.text),
        url: bskyUrl(p.author.handle, p.uri),
        published: p.record?.createdAt ?? p.indexedAt,
        excerpt: clip(p.record?.text),
        meta: { author: p.author.handle, likes: p.likeCount, replies: p.replyCount, query: q },
      });
    }
  }
  return items;
}

// --- Threads ----------------------------------------------------------------

export async function threads(cfg, { since, fetchImpl, token, api = 'https://graph.threads.com' }) {
  if (!token) throw new ConversationError('Threads token missing');
  const auth = { authorization: `Bearer ${token}` };
  const me = await call('Threads account', `${api}/v1.0/me?fields=id,username`, { fetchImpl, headers: auth });
  const recent = new Date(Date.now() - (cfg.own_posts_days ?? 14) * 864e5);
  const { data: posts = [] } = await call('Threads own posts', `${api}/v1.0/me/threads?fields=id,timestamp&limit=25`, { fetchImpl, headers: auth });
  const items = [];
  for (const p of posts.filter((x) => new Date(x.timestamp) >= recent)) {
    let replies;
    try {
      ({ data: replies = [] } = await call('Threads replies', `${api}/v1.0/${p.id}/conversation?fields=id,text,username,permalink,timestamp&reverse=false`, { fetchImpl, headers: auth }));
    } catch (e) {
      if (/permission|scope|\(#10\)|\(#200\)/i.test(e.message)) {
        throw new ConversationError(`${e.message}. Add the threads_read_replies permission to the app and store a new token (pnpm social:threads-auth --long-lived)`);
      }
      throw e;
    }
    for (const r of replies) {
      if (r.username === me.username || new Date(r.timestamp) < since) continue;
      items.push({
        type: 'conversation',
        source: 'Threads',
        own: true,
        title: titleOf(r.username, r.text),
        url: r.permalink ?? `https://www.threads.com/@${r.username}`,
        published: r.timestamp,
        excerpt: clip(r.text),
        meta: { author: r.username, reason: 'reply' },
      });
    }
  }
  return items;
}

// --- X ----------------------------------------------------------------------

export const X_PRICE = { mention: 0.001, search: 0.005 };

/** Reads left today under the cap, from signals/x-usage.json. */
export async function xBudget({ store, cap, now = new Date() }) {
  const today = now.toISOString().slice(0, 10);
  const usage = (await store.read('x-usage.json')) ?? {};
  const used = usage.date === today ? usage.reads : 0;
  return {
    left: Math.max(0, cap - used),
    async spend(n) {
      await store.write('x-usage.json', { date: today, reads: used + n });
    },
  };
}

export async function x(cfg, { since, fetchImpl, accessToken, store, now = new Date(), api = 'https://api.x.com' }) {
  const budget = await xBudget({ store, cap: cfg.max_reads_per_day ?? 40, now });
  if (budget.left < 5) return [];
  const token = await accessToken();
  const auth = { authorization: `Bearer ${token}` };
  let reads = 0;
  // Enrique's user id, looked up once ($0.010) and kept.
  let user = await store.read('x-user.json');
  if (!user?.id) {
    const { data } = await call('X account', `${api}/2/users/me`, { fetchImpl, headers: auth });
    user = { id: data.id, username: data.username };
    await store.write('x-user.json', user);
  }
  // No author expansion: X bills every user object returned ($0.010 each),
  // twice the post itself, and the status link works without a username.
  const fields = 'tweet.fields=created_at,public_metrics,author_id';
  const toItems = (res, own, extra) =>
    (res.data ?? [])
      .filter((t) => t.author_id !== user.id)
      .map((t) => ({
        type: 'conversation',
        source: 'X',
        own,
        title: `X: ${clip(t.text, 110)}`,
        url: `https://x.com/i/status/${t.id}`,
        published: t.created_at,
        excerpt: clip(t.text),
        meta: { likes: t.public_metrics?.like_count, replies: t.public_metrics?.reply_count, ...extra },
      }));
  const items = [];
  const start = since.toISOString().replace(/\.\d{3}Z$/, 'Z');

  const mentionMax = Math.min(cfg.mentions_per_run ?? 20, budget.left - reads);
  if (mentionMax >= 5) {
    const m = await call('X mentions', `${api}/2/users/${user.id}/mentions?max_results=${mentionMax}&start_time=${start}&${fields}`, { fetchImpl, headers: auth });
    reads += m.data?.length ?? 0;
    items.push(...toItems(m, true, { reason: 'mention' }));
  }
  const searchMax = Math.min(cfg.search_per_run ?? 10, budget.left - reads);
  if ((cfg.keywords ?? []).length && searchMax >= 10) {
    const q = `(${cfg.keywords.map((k) => (/\s/.test(k) ? `"${k}"` : k)).join(' OR ')}) -is:retweet lang:en -from:${user.username}`;
    const u = new URL(`${api}/2/tweets/search/recent`);
    u.searchParams.set('query', q);
    u.searchParams.set('max_results', String(searchMax));
    u.searchParams.set('start_time', start);
    const s = await call('X search', `${u.href}&${fields}`, { fetchImpl, headers: auth });
    reads += s.data?.length ?? 0;
    items.push(...toItems(s, false, { query: 'keywords' }));
  }
  await budget.spend(reads);
  return items;
}
