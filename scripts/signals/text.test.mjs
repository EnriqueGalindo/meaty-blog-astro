import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rankUser } from './rank.mjs';
import { clip } from './text.mjs';

test('text is cut to length, and never through an emoji', () => {
  assert.equal(clip('  a\n b '), 'a b');
  assert.equal(clip('abcdef', 6), 'abcdef');
  assert.equal(clip('abcdefg', 6), 'abcde…');
  assert.equal(clip('abcd🎉fg', 6), 'abcd…'); // the cut falls inside the emoji
  assert.equal(clip('abc🎉efg', 6), 'abc🎉…');
  for (let n = 2; n < 40; n += 1) assert.ok(clip('🎉👩‍🔬 '.repeat(20), n).isWellFormed(), `cut at ${n}`);
});

test('an item already saved with half an emoji does not break its batch', () => {
  const message = rankUser([{ source: 'Bluesky', title: 'Half \uD83C…', excerpt: 'Fine 🎉' }]);
  assert.ok(message.isWellFormed());
  assert.match(message, /title: Half \uFFFD…\nexcerpt: Fine 🎉/);
});
