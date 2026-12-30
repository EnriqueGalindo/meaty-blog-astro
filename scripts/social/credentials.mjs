// Platform credentials for social publishing (SOCIAL-13).
//
// One lookup, two sources, in this order:
//   1. the environment — a local `.env` (loaded by `pnpm social:publish`) or
//      the shell. Checked first so local use needs no Secret Manager access.
//   2. Google Secret Manager, project `meatyblog`, secret `social-<name>` —
//      read keylessly through Application Default Credentials, the same way
//      the content sync reads the bucket. This is how CI gets credentials,
//      since the org's no-service-account-keys policy rules out key files.
//
// Values are never printed: errors name the environment variable and the
// secret, and `--dry-run` reports only where a value was found.
import { GoogleAuth } from 'google-auth-library';

export const SECRETS_PROJECT = process.env.SOCIAL_SECRETS_PROJECT ?? 'meatyblog';
const PROJECT = SECRETS_PROJECT;

/**
 * Every credential the adapters may ask for: environment variable → secret ID.
 * Secret IDs start with `social-` so access can be granted per secret and they
 * stand apart from the project's other secrets.
 */
export const CREDENTIALS = {
  BLUESKY_APP_PASSWORD: 'social-bluesky-app-password',
  // Long-lived (60 days); stored by `pnpm social:threads-auth` (SOCIAL-20).
  THREADS_ACCESS_TOKEN: 'social-threads-access-token',
  // 60 days, not refreshable; stored by `pnpm social:linkedin-auth` (SOCIAL-23).
  LINKEDIN_ACCESS_TOKEN: 'social-linkedin-access-token',
  // OAuth 2.0 refresh token, replaced on use; stored by `pnpm social:x-auth` (SOCIAL-26).
  X_REFRESH_TOKEN: 'social-x-refresh-token',
  // For looking up videos (videos.mjs); saved by the Recipe Cut app, up to a year.
  BUFFER_API_KEY: 'social-buffer-api-key',
};

// Credentials outside CREDENTIALS (which CI's access check reads in full).
// Looked up the same way: environment first, then Secret Manager.
export const LOCAL_CREDENTIALS = {
  // For `pnpm social:draft` (SOCIAL-35): local only, never granted to CI
  // (NOT_FOR_CI in grant-ci-access.sh). Anthropic keys do not expire.
  ANTHROPIC_API_KEY: 'social-anthropic-api-key',
  // For ranking signals in CI (SOCIAL-40): a separate key, so the drafting key
  // stays local and this one can carry its own spend limit. Runs on main read it.
  SIGNALS_ANTHROPIC_API_KEY: 'social-anthropic-signals-key',
};

// The GitHub token Cloud Scheduler uses to start the workflows (SOCIAL-29).
// Not in CREDENTIALS: no adapter or CI job reads it; only its expiry is checked.
export const GITHUB_DISPATCH_SECRET = 'social-github-dispatch-token';

export class CredentialError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = 'CredentialError';
  }
}

/** Thrown by a secret reader when Secret Manager answers but refuses or fails. */
export class SecretReadError extends Error {}

/**
 * Read the latest version of a secret. Resolves with its text, or null when the
 * secret (or any enabled version) does not exist. Throws SecretReadError for
 * anything else: no credentials, permission denied, network failure.
 */
export function secretManagerReader({ project = PROJECT, auth } = {}) {
  const get = secretManagerGet({ auth });
  return async (secretId) => {
    const data = await get(`projects/${project}/secrets/${secretId}/versions/latest:access`);
    return data === null ? null : Buffer.from(data.payload.data, 'base64').toString('utf8');
  };
}

/**
 * Call the Secret Manager v1 API through Application Default Credentials:
 * `(method, resource, data?)` resolves with the JSON body, or null on 404, and
 * throws SecretReadError otherwise (the name predates writes; it covers any
 * refused or failed call). Shared by the readers here, the metadata reader in
 * token-expiry.mjs and the token writer in threads-token.mjs.
 */
