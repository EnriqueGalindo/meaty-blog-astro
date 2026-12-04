// Write a post's social drafts with Claude (SOCIAL-35).
//
// Reads the post's Markdown (synced from GCS) and the voice guide
// (social/VOICE.md), asks Claude for one text per platform plus a Threads topic
// tag, checks the result with the same loader that approves drafts (limits as
// each platform counts them), and checks that every number in a draft appears
// in the post. Problems go back to Claude once or twice to fix; what is left is
// reported. The file is written with `approved: false`: a person reviews it in
// a pull request, as with hand-written drafts.
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import matter from 'gray-matter';
import { PLATFORMS } from './platforms.mjs';
import { parseDraft } from './draft.mjs';
import { X_LIMIT, X_URL_LENGTH } from './x-text.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const POSTS_DIR = join(ROOT, 'src', 'content', 'posts');
export const VOICE_FILE = join(ROOT, 'social', 'VOICE.md');
export const PLATFORM_ORDER = ['bluesky', 'threads', 'x', 'linkedin'];
const MAX_ATTEMPTS = 3;

// Claude Opus 5.5, $ per million tokens (Anthropic pricing, 2026-11).
const PRICE = { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 };

export class DraftingError extends Error {}

/**
 * The post as plain prose for the prompt: title, description and body, with
 * code blocks, inline SVG, images and HTML left out (they cost tokens and say
 * nothing a social post repeats).
 */
