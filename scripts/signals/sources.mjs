// Collect topic signals from open sources (SOCIAL-38): Hacker News, Hugging
// Face, arXiv, GitHub releases and RSS/Atom feeds. Every source is public and
// free. Each collector returns items in one shape:
//   { source, title, url, published, excerpt, meta }
// Ids and de-duplication are the store's job (./store.mjs).
const UA = 'meatyblog-signals/1.0 (+https://meaty.blog)';
const EXCERPT = 300;

export class SourceError extends Error {}

const clip = (s, n = EXCERPT) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t;
};
const iso = (d) => (d && !Number.isNaN(new Date(d).getTime()) ? new Date(d).toISOString() : null);

async function get(url, { fetchImpl, headers = {}, as = 'json' }) {
  let res;
  try {
    res = await fetchImpl(url, { headers: { 'user-agent': UA, ...headers }, signal: AbortSignal.timeout(20000) });
  } catch (e) {
    throw new SourceError(`${new URL(url).host}: ${e.message}`);
  }
  if (!res.ok) throw new SourceError(`${new URL(url).host} answered HTTP ${res.status}`);
  return as === 'json' ? res.json() : res.text();
}

// --- tiny RSS/Atom reading: enough for blog feeds and the arXiv API ---------
const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
const decode = (s) =>
  s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) =>
      e[0] === '#' ? String.fromCodePoint(e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)) : (ENT[e.toLowerCase()] ?? m)
    );
