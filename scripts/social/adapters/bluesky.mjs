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
// Credentials come from the environment: BLUESKY_HANDLE and
// BLUESKY_APP_PASSWORD (an app password, never the account password), plus
// BLUESKY_SERVICE for an account not hosted on bsky.social. They are read only
// when publishing, and the password is never printed.
import { fetchLinkCard, fetchImage, fitImage } from '../link-card.mjs';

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

/** at://did:plc:x/app.bsky.feed.post/<rkey> -> https://bsky.app/profile/<handle>/post/<rkey> */
export function webUrl(atUri, handle) {
  const rkey = atUri.split('/').pop();
  return `https://bsky.app/profile/${handle}/post/${rkey}`;
}

class BlueskyError extends Error {}

/**
 * @param {{ env?: NodeJS.ProcessEnv, fetchImpl?: typeof fetch, now?: () => Date }} [opts]
 * @returns {import('./index.mjs').Adapter}
 */
export function createBlueskyAdapter({ env = process.env, fetchImpl = fetch, now = () => new Date() } = {}) {
  const service = () => (env.BLUESKY_SERVICE || DEFAULT_SERVICE).replace(/\/+$/, '');

  function credentials() {
    const missing = ['BLUESKY_HANDLE', 'BLUESKY_APP_PASSWORD'].filter((k) => !env[k]);
    if (missing.length > 0) {
      throw new BlueskyError(
        `Bluesky credentials missing: set ${missing.join(' and ')} (in .env locally; see scripts/social/README.md)`
      );
    }
    return { identifier: env.BLUESKY_HANDLE.replace(/^@/, ''), password: env.BLUESKY_APP_PASSWORD };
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

  async function card(url) {
    const { title, description, imageUrl } = await fetchLinkCard(url, { fetchImpl });
    const original = await fetchImage(imageUrl, { fetchImpl });
    const image = await fitImage(original, MAX_THUMB_BYTES);
    return { title, description, imageUrl, original, image };
  }

  return {
    platform: 'bluesky',

    async publish({ text, url }) {
      const textBytes = new TextEncoder().encode(text).length;
      if (textBytes > MAX_TEXT_BYTES) {
        throw new BlueskyError(`text is ${textBytes} bytes; Bluesky allows ${MAX_TEXT_BYTES}`);
      }
      const creds = credentials();
      // Build the card before logging in: a broken page or image fails here,
      // before anything touches the account.
      const c = await card(url);

      let session;
      try {
        session = await xrpc('com.atproto.server.createSession', { json: creds });
      } catch (e) {
        throw new BlueskyError(
          `Bluesky rejected the login for ${creds.identifier}. Check BLUESKY_HANDLE and BLUESKY_APP_PASSWORD. (${e.message})`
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
      const facets = linkFacets(text);
      if (facets.length > 0) record.facets = facets;

      const created = await xrpc('com.atproto.repo.createRecord', {
        token,
        json: { repo: session.did, collection: 'app.bsky.feed.post', record },
      });
      return { url: webUrl(created.uri, session.handle ?? creds.identifier), id: created.uri };
    },

    // Dry run: everything a real post would use except the account. Reads the
    // page and image; never logs in, so it works before credentials exist.
    async preview({ text, url }) {
      const c = await card(url);
      const kb = (n) => (n < 1024 ? `${n} bytes` : `${Math.round(n / 1024)} KB`);
      const image = c.image.resized
        ? `${c.imageUrl} (${kb(c.original.bytes.length)}, resized to ${kb(c.image.bytes.length)} ${c.image.type})`
        : `${c.imageUrl} (${kb(c.image.bytes.length)} ${c.image.type})`;
      const handle = env.BLUESKY_HANDLE ? `@${env.BLUESKY_HANDLE.replace(/^@/, '')}` : '(BLUESKY_HANDLE not set)';
      const fields = {
        account: `${handle}${env.BLUESKY_APP_PASSWORD ? '' : ' — BLUESKY_APP_PASSWORD not set'}`,
        'card title': c.title,
        'card description': c.description || '(none)',
        'card image': image,
      };
      const links = linkFacets(text).map((f) => f.features[0].uri);
      if (links.length > 0) fields['links in text'] = links.join(', ');
      return fields;
    },
  };
}
