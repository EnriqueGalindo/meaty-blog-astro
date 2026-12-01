# Social drafts

Tooling for sharing blog posts on social platforms (Jira project **SOCIAL**).
So far this covers the draft file and its loader (SOCIAL-9) and the ledger of
what has been published (SOCIAL-10); publishing itself comes in later cards.

## The draft file

Each blog post that will be shared has one draft at **`social/<slug>.yaml`**,
where `<slug>` is the post's frontmatter `slug`. Unlike post content, drafts are
committed to this repo, so they are reviewed and edited in a pull request.

```yaml
approved: false

platforms:
  bluesky:
    text: |
      What will be posted on Bluesky.

      Blank lines are kept. Leading and trailing whitespace is not.
  x:
    text: A one-line post works too.
```

| Field | Required | Meaning |
| :-- | :-- | :-- |
| `approved` | yes | `true` or `false`. Only an approved draft is publishable. |
| `platforms` | yes | One entry per platform to post to. Leave a platform out to skip it; at least one is needed. |
| `platforms.<name>.text` | yes | The post text for that platform. |

Platforms and their text limits (defined once, in `platforms.mjs`):

| Name | Platform | Limit |
| :-- | :-- | --: |
| `bluesky` | Bluesky | 300 |
| `threads` | Threads | 500 |
| `x` | X | 280 |
| `linkedin` | LinkedIn | 3000 |

Length is counted in graphemes: what a reader sees as one character, so an emoji
counts once. X really weights some characters (every URL counts as 23); that
refinement belongs to the X adapter, not this file.

The draft does not say where the post's link goes. Each platform adapter
attaches the link to `https://meaty.blog/posts/<slug>/` itself.

Anything else is an error: an unknown field, an unknown platform, a missing
field, text over the limit. Errors name the file, the field, and for length how
far over it is, and every problem in a file is reported at once.

> The repo is public. A draft is visible in its pull request before anything is
> posted, and must never contain a token or password.

## Commands

```bash
pnpm social:check          # validate every draft in social/
pnpm social:check <slug>   # validate one
pnpm test                  # unit tests (Node's built-in runner)
SOCIAL_LEDGER_GCS_TEST=1 pnpm test   # also test the ledger against the real bucket
```

`social:check` prints one line per draft, saying whether it is publishable or
valid but not approved, with the length per platform. It exits non-zero if any
draft is invalid. When post content has been synced locally it also fails a
draft whose slug matches no post; in CI, where content is not yet synced at that
step, it says it is skipping that check.

## Using the loader from code

```js
import { loadDraft, DraftError } from './draft.mjs';

const draft = await loadDraft('my-post-slug');
// { slug, approved, publishable, platforms: { bluesky: { text, length }, ... } }
```

`loadDraft` throws a `DraftError` (with `.file` and `.problems`) for a missing
or invalid draft. It never returns a partly valid one.

## The ledger

Publishing is not safe to repeat on its own: run it twice, or rerun it after one
platform failed, and followers see the same post twice. The ledger records what
has gone out, per blog post and per platform, so a run can ask before it posts.

**Where it lives:** one JSON object per post in the private content bucket, at
**`gs://meatyblog-content/social-ledger/<slug>.json`**. It is reached without
keys, the same way as the content sync: ADC on a laptop, Workload Identity
Federation in CI. (CI can read the bucket today; write access is SOCIAL-3.)

```json
{
  "slug": "my-post-slug",
  "posts": {
    "bluesky": {
      "publishedAt": "2026-12-01T12:00:00.000Z",
      "url": "https://bsky.app/profile/example/post/abc",
      "id": "at://did:plc:example/app.bsky.feed.post/abc"
    }
  }
}
```

Each entry has `publishedAt` and the platform's post `url`, its `id`, or both.
A platform with no entry has not been published.

```js
import { createLedger, LedgerError } from './ledger.mjs';

const ledger = createLedger();
await ledger.getEntry('my-post-slug', 'bluesky'); // entry, or null if not published
await ledger.record('my-post-slug', 'bluesky', { url, id });
await ledger.get('my-post-slug'); // the whole record
```

Three behaviours to rely on:

- **Unreadable is an error, never "not published".** Only a definite "no such
  object" means unpublished. Missing credentials, a network failure, a wrong
  bucket name or a corrupt record all throw `LedgerError`, because a wrong "not
  published" answer causes a public duplicate.
- **Concurrent runs do not lose entries.** Writes are conditional on the object
  version that was read; a run that loses the race re-reads and merges.
- **An entry is never overwritten.** Recording the same post and platform twice
  throws. To redo a post on purpose, delete its entry by hand first.

To correct the ledger by hand, edit or delete the object with `gcloud storage`
(for example `gcloud storage cat gs://meatyblog-content/social-ledger/<slug>.json`).

The real-bucket test writes under a throwaway `social-ledger-test/` prefix and
deletes what it wrote. It is skipped in CI and in a plain `pnpm test`.
