// Get a LinkedIn access token into Secret Manager (SOCIAL-23).
//
// LinkedIn issues member tokens through a developer app with the self-serve
// products "Share on LinkedIn" (w_member_social) and "Sign In with LinkedIn
// using OpenID Connect" (openid, profile). The developer portal's Token
// Generator hands the app's admin a token directly. Tokens last 60 days and,
// outside approved partners, cannot be refreshed: a new one is generated and
// stored again (scripts/social/README.md, "LinkedIn").
//
// A token is checked before it is stored:
//   POST www.linkedin.com/oauth/v2/introspectToken  active, scopes, expiry
//                                                   (needs the app's client
//                                                   ID and secret)
//   GET  api.linkedin.com/v2/userinfo               whose profile it posts to
// and stored as the latest version of `social-linkedin-access-token`, with its
// expiry in the `expires-at` annotation for the weekly expiry check (SOCIAL-15).
//
// Tokens and the client secret never go into an error message: errors carry
// only the response's own error text, never the request.

export const LINKEDIN_OAUTH = (process.env.LINKEDIN_OAUTH_HOST ?? 'https://www.linkedin.com').replace(/\/+$/, '');
export const LINKEDIN_API = (process.env.LINKEDIN_API_HOST ?? 'https://api.linkedin.com').replace(/\/+$/, '');
export const TOKEN_SECRET = 'social-linkedin-access-token';
export const APP_SECRET_SECRET = 'social-linkedin-app-secret';
export const SCOPES = ['openid', 'profile', 'w_member_social'];

export class LinkedInAuthError extends Error {}

async function linkedinCall(step, url, init, fetchImpl) {
  let res;
  try {
    res = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(20000) });
  } catch (e) {
    throw new LinkedInAuthError(`${step} failed: ${e.message}`);
  }
  const text = await res.text();
  let data = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    /* not JSON */
  }
  if (!res.ok) {
    // LinkedIn errors come as { message, serviceErrorCode, status } (REST) or
    // { error, error_description } (OAuth).
    const why = data.error_description ?? data.message ?? data.error ?? `HTTP ${res.status}`;
    throw new LinkedInAuthError(`${step} failed (HTTP ${res.status}): ${why}`);
  }
  return data;
}

/**
 * What LinkedIn says about a token: { active, status, scopes, expiresAt, createdAt }.
 * Introspection needs the app's client ID and secret, and only answers for a
 * token that app issued (anything else comes back as not active).
 */
export async function introspect({ token, clientId, clientSecret, fetchImpl = fetch }) {
  const body = new URLSearchParams({ client_id: clientId, client_secret: clientSecret, token });
  const data = await linkedinCall(
    'inspecting the token (POST /oauth/v2/introspectToken)',
    `${LINKEDIN_OAUTH}/oauth/v2/introspectToken`,
    { method: 'POST', body },
    fetchImpl
  );
  const seconds = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? new Date(Number(v) * 1000) : null);
  return {
    active: data.active === true,
    status: data.status,
    scopes: String(data.scope ?? '')
      .split(/[\s,]+/)
      .filter(Boolean),
    expiresAt: seconds(data.expires_at),
    createdAt: seconds(data.created_at),
  };
}

/** Whose token this is: { id, name }. `id` is the OpenID `sub`, used as urn:li:person:<id>. */
export async function whoAmI({ token, fetchImpl = fetch }) {
  const data = await linkedinCall(
    'checking the token (GET /v2/userinfo)',
    `${LINKEDIN_API}/v2/userinfo`,
    { method: 'GET', headers: { authorization: `Bearer ${token}` } },
    fetchImpl
  );
  if (!data.sub) throw new LinkedInAuthError('GET /v2/userinfo gave no member id');
  const name = data.name ?? [data.given_name, data.family_name].filter(Boolean).join(' ');
  return { id: String(data.sub), name: name || '(no name)' };
}

/**
 * Check a token before storing it, and return its expiry and owner. Refuses a
 * token that is not active, lacks a scope in SCOPES, has no expiry, or expires
 * within a day.
 */
export async function checkToken({ token, clientId, clientSecret, fetchImpl = fetch, now = () => new Date() }) {
  const t = await introspect({ token, clientId, clientSecret, fetchImpl });
  if (!t.active) {
    const why = t.status && t.status !== 'active' ? `it is ${t.status}` : 'it is not active, or was issued by another app';
    throw new LinkedInAuthError(`LinkedIn will not accept this token: ${why}. Generate a new one with this app.`);
  }
  const missing = SCOPES.filter((s) => !t.scopes.includes(s));
  if (missing.length > 0) {
    throw new LinkedInAuthError(
      `the token lacks the ${missing.join(' and ')} scope${missing.length > 1 ? 's' : ''}; ` +
        `tick ${SCOPES.join(', ')} in the Token Generator and generate a new one`
    );
  }
  if (!t.expiresAt) throw new LinkedInAuthError('LinkedIn reports no expiry for this token');
  if (t.expiresAt.getTime() - now().getTime() < 24 * 60 * 60 * 1000) {
    throw new LinkedInAuthError(`this token expires on ${t.expiresAt.toISOString()}, within a day; generate a new one`);
  }
  const me = await whoAmI({ token, fetchImpl });
  return { expiresAt: t.expiresAt, ...me };
}
