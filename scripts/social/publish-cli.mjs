// `pnpm social:publish <slug> [--dry-run]` (SOCIAL-11).
//
// Publishes one post's approved draft to every platform that has an adapter and
// has not had it yet, and records each in the ledger. Safe to repeat. With
// --dry-run it prints exactly what would be sent and publishes and records
// nothing. The logic lives in ./publish.mjs; this file wires in the real
// draft loader, ledger and adapters, and prints the result.
//
// Exit codes: 0 done (or nothing left to do) · 1 refused or something failed ·
// 2 usage. Drafts are committed, so this never triggers the GCS content sync.
import { loadDraft, DraftError } from './draft.mjs';
import { createLedger, LedgerError } from './ledger.mjs';
import { ADAPTERS } from './adapters/index.mjs';
import { PLATFORMS, countGraphemes } from './platforms.mjs';
import { publish } from './publish.mjs';

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const unknown = args.filter((a) => a.startsWith('-') && a !== '--dry-run');
const slugs = args.filter((a) => !a.startsWith('-'));
if (unknown.length > 0 || slugs.length !== 1) {
  console.error('usage: pnpm social:publish <slug> [--dry-run]');
  console.error('  Publishes one post. Publishing every pending post is not supported here.');
  process.exit(2);
}
const [slug] = slugs;

const indent = (text, pad) => text.split('\n').map((l) => `${pad}${l}`).join('\n');
const where = (o) => o.url ?? o.id ?? '(no url recorded)';

let result;
try {
  // The site origin is defined once, as `site` in astro.config.mjs.
  const { default: astroConfig } = await import('../../astro.config.mjs');
  if (!astroConfig.site) throw new Error('astro.config.mjs has no `site`');

  result = await publish({
    slug,
    dryRun,
    siteUrl: astroConfig.site,
    adapters: ADAPTERS,
    ledger: createLedger(),
    loadDraft,
  });
} catch (e) {
  if (e instanceof DraftError || e instanceof LedgerError) {
    console.error(e.message);
    console.error('social:publish: nothing was published.');
    process.exit(1);
  }
  throw e;
}

console.log(`social:publish: ${slug}${dryRun ? ' (dry run — nothing is published or recorded)' : ''}`);
console.log(`  post: ${result.url}`);

for (const o of result.outcomes) {
  const { label, limit } = PLATFORMS[o.platform];
  switch (o.status) {
    case 'published':
      console.log(`  ${label}: published — ${where(o)}`);
      break;
    case 'already-published':
      console.log(`  ${label}: already published, skipped — ${where(o)}`);
      break;
    case 'no-adapter':
      console.log(`  ${label}: skipped — no adapter for this platform yet`);
      break;
    case 'would-publish':
      console.log(`  ${label}: would publish (${countGraphemes(o.text)}/${limit} characters)`);
      console.log(indent(o.text, '      | '));
      console.log(`      link: ${result.url}`);
      for (const [k, v] of Object.entries(o.preview ?? {})) console.log(`      ${k}: ${v}`);
      break;
    case 'failed':
      console.error(`  ${label}: FAILED — ${o.error}`);
      break;
    case 'unrecorded':
      console.error(`  ${label}: PUBLISHED BUT NOT RECORDED — ${where(o)}`);
      console.error(`      The ledger write failed: ${o.error}`);
      console.error('      Record it by hand before running again, or it will be posted twice.');
      break;
  }
}

for (const b of result.blockers) {
  console.error(dryRun ? `  a real run would publish nothing: ${b}` : `  not published: ${b}`);
}

if (!result.ok) {
  console.error(
    result.blockers.length > 0 && !dryRun
      ? 'social:publish: nothing was published.'
      : dryRun
        ? 'social:publish: dry run found problems (see above).'
        : 'social:publish: finished with failures (see above). It is safe to run again.'
  );
  process.exit(1);
}
console.log(dryRun ? 'social:publish: dry run complete.' : 'social:publish: done.');
