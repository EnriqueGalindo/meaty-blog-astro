// Markdown summary of a `social:publish --pending` run, for the workflow's run
// page (SOCIAL-17).
//
//   node scripts/social/run-summary.mjs <result.json> >> "$GITHUB_STEP_SUMMARY"
//
// Built from the --json result (SOCIAL-16), never from log text. If the file is
// missing, the run ended before it was written, and the summary says so.
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { PLATFORMS } from './platforms.mjs';
import { describeTime } from './schedule.mjs';

const label = (p) => PLATFORMS[p]?.label ?? p;
// A video's posts can link to different sites, so its link is per platform.
const name = (p, o) => ((o.link ?? p.url) ? `[\`${p.slug}\`](${o.link ?? p.url})` : `\`${p.slug}\``);
// Keep table cells on one line and free of table syntax.
const cell = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\s*\n\s*/g, ' ');

/**
 * @param {ReturnType<typeof import('./publish.mjs').toJson> | null} run
 *   null when the result file was never written.
 * @returns {string} GitHub-flavoured Markdown.
 */
export function renderSummary(run) {
  if (!run) {
    return [
      '## Social publishing',
      '',
      '**The run ended before it produced a result.** Nothing in this run can be confirmed as published; see the log above.',
      '',
    ].join('\n');
  }

  const published = [];
  const failed = [];
  const waiting = [];
  const upToDate = [];
  const wouldPublish = [];
  const scheduled = [];
  const when = (iso) => (iso ? describeTime(new Date(iso)) : '');

  for (const p of run.posts) {
    if (p.state === 'up-to-date') upToDate.push(p.slug);
    else if (p.state === 'waiting') waiting.push(`- \`${p.slug}\`: ${cell(p.reason)}`);
    else if (p.state === 'invalid' || p.state === 'failed') {
      failed.push(`| \`${p.slug}\` | | ${p.state === 'invalid' ? 'invalid draft: ' : ''}${cell(p.error)} |`);
    } else {
      for (const b of p.blockers ?? []) failed.push(`| \`${p.slug}\` | | not published: ${cell(b)} |`);
      for (const o of p.outcomes ?? []) {
        if (o.status === 'published') published.push(`| ${name(p, o)} | ${label(o.platform)} | ${o.url ?? o.id ?? ''} |`);
        else if (o.status === 'would-publish') wouldPublish.push(`| ${name(p, o)} | ${label(o.platform)} | ${when(o.at)} |`);
        else if (o.status === 'scheduled') scheduled.push(`| ${name(p, o)} | ${label(o.platform)} | ${when(o.at)} |`);
        else if (o.status === 'waiting') waiting.push(`- \`${p.slug}\` on ${label(o.platform)}: ${cell(o.reason)}`);
        else if (o.status === 'failed') failed.push(`| \`${p.slug}\` | ${label(o.platform)} | ${cell(o.error)} |`);
        else if (o.status === 'unrecorded') {
          failed.push(
            `| \`${p.slug}\` | ${label(o.platform)} | **published but not recorded** (${o.url ?? o.id ?? 'no url'}); ` +
              `record it by hand before the next run or it posts twice. Ledger error: ${cell(o.error)} |`
          );
        }
      }
    }
  }

  const counts = [
    [published.length, 'published'],
    [wouldPublish.length, 'would publish'],
    [scheduled.length, 'scheduled'],
    [failed.length, 'failed'],
    [waiting.length, 'waiting'],
    [upToDate.length, 'up to date'],
  ]
    .filter(([n]) => n > 0)
    .map(([n, what]) => `${n} ${what}`)
    .join(' · ');

  const out = [`## Social publishing${run.dryRun ? ' (dry run: nothing published or recorded)' : ''}`, ''];
  out.push(run.posts.length === 0 ? 'No drafts in `social/`.' : `**${counts}**`, '');

  if (failed.length > 0) {
    out.push('### Failed', '', 'Safe to run again: only what is missing is retried.', '', '| Post | Platform | Error |', '| :-- | :-- | :-- |', ...failed, '');
  }
  if (published.length > 0) {
    out.push('### Published', '', '| Post | Platform | Link |', '| :-- | :-- | :-- |', ...published, '');
  }
  if (wouldPublish.length > 0) {
    out.push('### Would publish', '', '| Post | Platform | When |', '| :-- | :-- | :-- |', ...wouldPublish, '');
  }
  if (scheduled.length > 0) {
    out.push('### Scheduled', '', 'Each platform posts in its own window (SOCIAL-19).', '', '| Post | Platform | When |', '| :-- | :-- | :-- |', ...scheduled, '');
  }
  if (waiting.length > 0) out.push('### Waiting', '', ...waiting, '');
  if (upToDate.length > 0) {
    out.push(
      '<details><summary>Up to date</summary>',
      '',
      ...upToDate.map((s) => `- \`${s}\``),
      '',
      '</details>',
      ''
    );
  }
  return out.join('\n');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const file = process.argv[2];
  if (!file) {
    console.error('usage: node scripts/social/run-summary.mjs <result.json>');
    process.exit(2);
  }
  let run = null;
  try {
    run = JSON.parse(await readFile(file, 'utf8'));
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  process.stdout.write(renderSummary(run));
}
