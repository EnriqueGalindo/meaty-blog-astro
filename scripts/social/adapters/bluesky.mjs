// Bluesky adapter (SOCIAL-12).
//
// Posts the draft text with a link card for the blog post. Bluesky does not
// build link previews for posts made through its API, so the card's title,
// description and image are taken from the live page's Open Graph tags and the
// image is uploaded here. URLs written into the text itself are made clickable
// with link facets.
//
// Three XRPC calls, plain fetch, no SDK:
//   com.atproto.server.createSession   app password -> access token + DID
//   com.atproto.repo.uploadBlob        the card image
//   com.atproto.repo.createRecord      the app.bsky.feed.post record
//
// BLUESKY_HANDLE (public, so a plain environment variable) and the app
// password, never the account password, which comes from the environment or
// Secret Manager via ../credentials.mjs. BLUESKY_SERVICE is only for an account
// not hosted on bsky.social. Credentials are read only when publishing, and the
// password is never printed.
import { fetchLinkCard, fetchImage, fitImage } from '../link-card.mjs';
import { createCredentials } from '../credentials.mjs';

const DEFAULT_SERVICE = 'https://bsky.social';
// Limits from the app.bsky lexicons: post text maxLength (bytes) and the
// external embed's thumb maxSize. The 300-grapheme limit is enforced earlier,
// by the draft loader (platforms.mjs).
export const MAX_TEXT_BYTES = 3000;
export const MAX_THUMB_BYTES = 1_000_000;

