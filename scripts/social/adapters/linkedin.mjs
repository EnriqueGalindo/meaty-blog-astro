// LinkedIn adapter (SOCIAL-25).
//
// Posts the draft's LinkedIn text to Enrique's personal profile as an article
// post: the text, then a card for the blog post. LinkedIn does not build link
// previews for API posts ("The Posts API does not support URL scraping"), so,
// as for Bluesky, the card's title, description and image are taken from the
// live page's Open Graph tags and the image is uploaded here.
//
// Calls, as Microsoft Learn documents them (Posts API, Images API):
//   GET  api.linkedin.com/v2/userinfo                       whose profile (sub)
//   POST api.linkedin.com/rest/images?action=initializeUpload  an upload slot
//   PUT  <uploadUrl>                                         the image bytes
//   POST api.linkedin.com/rest/posts                         the post; its URN
//                                                            is the x-restli-id
//                                                            response header
//
// The token (LINKEDIN_ACCESS_TOKEN: the environment, or Secret Manager secret
// social-linkedin-access-token, stored by `pnpm social:linkedin-auth`) goes in
// the Authorization header, never in a URL, and is never printed.
import { createCredentials } from '../credentials.mjs';
import { fetchImage, fetchLinkCard, fitImage } from '../link-card.mjs';
import { LINKEDIN_API, whoAmI } from '../linkedin-token.mjs';

// LinkedIn's versioned REST APIs need a Linkedin-Version header (YYYYMM). Each
// version is supported for at least a year; move this forward before it is
// sunset (Microsoft Learn, "LinkedIn Marketing API Versioning").
export const LINKEDIN_VERSION = '202611';

// The Images API takes JPG, GIF and PNG, under 36,152,320 pixels; no byte
// limit is documented, so stay well inside a size that uploads quickly.
const ACCEPTED_IMAGES = new Set(['image/jpeg', 'image/png', 'image/gif']);
const MAX_IMAGE_BYTES = 5_000_000;

