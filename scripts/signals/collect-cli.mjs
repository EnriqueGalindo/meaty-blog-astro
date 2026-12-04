// `pnpm signals:collect [--dry-run]` (SOCIAL-38, SOCIAL-39): collect the day's
// topic signals and platform conversations from the sources in
// signals/sources.yaml into the content bucket.
// Run twice a day by the Signals collect workflow. A source that fails is
// reported and skipped; the run fails only if every source failed or the store
// could not be written. --dry-run collects and prints counts, and stores nothing.
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import matter from 'gray-matter';
import { collectors } from './sources.mjs';
import { bluesky, threads, x } from './conversations.mjs';
import { createCredentials, secretManagerReader } from '../social/credentials.mjs';
import { secretManagerWriter } from '../social/token-store.mjs';
import { xSession } from '../social/x-session.mjs';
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

const store = dryRun ? memorySignalsStore() : gcsSignalsStore();

// Conversations on Bluesky, Threads and X (SOCIAL-39), with the pipeline's own
// credentials. X reads are billed, so a dry run leaves X out.
const convo = config.conversations ?? {};
const readSecret = secretManagerReader();
const creds = createCredentials({ readSecret });
const keywords = convo.keywords ?? [];
const conversationCollectors = [
  [
    'Bluesky conversations',
    async () =>
      bluesky({ ...convo.bluesky, keywords }, {
        ...ctx,
        handle: process.env.BLUESKY_HANDLE,
        password: (await creds.find('BLUESKY_APP_PASSWORD')).value,
        service: process.env.BLUESKY_SERVICE || undefined,
      }),
  ],
  ['Threads conversations', async () => threads(convo.threads ?? {}, { ...ctx, token: (await creds.find('THREADS_ACCESS_TOKEN')).value })],
  ...(dryRun
    ? []
    : [
        [
          'X conversations',
          () => {
            const session = xSession({ env: process.env, credentials: creds, readSecret, secrets: secretManagerWriter() });
            return x({ ...convo.x, keywords }, { ...ctx, accessToken: () => session.accessToken(), store, now });
          },
        ],
      ]),
];
const all = [...collectors(config, ctx), ...conversationCollectors];

const items = [];
const failures = [];
for (const [name, collect] of all) {
  try {
    const got = await collect();
    items.push(...got);
    console.log(`signals:collect: ${name}: ${got.length} item(s)`);
  } catch (e) {
    failures.push(name);
    console.error(`signals:collect: ${name}: FAILED — ${e.message}`);
  }
}

const { added, skipped, removed } = await recordSignals({ items, store, now });
console.log(
  `signals:collect: ${added.length} new, ${skipped} already seen${removed.length ? `, ${removed.length} old day file(s) removed` : ''}` +
    `${dryRun ? ' (dry run: nothing stored)' : ''}.`
);
if (dryRun) for (const a of added.slice(0, 15)) console.log(`  - [${a.source}] ${a.title}`);
if (failures.length === all.length) process.exit(1);
