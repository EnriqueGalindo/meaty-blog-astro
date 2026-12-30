// `pnpm social:publish <slug> [--dry-run]` (SOCIAL-11) and
// `pnpm social:publish --pending [--dry-run] [--json <file>]` (SOCIAL-16).
//
// With a slug, publishes that post's approved draft to every platform that has
// an adapter and has not had it yet, and records each in the ledger. With
// --pending, does that for every post that is due: approved, live, and missing
// from some platform, oldest draft first, at most PENDING_CAP per run, and then
// for every video that is due (./videos.mjs). Both are safe to repeat. With --dry-run nothing is published or recorded. The logic
// lives in ./publish.mjs; this file wires in the real draft loader, ledger and
// adapters, and prints the result.
//
// Exit codes: 0 done (or nothing left to do, or only waiting posts) ·
// 1 refused or something failed · 2 usage. Drafts are committed, so this never
// triggers the GCS content sync.
import { execFileSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadDraft, listDraftSlugs, DraftError } from './draft.mjs';
import { createLedger, LedgerError } from './ledger.mjs';
import { ADAPTERS } from './adapters/index.mjs';
import { PLATFORMS, measureText } from './platforms.mjs';
import { describeTime } from './schedule.mjs';
import { publish, publishPending, oldestFirst, toJson, PENDING_CAP } from './publish.mjs';
import { bufferLookUp, publishVideos, videoStore } from './videos.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const USAGE = [
  'usage: pnpm social:publish <slug> [--dry-run]',
  '       pnpm social:publish --pending [--dry-run] [--json <file>]',
];

function usage(why) {
  if (why) console.error(`social:publish: ${why}`);
  for (const line of USAGE) console.error(line);
  process.exit(2);
}

const args = process.argv.slice(2);
let dryRun = false;
let pending = false;
let jsonFile;
const slugs = [];
for (let i = 0; i < args.length; i += 1) {
  const a = args[i];
  if (a === '--dry-run') dryRun = true;
  else if (a === '--pending') pending = true;
  else if (a === '--json') {
    jsonFile = args[++i];
    if (!jsonFile || jsonFile.startsWith('-')) usage('--json needs a file name');
  } else if (a.startsWith('-')) usage(`unknown option ${a}`);
  else slugs.push(a);
}
if (pending ? slugs.length !== 0 : slugs.length !== 1) {
  usage(pending ? '--pending takes no slug' : undefined);
}
if (jsonFile && !pending) usage('--json is only for --pending');

const indent = (text, pad) => text.split('\n').map((l) => `${pad}${l}`).join('\n');
const where = (o) => o.url ?? o.id ?? '(no url recorded)';

/** Per-platform lines for one post's publish() result. */
function printOutcomes(result, pad = '  ') {
  for (const o of result.outcomes) {
    const { label, limit } = PLATFORMS[o.platform];
    switch (o.status) {
      case 'published':
        console.log(`${pad}${label}: published — ${where(o)}`);
        break;
      case 'already-published':
        console.log(`${pad}${label}: already published, skipped — ${where(o)}`);
        break;
      case 'no-adapter':
        console.log(`${pad}${label}: skipped — no adapter for this platform yet`);
        break;
      case 'scheduled':
        console.log(`${pad}${label}: scheduled for ${describeTime(new Date(o.at))}`);
        break;
      case 'waiting':
        console.log(`${pad}${label}: waiting — ${o.reason}`);
        break;
      case 'would-publish':
        console.log(
          `${pad}${label}: would publish ${o.at && new Date(o.at) > new Date(Date.now() + 60000) ? `at ${describeTime(new Date(o.at))}` : 'now'} ` +
            `(${measureText(o.platform, o.text)}/${limit} ${PLATFORMS[o.platform]?.unit ?? 'characters'})`
        );
        console.log(indent(o.text, `${pad}    | `));
        console.log(`${pad}    link: ${o.link ?? result.url}`);
        for (const [k, v] of Object.entries(o.preview ?? {})) console.log(`${pad}    ${k}: ${v}`);
        break;
      case 'failed':
        console.error(`${pad}${label}: FAILED — ${o.error}`);
        break;
      case 'unrecorded':
        console.error(`${pad}${label}: PUBLISHED BUT NOT RECORDED — ${where(o)}`);
        console.error(`${pad}    The ledger write failed: ${o.error}`);
        console.error(`${pad}    Record it by hand before running again, or it will be posted twice.`);
        break;
    }
  }
}

