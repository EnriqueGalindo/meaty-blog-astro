// Verify the signed header Identity-Aware Proxy adds to every request
// (SOCIAL-37). Google's IAP docs say apps "must" check this JWT rather than
// trust the plain x-goog-authenticated-user-email header.
//
// The token is ES256, signed with one of Google's IAP keys
// (https://www.gstatic.com/iap/verify/public_key-jwk), issued by
// https://cloud.google.com/iap, for audience
// /projects/<number>/locations/<region>/services/<service>.
import { createPublicKey, verify } from 'node:crypto';

export const IAP_ISSUER = 'https://cloud.google.com/iap';
export const IAP_KEYS_URL = 'https://www.gstatic.com/iap/verify/public_key-jwk';
const SKEW_S = 30;
const KEYS_TTL_MS = 60 * 60 * 1000;

const b64json = (part) => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));

/** Google's current IAP signing keys by kid, cached for an hour. */
export function iapKeys({ fetchImpl = fetch, now = () => Date.now() } = {}) {
  let cache = null;
  return async (kid) => {
    if (!cache || now() - cache.at > KEYS_TTL_MS || !cache.keys.has(kid)) {
      const res = await fetchImpl(IAP_KEYS_URL, { signal: AbortSignal.timeout(10000) });
      if (!res.ok) throw new Error(`could not fetch IAP keys (HTTP ${res.status})`);
      const { keys } = await res.json();
      cache = { at: now(), keys: new Map(keys.map((k) => [k.kid, createPublicKey({ key: k, format: 'jwk' })])) };
    }
    return cache.keys.get(kid);
  };
}

/**
 * Check an IAP JWT and return its email and subject, or throw saying why not.
 * @param {string} token  the x-goog-iap-jwt-assertion header
 * @param {{ audience: string, keyFor: (kid: string) => Promise<import('node:crypto').KeyObject | undefined>,
 *           now?: () => number }} opts
 */
export async function verifyIapJwt(token, { audience, keyFor, now = () => Date.now() }) {
  const parts = String(token ?? '').split('.');
  if (parts.length !== 3) throw new Error('no IAP token');
  const [h, p, sig] = parts;
  const header = b64json(h);
  if (header.alg !== 'ES256') throw new Error(`unexpected algorithm ${header.alg}`);
  const key = await keyFor(header.kid);
  if (!key) throw new Error('unknown signing key');
  const ok = verify('sha256', Buffer.from(`${h}.${p}`), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(sig, 'base64url'));
  if (!ok) throw new Error('bad signature');
  const claims = b64json(p);
  const t = Math.floor(now() / 1000);
  if (claims.iss !== IAP_ISSUER) throw new Error('wrong issuer');
  if (claims.aud !== audience) throw new Error('wrong audience');
  if (!(claims.exp > t - SKEW_S)) throw new Error('expired');
  if (!(claims.iat < t + SKEW_S)) throw new Error('issued in the future');
  if (!claims.email) throw new Error('no email in token');
  return { email: claims.email, sub: claims.sub };
}
