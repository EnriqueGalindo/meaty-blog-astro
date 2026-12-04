// One X sign-in per process (SOCIAL-27, SOCIAL-39), shared by the X adapter
// and the conversation collector.
//
// X replaces the refresh token every time it is used, so the new one is stored
// in Secret Manager before the access token is handed out, and the access
// token (valid two hours) is kept for the rest of the process. Asking twice
// therefore refreshes once: a second refresh with the old token would fail.
import { pruneVersions, storeToken } from './token-store.mjs';
import { APP_SECRET_SECRET, TOKEN_SECRET, refreshTokens } from './x-token.mjs';

export class XSessionError extends Error {}

/**
 * @param {{ env: NodeJS.ProcessEnv, credentials: ReturnType<typeof import('./credentials.mjs').createCredentials>,
 *           readSecret: (id: string) => Promise<string | null>, secrets: object, fetchImpl?: typeof fetch,
 *           now?: () => number }} opts
 * @returns {{ accessToken: () => Promise<string> }}
 */
export function xSession({ env, credentials: creds, readSecret, secrets, fetchImpl = fetch, now = () => Date.now() }) {
  let cached = null;
  let pending = null;

  async function refresh() {
    const clientId = env.X_CLIENT_ID;
    if (!clientId) {
      throw new XSessionError('X_CLIENT_ID is not set (.env locally, a repository variable in CI). See scripts/social/README.md, "X"');
    }
    const found = await creds.find('X_REFRESH_TOKEN');
    if (found.source === 'missing') {
      throw new XSessionError(`X credentials missing: sign in with \`pnpm social:x-auth\`, which stores Secret Manager secret ${found.secretId}`);
    }
    const clientSecret = (await readSecret(APP_SECRET_SECRET))?.replace(/\r?\n$/, '') || undefined;
    let tokens;
    try {
      tokens = await refreshTokens({ refreshToken: found.value, clientId, clientSecret, fetchImpl });
    } catch (e) {
      throw new XSessionError(`${e.message}. If X refuses the stored token, sign in again: pnpm social:x-auth`);
    }
    if (tokens.refreshToken && tokens.refreshToken !== found.value) {
      try {
        await storeToken({ token: tokens.refreshToken, expiresAt: null, secrets, secretId: TOKEN_SECRET });
      } catch (e) {
        throw new XSessionError(
          `could not store X's new refresh token, so nothing was posted or read (${e.message}). ` +
            'The stored token may no longer work; if the next run fails, sign in again: pnpm social:x-auth'
        );
      }
      // Older versions only cost money; failing to prune must not stop the work.
      await pruneVersions({ secrets, secretId: TOKEN_SECRET, keep: 2 }).catch(() => {});
    }
    const life = (tokens.expiresIn ?? 7200) * 1000;
    cached = { token: tokens.accessToken, until: now() + life - 5 * 60 * 1000 };
    return cached.token;
  }

  return {
    async accessToken() {
      if (cached && cached.until > now()) return cached.token;
      pending ??= refresh().finally(() => {
        pending = null;
      });
      return pending;
    },
  };
}