/**
 * When each draft was first committed (ms since epoch), from git. Drafts git
 * does not know about are left out; without git history the result is empty
 * and the order falls back to slug order.
 */
function draftAddedAt() {
  let out;
  try {
    out = execFileSync('git', ['log', '--diff-filter=A', '--format=%x00%ct', '--name-only', '--', 'social/'], {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return {};
  }
  const addedAt = {};
  for (const block of out.split('\0').filter(Boolean)) {
    const [time, ...files] = block.trim().split('\n');
    for (const f of files) {
      const m = /^social\/([^/]+)\.yaml$/.exec(f.trim());
      if (m) addedAt[m[1]] = Math.min(addedAt[m[1]] ?? Infinity, Number(time) * 1000);
    }
  }
  return addedAt;
}

// The site origin is defined once, as `site` in astro.config.mjs.
const { default: astroConfig } = await import('../../astro.config.mjs');
if (!astroConfig.site) throw new Error('astro.config.mjs has no `site`');
const deps = { siteUrl: astroConfig.site, adapters: ADAPTERS, ledger: createLedger(), loadDraft };

if (pending) {
  const slugsInOrder = oldestFirst(await listDraftSlugs(), draftAddedAt());
  const run = await publishPending({ slugs: slugsInOrder, dryRun, cap: PENDING_CAP, ...deps });

  // Videos come second and on their own: a problem there never holds back a blog post.
  const taken = run.posts.flatMap((p) => p.result?.outcomes ?? []).filter((o) => o.status === 'published' || o.status === 'unrecorded').map((o) => o.platform);
  try {
    run.posts.push(...(await publishVideos({ store: videoStore(), lookUp: bufferLookUp(), adapters: ADAPTERS, ledger: deps.ledger, dryRun, taken })));
  } catch (e) {
    run.posts.push({ slug: 'videos', state: 'failed', error: `could not list the videos: ${e.message}` });
  }
  run.ok = run.posts.every((p) => p.state !== 'invalid' && p.state !== 'failed' && (p.result?.ok ?? true));

  console.log(`social:publish --pending${dryRun ? ' (dry run — nothing is published or recorded)' : ''}`);
  if (run.posts.length === 0) console.log('  no drafts in social/ and no videos');
  const counts = {};
  for (const p of run.posts) {
    counts[p.state] = (counts[p.state] ?? 0) + 1;
    switch (p.state) {
      case 'up-to-date':
        console.log(`  ${p.slug}: up to date`);
        break;
      case 'waiting':
        console.log(`  ${p.slug}: waiting — ${p.reason}`);
        break;
      case 'invalid':
        console.error(`  ${p.slug}: INVALID DRAFT — ${p.error.replace(/\n/g, '\n    ')}`);
        break;
      case 'failed':
        console.error(`  ${p.slug}: FAILED — ${p.error}`);
        break;
      default: // published / would-publish
        console.log(`  ${p.slug}: ${dryRun ? 'would publish' : 'publishing'}${p.result.url ? ` — ${p.result.url}` : ''}`);
        printOutcomes(p.result, '    ');
        for (const b of p.result.blockers) console.error(`    not published: ${b}`);
    }
  }

  if (jsonFile) await writeFile(jsonFile, `${JSON.stringify(toJson(run), null, 2)}\n`);

  const summary = ['published', 'would-publish', 'waiting', 'up-to-date', 'invalid', 'failed']
    .filter((s) => counts[s])
    .map((s) => `${counts[s]} ${s.replace(/-/g, ' ')}`)
    .join(', ');
  if (!run.ok) {
    console.error(`social:publish: ${summary || 'nothing to do'}. Some posts failed (see above); it is safe to run again.`);
    process.exit(1);
  }
  console.log(`social:publish: ${summary || 'nothing to do'}.`);
  process.exit(0);
}

const [slug] = slugs;
let result;
try {
  result = await publish({ slug, dryRun, ...deps });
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
printOutcomes(result);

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
