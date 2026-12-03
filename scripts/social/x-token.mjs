// Get an X refresh token into Secret Manager (SOCIAL-26).
//
// X's OAuth 1.0a is disabled for new apps and retires on 2027-01-31, so this
// uses OAuth 2.0 Authorization Code with PKCE (docs.x.com, "OAuth 2.0
// Authorization Code Flow with PKCE"). Access tokens last two hours; with the
// `offline.access` scope X also issues a refresh token, which a script trades
// for a fresh access token without a browser. That refresh token is what gets
// stored, as the latest version of `social-x-refresh-token`.
//
//   https://x.com/i/oauth2/authorize           sign-in (PKCE, S256)
//   POST https://api.x.com/2/oauth2/token      code -> tokens; refresh -> tokens
//   GET  https://api.x.com/2/users/me          whose account
//
// A public client ("Native App") sends its client ID in the body and needs no
// secret, which keeps the secret out of CI. A confidential client sends
// HTTP Basic client_id:client_secret instead; both are supported.
//
// Tokens, codes and the client secret never go into an error message.
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';

export const X_API = (process.env.X_API_HOST ?? 'https://api.x.com').replace(/\/+$/, '');
export const X_AUTHORIZE = 'https://x.com/i/oauth2/authorize';
export const TOKEN_SECRET = 'social-x-refresh-token';
export const APP_SECRET_SECRET = 'social-x-app-secret';
export const SCOPES = ['tweet.read', 'tweet.write', 'users.read', 'offline.access'];
// A loopback callback lets the command catch the code itself: X's
// authorization code is valid for only 30 seconds.
export const DEFAULT_REDIRECT = 'http://127.0.0.1:8765/callback';

export class XAuthError extends Error {}

const base64url = (buf) => buf.toString('base64url');

/** A PKCE verifier and its S256 challenge, and a random state. */
export function pkce() {
  const verifier = base64url(randomBytes(32));
  return {
    verifier,
    challenge: base64url(createHash('sha256').update(verifier).digest()),
    state: base64url(randomBytes(16)),
  };
}

/** The sign-in address. */
export function authorizeUrl({ clientId, redirectUri, state, challenge }) {
  const u = new URL(X_AUTHORIZE);
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('client_id', clientId);
  u.searchParams.set('redirect_uri', redirectUri);
  u.searchParams.set('scope', SCOPES.join(' '));
  u.searchParams.set('state', state);
  u.searchParams.set('code_challenge', challenge);
  u.searchParams.set('code_challenge_method', 'S256');
  return u.href;
}

/**
 * The authorization code from the address X redirected to (or its query),
 * after checking the state matches. Throws if sign-in was refused.
 */
export function codeFromRedirect(address, expectedState) {
  let u;
  try {
    u = new URL(String(address ?? '').trim(), 'http://127.0.0.1/');
  } catch {
    throw new XAuthError('what was pasted is not an address');
  }
  const error = u.searchParams.get('error');
  if (error) throw new XAuthError(`sign-in was not completed: ${u.searchParams.get('error_description') ?? error}`);
  if (u.searchParams.get('state') !== expectedState) {
    throw new XAuthError('the sign-in answer is not for this request (state does not match); run the command again');
  }
  const code = u.searchParams.get('code');
  if (!code) throw new XAuthError('no authorization code in the address');
  return code;
}

async function tokenCall(step, form, { clientId, clientSecret, fetchImpl }) {
  const headers = { 'content-type': 'application/x-www-form-urlencoded' };
  const body = new URLSearchParams(form);
  if (clientSecret) headers.authorization = `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`;
  else body.set('client_id', clientId);
  let res;
  try {
    res = await fetchImpl(`${X_API}/2/oauth2/token`, { method: 'POST', headers, body, signal: AbortSignal.timeout(20000) });
  } catch (e) {
    throw new XAuthError(`${step} failed: ${e.message}`);
  }
  const text = await res.text();
  let data = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    /* not JSON */
  }
  if (!res.ok) {
    const why = data.error_description ?? data.detail ?? data.error ?? `HTTP ${res.status}`;
    throw new XAuthError(`${step} failed (HTTP ${res.status}): ${why}`);
  }
  if (!data.access_token) throw new XAuthError(`${step} gave no access token`);
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    scopes: String(data.scope ?? '').split(/[\s,]+/).filter(Boolean),
    expiresIn: Number(data.expires_in) || undefined,
  };
}

/** Authorization code -> { accessToken, refreshToken, scopes }. */
export function codeToTokens({ code, verifier, redirectUri, clientId, clientSecret, fetchImpl = fetch }) {
  return tokenCall(
    'trading the authorization code for tokens (POST /2/oauth2/token)',
    { grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: verifier },
    { clientId, clientSecret, fetchImpl }
  );
}

/**
 * Refresh token -> a fresh access token and, usually, a new refresh token.
 * Store the new refresh token before using the access token: the old one may
 * no longer work.
 */
export function refreshTokens({ refreshToken, clientId, clientSecret, fetchImpl = fetch }) {
  return tokenCall(
    'refreshing the X token (POST /2/oauth2/token)',
    { grant_type: 'refresh_token', refresh_token: refreshToken },
    { clientId, clientSecret, fetchImpl }
  );
}

/** Refuse tokens that cannot keep posting: no refresh token, or a scope missing. */
export function checkGrant(tokens) {
  if (!tokens.refreshToken) {
    throw new XAuthError('X gave no refresh token; the app must request offline.access, and sign-in must allow it');
  }
  if (tokens.scopes.length > 0) {
    const missing = SCOPES.filter((s) => !tokens.scopes.includes(s));
    if (missing.length > 0) {
      throw new XAuthError(`X granted no ${missing.join(' or ')} permission; check the app has read and write access, then sign in again`);
    }
  }
  return tokens;
}

/** Whose token this is: { id, username }. A billed read: call it once per sign-in. */
export async function whoAmI({ accessToken, fetchImpl = fetch }) {
  let res;
  try {
    res = await fetchImpl(`${X_API}/2/users/me`, { headers: { authorization: `Bearer ${accessToken}` }, signal: AbortSignal.timeout(20000) });
  } catch (e) {
    throw new XAuthError(`checking the account (GET /2/users/me) failed: ${e.message}`);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const why = data.detail ?? data.title ?? data.errors?.[0]?.message ?? `HTTP ${res.status}`;
    throw new XAuthError(`checking the account (GET /2/users/me) failed (HTTP ${res.status}): ${why}`);
  }
  if (!data.data?.username) throw new XAuthError('GET /2/users/me gave no username');
  return { id: String(data.data.id), username: data.data.username };
}

/**
 * Listen on a loopback callback address until X redirects the browser there;
 * resolve with the full address it was called with.
 */
export function waitForRedirect(redirectUri, { waitMs = 5 * 60 * 1000 } = {}) {
  const target = new URL(redirectUri);
  return new Promise((resolve, reject) => {
    const server = createServer((req, res) => {
      const u = new URL(req.url, redirectUri);
      if (u.pathname !== target.pathname) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Signed in. You can close this tab and go back to the terminal.');
      clearTimeout(timer);
      server.close();
      resolve(u.href);
    });
    const timer = setTimeout(() => {
      server.close();
      reject(new XAuthError('no answer from X within 5 minutes; run the command again'));
    }, waitMs);
    server.on('error', (e) => {
      clearTimeout(timer);
      reject(new XAuthError(`could not listen on ${target.host} for X's answer: ${e.message}`));
    });
    server.listen(Number(target.port || 80), target.hostname);
  });
}
