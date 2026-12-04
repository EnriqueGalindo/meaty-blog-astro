// Ledger of published social posts (SOCIAL-10).
//
// Publishing is not safe to repeat on its own: run it twice, or rerun it after
// one platform failed, and followers see the same post twice. The ledger records
// what has gone out, per blog post and per platform, so every run can ask first.
//
// Storage: one JSON object per post in the private content bucket,
//   gs://<bucket>/social-ledger/<slug>.json
// reachable keylessly from a laptop (ADC) and, later, from CI (WIF) — the same
// auth as scripts/sync-content.mjs. Record shape is documented in ./README.md.
//
// Two rules shape everything here:
//   1. A wrong "not yet published" answer causes a public duplicate. So only a
//      definite "no such object" means unpublished; any other read problem —
//      no credentials, a network error, a corrupt record — throws LedgerError.
//   2. Two runs may record at the same moment. Writes are conditional on the
//      object generation that was read (GCS `ifGenerationMatch`), and a lost
//      race re-reads and merges, so neither entry is dropped. No lock needed.
import { Storage } from '@google-cloud/storage';
import { SLUG_RE } from './draft.mjs';
import { PLATFORMS } from './platforms.mjs';

const BUCKET = process.env.GCS_CONTENT_BUCKET ?? 'meatyblog-content';
const PROJECT_ID = process.env.GCS_PROJECT_ID ?? 'meatyblog';
export const LEDGER_PREFIX = 'social-ledger/';

export class LedgerError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = 'LedgerError';
  }
}

/** Thrown by a store when the object changed since it was read. Internal. */
export class LedgerConflict extends Error {}

/**
 * Store backed by the content bucket. A store reads and conditionally writes
 * one named text object:
 *   read(name)                    -> { body, generation } | null (definitely absent)
 *   write(name, body, generation) -> resolves, or throws LedgerConflict if the
 *                                    object is no longer at `generation`
 *                                    (`null` = "must not exist yet")
 *   describe(name)                -> where the object lives, for messages
 */
export function gcsStore({ bucket = BUCKET, projectId = PROJECT_ID, prefix = LEDGER_PREFIX } = {}) {
  const b = new Storage({ projectId }).bucket(bucket);
  return {
    describe: (name) => `gs://${bucket}/${prefix}${name}`,
    async read(name) {
      let meta;
      try {
        [meta] = await b.file(prefix + name).getMetadata();
      } catch (e) {
        if (isObjectMissing(e)) return null;
        throw e;
      }
      try {
        // Pin the download to the generation just seen, so body and generation
        // can never come from two different versions.
        const [buf] = await b.file(prefix + name, { generation: meta.generation }).download();
        return { body: buf.toString('utf8'), generation: String(meta.generation) };
      } catch (e) {
        if (isObjectMissing(e)) throw new LedgerConflict(); // replaced in between
        throw e;
      }
    },
    async write(name, body, generation) {
      try {
        await b.file(prefix + name).save(body, {
          contentType: 'application/json',
          resumable: false,
          preconditionOpts: { ifGenerationMatch: generation ?? 0 },
        });
      } catch (e) {
        if (e.code === 412) throw new LedgerConflict();
        throw e;
      }
    },
  };
}

// Cloud Storage answers 404 both for "no such object" and for "no such bucket".
// Only the first means "nothing recorded yet"; a missing or misnamed bucket must
// surface as an error, or a typo in GCS_CONTENT_BUCKET would make every post
// look unpublished. Anything not positively recognised is treated as an error.
const isObjectMissing = (e) => e.code === 404 && /^No such object\b/.test(String(e.message));

const isMapping = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function checkSlug(slug) {
  if (!SLUG_RE.test(String(slug))) {
    throw new LedgerError(`slug "${slug}" must be lowercase words joined by hyphens`);
  }
}

function checkPlatform(platform) {
  if (!Object.hasOwn(PLATFORMS, platform)) {
    throw new LedgerError(`unknown platform "${platform}" (known: ${Object.keys(PLATFORMS).join(', ')})`);
  }
}

/**
 * @param {{ store?: ReturnType<typeof gcsStore>, now?: () => Date, maxAttempts?: number }} [opts]
 *   `store` and `now` are injectable for tests.
 */
