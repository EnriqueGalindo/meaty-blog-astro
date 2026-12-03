// Storing platform tokens in Secret Manager, shared by the token commands
// (Threads: SOCIAL-20/22, LinkedIn: SOCIAL-23).
//
// A token is the latest version of its secret, with its expiry in the secret's
// `expires-at` annotation for the weekly expiry check (SOCIAL-15). Writes go
// through the Secret Manager REST API with ADC, like credentials.mjs reads.
import { SECRETS_PROJECT, secretManagerRequest } from './credentials.mjs';
import { EXPIRY_ANNOTATION } from './token-expiry.mjs';

/** Raised when the person at a hidden prompt presses Ctrl-C or Ctrl-D. */
export class PromptCancelled extends Error {
  constructor() {
    super('cancelled');
  }
}

/** Read one line without echoing it. Falls back to plain stdin when piped. */
export function promptHidden(question) {
  const stdin = process.stdin;
  if (!stdin.isTTY) {
    return new Promise((resolve) => {
      let data = '';
      stdin.setEncoding('utf8');
      stdin.on('data', (c) => (data += c));
      stdin.on('end', () => resolve(data.trim()));
    });
  }
  return new Promise((resolve, reject) => {
    process.stdout.write(question);
    let value = '';
    const done = (fn) => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.off('data', onData);
      process.stdout.write('\n');
      fn();
    };
    const onData = (chunk) => {
      // A paste can arrive wrapped in bracketed-paste markers, and a token
      // copied from a web page can carry line breaks; neither is part of it.
      const text = chunk.replace(/\u001b\[20[01]~/g, '');
      for (let i = 0; i < text.length; i += 1) {
        const c = text[i];
        if (c === '\r' || c === '\n') {
          if (text.slice(i + 1).trim()) continue; // a line break inside a paste
          return done(() => resolve(value.trim()));
        }
        if (c === '\u0003' || c === '\u0004') return done(() => reject(new PromptCancelled()));
        if (c === '\u007f' || c === '\b') value = value.slice(0, -1);
        else if (c >= ' ') value += c; // drop other control characters
      }
    };
    stdin.setRawMode(true);
    stdin.setEncoding('utf8');
    stdin.resume();
    stdin.on('data', onData);
  });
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
export async function storeToken({ token, expiresAt, secrets, secretId }) {
  // A token with no known expiry (an X refresh token) records none.
  const expiry = expiresAt ? { [EXPIRY_ANNOTATION]: expiresAt.toISOString().replace(/\.\d{3}Z$/, 'Z') } : {};
  const existing = await secrets.annotations(secretId);
  if (existing === null) {
    await secrets.create(secretId, expiry);
    await secrets.addVersion(secretId, token);
    return { created: true };
  }
  await secrets.addVersion(secretId, token);
  if (expiresAt) await secrets.setAnnotations(secretId, { ...existing, ...expiry });
  return { created: false };
}

/**
 * Destroy all but the newest `keep` enabled versions of a secret. Secret Manager
 * bills every version that is not destroyed, and only the latest is ever read.
 * Call only after a new version is stored.
 * @returns {Promise<string[]>} the version numbers destroyed
 */
export async function pruneVersions({ secrets, secretId, keep = 2 }) {
  const pruned = (await secrets.enabledVersions(secretId)).slice(keep);
  for (const v of pruned) await secrets.destroyVersion(secretId, v);
  return pruned;
}