export async function readPost(slug, { postsDir = POSTS_DIR, read = readFile } = {}) {
  let source;
  try {
    source = await read(join(postsDir, slug, 'index.md'), 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') {
      throw new DraftingError(`no post at src/content/posts/${slug}/index.md; run \`pnpm sync:content\` first, or check the slug`);
    }
    throw e;
  }
  const { data, content } = matter(source);
  const body = content
    .replace(/```[\s\S]*?```/g, '[code omitted]')
    .replace(/<svg[\s\S]*?<\/svg>/gi, '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/<[^>]+>/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { slug, title: data.title ?? slug, description: data.description ?? '', body };
}

/** Numbers as written in a text, normalised: "1,105" -> "1105", "8.86" stays. */
export function numbersIn(text) {
  return [...String(text).matchAll(/(?<![\w.])\d[\d,]*(?:\.\d+)?/g)].map((m) => m[0].replace(/,(?=\d{3}\b)/g, '').replace(/[.,]$/, ''));
}

/** Numbers in `draft` that the post never states. */
export function unsupportedNumbers(draft, post) {
  const known = new Set(numbersIn(`${post.title}\n${post.description}\n${post.body}`));
  return [...new Set(numbersIn(draft))].filter((n) => !known.has(n));
}

/** The JSON schema Claude's answer must follow. */
export const DRAFT_SCHEMA = {
  type: 'object',
  properties: {
    bluesky: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
    threads: {
      type: 'object',
      properties: { text: { type: 'string' }, tag: { type: 'string' } },
      required: ['text', 'tag'],
      additionalProperties: false,
    },
    x: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
    linkedin: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
  },
  required: PLATFORM_ORDER,
  additionalProperties: false,
};

const LIMIT_NOTES = {
  bluesky: `at most ${PLATFORMS.bluesky.limit} characters`,
  threads: `at most ${PLATFORMS.threads.limit} characters`,
  x: `at most ${X_LIMIT - X_URL_LENGTH - 2} characters, because the link is appended and counts as ${X_URL_LENGTH}; wide characters and emoji count double`,
  linkedin: `at most ${PLATFORMS.linkedin.limit} characters; aim for 600 to 1,300`,
};

/** The system prompt (stable, cached) and the first user message. */
export function buildPrompt({ post, voice, platforms = PLATFORM_ORDER }) {
  const system = [
    'You write the social media posts that announce a new post on meaty.blog, in its author\'s voice.',
    'Follow the voice guide below exactly. It is the author\'s own description of how these posts sound and what they may claim.',
    '',
    '<voice_guide>',
    voice.trim(),
    '</voice_guide>',
  ].join('\n');
  const user = [
    `Write the announcement posts for this blog post: "${post.title}".`,
    '',
    '<post>',
    `Title: ${post.title}`,
    post.description ? `Description: ${post.description}` : '',
    '',
    post.body,
    '</post>',
    '',
    'Return one text per platform. Each platform adds the link to the post itself, so never put a URL in the text.',
    ...platforms.map((p) => `- ${PLATFORMS[p].label} (\`${p}\`): ${LIMIT_NOTES[p]}.`),
    '',
    'For Threads, also give `tag`: one topic for the post, 1 to 50 characters, without `#`, `.` or `&` (for example "Local LLMs" or "Data Engineering").',
    'Every number you use must appear in the post exactly as written there, with its unit and comparison. Keep the post\'s main caveat.',
  ]
    .filter((l) => l !== null)
    .join('\n');
  return { system, user };
}

/** Render drafts as social/<slug>.yaml, with `approved: false`. */
export function draftYaml({ slug, drafts, notes = [], date = new Date() }) {
  const lines = [
    `# Social draft for /posts/${slug}/ (format: scripts/social/README.md).`,
    `# Written by \`pnpm social:draft\` on ${date.toISOString().slice(0, 10)}; review and edit, then set approved: true.`,
    ...notes.map((n) => `# CHECK: ${n}`),
    'approved: false',
    '',
    'platforms:',
  ];
  for (const p of PLATFORM_ORDER) {
    if (!drafts[p]) continue;
    lines.push(`  ${p}:`, '    text: |');
    for (const line of drafts[p].text.trim().split('\n')) lines.push(line.trim() ? `      ${line.trimEnd()}` : '');
    if (drafts[p].tag) lines.push(`    tag: ${JSON.stringify(drafts[p].tag)}`);
    lines.push('');
  }
  return `${lines.join('\n').trimEnd()}\n`;
}

/** What is wrong with a set of drafts: limit and format problems from the loader, and unsupported numbers. */
export function reviewDrafts({ slug, drafts, post }) {
  const problems = [];
  try {
    parseDraft(draftYaml({ slug, drafts }), { slug });
  } catch (e) {
    problems.push(...(e.problems ?? [e.message]));
  }
  const numbers = {};
  for (const p of PLATFORM_ORDER) {
    if (!drafts[p]) continue;
    if (/https?:\/\//.test(drafts[p].text)) problems.push(`\`platforms.${p}.text\` contains a URL; the platform adds the link itself`);
    const extra = unsupportedNumbers(drafts[p].text, post);
    if (extra.length > 0) numbers[p] = extra;
  }
  for (const [p, extra] of Object.entries(numbers)) {
    problems.push(`\`platforms.${p}.text\` uses ${extra.join(', ')}, which the post does not state`);
  }
  return { problems, numbers };
}

/** Dollars for one response's usage at Opus 5.5 prices. */
export function costOf(usage = {}) {
  const m = 1e6;
  return (
    ((usage.input_tokens ?? 0) * PRICE.input +
      (usage.output_tokens ?? 0) * PRICE.output +
      (usage.cache_read_input_tokens ?? 0) * PRICE.cacheRead +
      (usage.cache_creation_input_tokens ?? 0) * PRICE.cacheWrite) /
    m
  );
}

/**
 * Ask Claude for the drafts, fixing limit and number problems in up to three
 * attempts. Returns the best drafts, the problems left, and the cost.
 * @param {{ client: import('@anthropic-ai/sdk').default, post: object, voice: string, model: string,
 *           effort?: string, log?: (msg: string) => void }} opts
 */
export async function writeDrafts({ client, post, voice, model, effort = 'high', log = () => {} }) {
  const { system, user } = buildPrompt({ post, voice });
  const messages = [{ role: 'user', content: user }];
  let cost = 0;
  let drafts;
  let review;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    const response = await client.beta.messages.create({
      model,
      max_tokens: 16000,
      // If Claude declines on policy grounds, Anthropic re-runs the request on
      // a fallback model in the same call (server-side refusal fallback).
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
      output_config: { effort, format: { type: 'json_schema', schema: DRAFT_SCHEMA } },
      messages,
    });
    cost += costOf(response.usage);
    if (response.stop_reason === 'refusal') {
      throw new DraftingError(`Claude declined to write the drafts (${response.stop_details?.category ?? 'no category given'})`);
    }
    if (response.stop_reason === 'max_tokens') throw new DraftingError('the answer was cut off at the token limit; run again');
    const text = response.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
    try {
      drafts = JSON.parse(text);
    } catch {
      throw new DraftingError('Claude did not return the expected JSON');
    }
    review = reviewDrafts({ slug: post.slug, drafts, post });
    if (review.problems.length === 0) break;
    log(`attempt ${attempt}: ${review.problems.length} problem(s): ${review.problems.join('; ')}`);
    if (attempt === MAX_ATTEMPTS) break;
    messages.push(
      { role: 'assistant', content: response.content },
      { role: 'user', content: `Fix these problems and return all four platforms again:\n${review.problems.map((p) => `- ${p}`).join('\n')}` }
    );
  }
  return { drafts, problems: review.problems, numbers: review.numbers, cost };
}
