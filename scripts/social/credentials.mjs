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
};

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
 * GET a Secret Manager v1 resource through Application Default Credentials.
 * Resolves with the JSON body, or null on 404; throws SecretReadError otherwise.
 * Shared by the value reader above and the metadata reader in token-expiry.mjs.
 */
export function secretManagerGet({ auth } = {}) {
  let client;
  return async (resource) => {
    try {
      client ??= await (auth ?? new GoogleAuth({ scopes: 'https://www.googleapis.com/auth/cloud-platform' })).getClient();
      const res = await client.request({ url: `https://secretmanager.googleapis.com/v1/${resource}`, timeout: 20000 });
      return res.data;
    } catch (e) {
      const status = e.response?.status;
      if (status === 404) return null;
      // Google error bodies carry no secret data; e.message for auth failures
      // can be long, so keep the first line. API errors are { error: { message } };
      // OAuth token errors are { error: 'invalid_grant', error_description }.
      const data = e.response?.data;
      const why = data?.error?.message ?? data?.error_description ?? String(e.message).split('\n')[0];
      const detail = status ? `HTTP ${status}: ${why}` : why;
      // No local sign-in, or one the org's reauth policy has expired.
      const signIn = /invalid_grant|invalid_rapt|reauth|default credentials/i.test(`${data?.error} ${why}`);
      throw new SecretReadError(
        signIn ? `${detail.replace(/\.$/, '')}. Google sign-in needs renewing: run \`gcloud auth application-default login\`` : detail
      );
    }
  };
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
    if (!Object.hasOwn(CREDENTIALS, name)) throw new CredentialError(`unknown credential ${name}`);
    const secretId = CREDENTIALS[name];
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