const stripTags = (s) => decode(s).replace(/<[^>]+>/g, ' ');
const tag = (block, name) => {
  const m = block.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'i'));
  return m ? decode(m[1]).trim() : '';
};
const atomLink = (block) => {
  const alt = block.match(/<link\b[^>]*rel=["']alternate["'][^>]*>/i) ?? block.match(/<link\b[^>]*href=[^>]*>/i);
  const href = alt?.[0].match(/href=["']([^"']+)["']/i);
  return href ? decode(href[1]) : '';
};

/** Entries of an RSS or Atom document: { title, url, published, summary }. */
export function parseFeed(xml) {
  const blocks = [...xml.matchAll(/<(item|entry)\b[\s\S]*?<\/\1>/gi)].map((m) => m[0]);
  return blocks.map((b) => ({
    title: stripTags(tag(b, 'title')).trim(),
    url: tag(b, 'link') || atomLink(b) || tag(b, 'id'),
    published: iso(tag(b, 'pubDate') || tag(b, 'published') || tag(b, 'updated') || tag(b, 'dc:date')),
    summary: stripTags(tag(b, 'description') || tag(b, 'summary') || tag(b, 'content')),
  }));
}

// --- collectors -------------------------------------------------------------

export async function hackerNews(cfg, { since, fetchImpl }) {
  const items = new Map();
  for (const q of cfg.queries ?? []) {
    const u = new URL('https://hn.algolia.com/api/v1/search');
    u.searchParams.set('query', q);
    u.searchParams.set('tags', 'story');
    u.searchParams.set('hitsPerPage', '30');
    // Match the words themselves in the title or link, not near-misses ("dbt" is not "data").
    u.searchParams.set('restrictSearchableAttributes', 'title,url');
    u.searchParams.set('typoTolerance', 'false');
    u.searchParams.set('advancedSyntax', 'true');
    u.searchParams.set('numericFilters', `created_at_i>${Math.floor(since.getTime() / 1000)},points>=${cfg.min_points ?? 10}`);
    const { hits = [] } = await get(u.href, { fetchImpl });
    for (const h of hits) {
      const discussion = `https://news.ycombinator.com/item?id=${h.objectID}`;
      items.set(h.objectID, {
        source: 'Hacker News',
        title: h.title,
        url: h.url || discussion,
        published: iso(h.created_at),
        excerpt: clip(h.story_text ?? ''),
        meta: { points: h.points, comments: h.num_comments, discussion, query: q },
      });
    }
  }
  return [...items.values()];
}

export async function huggingFacePapers(cfg, { since, fetchImpl }) {
  const words = (cfg.paper_keywords ?? []).map((k) => k.toLowerCase());
  const papers = await get('https://huggingface.co/api/daily_papers?limit=100', { fetchImpl });
  return papers
    .filter((p) => new Date(p.publishedAt) >= since)
    .filter((p) => {
      const text = `${p.title ?? p.paper?.title ?? ''} ${p.summary ?? p.paper?.summary ?? ''}`.toLowerCase();
      return words.length === 0 || words.some((w) => text.includes(w));
    })
    .map((p) => ({
      source: 'Hugging Face papers',
      title: p.title ?? p.paper?.title,
      url: `https://huggingface.co/papers/${p.paper?.id}`,
      published: iso(p.publishedAt),
      excerpt: clip(p.summary ?? p.paper?.summary),
      meta: { upvotes: p.paper?.upvotes, comments: p.numComments },
    }));
}

export async function huggingFaceTrending(cfg, { fetchImpl }) {
  const n = cfg.trending_models ?? 20;
  const models = await get(`https://huggingface.co/api/models?sort=trendingScore&limit=${n}`, { fetchImpl });
  return models.map((m) => ({
    source: 'Hugging Face trending',
    title: m.id,
    url: `https://huggingface.co/${m.id}`,
    published: iso(m.createdAt),
    excerpt: clip([m.pipeline_tag, m.library_name].filter(Boolean).join(' · ')),
    meta: { likes: m.likes, downloads: m.downloads, trending: m.trendingScore },
  }));
}

export async function arxiv(cfg, { since, fetchImpl, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const items = new Map();
  for (const [i, q] of (cfg.queries ?? []).entries()) {
    if (i > 0) await sleep(3000); // arXiv asks for 3 seconds between requests
    const u = new URL('https://export.arxiv.org/api/query');
    u.searchParams.set('search_query', q);
    u.searchParams.set('sortBy', 'submittedDate');
    u.searchParams.set('sortOrder', 'descending');
    u.searchParams.set('max_results', String(cfg.max_results ?? 25));
    const xml = await get(u.href, { fetchImpl, as: 'text' });
    for (const e of parseFeed(xml)) {
      if (!e.published || new Date(e.published) < since || !/arxiv\.org\/abs\//.test(e.url)) continue;
      const url = e.url.replace(/^http:/, 'https:').replace(/v\d+$/, '');
      items.set(url, { source: 'arXiv', title: e.title, url, published: e.published, excerpt: clip(e.summary), meta: { query: q } });
    }
  }
  return [...items.values()];
}

export async function githubReleases(repos, { since, fetchImpl, token }) {
  const headers = { accept: 'application/vnd.github+json', ...(token ? { authorization: `Bearer ${token}` } : {}) };
  const items = [];
  for (const repo of repos ?? []) {
    const releases = await get(`https://api.github.com/repos/${repo}/releases?per_page=5`, { fetchImpl, headers });
    for (const r of releases) {
      if (r.draft || !r.published_at || new Date(r.published_at) < since) continue;
      items.push({
        source: 'GitHub releases',
        title: `${repo} ${r.name || r.tag_name}`,
        url: r.html_url,
        published: iso(r.published_at),
        excerpt: clip(r.body),
        meta: { repo, tag: r.tag_name, prerelease: r.prerelease },
      });
    }
  }
  return items;
}

export async function feeds(list, { since, fetchImpl }) {
  const items = [];
  for (const f of list ?? []) {
    const xml = await get(f.url, { fetchImpl, as: 'text' });
    for (const e of parseFeed(xml)) {
      if (!e.url || (e.published && new Date(e.published) < since)) continue;
      items.push({ source: f.name, title: e.title, url: e.url, published: e.published, excerpt: clip(e.summary), meta: {} });
    }
  }
  return items;
}

/** Every configured source, as [name, collect()] pairs; one failing does not stop the rest. */
export function collectors(config, ctx) {
  return [
    ['Hacker News', () => hackerNews(config.hacker_news ?? {}, ctx)],
    ['Hugging Face papers', () => huggingFacePapers(config.hugging_face ?? {}, ctx)],
    ['Hugging Face trending', () => huggingFaceTrending(config.hugging_face ?? {}, ctx)],
    ['arXiv', () => arxiv(config.arxiv ?? {}, ctx)],
    ['GitHub releases', () => githubReleases(config.github_releases, ctx)],
    ['Feeds', () => feeds(config.feeds, ctx)],
  ];
}
