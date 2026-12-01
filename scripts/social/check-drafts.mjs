// Validate social drafts (SOCIAL-9): `pnpm social:check [slug ...]`.
//
// With no arguments, checks every social/*.yaml; with slugs, only those. Prints
// one line per draft — publishable, or valid but not approved — and exits
// non-zero if any draft is invalid, so it can gate CI.
//
// Also catches a draft whose slug matches no blog post (a typo'd filename would
// otherwise sit unpublished forever). Posts are only present locally after a
// content sync (src/content/posts/ is gitignored), so that check is skipped —
// and says so — when the folder is absent. It never triggers a sync itself.
import { readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadDraft, draftFile, DraftError, DRAFTS_DIR } from './draft.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const POSTS_DIR = join(ROOT, 'src/content/posts');

let slugs = process.argv.slice(2);
if (slugs.length === 0) {
  const entries = existsSync(DRAFTS_DIR) ? await readdir(DRAFTS_DIR) : [];
  slugs = entries.filter((f) => f.endsWith('.yaml')).map((f) => f.slice(0, -'.yaml'.length)).sort();
}
if (slugs.length === 0) {
  console.log('social:check: no drafts in social/ — nothing to check.');
  process.exit(0);
}

const postsSynced = existsSync(POSTS_DIR) && (await readdir(POSTS_DIR)).length > 0;
if (!postsSynced) {
  console.log('social:check: posts not synced locally — skipping the "slug matches a post" check.');
}

let failed = 0;
for (const slug of slugs) {
  try {
    const draft = await loadDraft(slug);
    if (postsSynced && !existsSync(join(POSTS_DIR, slug, 'index.md'))) {
      throw new DraftError(draftFile(slug), [`no blog post has the slug "${slug}"`]);
    }
    const summary = Object.entries(draft.platforms)
      .map(([name, p]) => `${name} ${p.length}`)
      .join(', ');
    const status = draft.publishable ? 'publishable' : 'valid, not publishable (approved: false)';
    console.log(`  ${draftFile(slug)}: ${status} — ${summary}`);
  } catch (e) {
    if (!(e instanceof DraftError)) throw e;
    failed += 1;
    console.error(e.message);
  }
}

if (failed > 0) {
  console.error(`social:check: ${failed} of ${slugs.length} draft(s) invalid.`);
  process.exit(1);
}
console.log(`social:check: ${slugs.length} draft(s) valid.`);
