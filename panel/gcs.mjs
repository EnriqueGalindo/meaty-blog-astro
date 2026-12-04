// A small Cloud Storage client for the panel (SOCIAL-41), with no
// dependencies. On Cloud Run it signs requests with the service's own identity
// (panel-runtime@), from the metadata server; no key exists anywhere.
const METADATA_TOKEN = 'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token';
const API = 'https://storage.googleapis.com';

export class GcsConflict extends Error {}

/** An access token from the Cloud Run metadata server, cached until near expiry. */
export function metadataToken({ fetchImpl = fetch, now = () => Date.now() } = {}) {
  let cached = null;
  return async () => {
    if (cached && cached.until > now()) return cached.token;
    const res = await fetchImpl(METADATA_TOKEN, { headers: { 'metadata-flavor': 'Google' } });
    if (!res.ok) throw new Error(`metadata server answered HTTP ${res.status}`);
    const { access_token: token, expires_in: s } = await res.json();
    cached = { token, until: now() + (Number(s) - 60) * 1000 };
    return token;
  };
}

/**
 * JSON objects in one bucket: read (null if absent, with its generation) and
 * write (conditional on the generation read, so two writes never clobber).
 */
export function gcs({ bucket, token, fetchImpl = fetch }) {
  const enc = encodeURIComponent;
  return {
    async read(name) {
      const auth = { authorization: `Bearer ${await token()}` };
      const meta = await fetchImpl(`${API}/storage/v1/b/${bucket}/o/${enc(name)}`, { headers: auth });
      if (meta.status === 404) return { value: null, generation: '0' };
      if (!meta.ok) throw new Error(`reading ${name}: HTTP ${meta.status}`);
      const { generation } = await meta.json();
      const res = await fetchImpl(`${API}/storage/v1/b/${bucket}/o/${enc(name)}?alt=media&generation=${generation}`, { headers: auth });
      if (!res.ok) throw new Error(`reading ${name}: HTTP ${res.status}`);
      return { value: await res.json(), generation };
    },
    async write(name, value, generation) {
      const url = `${API}/upload/storage/v1/b/${bucket}/o?uploadType=media&name=${enc(name)}&ifGenerationMatch=${generation}`;
      const res = await fetchImpl(url, {
        method: 'POST',
        headers: { authorization: `Bearer ${await token()}`, 'content-type': 'application/json' },
        body: JSON.stringify(value),
      });
      if (res.status === 412) throw new GcsConflict(name);
      if (!res.ok) throw new Error(`writing ${name}: HTTP ${res.status}`);
    },
  };
}