const URL_IN_TEXT = /https?:\/\/[^\s<>"'`]+[^\s<>"'`.,;:!?)\]}]/g;

/**
 * Link facets for every http(s) URL written into `text`. Bluesky indexes facets
 * by UTF-8 byte offsets, not characters, so anything non-ASCII before a link
 * shifts its offsets.
 */
export function linkFacets(text) {
  const enc = new TextEncoder();
  return [...text.matchAll(URL_IN_TEXT)].map((m) => {
    const byteStart = enc.encode(text.slice(0, m.index)).length;
    return {
      index: { byteStart, byteEnd: byteStart + enc.encode(m[0]).length },
      features: [{ $type: 'app.bsky.richtext.facet#link', uri: m[0] }],
    };
  });
}

// Hashtags, as the atproto reference client detects them (SOCIAL-30): a `#` or
// full-width `＃` at the start or after whitespace, then a body that is not only
// digits and punctuation. Trailing punctuation is not part of the tag.
const TAG_IN_TEXT = /(^|\s)[#＃]((?!\ufe0f)[^\s\u00AD\u2060\u200A\u200B\u200C\u200D\u20e2]*[^\d\s\p{P}\u00AD\u2060\u200A\u200B\u200C\u200D\u20e2]+[^\s\u00AD\u2060\u200A\u200B\u200C\u200D\u20e2]*)?/gu;
const MAX_TAG_GRAPHEMES = 64;
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/**
 * Tag facets for every hashtag in `text`, so hashtag feeds and search find the
 * post. The range covers the `#`; the tag value does not include it. Offsets
 * are UTF-8 bytes, like link facets.
 */
export function tagFacets(text) {
  const enc = new TextEncoder();
  const facets = [];
  for (const m of text.matchAll(TAG_IN_TEXT)) {
    let tag = m[2];
    if (!tag) continue;
    tag = tag.trim().replace(/\p{P}+$/gu, '');
    if (!tag || [...graphemes.segment(tag)].length > MAX_TAG_GRAPHEMES) continue;
    const start = m.index + m[1].length; // the `#`
    const byteStart = enc.encode(text.slice(0, start)).length;
    const byteEnd = byteStart + enc.encode(text.slice(start, start + 1 + tag.length)).length;
    facets.push({ index: { byteStart, byteEnd }, features: [{ $type: 'app.bsky.richtext.facet#tag', tag }] });
  }
  return facets;
}

/** at://did:plc:x/app.bsky.feed.post/<rkey> -> https://bsky.app/profile/<handle>/post/<rkey> */
export function webUrl(atUri, handle) {
  const rkey = atUri.split('/').pop();
  return `https://bsky.app/profile/${handle}/post/${rkey}`;
}

class BlueskyError extends Error {}

/**
 * @param {{ env?: NodeJS.ProcessEnv, fetchImpl?: typeof fetch, now?: () => Date,
 *           credentials?: ReturnType<typeof createCredentials> }} [opts]
 * @returns {import('./index.mjs').Adapter}
 */
export function createBlueskyAdapter({
  env = process.env,
  fetchImpl = fetch,
  now = () => new Date(),
  credentials: creds = createCredentials({ env }),
} = {}) {
  const service = () => (env.BLUESKY_SERVICE || DEFAULT_SERVICE).replace(/\/+$/, '');

  async function credentials() {
    const missing = [];
    if (!env.BLUESKY_HANDLE) missing.push('BLUESKY_HANDLE (in .env locally, a repository variable in CI)');
    // Throws a CredentialError if Secret Manager cannot be read at all.
    const password = await creds.find('BLUESKY_APP_PASSWORD');
    if (password.source === 'missing') {
      missing.push(`BLUESKY_APP_PASSWORD (in .env, or Secret Manager secret ${password.secretId})`);
    }
    if (missing.length > 0) {
      throw new BlueskyError(`Bluesky credentials missing: set ${missing.join(' and ')}. See scripts/social/README.md`);
    }
    return { identifier: env.BLUESKY_HANDLE.replace(/^@/, ''), password: password.value };
  }

  async function xrpc(method, { token, json, body, contentType } = {}) {
    const headers = {};
    if (token) headers.authorization = `Bearer ${token}`;
    if (json !== undefined) {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(json);
    } else if (contentType) {
      headers['content-type'] = contentType;
    }
    const res = await fetchImpl(`${service()}/xrpc/${method}`, {
      method: 'POST',
      headers,
      body,
      signal: AbortSignal.timeout(30000),
    });
    const text = await res.text();
    let data;
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = {};
    }
    if (!res.ok) {
      // XRPC errors are { error, message }. Never include the request body: for
      // createSession it holds the password.
      const why = [data.error, data.message].filter(Boolean).join(': ') || text.slice(0, 200);
      throw new BlueskyError(`${method} failed (HTTP ${res.status}${why ? ` — ${why}` : ''})`);
    }
    return data;
  }

  async function card(url, given) {
    const { title, description, imageUrl } = given ? { ...given, imageUrl: "the video's picture" } : await fetchLinkCard(url, { fetchImpl });
    const original = given ? await given.image() : await fetchImage(imageUrl, { fetchImpl });
    const image = await fitImage(original, MAX_THUMB_BYTES);
    return { title, description, imageUrl, original, image };
  }

  return {
    platform: 'bluesky',

    async publish({ text, url, card: given }) {
      const textBytes = new TextEncoder().encode(text).length;
      if (textBytes > MAX_TEXT_BYTES) {
        throw new BlueskyError(`text is ${textBytes} bytes; Bluesky allows ${MAX_TEXT_BYTES}`);
      }
      const login = await credentials();
      // Build the card before logging in: a broken page or image fails here,
      // before anything touches the account.
      const c = await card(url, given);

      let session;
      try {
        session = await xrpc('com.atproto.server.createSession', { json: login });
      } catch (e) {
        throw new BlueskyError(
          `Bluesky rejected the login for ${login.identifier}. Check BLUESKY_HANDLE and BLUESKY_APP_PASSWORD. (${e.message})`
        );
      }
      const token = session.accessJwt;

      const { blob } = await xrpc('com.atproto.repo.uploadBlob', {
        token,
        body: c.image.bytes,
        contentType: c.image.type,
      });

      const record = {
        $type: 'app.bsky.feed.post',
        text,
        createdAt: now().toISOString(),
        langs: ['en'],
        embed: {
          $type: 'app.bsky.embed.external',
          external: { uri: url, title: c.title, description: c.description, thumb: blob },
        },
      };
      const facets = [...linkFacets(text), ...tagFacets(text)].sort((a, b) => a.index.byteStart - b.index.byteStart);
      if (facets.length > 0) record.facets = facets;

      const created = await xrpc('com.atproto.repo.createRecord', {
        token,
        json: { repo: session.did, collection: 'app.bsky.feed.post', record },
      });
      return { url: webUrl(created.uri, session.handle ?? login.identifier), id: created.uri };
    },

    // Dry run: everything a real post would use except the account. Reads the
    // page and image, and says where the app password would come from; never
    // logs in to Bluesky, so it works before credentials exist.
    async preview({ text, url, card: given }) {
      const c = await card(url, given);
      const kb = (n) => (n < 1024 ? `${n} bytes` : `${Math.round(n / 1024)} KB`);
      const image = c.image.resized
        ? `${c.imageUrl} (${kb(c.original.bytes.length)}, resized to ${kb(c.image.bytes.length)} ${c.image.type})`
        : `${c.imageUrl} (${kb(c.image.bytes.length)} ${c.image.type})`;
      const handle = env.BLUESKY_HANDLE ? `@${env.BLUESKY_HANDLE.replace(/^@/, '')}` : '(BLUESKY_HANDLE not set)';
      const fields = {
        account: handle,
        'app password': await creds.describe('BLUESKY_APP_PASSWORD'),
        'card title': c.title,
        'card description': c.description || '(none)',
        'card image': image,
      };
      const links = linkFacets(text).map((f) => f.features[0].uri);
      if (links.length > 0) fields['links in text'] = links.join(', ');
      const tags = tagFacets(text).map((f) => `#${f.features[0].tag}`);
      if (tags.length > 0) fields.hashtags = `${tags.join(', ')} (made searchable tags)`;
      return fields;
    },
  };
}
