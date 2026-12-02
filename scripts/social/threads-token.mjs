// Get a long-lived Threads token into Secret Manager (SOCIAL-20).
//
// Threads issues tokens through a Meta developer app with the Threads use case.
// The sign-in window gives an authorization code; that is traded for a
// short-lived token (about an hour), which is exchanged, with the app secret,
// for a long-lived token (60 days). The long-lived token is stored as the latest
// version of `social-threads-access-token`, with its expiry in the secret's
// `expires-at` annotation for the weekly expiry check (SOCIAL-15).
//
// Endpoints as documented by Meta ("Get Access Tokens and Permissions",
// "Long-Lived Access Tokens"), on graph.threads.com. Tokens, codes and the app
// secret are never put into an error message: errors carry only the response's
// own error text, never the request URL or body.
import { SECRETS_PROJECT, secretManagerRequest } from './credentials.mjs';
import { EXPIRY_ANNOTATION } from './token-expiry.mjs';

export const THREADS_API = (process.env.THREADS_API_HOST ?? 'https://graph.threads.com').replace(/\/+$/, '');
export const THREADS_AUTHORIZE = 'https://threads.com/oauth/authorize';
export const TOKEN_SECRET = 'social-threads-access-token';
export const APP_SECRET_SECRET = 'social-threads-app-secret';
export const SCOPES = ['threads_basic', 'threads_content_publish'];

export class ThreadsAuthError extends Error {}

/** The sign-in window URL. */
export function authorizeUrl({ appId, redirectUri, state }) {
  const u = new URL(THREADS_AUTHORIZE);
  u.searchParams.set('client_id', appId);
  u.searchParams.set('redirect_uri', redirectUri);
  u.searchParams.set('scope', SCOPES.join(','));
  u.searchParams.set('response_type', 'code');
  if (state) u.searchParams.set('state', state);
  return u.href;
}

/**
 * The authorization code from what the author pasted: the code itself, or the
 * whole address the sign-in window redirected to. Threads appends `#_`, which
 * is not part of the code.
 */
export function cleanCode(pasted) {
  let s = String(pasted ?? '').trim();
  if (/^https?:\/\//.test(s)) {
    const u = new URL(s);
    if (u.searchParams.get('error')) {
      throw new ThreadsAuthError(`sign-in was not completed: ${u.searchParams.get('error_description') ?? u.searchParams.get('error')}`);
    }
    s = u.searchParams.get('code') ?? '';
  }
  s = s.replace(/#_?$/, '').trim();
  if (!s) throw new ThreadsAuthError('no authorization code found in what was pasted');
  return s;
}

async function threadsCall(step, url, init, fetchImpl) {
  let res;
  try {
    res = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(20000) });
  } catch (e) {
    throw new ThreadsAuthError(`${step} failed: ${e.message}`);
  }
  const text = await res.text();
  let data = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    /* not JSON */
  }
  if (!res.ok) {
    const why = data.error?.message ?? data.error_message ?? data.error_description ?? `HTTP ${res.status}`;
    throw new ThreadsAuthError(`${step} failed (HTTP ${res.status}): ${why}`);
  }
  return data;
}

/** Authorization code -> short-lived token. */
export async function codeToShortLived({ code, appId, appSecret, redirectUri, fetchImpl = fetch }) {
  const body = new URLSearchParams({
    client_id: appId,
    client_secret: appSecret,
    code,
    grant_type: 'authorization_code',
    redirect_uri: redirectUri,
  });
  const data = await threadsCall('trading the authorization code for a token', `${THREADS_API}/oauth/access_token`, { method: 'POST', body }, fetchImpl);
  if (!data.access_token) throw new ThreadsAuthError('trading the authorization code gave no token');
  return { accessToken: data.access_token, userId: data.user_id ? String(data.user_id) : undefined };
}

/** Short-lived token -> long-lived token, with its expiry. */
export async function shortToLongLived({ shortToken, appSecret, fetchImpl = fetch, now = () => new Date() }) {
  const u = new URL(`${THREADS_API}/access_token`);
  u.searchParams.set('grant_type', 'th_exchange_token');
  u.searchParams.set('client_secret', appSecret);
  u.searchParams.set('access_token', shortToken);
  const data = await threadsCall('exchanging for a long-lived token', u.href, { method: 'GET' }, fetchImpl);
  const seconds = Number(data.expires_in);
  if (!data.access_token || !Number.isFinite(seconds) || seconds <= 0) {
    throw new ThreadsAuthError('the long-lived token exchange gave no token or no expiry');
  }
  return { accessToken: data.access_token, expiresAt: new Date(now().getTime() + seconds * 1000) };
}

/**
 * What Threads says about a token: { isValid, expiresAt, issuedAt, scopes, userId }.
 * GET /v1.0/debug_token accepts a Threads tester's own token as the viewer, so
 * the token inspects itself and no app secret is needed. Meta's "User Token
 * Generator" hands testers a long-lived token, and this is how its expiry is
 * learned.
 */
export async function inspectToken({ token, fetchImpl = fetch }) {
  const u = new URL(`${THREADS_API}/v1.0/debug_token`);
  u.searchParams.set('input_token', token);
  u.searchParams.set('access_token', token);
  const { data } = await threadsCall('inspecting the token (GET /debug_token)', u.href, { method: 'GET' }, fetchImpl);
  if (!data) throw new ThreadsAuthError('GET /debug_token gave no data');
  const expires = Number(data.expires_at);
  const issued = Number(data.issued_at);
  return {
    isValid: data.is_valid === true,
    expiresAt: Number.isFinite(expires) && expires > 0 ? new Date(expires * 1000) : null,
    issuedAt: Number.isFinite(issued) && issued > 0 ? new Date(issued * 1000) : null,
    scopes: Array.isArray(data.scopes) ? data.scopes : [],
    userId: data.user_id ? String(data.user_id) : undefined,
  };
}

