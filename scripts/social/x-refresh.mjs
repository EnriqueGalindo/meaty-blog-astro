// Keep the X refresh token in use (SOCIAL-28).
//
// The X refresh token is used only when a post goes out to X, and X documents
// no lifetime for an unused one. Trading it for a new one every week keeps it
// from lapsing between blog posts. The new token is stored as the latest
// version of social-x-refresh-token, keeping the newest two (every version not
// destroyed is billed). Refreshing calls X's token endpoint only, which is not
// a billed request.
//
// A --check run makes no call: a refresh replaces the stored token, so it
// cannot be "tried". It reports only that a refresh would happen.
import { pruneVersions, storeToken } from './token-store.mjs';
import { TOKEN_SECRET, refreshTokens } from './x-token.mjs';

export const X_FIX = [
  'Posting to X needs a working refresh token, so the next X post fails until this is fixed. If X refused the token (revoked, or unused too long), sign in again:',
  '',
  '```bash',
  'pnpm social:x-auth',
  '```',
  '',
  '([README](https://github.com/EnriqueGalindo/meaty-blog-astro/blob/main/scripts/social/README.md#x).)',
].join('\n');

/**
 * @param {object} opts
 * @param {() => Promise<string | null>} opts.readToken  the stored refresh token
 * @param {string} [opts.clientId]
 * @param {string} [opts.clientSecret]  a confidential app's secret
 * @param {ReturnType<typeof import('./token-store.mjs').secretManagerWriter>} opts.secrets
 * @param {(value: string) => void} [opts.mask]
 * @param {boolean} [opts.checkOnly]
 * @param {typeof fetch} [opts.fetchImpl]
 * @returns {Promise<{ action: 'would-refresh' | 'refreshed', pruned?: string[] }>}
 * @throws {Error} with a message fit for the issue, never containing a token.
 */
export async function refreshXToken({ readToken, clientId, clientSecret, secrets, mask = () => {}, checkOnly = false, fetchImpl = fetch }) {
  const token = (await readToken())?.replace(/\r?\n$/, '');
  if (!token) throw new Error(`Secret Manager secret ${TOKEN_SECRET} does not exist or is empty`);
  mask(token);
  if (!clientId) throw new Error('X_CLIENT_ID is not set (a repository variable in CI, .env locally)');
  if (checkOnly) return { action: 'would-refresh' };

  const tokens = await refreshTokens({ refreshToken: token, clientId, clientSecret, fetchImpl });
  mask(tokens.accessToken);
  if (!tokens.refreshToken) throw new Error('X refreshed the token but returned no new refresh token');
  mask(tokens.refreshToken);
  if (tokens.refreshToken === token) return { action: 'refreshed', pruned: [] };
  await storeToken({ token: tokens.refreshToken, expiresAt: null, secrets, secretId: TOKEN_SECRET });
  const pruned = await pruneVersions({ secrets, secretId: TOKEN_SECRET, keep: 2 });
  return { action: 'refreshed', pruned };
}
