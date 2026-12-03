// Link card data from a live page (SOCIAL-12).
//
// Some platforms (Bluesky first, LinkedIn later) do not build a link preview for
// posts made through their API, so the adapter has to supply the card itself.
// The card is built from the live page's Open Graph tags — the same ones the
// site already emits for every post (src/layouts/BaseLayout.astro) — so what a
// reader sees matches what a hand-pasted link would show.
import sharp from 'sharp';

const META_RE = /<meta\b[^>]*>/gi;
const ATTR_RE = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

/** Decode the HTML entities that can appear in an attribute value. */
export function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : m;
    }
    return NAMED[e.toLowerCase()] ?? m;
  });
}

/**
 * Open Graph values from an HTML document, as { 'og:title': '...', ... }.
 * The first occurrence of each property wins. Attribute order and quoting do
 * not matter; `name=` is accepted as well as `property=`.
 */
export function parseOpenGraph(html) {
  const og = {};
  for (const [tag] of html.matchAll(META_RE)) {
    const attrs = {};
    for (const m of tag.matchAll(ATTR_RE)) attrs[m[1].toLowerCase()] = m[2] ?? m[3] ?? m[4];
    const key = (attrs.property ?? attrs.name ?? '').toLowerCase();
    if (key.startsWith('og:') && attrs.content !== undefined && !(key in og)) {
      og[key] = decodeEntities(attrs.content).trim();
    }
  }
  return og;
}

/**
 * Fetch a page and return its card: { title, description, imageUrl }.
 * Throws if the page cannot be fetched or has no og:title / og:image — a card
 * without them would look broken, and it is better to fail before posting.
 */
export async function fetchLinkCard(pageUrl, { fetchImpl = fetch, timeoutMs = 15000 } = {}) {
  const res = await fetchImpl(pageUrl, { signal: AbortSignal.timeout(timeoutMs) });
  if (res.status !== 200) throw new Error(`could not read ${pageUrl} for its link card (HTTP ${res.status})`);
  const og = parseOpenGraph(await res.text());
  const missing = ['og:title', 'og:image'].filter((k) => !og[k]);
  if (missing.length > 0) throw new Error(`${pageUrl} has no ${missing.join(' or ')} tag for its link card`);
  return {
    title: og['og:title'],
    description: og['og:description'] ?? '',
    imageUrl: new URL(og['og:image'], pageUrl).href,
  };
}

/** Download an image: { bytes: Buffer, type: 'image/...' }. */
export async function fetchImage(imageUrl, { fetchImpl = fetch, timeoutMs = 15000 } = {}) {
  const res = await fetchImpl(imageUrl, { signal: AbortSignal.timeout(timeoutMs) });
  if (res.status !== 200) throw new Error(`could not download the card image ${imageUrl} (HTTP ${res.status})`);
  const type = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
  if (!type.startsWith('image/')) throw new Error(`the card image ${imageUrl} is not an image (${type || 'no type'})`);
  return { bytes: Buffer.from(await res.arrayBuffer()), type };
}

const PASSTHROUGH = new Set(['image/jpeg', 'image/png', 'image/webp']);

/**
 * Make an image fit a platform's upload limit. A common format already under the
 * limit is returned untouched; anything else is re-encoded as JPEG, shrinking
 * width and quality step by step until it fits. `accept` narrows the formats
 * kept as they are, for a platform that takes fewer (LinkedIn: no WebP).
 *
 * @param {{ bytes: Buffer, type: string }} image
 * @param {number} maxBytes
 * @param {{ accept?: Set<string> }} [opts]
 * @returns {Promise<{ bytes: Buffer, type: string, resized: boolean }>}
 */
export async function fitImage({ bytes, type }, maxBytes, { accept = PASSTHROUGH } = {}) {
  if (accept.has(type) && bytes.length <= maxBytes) return { bytes, type, resized: false };
  for (const width of [1200, 1000, 800, 600]) {
    for (const quality of [85, 75, 60]) {
      const out = await sharp(bytes)
        .rotate()
        .resize({ width, withoutEnlargement: true })
        .flatten({ background: '#ffffff' })
        .jpeg({ quality, mozjpeg: true })
        .toBuffer();
      if (out.length <= maxBytes) return { bytes: out, type: 'image/jpeg', resized: true };
    }
  }
  throw new Error(`could not shrink the card image under ${maxBytes} bytes`);
}