/**
 * Check a token that is meant to be long-lived and usable for posting, and
 * return its expiry. Refuses a token that is invalid, lacks a scope in SCOPES,
 * has no expiry, or expires within a day (a short-lived token, not a
 * long-lived one).
 */
export async function checkLongLived({ token, fetchImpl = fetch, now = () => new Date() }) {
  const t = await inspectToken({ token, fetchImpl });
  if (!t.isValid) throw new ThreadsAuthError('Threads says this token is not valid');
  const missing = SCOPES.filter((s) => !t.scopes.includes(s));
  if (missing.length > 0) {
    throw new ThreadsAuthError(`the token lacks the ${missing.join(' and ')} permission; add it to the app and generate a new token`);
  }
  if (!t.expiresAt) throw new ThreadsAuthError('Threads reports no expiry for this token');
  if (t.expiresAt.getTime() - now().getTime() < 24 * 60 * 60 * 1000) {
    throw new ThreadsAuthError(
      `this token expires on ${t.expiresAt.toISOString()}, within a day, so it is short-lived; use --token to exchange it`
    );
  }
  return { expiresAt: t.expiresAt, userId: t.userId };
}

/**
 * Long-lived token -> a fresh long-lived token (60 days from now), with its
 * expiry. Meta refreshes only a token at least 24 hours old and not expired;
 * no app secret is needed. The token goes in the query string as Meta
 * documents; the URL is never logged.
 */
export async function refreshLongLived({ token, fetchImpl = fetch, now = () => new Date() }) {
  const u = new URL(`${THREADS_API}/refresh_access_token`);
  u.searchParams.set('grant_type', 'th_refresh_token');
  u.searchParams.set('access_token', token);
  const data = await threadsCall('refreshing the token (GET /refresh_access_token)', u.href, { method: 'GET' }, fetchImpl);
  const seconds = Number(data.expires_in);
  if (!data.access_token || !Number.isFinite(seconds) || seconds <= 0) {
    throw new ThreadsAuthError('the refresh gave no token or no expiry');
  }
  return { accessToken: data.access_token, expiresAt: new Date(now().getTime() + seconds * 1000) };
}

/** Whose token this is: { id, username }. */
export async function whoAmI({ token, fetchImpl = fetch }) {
  const u = new URL(`${THREADS_API}/v1.0/me`);
  u.searchParams.set('fields', 'id,username');
  u.searchParams.set('access_token', token);
  const data = await threadsCall('checking the token (GET /me)', u.href, { method: 'GET' }, fetchImpl);
  if (!data.id || !data.username) throw new ThreadsAuthError('GET /me gave no id or username');
  return { id: String(data.id), username: data.username };
}

/**
 * Secret Manager writes for one project, through ADC.
 * @returns {{ annotations: (id: string) => Promise<Record<string, string> | null>,
 *             create: (id: string, annotations: Record<string, string>) => Promise<void>,
 *             addVersion: (id: string, value: string) => Promise<void>,
 *             setAnnotations: (id: string, annotations: Record<string, string>) => Promise<void>,
 *             enabledVersions: (id: string) => Promise<string[]>,
 *             destroyVersion: (id: string, version: string) => Promise<void> }}
 */
export function secretManagerWriter({ project = SECRETS_PROJECT, auth } = {}) {
  const call = secretManagerRequest({ auth });
  const path = (id) => `projects/${project}/secrets/${id}`;
  return {
    async annotations(id) {
      const s = await call('GET', path(id));
      return s === null ? null : (s.annotations ?? {});
    },
    async create(id, annotations) {
      await call('POST', `projects/${project}/secrets?secretId=${encodeURIComponent(id)}`, {
        replication: { automatic: {} },
        annotations,
      });
    },
    async addVersion(id, value) {
      await call('POST', `${path(id)}:addVersion`, { payload: { data: Buffer.from(value, 'utf8').toString('base64') } });
    },
    async setAnnotations(id, annotations) {
      await call('PATCH', `${path(id)}?updateMask=annotations`, { annotations });
    },
    /** Enabled versions, newest first, as version numbers (strings). */
    async enabledVersions(id) {
      const versions = [];
      let pageToken;
      do {
        const q = new URLSearchParams({ filter: 'state:ENABLED', pageSize: '100' });
        if (pageToken) q.set('pageToken', pageToken);
        const res = (await call('GET', `${path(id)}/versions?${q}`)) ?? {};
        versions.push(...(res.versions ?? []).map((v) => v.name.split('/').pop()));
        pageToken = res.nextPageToken;
      } while (pageToken);
      return versions.sort((a, b) => Number(b) - Number(a));
    },
    async destroyVersion(id, version) {
      await call('POST', `${path(id)}/versions/${version}:destroy`, {});
    },
  };
}

/**
 * Store a token as the latest version of `secretId` and record its expiry.
 * Creates the secret if it does not exist; keeps any other annotations.
 * @returns {Promise<{ created: boolean }>}
 */
export async function storeToken({ token, expiresAt, secrets, secretId = TOKEN_SECRET }) {
  const expiry = { [EXPIRY_ANNOTATION]: expiresAt.toISOString().replace(/\.\d{3}Z$/, 'Z') };
  const existing = await secrets.annotations(secretId);
  if (existing === null) {
    await secrets.create(secretId, expiry);
    await secrets.addVersion(secretId, token);
    return { created: true };
  }
  await secrets.addVersion(secretId, token);
  await secrets.setAnnotations(secretId, { ...existing, ...expiry });
  return { created: false };
}
