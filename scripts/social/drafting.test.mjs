// Tests for `pnpm social:draft` (SOCIAL-35). Claude is faked; nothing is billed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildPrompt, costOf, DRAFT_SCHEMA, draftYaml, numbersIn, readPost, reviewDrafts, unsupportedNumbers, writeDrafts } from './drafting.mjs';
import { parseDraft } from './draft.mjs';

const POST = {
  slug: 'my-post',
  title: 'Jima: Two 2-Bit Models for a 16 GB Mac',
  description: 'How I fitted a 27B model into under 9 GiB.',
  body: 'Jima-27B is 8.86 GiB and passes 144 of 168 tasks, against 145 for the file I started from. It took 1,105 runs.',
};
const GOOD = {
  bluesky: { text: 'How much model fits on a 16 GB Mac? Jima-27B is 8.86 GiB and passes 144 of 168 tasks.' },
  threads: { text: 'Jima-27B: 8.86 GiB, 144 of 168 tasks, against 145.', tag: 'Local LLMs' },
  x: { text: 'Two 2-bit models for a 16 GB Mac, each under 9 GiB.' },
  linkedin: { text: 'How much model can you fit on a 16 GB Mac?\n\nJima-27B passes 144 of 168 tasks.' },
};

test('reading a post keeps the prose and drops code, SVG, images and HTML', async () => {
  const source = '---\ntitle: "A post"\ndescription: "About it."\n---\nIntro text.\n\n```yaml\nsecret: code\n```\n\n<svg viewBox="0 0 1 1"><text>chart</text></svg>\n![alt](./x.png)\n<div>kept text</div>\n';
  const post = await readPost('a-post', { read: async () => source });
  assert.equal(post.title, 'A post');
  assert.equal(post.description, 'About it.');
  assert.match(post.body, /Intro text\./);
  assert.match(post.body, /\[code omitted\]/);
  assert.match(post.body, /kept text/);
  assert.doesNotMatch(post.body, /secret: code|<svg|chart|x\.png|<div>/);
  await assert.rejects(readPost('nope', { read: async () => { throw Object.assign(new Error('x'), { code: 'ENOENT' }); } }), /run `pnpm sync:content` first/);
});

test('numbers are compared as written in the post', () => {
  assert.deepEqual(numbersIn('It took 1,105 runs at 8.86 GiB, 144 of 168.'), ['1105', '8.86', '144', '168']);
  assert.deepEqual(numbersIn('Qwen3.6 and Jima-27B'), ['27']);
  assert.deepEqual(unsupportedNumbers('Passes 144 of 168, about 86%, in 1105 runs.', POST), ['86']);
});

test('the prompt carries the voice guide, the post and each platform\'s limit, and asks for no URLs', () => {
  const { system, user } = buildPrompt({ post: POST, voice: 'Lead with the finding.' });
  assert.match(system, /<voice_guide>\nLead with the finding\.\n<\/voice_guide>/);
  assert.match(user, /<post>[\s\S]*Jima-27B is 8\.86 GiB[\s\S]*<\/post>/);
  assert.match(user, /Bluesky \(`bluesky`\): at most 300 characters/);
  assert.match(user, /X \(`x`\): at most 255 characters, because the link is appended and counts as 23/);
  assert.match(user, /never put a URL in the text/);
  assert.match(user, /Every number you use must appear in the post/);
  assert.deepEqual(DRAFT_SCHEMA.required, ['bluesky', 'threads', 'x', 'linkedin']);
  assert.deepEqual(DRAFT_SCHEMA.properties.threads.required, ['text', 'tag']);
});

