// Social draft file: format + loader (SOCIAL-9).
//
// One file per blog post at social/<slug>.yaml holds what will be said on each
// platform, plus an `approved` flag. Everything downstream (publishing, AI
// drafting, merge-to-approve) reads or writes this file, so the loader is the
// single place its shape is enforced. Format is documented in ./README.md.
//
// Fail-loud by design, like scripts/sync-content.mjs: a draft that is malformed
// in any way throws a DraftError naming the file and every problem found. A bad
// draft must never reach a platform half-understood.
import matter from 'gray-matter';
import { readFile, readdir } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PLATFORMS, measureText } from './platforms.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const DRAFTS_DIR = join(ROOT, 'social');

export const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const TOP_LEVEL_FIELDS = ['approved', 'platforms'];
const PLATFORM_FIELDS = ['text', 'not_before', 'tag'];
// Platforms that take a separate topic tag (SOCIAL-30). Others take hashtags in
// the text, where Bluesky makes them searchable tags on publish.
const TAGGED_PLATFORMS = ['threads'];
const TOPIC_TAG_MAX = 50; // Threads: 1-50 characters, no `.` or `&`

export class DraftError extends Error {
  /**
   * @param {string} file     Path shown to the author (e.g. social/my-post.yaml).
   * @param {string[]} problems One line per problem found.
   */
  constructor(file, problems) {
    super(`${file}: invalid social draft\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    this.name = 'DraftError';
    this.file = file;
    this.problems = problems;
  }
}

const isMapping = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Why a topic tag is not acceptable for `platform`, or null if it is. */
function checkTopicTag(platform, value) {
  if (!TAGGED_PLATFORMS.includes(platform)) {
    return `is only for ${TAGGED_PLATFORMS.join(', ')}; on ${platform}, write hashtags in the text`;
  }
  if (typeof value !== 'string' || value.trim() === '') return 'must be non-empty text';
  const tag = value.trim();
  if (tag.startsWith('#')) return 'is the topic itself, without `#` (for example `Data Engineering`)';
  if (/[.&]/.test(tag)) return 'cannot contain `.` or `&` (Threads refuses them)';
  if ([...tag].length > TOPIC_TAG_MAX) return `is ${[...tag].length} characters; Threads allows ${TOPIC_TAG_MAX}`;
  return null;
}

/**
 * A timestamp with a time zone (2026-12-09T09:00:00-05:00 or …Z), as a Date;
 * null otherwise. YAML may already have turned an unquoted one into a Date.
 */
function parseTimestamp(v) {
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v;
  const s = String(v).trim();
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(s)) return null;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Path of the draft for `slug`, relative to the repo root (for messages). */
export const draftFile = (slug) => `social/${slug}.yaml`;

/** Slugs of every social/*.yaml, sorted; empty if the folder does not exist. */
export async function listDraftSlugs({ dir = DRAFTS_DIR } = {}) {
  let entries;
  try {
    entries = await readdir(dir);
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
  return entries.filter((f) => f.endsWith('.yaml')).map((f) => f.slice(0, -'.yaml'.length)).sort();
}

/**
 * Parse and validate the YAML source of a draft.
 *
 * @param {string} source YAML text.
 * @param {{ slug: string, file?: string }} opts
 * @returns {{ slug: string, approved: boolean, publishable: boolean,
 *             platforms: Record<string, { text: string, length: number }> }}
 * @throws {DraftError} naming the file and every problem.
 */
export function parseDraft(source, { slug, file = draftFile(slug) }) {
  if (!SLUG_RE.test(String(slug))) {
    throw new DraftError(file, [`slug "${slug}" must be lowercase words joined by hyphens`]);
  }

  let data;
  try {
    // gray-matter is already a dependency (content sync) and bundles a YAML
    // parser, so no new dependency is needed to read a plain YAML file.
    data = matter.engines.yaml.parse(source);
  } catch (e) {
    throw new DraftError(file, [`not valid YAML: ${e.message.split('\n')[0]}`]);
  }
  if (!isMapping(data)) {
    throw new DraftError(file, ['expected `approved` and `platforms` fields at the top level']);
  }

  const problems = [];

  for (const key of Object.keys(data)) {
    if (!TOP_LEVEL_FIELDS.includes(key)) {
      problems.push(`unknown field \`${key}\` (allowed: ${TOP_LEVEL_FIELDS.join(', ')})`);
    }
  }

  if (!('approved' in data)) {
    problems.push('missing required field `approved` (true or false)');
  } else if (typeof data.approved !== 'boolean') {
    problems.push('`approved` must be true or false');
  }

  const platforms = {};
  if (!('platforms' in data)) {
    problems.push('missing required field `platforms`');
  } else if (!isMapping(data.platforms) || Object.keys(data.platforms).length === 0) {
    problems.push('`platforms` must list at least one platform');
  } else {
    for (const [name, entry] of Object.entries(data.platforms)) {
      const where = `platforms.${name}`;
      const platform = Object.hasOwn(PLATFORMS, name) ? PLATFORMS[name] : undefined;
      if (!platform) {
        problems.push(`unknown platform \`${name}\` (known: ${Object.keys(PLATFORMS).join(', ')})`);
        continue;
      }
      if (!isMapping(entry)) {
        problems.push(`\`${where}\` must have a \`text\` field`);
        continue;
      }
      for (const key of Object.keys(entry)) {
        if (!PLATFORM_FIELDS.includes(key)) {
          problems.push(`unknown field \`${where}.${key}\` (allowed: ${PLATFORM_FIELDS.join(', ')})`);
        }
      }
      if (!('text' in entry)) {
        problems.push(`missing required field \`${where}.text\``);
        continue;
      }
      if (typeof entry.text !== 'string' || entry.text.trim() === '') {
        problems.push(`\`${where}.text\` must be non-empty text`);
        continue;
      }
      // YAML block scalars (`text: |`) end with a newline the author never
      // typed; surrounding whitespace is not part of the post.
      const text = entry.text.trim();
      const length = measureText(name, text);
      if (length > platform.limit) {
        problems.push(
          `\`${where}.text\` is ${length} ${platform.unit ?? 'characters'}, ${length - platform.limit} over ` +
            `${platform.label}'s limit of ${platform.limit}`
        );
        continue;
      }
      // Optional override of the platform's posting time (SOCIAL-19).
      let notBefore;
      if (entry.not_before !== undefined) {
        notBefore = parseTimestamp(entry.not_before);
        if (!notBefore) {
          problems.push(
            `\`${where}.not_before\` must be an ISO 8601 timestamp with a time zone, such as 2026-12-09T09:00:00-05:00`
          );
          continue;
        }
      }
      // Optional topic tag (SOCIAL-30): Threads files the post under it.
      let tag;
      if (entry.tag !== undefined) {
        const problem = checkTopicTag(name, entry.tag);
        if (problem) {
          problems.push(`\`${where}.tag\` ${problem}`);
          continue;
        }
        tag = String(entry.tag).trim();
      }
      platforms[name] = { text, length, ...(notBefore ? { notBefore } : {}), ...(tag ? { tag } : {}) };
    }
  }

  if (problems.length > 0) throw new DraftError(file, problems);

  return { slug, approved: data.approved, publishable: data.approved, platforms };
}

/**
 * Load and validate social/<slug>.yaml.
 *
 * @param {string} slug
 * @param {{ dir?: string }} [opts] Override the drafts directory (tests).
 * @throws {DraftError} if the file is missing or invalid.
 */
export async function loadDraft(slug, { dir = DRAFTS_DIR } = {}) {
  const file = draftFile(slug);
  if (!SLUG_RE.test(String(slug))) {
    throw new DraftError(file, [`slug "${slug}" must be lowercase words joined by hyphens`]);
  }
  let source;
  try {
    source = await readFile(join(dir, `${slug}.yaml`), 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') throw new DraftError(file, ['no draft file found for this slug']);
    throw e;
  }
  return parseDraft(source, { slug, file });
}
