// Test doubles shared by the social tests (SOCIAL-10, SOCIAL-11). Not used by
// any command: nothing here can reach a real platform or the real bucket.
import { LedgerConflict } from './ledger.mjs';

/** In-memory store: generation bumps on every write; stale writes conflict. */
export function memoryStore() {
  const objects = new Map(); // name -> { body, generation }
  let counter = 0;
  const store = {
    objects,
    /** Called once before the next write lands — lets a test interleave a rival. */
    beforeNextWrite: null,
    describe: (name) => `memory://${name}`,
    async read(name) {
      const o = objects.get(name);
      return o ? { ...o } : null;
    },
    async write(name, body, generation) {
      if (store.beforeNextWrite) {
        const hook = store.beforeNextWrite;
        store.beforeNextWrite = null;
        await hook();
      }
      const current = objects.get(name)?.generation ?? null;
      if (current !== generation) throw new LedgerConflict();
      counter += 1;
      objects.set(name, { body, generation: String(counter) });
    },
  };
  return store;
}

/**
 * Fake platform adapter implementing the interface in ./adapters/index.mjs.
 * Records every call so a test can assert what was (or was not) sent.
 *
 * @param {string} platform
 * @param {{ fail?: string | (() => string | undefined), result?: object, preview?: object }} [opts]
 *   `fail`: message to throw from publish (or a function deciding per call).
 *   `result`: what publish resolves with (default: a fake url and id).
 */
export function fakeAdapter(platform, { fail, result, preview } = {}) {
  /** @type {import('./adapters/index.mjs').Adapter & { published: object[], previewed: object[] }} */
  const adapter = {
    platform,
    published: [],
    previewed: [],
    async publish(post) {
      const message = typeof fail === 'function' ? fail() : fail;
      if (message) throw new Error(message);
      adapter.published.push(post);
      return result !== undefined
        ? result
        : { url: `https://${platform}.example/${post.slug}/${adapter.published.length}`, id: `${platform}-${adapter.published.length}` };
    },
  };
  if (preview) {
    adapter.preview = async (post) => {
      adapter.previewed.push(post);
      return preview;
    };
  }
  return adapter;
}