test('the written file is a valid, unapproved draft with the Threads tag', () => {
  const yaml = draftYaml({ slug: 'my-post', drafts: GOOD, notes: ['check this'], date: new Date('2026-12-04T00:00:00Z') });
  assert.match(yaml, /^# Social draft for \/posts\/my-post\//);
  assert.match(yaml, /# CHECK: check this\napproved: false/);
  const draft = parseDraft(yaml, { slug: 'my-post' });
  assert.equal(draft.approved, false);
  assert.equal(draft.platforms.threads.tag, 'Local LLMs');
  assert.equal(draft.platforms.linkedin.text, GOOD.linkedin.text);
});

test('review finds over-limit text, URLs and numbers the post does not state', () => {
  assert.deepEqual(reviewDrafts({ slug: 'my-post', drafts: GOOD, post: POST }).problems, []);
  const bad = { ...GOOD, bluesky: { text: 'x'.repeat(301) }, x: { text: 'See https://meaty.blog/posts/my-post/' }, threads: { text: 'Passes 86% of tasks.', tag: 'Local LLMs' } };
  const { problems } = reviewDrafts({ slug: 'my-post', drafts: bad, post: POST });
  assert.ok(problems.some((p) => /bluesky\.text` is 301 characters, 1 over/.test(p)));
  assert.ok(problems.some((p) => /x\.text` contains a URL/.test(p)));
  assert.ok(problems.some((p) => /threads\.text` uses 86, which the post does not state/.test(p)));
});

/** A fake client answering with queued JSON drafts, recording each request. */
function fakeClient(answers) {
  const requests = [];
  return {
    requests,
    beta: {
      messages: {
        create: async (req) => {
          requests.push(structuredClone(req));
          const next = answers.shift();
          if (next.refuse) return { stop_reason: 'refusal', stop_details: { category: 'cyber' }, content: [], usage: {} };
          return {
            stop_reason: 'end_turn',
            content: [{ type: 'text', text: JSON.stringify(next) }],
            usage: { input_tokens: 10000, output_tokens: 2000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
          };
        },
      },
    },
  };
}

test('a good answer is accepted at once, with the request shaped as intended', async () => {
  const client = fakeClient([GOOD]);
  const r = await writeDrafts({ client, post: POST, voice: 'Voice.', model: 'claude-opus-5-5' });
  assert.deepEqual(r.drafts, GOOD);
  assert.deepEqual(r.problems, []);
  assert.equal(r.cost.toFixed(2), '0.08'); // 10k in at $4/M + 2k out at $20/M
  const [req] = client.requests;
  assert.equal(req.model, 'claude-opus-5-5');
  assert.deepEqual(req.betas, ['server-side-fallback-2026-07-01']);
  assert.equal(req.fallbacks, 'default');
  assert.deepEqual(req.output_config.format, { type: 'json_schema', schema: DRAFT_SCHEMA });
  assert.equal(req.output_config.effort, 'high');
  assert.deepEqual(req.system[0].cache_control, { type: 'ephemeral' });
});

test('problems go back to Claude to fix, and what is left is reported', async () => {
  const tooLong = { ...GOOD, bluesky: { text: 'x'.repeat(320) } };
  const client = fakeClient([tooLong, GOOD]);
  const r = await writeDrafts({ client, post: POST, voice: 'Voice.', model: 'm' });
  assert.deepEqual(r.drafts, GOOD);
  assert.equal(client.requests.length, 2);
  assert.match(client.requests[1].messages.at(-1).content, /Fix these problems[\s\S]*bluesky\.text` is 320 characters/);

  const stubborn = { ...GOOD, x: { text: 'Passes 90% of tasks.' } };
  const r2 = await writeDrafts({ client: fakeClient([stubborn, stubborn, stubborn]), post: POST, voice: 'V', model: 'm' });
  assert.deepEqual(r2.problems, ['`platforms.x.text` uses 90, which the post does not state']);
});

test('a refusal is reported, not written', async () => {
  await assert.rejects(writeDrafts({ client: fakeClient([{ refuse: true }]), post: POST, voice: 'V', model: 'm' }), /Claude declined to write the drafts \(cyber\)/);
  assert.equal(costOf({ input_tokens: 1e6, output_tokens: 1e6, cache_read_input_tokens: 1e6 }), 24.2);
});
