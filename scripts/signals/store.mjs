// Where collected signals live (SOCIAL-38): the private content bucket, under
// signals/, reached keylessly like the social ledger.
//
//   signals/items/<YYYY-MM-DD>.json   items first seen that day (UTC)
//   signals/seen.json                  id -> day first seen, for de-duplication
//
// An item's id comes from its URL, so the same link from two sources is kept
// once. Day files older than KEEP_DAYS are deleted: these are short excerpts of
// other people's posts, kept only while they are news.
import { createHash } from 'node:crypto';
import { Storage } from '@google-cloud/storage';

export const KEEP_DAYS = 30;
const PREFIX = 'signals/';

/** A stable id for an item: its URL without tracking noise. */
export function itemId(url) {
  const u = new URL(url);
  u.hash = '';
  for (const k of [...u.searchParams.keys()]) if (/^utm_|^ref$|^source$/i.test(k)) u.searchParams.delete(k);
  return createHash('sha256').update(u.href.replace(/\/$/, '')).digest('hex').slice(0, 16);
}

/** JSON objects in the content bucket under signals/. */
export function gcsSignalsStore({ bucket = process.env.GCS_CONTENT_BUCKET ?? 'meatyblog-content', projectId = 'meatyblog' } = {}) {
  const b = new Storage({ projectId }).bucket(bucket);
  return {
    describe: (name) => `gs://${bucket}/${PREFIX}${name}`,
    async read(name) {
      try {
        const [buf] = await b.file(PREFIX + name).download();
        return JSON.parse(buf.toString('utf8'));
      } catch (e) {
        if (e.code === 404) return null;
        throw e;
      }
    },
    async write(name, value) {
      await b.file(PREFIX + name).save(`${JSON.stringify(value, null, 1)}\n`, { contentType: 'application/json', resumable: false });
    },
    async list(dir) {
      const [files] = await b.getFiles({ prefix: PREFIX + dir });
      return files.map((f) => f.name.slice(PREFIX.length));
    },
    async remove(name) {
      await b.file(PREFIX + name).delete({ ignoreNotFound: true });
    },
  };
}

/** The same store in memory, for tests and dry runs. */
export function memorySignalsStore(initial = {}) {
  const objects = new Map(Object.entries(initial).map(([k, v]) => [k, structuredClone(v)]));
  return {
    objects,
    describe: (name) => `memory://${name}`,
    read: async (name) => (objects.has(name) ? structuredClone(objects.get(name)) : null),
    write: async (name, value) => void objects.set(name, structuredClone(value)),
    list: async (dir) => [...objects.keys()].filter((k) => k.startsWith(dir)),
    remove: async (name) => void objects.delete(name),
  };
}

const day = (d) => d.toISOString().slice(0, 10);

/**
 * Add the items not seen before to today's file, remember them, and drop day
 * files older than KEEP_DAYS.
 * @returns {Promise<{ added: object[], skipped: number, removed: string[] }>}
 */
export async function recordSignals({ items, store, now = new Date(), keepDays = KEEP_DAYS }) {
  const today = day(now);
  const seen = (await store.read('seen.json')) ?? {};
  const added = [];
  let skipped = 0;
  for (const item of items) {
    if (!item.url || !item.title) continue;
    let id;
    try {
      id = itemId(item.url);
    } catch {
      continue; // not a URL
    }
    if (seen[id] || added.some((a) => a.id === id)) {
      skipped += 1;
      continue;
    }
    added.push({ id, ...item, collectedAt: now.toISOString() });
  }
  if (added.length > 0) {
    const file = `items/${today}.json`;
    const existing = (await store.read(file)) ?? [];
    await store.write(file, [...existing, ...added]);
    for (const a of added) seen[a.id] = today;
  }
  // Forget what is older than the files kept, plus a margin so it is not re-added.
  const cutoff = day(new Date(now.getTime() - (keepDays + 15) * 864e5));
  for (const [id, d] of Object.entries(seen)) if (d < cutoff) delete seen[id];
  await store.write('seen.json', seen);

  const oldest = day(new Date(now.getTime() - keepDays * 864e5));
  const removed = [];
  for (const name of await store.list('items/')) {
    const d = name.match(/^items\/(\d{4}-\d{2}-\d{2})\.json$/)?.[1];
    if (d && d < oldest) {
      await store.remove(name);
      removed.push(name);
    }
  }
  return { added, skipped, removed };
}
