// `pnpm social:record <slug> <platform> <post-url> [post-id]` (SOCIAL-18).
//
// Records by hand that a post went out, for when a post was published but the
// ledger write failed. Without the record the next run posts it again. Refuses
// to overwrite an existing entry, as the ledger always does.
import { createLedger, LedgerError } from './ledger.mjs';
import { PLATFORMS } from './platforms.mjs';

const [slug, platform, url, id, ...rest] = process.argv.slice(2);
if (!slug || !platform || !url || rest.length > 0 || !Object.hasOwn(PLATFORMS, platform)) {
  console.error('usage: pnpm social:record <slug> <platform> <post-url> [post-id]');
  console.error(`  platform: ${Object.keys(PLATFORMS).join(', ')}`);
  process.exit(2);
}

try {
  const entry = await createLedger().record(slug, platform, { url, id });
  console.log(`social:record: ${slug} recorded on ${PLATFORMS[platform].label} at ${entry.publishedAt}: ${entry.url ?? entry.id}`);
} catch (e) {
  if (!(e instanceof LedgerError)) throw e;
  console.error(`social:record: ${e.message}`);
  process.exit(1);
}
