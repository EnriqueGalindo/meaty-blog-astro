import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderSummary } from './run-summary.mjs';

const POST = 'https://meaty.blog/posts/post-a/';

test('a run with nothing to do says so briefly', () => {
  const md = renderSummary({ dryRun: false, ok: true, posts: [{ slug: 'old-post', state: 'up-to-date' }] });
  assert.match(md, /^## Social publishing\n\n\*\*1 up to date\*\*/);
  assert.match(md, /<details><summary>Up to date<\/summary>\n\n- `old-post`/);
  assert.doesNotMatch(md, /### (Failed|Published|Waiting)/);
  assert.match(renderSummary({ dryRun: false, ok: true, posts: [] }), /No drafts in `social\/`\./);
});

test('published, waiting and failed posts each get their section, failures first', () => {
  const md = renderSummary({
    dryRun: false,
    ok: false,
    posts: [
      {
        slug: 'post-a',
        state: 'published',
        url: POST,
        outcomes: [
          { platform: 'bluesky', status: 'published', url: 'https://bsky.app/profile/me/post/1' },
          { platform: 'x', status: 'failed', error: 'rate limited | try later\nsecond line' },
          { platform: 'linkedin', status: 'no-adapter' },
        ],
      },
      { slug: 'post-b', state: 'waiting', reason: 'the post is not live at https://meaty.blog/posts/post-b/ (HTTP 404)' },
      { slug: 'post-c', state: 'invalid', error: 'social/post-c.yaml: invalid social draft\n  - bad' },
    ],
  });
  assert.match(md, /\*\*1 published · 2 failed · 1 waiting\*\*/);
  assert.ok(md.indexOf('### Failed') < md.indexOf('### Published'));
  assert.match(md, /\| \[`post-a`\]\(https:\/\/meaty\.blog\/posts\/post-a\/\) \| Bluesky \| https:\/\/bsky\.app\/profile\/me\/post\/1 \|/);
  assert.match(md, /\| `post-a` \| X \| rate limited \\\| try later second line \|/);
  assert.match(md, /\| `post-c` \| \| invalid draft: social\/post-c\.yaml: invalid social draft - bad \|/);
  assert.match(md, /- `post-b`: the post is not live at .*HTTP 404/);
  assert.doesNotMatch(md, /LinkedIn/); // no adapter is not news
});

test('a post published but not recorded is called out with what to do', () => {
  const md = renderSummary({
    dryRun: false,
    ok: false,
    posts: [
      {
        slug: 'post-a',
        state: 'published',
        url: POST,
        outcomes: [{ platform: 'bluesky', status: 'unrecorded', url: 'https://bsky.app/x', error: 'conflict' }],
      },
    ],
  });
  assert.match(md, /\*\*published but not recorded\*\* \(https:\/\/bsky\.app\/x\); record it by hand/);
});

test('a dry run is labelled and lists what would go out', () => {
  const md = renderSummary({
    dryRun: true,
    ok: true,
    posts: [{ slug: 'post-a', state: 'would-publish', url: POST, outcomes: [{ platform: 'bluesky', status: 'would-publish' }] }],
  });
  assert.match(md, /^## Social publishing \(dry run: nothing published or recorded\)/);
  assert.match(md, /### Would publish\n\n\| Post \| Platform \| When \|\n\| :-- \| :-- \| :-- \|\n\| \[`post-a`\]\(.*\) \| Bluesky \|/);
});

test('a missing result says the run ended early', () => {
  assert.match(renderSummary(null), /ended before it produced a result/);
});
