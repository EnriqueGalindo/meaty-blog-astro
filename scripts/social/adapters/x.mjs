// X adapter (SOCIAL-27).
//
// Posts the draft's X text with the blog post's link after a blank line. X
// builds the link card itself from the page's twitter:card / Open Graph tags,
// so nothing is uploaded. X bills per request: a post with a link costs $0.200
// (docs.x.com, "Pricing", read 2026-12-02), so the length is checked before
// any call and a dry run makes no billed call.
//
// Calls (docs.x.com):
//   POST api.x.com/2/oauth2/token   refresh token -> access token + new refresh token
//   POST api.x.com/2/tweets         the post; returns data.id
//
// The refresh token (X_REFRESH_TOKEN: the environment, or Secret Manager secret
// social-x-refresh-token, stored by `pnpm social:x-auth`) is replaced on every
// use, so the new one is stored in Secret Manager before anything is posted: a
// run that cannot store it posts nothing. Two runs must never refresh at once;
// the publish workflow's concurrency group guarantees that in CI.
//
// X_CLIENT_ID is the app's public client ID (.env locally, a repository variable
// in CI). A confidential app's client secret is read from Secret Manager secret
// social-x-app-secret. Tokens and the secret are never printed.
import { createCredentials, secretManagerReader } from '../credentials.mjs';
import { pruneVersions, secretManagerWriter, storeToken } from '../token-store.mjs';
import { APP_SECRET_SECRET, TOKEN_SECRET, X_API, refreshTokens } from '../x-token.mjs';
import { X_LIMIT, xPostText, xWeightedLength } from '../x-text.mjs';

/** What X bills for a post that contains a link, in US dollars. */
export const COST_PER_POST = 0.2;

class XError extends Error {}

/** https://x.com/i/status/<id>: needs no username (reading one is a billed call). */
export const postUrl = (id) => `https://x.com/i/status/${id}`;

/**
 * @param {{ env?: NodeJS.ProcessEnv, fetchImpl?: typeof fetch,
 *           credentials?: ReturnType<typeof createCredentials>,
 *           readSecret?: (id: string) => Promise<string | null>,
 *           secrets?: ReturnType<typeof secretManagerWriter> }} [opts]
 * @returns {import('./index.mjs').Adapter}
 */
export function createXAdapter({
  env = process.env,
  fetchImpl = fetch,
  readSecret = secretManagerReader(),
  credentials: creds = createCredentials({ env, readSecret }),
  secrets = secretManagerWriter(),
} = {}) {
  function compose(text, url) {
    const post = xPostText(text, url);
    const length = xWeightedLength(post);
    if (length > X_LIMIT) throw new XError(`the post with its link is ${length} X characters; X allows ${X_LIMIT}`);
    return { post, length };
  }

  async function client() {
    const clientId = env.X_CLIENT_ID;
    if (!clientId) {
      throw new XError('X_CLIENT_ID is not set (.env locally, a repository variable in CI). See scripts/social/README.md, "X"');
    }
    const clientSecret = (await readSecret(APP_SECRET_SECRET))?.replace(/\r?\n$/, '') || undefined;
    return { clientId, clientSecret };
  }

  /** Trade the stored refresh token for an access token, storing its successor first. */
  async function accessToken() {
    const found = await creds.find('X_REFRESH_TOKEN');
    if (found.source === 'missing') {
      throw new XError(`X credentials missing: sign in with \`pnpm social:x-auth\`, which stores Secret Manager secret ${found.secretId}`);
    }
    const { clientId, clientSecret } = await client();
    let tokens;
    try {
      tokens = await refreshTokens({ refreshToken: found.value, clientId, clientSecret, fetchImpl });
    } catch (e) {
      throw new XError(`${e.message}. If X refuses the stored token, sign in again: pnpm social:x-auth`);
    }
    if (tokens.refreshToken && tokens.refreshToken !== found.value) {
      try {
        await storeToken({ token: tokens.refreshToken, expiresAt: null, secrets, secretId: TOKEN_SECRET });
      } catch (e) {
        throw new XError(
          `could not store X's new refresh token, so nothing was posted (${e.message}). ` +
            'The stored token may no longer work; if the next run fails, sign in again: pnpm social:x-auth'
        );
      }
      // Older versions only cost money; failing to prune must not stop the post.
      await pruneVersions({ secrets, secretId: TOKEN_SECRET, keep: 2 }).catch(() => {});
    }
    return tokens.accessToken;
  }

  return {
    platform: 'x',

    async publish({ text, url }) {
      const { post } = compose(text, url);
      const token = await accessToken();
      let res;
      try {
        res = await fetchImpl(`${X_API}/2/tweets`, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ text: post }),
          signal: AbortSignal.timeout(30000),
        });
      } catch (e) {
        throw new XError(`creating the post (POST /2/tweets) failed: ${e.message}`);
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        // X errors are { title, detail } or { errors: [{ message }] }. Never
        // include the request: it carries the token and the post text.
        const why = data.detail ?? data.errors?.[0]?.message ?? data.title ?? '';
        throw new XError(`creating the post (POST /2/tweets) failed (HTTP ${res.status}${why ? `: ${why}` : ''})`);
      }
      // The post is up; nothing after this may throw, or the ledger would miss
      // it and the next run would post (and pay for) it twice.
      const id = data.data?.id;
      return id ? { url: postUrl(id), id: String(id) } : { url: 'https://x.com/' };
    },

    // Dry run: no call to X at all (a refresh would replace the stored token,
    // and reads are billed). Shows what would be sent and what it costs.
    async preview({ text, url }) {
      const { length } = compose(text, url);
      const fields = { 'refresh token': await creds.describe('X_REFRESH_TOKEN') };
      fields['client ID'] = env.X_CLIENT_ID ? 'set (X_CLIENT_ID)' : 'MISSING: set X_CLIENT_ID';
      fields['link placement'] = 'after the text, on its own line (X builds the card from the page\'s tags)';
      fields['X length'] = `${length} of ${X_LIMIT}, the link counted as 23`;
      fields.cost = `$${COST_PER_POST.toFixed(2)} (a post with a link)`;
      return fields;
    },
  };
}