export function secretManagerRequest({ auth } = {}) {
  let client;
  return async (method, resource, data) => {
    try {
      client ??= await (auth ?? new GoogleAuth({ scopes: 'https://www.googleapis.com/auth/cloud-platform' })).getClient();
      const res = await client.request({
        url: `https://secretmanager.googleapis.com/v1/${resource}`,
        method,
        data,
        timeout: 20000,
      });
      return res.data;
    } catch (e) {
      const status = e.response?.status;
      if (status === 404) return null;
      // Google error bodies carry no secret data; e.message for auth failures
      // can be long, so keep the first line. API errors are { error: { message } };
      // OAuth token errors are { error: 'invalid_grant', error_description }.
      const body = e.response?.data;
      const why = body?.error?.message ?? body?.error_description ?? String(e.message).split('\n')[0];
      const detail = status ? `HTTP ${status}: ${why}` : why;
      // No local sign-in, or one the org's reauth policy has expired.
      const signIn = /invalid_grant|invalid_rapt|reauth|default credentials/i.test(`${body?.error} ${why}`);
      throw new SecretReadError(
        signIn ? `${detail.replace(/\.$/, '')}. Google sign-in needs renewing: run \`gcloud auth application-default login\`` : detail
      );
    }
  };
}

/** GET a Secret Manager v1 resource: its JSON body, or null on 404. */
export function secretManagerGet({ auth } = {}) {
  const call = secretManagerRequest({ auth });
  return (resource) => call('GET', resource);
}

/**
 * @param {{ env?: NodeJS.ProcessEnv, readSecret?: (secretId: string) => Promise<string | null> }} [opts]
 *   `readSecret` is injectable for tests.
 */
export function createCredentials({ env = process.env, readSecret = secretManagerReader() } = {}) {
  const cache = new Map();

  /**
   * Find a credential without throwing for "missing".
   * @returns {Promise<{ value?: string, source: 'environment' | 'Secret Manager' | 'missing', secretId: string }>}
   * @throws {CredentialError} if Secret Manager could not be read.
   */
  async function find(name) {
    const known = Object.hasOwn(CREDENTIALS, name) ? CREDENTIALS : Object.hasOwn(LOCAL_CREDENTIALS, name) ? LOCAL_CREDENTIALS : null;
    if (!known) throw new CredentialError(`unknown credential ${name}`);
    const secretId = known[name];
    if (env[name]) return { value: env[name], source: 'environment', secretId };
    if (!cache.has(name)) {
      cache.set(
        name,
        readSecret(secretId).catch((e) => {
          cache.delete(name); // let a later call retry
          throw new CredentialError(
            `${name} is not set, and Secret Manager secret ${secretId} could not be read (${e.message})`,
            { cause: e }
          );
        })
      );
    }
    // Secrets created with `echo` end in a newline the token never had.
    const raw = await cache.get(name);
    const value = raw?.replace(/\r?\n$/, '');
    return value ? { value, source: 'Secret Manager', secretId } : { source: 'missing', secretId };
  }

  return {
    find,
    /** The value of a credential, or a CredentialError naming where it was looked for. */
    async get(name) {
      const found = await find(name);
      if (found.source === 'missing') {
        throw new CredentialError(
          `${name} is not set, and Secret Manager secret ${found.secretId} does not exist or is empty ` +
            '(see scripts/social/README.md)'
        );
      }
      return found.value;
    },
    /** Where a credential would come from, for `--dry-run`. Never includes the value. */
    async describe(name) {
      try {
        const { source, secretId } = await find(name);
        if (source === 'environment') return 'found in the environment (.env)';
        if (source === 'Secret Manager') return `found in Secret Manager (${secretId})`;
        return `MISSING — set ${name} in .env or create Secret Manager secret ${secretId}`;
      } catch (e) {
        return `could not check: ${e.message}`;
      }
    },
  };
}