export function createLedger({ store = gcsStore(), now = () => new Date(), maxAttempts = 5 } = {}) {
  const nameOf = (slug) => `${slug}.json`;

  /** Read one slug's record. Returns { record, generation }; generation null = absent. */
  async function read(slug) {
    const where = store.describe(nameOf(slug));
    let found;
    for (let attempt = 1; ; attempt += 1) {
      try {
        found = await store.read(nameOf(slug));
        break;
      } catch (e) {
        if (e instanceof LedgerConflict && attempt < maxAttempts) continue;
        // Never answer "unpublished" when the truth is "could not tell".
        throw new LedgerError(`could not read the ledger at ${where}: ${e.message || 'it kept changing'}`, {
          cause: e,
        });
      }
    }
    if (found === null) return { record: { slug, posts: {} }, generation: null };

    let record;
    try {
      record = JSON.parse(found.body);
    } catch {
      throw new LedgerError(`the ledger at ${where} is not valid JSON; fix or remove it by hand`);
    }
    if (
      !isMapping(record) ||
      record.slug !== slug ||
      !isMapping(record.posts) ||
      (record.liveSince !== undefined && Number.isNaN(Date.parse(record.liveSince)))
    ) {
      throw new LedgerError(`the ledger at ${where} does not have the expected shape; fix or remove it by hand`);
    }
    return { record, generation: found.generation };
  }

  return {
    /** The whole record for a post: { slug, posts: { <platform>: entry } }. */
    async get(slug) {
      checkSlug(slug);
      return (await read(slug)).record;
    },

    /**
     * The entry for one platform, or null if this post has not been published
     * there. Throws LedgerError if the ledger cannot be read.
     */
    async getEntry(slug, platform) {
      checkSlug(slug);
      checkPlatform(platform);
      const { record } = await read(slug);
      return Object.hasOwn(record.posts, platform) ? record.posts[platform] : null;
    },

    /**
     * When the post first went live (SOCIAL-19): recorded once, by the first run
     * that finds it live, and never moved. Returns the recorded moment, which is
     * `at` unless an earlier run got there first. Records made before this
     * existed have no `liveSince`; they gain one the next time a run needs it.
     * @returns {Promise<Date>}
     */
    async markLive(slug, at) {
      checkSlug(slug);
      const where = store.describe(nameOf(slug));
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        const { record, generation } = await read(slug);
        if (record.liveSince) return new Date(record.liveSince);
        const next = { ...record, slug, liveSince: at.toISOString() };
        try {
          await store.write(nameOf(slug), `${JSON.stringify(next, null, 2)}\n`, generation);
          return at;
        } catch (e) {
          if (!(e instanceof LedgerConflict)) {
            throw new LedgerError(`could not write the ledger at ${where}: ${e.message}`, { cause: e });
          }
          await sleep(Math.random() * 50 * attempt);
        }
      }
      throw new LedgerError(`could not write the ledger at ${where}: it kept changing (${maxAttempts} attempts)`);
    },

    /**
     * Record that `slug` was published on `platform`. Needs the platform's post
     * `url`, its `id`, or both. Other platforms' entries are left untouched.
     * Refuses to overwrite an existing entry: a second record for the same
     * post and platform means something already went wrong upstream.
     */
    async record(slug, platform, { url, id } = {}) {
      checkSlug(slug);
      checkPlatform(platform);
      const given = (v) => typeof v === 'string' && v.trim() !== '';
      if (!given(url) && !given(id)) {
        throw new LedgerError(`recording ${slug} on ${platform} needs the post's url or id`);
      }
      const where = store.describe(nameOf(slug));

      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        const { record, generation } = await read(slug);
        if (Object.hasOwn(record.posts, platform)) {
          const existing = record.posts[platform];
          throw new LedgerError(
            `${slug} is already recorded as published on ${platform} (${existing.url ?? existing.id}); not overwriting`
          );
        }
        const entry = { publishedAt: now().toISOString() };
        if (given(url)) entry.url = url;
        if (given(id)) entry.id = id;
        const next = { ...record, slug, posts: { ...record.posts, [platform]: entry } };
        try {
          await store.write(nameOf(slug), `${JSON.stringify(next, null, 2)}\n`, generation);
          return entry;
        } catch (e) {
          if (!(e instanceof LedgerConflict)) {
            throw new LedgerError(`could not write the ledger at ${where}: ${e.message}`, { cause: e });
          }
          // Another run recorded first. Re-read and merge onto its version.
          await sleep(Math.random() * 50 * attempt);
        }
      }
      throw new LedgerError(`could not write the ledger at ${where}: it kept changing (${maxAttempts} attempts)`);
    },
  };
}
