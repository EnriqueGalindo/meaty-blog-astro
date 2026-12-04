// `pnpm social:draft <slug> [--force] [--only <platform>] [--out <file>]`
// (SOCIAL-35): write a post's social drafts with Claude. Logic: ./drafting.mjs.
//
// Writes social/<slug>.yaml with `approved: false`, for review in a pull
// request. Refuses to overwrite an existing draft unless --force is given.
// --only <platform> redraws one platform and keeps the others from the existing
// file (which then needs approving again). --out writes somewhere else, for a
// trial run. Needs the post synced (`pnpm sync:content`) and the Anthropic key
// (`pnpm social:check-anthropic`). Prints the drafts, their lengths and the cost.
import { access, readFile, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';

/** A path for messages: relative inside the repository, absolute outside it. */
const shown = (p) => (relative(process.cwd(), p).startsWith('..') ? p : relative(process.cwd(), p));
import { CredentialError, SecretReadError } from './credentials.mjs';
import { AnthropicSetupError, DRAFT_MODEL, anthropicClient } from './anthropic.mjs';
import { DRAFTS_DIR, DraftError, parseDraft, SLUG_RE } from './draft.mjs';
import { measureText, PLATFORMS } from './platforms.mjs';
import { DraftingError, PLATFORM_ORDER, VOICE_FILE, draftYaml, readPost, writeDrafts } from './drafting.mjs';

const usage = () => {
  console.error('usage: pnpm social:draft <slug> [--force] [--only <platform>] [--out <file>]');
  process.exit(2);
};
const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(name);
  if (i === -1) return undefined;
  const v = args[i + 1];
  if (!v || v.startsWith('--')) usage();
  args.splice(i, 2);
  return v;
};
const only = opt('--only');
const out = opt('--out');
const force = args.includes('--force');
const rest = args.filter((a) => a !== '--force');
if (rest.length !== 1 || !SLUG_RE.test(rest[0]) || (only && !PLATFORM_ORDER.includes(only))) usage();
const slug = rest[0];
const target = out ?? join(DRAFTS_DIR, `${slug}.yaml`);
const exists = await access(target).then(() => true, () => false);

try {
  if (exists && !force && !only) {
    throw new DraftingError(`${shown(target)} already exists; pass --force to replace it, or --only <platform> to redraw one platform`);
  }
  let keep = {};
  if (only) {
    if (!exists) throw new DraftingError(`--only needs an existing ${shown(target)}`);
    const current = parseDraft(await readFile(target, 'utf8'), { slug, file: relative(process.cwd(), target) });
    keep = Object.fromEntries(Object.entries(current.platforms).map(([p, d]) => [p, { text: d.text, ...(d.tag ? { tag: d.tag } : {}) }]));
  }

  const post = await readPost(slug);
  const voice = await readFile(VOICE_FILE, 'utf8');
  const { client, source } = await anthropicClient();
  console.log(`social:draft: drafting ${slug} with ${DRAFT_MODEL} (key from ${source})…`);
  const { drafts, problems, cost } = await writeDrafts({ client, post, voice, model: DRAFT_MODEL, log: (m) => console.log(`  ${m}`) });

  const chosen = only ? { ...keep, [only]: drafts[only] } : drafts;
  const limits = problems.filter((p) => !/the post does not state/.test(p));
  if (limits.length > 0) {
    throw new DraftingError(`the drafts still have problems after retrying, so nothing was written:\n  - ${limits.join('\n  - ')}`);
  }
  const notes = problems; // only unsupported numbers remain: flag them in the file
  await writeFile(target, draftYaml({ slug, drafts: chosen, notes }));

  for (const p of PLATFORM_ORDER) {
    if (!chosen[p]) continue;
    const mark = only && p !== only ? ' (kept)' : '';
    console.log(`\n${PLATFORMS[p].label}${mark}: ${measureText(p, chosen[p].text)}/${PLATFORMS[p].limit}${chosen[p].tag ? `, tag "${chosen[p].tag}"` : ''}`);
    console.log(chosen[p].text.trim().replace(/^/gm, '  | '));
  }
  for (const n of notes) console.log(`\nCHECK: ${n}`);
  console.log(`\nsocial:draft: wrote ${shown(target)} (approved: false). Cost about $${cost.toFixed(2)}.`);
} catch (e) {
  if (![DraftingError, AnthropicSetupError, DraftError, SecretReadError, CredentialError].some((c) => e instanceof c)) throw e;
  console.error(`social:draft: ${e.message}`);
  process.exit(1);
}
