// `pnpm signals:collect [--dry-run]` (SOCIAL-38): collect the day's topic
// signals from the sources in signals/sources.yaml into the content bucket.
// Run twice a day by the Signals collect workflow. A source that fails is
// reported and skipped; the run fails only if every source failed or the store
// could not be written. --dry-run collects and prints counts, and stores nothing.
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import matter from 'gray-matter';
import { collectors } from './sources.mjs';
import { gcsSignalsStore, memorySignalsStore, recordSignals } from './store.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
if (args.some((a) => a !== '--dry-run')) {
  console.error('usage: pnpm signals:collect [--dry-run]');
  process.exit(2);
}

const config = matter.engines.yaml.parse(await readFile(join(ROOT, 'signals', 'sources.yaml'), 'utf8'));
const now = new Date();
const since = new Date(now.getTime() - (config.lookback_hours ?? 48) * 3600 * 1000);
const ctx = { since, fetchImpl: fetch, token: process.env.GITHUB_TOKEN };

const items = [];
const failures = [];
for (const [name, collect] of collectors(config, ctx)) {
  try {
    const got = await collect();
    items.push(...got);
    console.log(`signals:collect: ${name}: ${got.length} item(s)`);
  } catch (e) {
    failures.push(name);
    console.error(`signals:collect: ${name}: FAILED — ${e.message}`);
  }
}

const store = dryRun ? memorySignalsStore() : gcsSignalsStore();
const { added, skipped, removed } = await recordSignals({ items, store, now });
console.log(
  `signals:collect: ${added.length} new, ${skipped} already seen${removed.length ? `, ${removed.length} old day file(s) removed` : ''}` +
    `${dryRun ? ' (dry run: nothing stored)' : ''}.`
);
if (dryRun) for (const a of added.slice(0, 15)) console.log(`  - [${a.source}] ${a.title}`);
if (failures.length === collectors(config, ctx).length) process.exit(1);
