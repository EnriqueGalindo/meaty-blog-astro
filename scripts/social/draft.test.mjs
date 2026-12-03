// Tests for the social draft loader (SOCIAL-9). Run with `pnpm test`.
// Uses Node's built-in test runner — no test dependency.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseDraft, loadDraft, DraftError } from './draft.mjs';
import { PLATFORMS, countGraphemes, measureText } from './platforms.mjs';

const SLUG = 'my-post';
const parse = (source) => parseDraft(source, { slug: SLUG });

/** Assert `fn` throws a DraftError whose message contains every `needle`. */
function assertDraftError(fn, ...needles) {
  assert.throws(fn, (e) => {
    assert.ok(e instanceof DraftError, `expected DraftError, got ${e}`);
    for (const needle of needles) {
      assert.ok(e.message.includes(needle), `expected message to include "${needle}":\n${e.message}`);
    }
    return true;
  });
}

const VALID = `
approved: true
platforms:
  bluesky:
    text: |
      Hello from the blog.
  linkedin:
    text: A longer thought.
`;

test('a valid draft loads, with text trimmed and lengths counted', () => {
  const draft = parse(VALID);
  assert.equal(draft.slug, SLUG);
  assert.equal(draft.approved, true);
  assert.equal(draft.publishable, true);
  assert.deepEqual(Object.keys(draft.platforms), ['bluesky', 'linkedin']);
  // The block scalar's trailing newline is not part of the post.
  assert.equal(draft.platforms.bluesky.text, 'Hello from the blog.');
  assert.equal(draft.platforms.bluesky.length, 20);
});

test('platforms may be left out', () => {
  const draft = parse('approved: true\nplatforms:\n  x:\n    text: Just X.\n');
  assert.deepEqual(Object.keys(draft.platforms), ['x']);
});

test('approved: false loads but is not publishable', () => {
  const draft = parse(VALID.replace('approved: true', 'approved: false'));
  assert.equal(draft.approved, false);
  assert.equal(draft.publishable, false);
  assert.equal(draft.platforms.bluesky.text, 'Hello from the blog.');
});

for (const [name, { label, limit }] of Object.entries(PLATFORMS)) {
  test(`${name}: text at the limit passes, one over fails naming platform and overage`, () => {
    const draftWith = (n) => `approved: true\nplatforms:\n  ${name}:\n    text: ${'a'.repeat(n)}\n`;
    // X's count includes the link the adapter appends (SOCIAL-27); others count the text alone.
    const room = limit - measureText(name, '');
    assert.equal(parse(draftWith(room)).platforms[name].length, limit);
    assertDraftError(
      () => parse(draftWith(room + 3)),
      `social/${SLUG}.yaml`,
      `platforms.${name}.text`,
      `3 over ${label}'s limit of ${limit}`
    );
  });
}

test('length counts what a reader sees as one character', () => {
  assert.equal(countGraphemes('👨‍👩‍👧‍👦'), 1); // one family emoji, several code points
  assert.equal(countGraphemes('é'), 1); // e + combining accent
  const draft = parse(`approved: true\nplatforms:\n  bluesky:\n    text: "${'👍'.repeat(300)}"\n`);
  assert.equal(draft.platforms.bluesky.length, 300);
});

test('an unknown platform fails naming the file and the platform', () => {
  assertDraftError(
    () => parse('approved: true\nplatforms:\n  mastodon:\n    text: hi\n'),
    `social/${SLUG}.yaml`,
    'unknown platform `mastodon`'
  );
});

test('a missing required field fails naming the file and the field', () => {
  assertDraftError(() => parse('platforms:\n  x:\n    text: hi\n'), `social/${SLUG}.yaml`, '`approved`');
  assertDraftError(() => parse('approved: true\n'), '`platforms`');
  assertDraftError(() => parse('approved: true\nplatforms:\n  x: {}\n'), '`platforms.x.text`');
  assertDraftError(() => parse('approved: true\nplatforms: {}\n'), 'at least one platform');
});

test('unknown fields fail, at the top level and inside a platform', () => {
  assertDraftError(() => parse(`${VALID}notes: later\n`), 'unknown field `notes`');
  assertDraftError(
    () => parse('approved: true\nplatforms:\n  x:\n    text: hi\n    link: reply\n'),
    'unknown field `platforms.x.link`'
  );
});

test('wrong types fail: approved must be a boolean, text must be non-empty text', () => {
  assertDraftError(() => parse('approved: "yes"\nplatforms:\n  x:\n    text: hi\n'), '`approved` must be true or false');
  assertDraftError(() => parse('approved: true\nplatforms:\n  x:\n    text: "   "\n'), 'non-empty text');
  assertDraftError(() => parse('approved: true\nplatforms:\n  x:\n    text: 42\n'), 'non-empty text');
  assertDraftError(() => parse('approved: true\nplatforms:\n  x: hi\n'), '`platforms.x` must have a `text` field');
});

test('every problem is reported at once', () => {
  assertDraftError(
    () => parse(`platforms:\n  mastodon:\n    text: hi\n  x:\n    text: ${'a'.repeat(256)}\n`),
    '`approved`',
    'unknown platform `mastodon`',
    "1 over X's limit of 280"
  );
});

test('invalid YAML and non-mapping files fail as DraftErrors', () => {
  assertDraftError(() => parse('approved: [unclosed\n'), 'not valid YAML');
  assertDraftError(() => parse('just a sentence\n'), 'at the top level');
  assertDraftError(() => parse(''), 'at the top level');
});

test('a slug that is not lowercase-hyphenated is rejected', () => {
  assertDraftError(() => parseDraft(VALID, { slug: '../etc/passwd' }), 'slug');
  assertDraftError(() => parseDraft(VALID, { slug: 'My Post' }), 'slug');
});

test('loadDraft reads social/<slug>.yaml and reports a missing file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'social-draft-'));
  try {
    await writeFile(join(dir, `${SLUG}.yaml`), VALID, 'utf8');
    const draft = await loadDraft(SLUG, { dir });
    assert.equal(draft.publishable, true);
    await assert.rejects(loadDraft('no-such-post', { dir }), (e) => {
      assert.ok(e instanceof DraftError);
      assert.ok(e.message.includes('social/no-such-post.yaml'));
      assert.ok(e.message.includes('no draft file found'));
      return true;
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the committed example draft is valid', async () => {
  const draft = await loadDraft('jima-2-bit-models-16gb-mac');
  assert.deepEqual(Object.keys(draft.platforms), ['bluesky', 'threads', 'x', 'linkedin']);
});