// LinkedIn's "little text format" treats these as markup in `commentary`, and
// every one must be backslash-escaped to show as itself.
const RESERVED = /[\\|{}@[\]()<>#*_~]/g;

/** Draft text -> commentary that shows exactly as written. */
export function escapeCommentary(text) {
  return text.replace(RESERVED, (c) => `\\${c}`);
}

/** urn:li:share:123 -> https://www.linkedin.com/feed/update/urn:li:share:123/ */
export function postUrl(urn) {
  return `https://www.linkedin.com/feed/update/${urn}/`;
}

class LinkedInError extends Error {}

/**
 * @param {{ env?: NodeJS.ProcessEnv, fetchImpl?: typeof fetch,
 *           credentials?: ReturnType<typeof createCredentials> }} [opts]
 * @returns {import('./index.mjs').Adapter}
 */
export function createLinkedInAdapter({ env = process.env, fetchImpl = fetch, credentials: creds = createCredentials({ env }) } = {}) {
  /** One call to LinkedIn. Returns { data, headers }. */
  async function call(step, method, url, { token, json, body, contentType } = {}) {
    const headers = { authorization: `Bearer ${token}` };
    if (url.startsWith(`${LINKEDIN_API}/rest/`)) {
      headers['linkedin-version'] = LINKEDIN_VERSION;
      headers['x-restli-protocol-version'] = '2.0.0';
    }
    if (json !== undefined) {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(json);
    } else if (contentType) {
      headers['content-type'] = contentType;
    }
    let res;
    try {
      res = await fetchImpl(url, { method, headers, body, signal: AbortSignal.timeout(30000) });
    } catch (e) {
      throw new LinkedInError(`${step} failed: ${e.message}`);
    }
    const text = await res.text();
    let data = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      /* not JSON (the upload answers with an empty body) */
    }
    if (!res.ok) {
      // REST errors are { message, status, serviceErrorCode }. Never include
      // the request: it carries the token header and the post text.
      const why = data.message ?? data.error_description ?? text.slice(0, 200);
      throw new LinkedInError(`${step} failed (HTTP ${res.status}${why ? `: ${why}` : ''})`);
    }
    return { data, headers: res.headers };
  }

  async function token() {
    const found = await creds.find('LINKEDIN_ACCESS_TOKEN');
    if (found.source === 'missing') {
      throw new LinkedInError(
        `LinkedIn credentials missing: set LINKEDIN_ACCESS_TOKEN in .env, or store Secret Manager secret ${found.secretId} ` +
          'with `pnpm social:linkedin-auth`. See scripts/social/README.md'
      );
    }
    return found.value;
  }

  async function me(t) {
    try {
      return await whoAmI({ token: t, fetchImpl });
    } catch (e) {
      throw new LinkedInError(`${e.message}. An expired or revoked token needs replacing: pnpm social:linkedin-auth`);
    }
  }

  async function card(url) {
    const { title, description, imageUrl } = await fetchLinkCard(url, { fetchImpl });
    const original = await fetchImage(imageUrl, { fetchImpl });
    const image = await fitImage(original, MAX_IMAGE_BYTES, { accept: ACCEPTED_IMAGES });
    return { title, description, imageUrl, original, image };
  }

  return {
    platform: 'linkedin',

    async publish({ text, url }) {
      const t = await token();
      // Build the card first: a broken page or image fails before anything is
      // sent to LinkedIn.
      const c = await card(url);
      const author = `urn:li:person:${(await me(t)).id}`;

      const { data: slot } = await call('reserving the image upload (POST /rest/images)', 'POST', `${LINKEDIN_API}/rest/images?action=initializeUpload`, {
        token: t,
        json: { initializeUploadRequest: { owner: author } },
      });
      const { uploadUrl, image } = slot.value ?? {};
      if (!uploadUrl || !image) throw new LinkedInError('reserving the image upload gave no upload URL or image URN');
      await call('uploading the image', 'PUT', uploadUrl, { token: t, body: c.image.bytes, contentType: c.image.type });

      const article = { source: url, title: c.title, thumbnail: image };
      if (c.description) article.description = c.description;
      const { headers } = await call('creating the post (POST /rest/posts)', 'POST', `${LINKEDIN_API}/rest/posts`, {
        token: t,
        json: {
          author,
          commentary: escapeCommentary(text),
          visibility: 'PUBLIC',
          distribution: { feedDistribution: 'MAIN_FEED', targetEntities: [], thirdPartyDistributionChannels: [] },
          content: { article },
          lifecycleState: 'PUBLISHED',
          isReshareDisabledByAuthor: false,
        },
      });
      // The post is up once LinkedIn answers 201; nothing after this may throw,
      // or the ledger would miss it and the next run would post it twice.
      const urn = headers.get('x-restli-id') ?? headers.get('x-linkedin-id');
      return urn ? { url: postUrl(urn), id: urn } : { url: 'https://www.linkedin.com/in/me/recent-activity/all/' };
    },

    // Dry run: reads the page, the image and whose profile the token posts to
    // (GET /v2/userinfo). Uploads and posts nothing.
    async preview({ text, url }) {
      const c = await card(url);
      const kb = (n) => (n < 1024 ? `${n} bytes` : `${Math.round(n / 1024)} KB`);
      const fields = { token: await creds.describe('LINKEDIN_ACCESS_TOKEN') };
      try {
        fields.account = (await me(await token())).name;
      } catch (e) {
        fields.account = `could not check: ${e.message}`;
      }
      fields['card title'] = c.title;
      fields['card description'] = c.description || '(none)';
      fields['card image'] = c.image.resized
        ? `${c.imageUrl} (${kb(c.original.bytes.length)} ${c.original.type}, converted to ${kb(c.image.bytes.length)} ${c.image.type})`
        : `${c.imageUrl} (${kb(c.image.bytes.length)} ${c.image.type})`;
      const escaped = (text.match(RESERVED) ?? []).length;
      if (escaped > 0) fields['escaped characters'] = `${escaped} (LinkedIn markup characters, shown as written)`;
      return fields;
    },
  };
}
