# Social drafts

Tooling for sharing blog posts on social platforms (Jira project **SOCIAL**).
So far this covers the draft file and its loader (SOCIAL-9), the ledger of what
has been published (SOCIAL-10), the publish command (SOCIAL-11), the first
platform, Bluesky (SOCIAL-12), and reading credentials from Secret Manager
(SOCIAL-13). Threads, X and LinkedIn are later epics.

## The draft file

The text of every draft follows the **voice guide**, [`social/VOICE.md`](../../social/VOICE.md) (SOCIAL-33): how the posts sound, what they may claim, and each platform's shape and tags. `pnpm social:draft` (SOCIAL-35) sends it with every request, so edit it there.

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
| `platforms.threads.tag` | no | Threads only: one topic, without `#` (for example `Local LLMs`), 1–50 characters, no `.` or `&`. Threads files the post under it, which is said to raise views. Other platforms take hashtags in the text instead. |
| `platforms.<name>.not_before` | no | Post on that platform no earlier than this ISO 8601 timestamp (with time zone), instead of its usual window. See [Posting times](#posting-times). |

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

### Writing drafts with Claude

`pnpm social:draft <slug>` (SOCIAL-35) writes a post's four drafts for you:

```bash
pnpm sync:content                       # the post must be synced locally
pnpm social:draft my-new-post           # writes social/my-new-post.yaml
```

It sends the post (without code blocks, images and inline SVG) and the voice
guide to Claude Opus 5.5 and asks for one text per platform plus a Threads
`tag:`. Before writing, it checks the result as the draft check does (each
platform's limit, counted the platform's way) and that every number in a draft
appears in the post; problems go back to Claude to fix, up to three attempts.
A limit problem that survives stops the command; a number it cannot find in
the post is written as a `# CHECK:` comment at the top of the file for you to
verify. The file always has `approved: false`.

Then review as for a hand-written draft: edit the file, set `approved: true`,
and merge the pull request. The command prints each draft with its length and
what the call cost (about $0.10 for a long post).

- It refuses to replace an existing draft. `--force` replaces it;
  `--only <platform>` redraws one platform and keeps the others (the file
  then needs approving again).
- `--out <file>` writes somewhere else, for a trial run.
- If Claude declines on policy grounds, Anthropic's server-side fallback
  re-runs the request on another model in the same call.
- It needs the Anthropic key ([below](#the-anthropic-api-key-local-only)).

## Commands

```bash
pnpm social:check          # validate every draft in social/
pnpm social:check <slug>   # validate one
pnpm social:publish <slug> --dry-run   # show what would be sent; publish nothing
pnpm social:publish <slug>             # publish one post's approved draft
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

## Publishing

```bash
pnpm social:publish <slug> --dry-run
pnpm social:publish <slug>
```

For one blog post, the command publishes its draft to every platform that has an
adapter and has not had it yet, and records each one in the ledger. It is safe
to run again: a rerun only does what is still missing.

It publishes nothing at all when:

- there is no draft for the slug, or the draft is invalid;
- the draft has `approved: false`;
- the post is not live, meaning `https://meaty.blog/posts/<slug>/` does not
  answer with a plain 200 (a redirect does not count);
- the ledger cannot be read.

Per platform, it reports one of:

| Result | Meaning |
| :-- | :-- |
| published | Sent now and recorded in the ledger. |
| already published, skipped | The ledger has it; shown with its URL. |
| skipped, no adapter | The draft has text for a platform that cannot be posted to yet. Not an error. |
| FAILED | That platform failed. The others still run; run again to retry it. |
| PUBLISHED BUT NOT RECORDED | The post is up but the ledger write failed. Record it with `pnpm social:record` (below) before running again, or it will be posted twice. |

**`--dry-run`** prints the exact text and link for each platform it would
publish to, plus any extra fields the adapter would send, and publishes and
records nothing. It reads the ledger and checks the post is live, so it shows
the same picture a real run would. It still previews an unapproved or not-yet-
live draft, since that is when a preview is most useful, and says that a real
run would publish nothing.

Exit codes: `0` done or nothing left to do, `1` refused or something failed,
`2` wrong usage.

Two runs for the same post at the same moment could both publish before either
records. The ledger then refuses the second record, and the command flags it,
but the duplicate is already public. Avoid overlapping runs; the scheduled
workflow (SOCIAL-17) prevents them in CI.

### Every pending post

```bash
pnpm social:publish --pending --dry-run
pnpm social:publish --pending [--json result.json]
```

`--pending` publishes every post that is **due** (and then every due
[video](#videos)): its draft is approved, the
post is live, and at least one platform with an adapter is not in the ledger
yet. This is what the scheduled workflow runs (SOCIAL-16). Each post gets one
line:

| State | Meaning |
| :-- | :-- |
| up to date | Every platform with an adapter has it. Decided from the ledger alone, with no liveness check. |
| waiting | Not approved, not live yet, or over this run's cap. Not an error; a later run picks it up. |
| publishing / would publish | Due, so it is published as above, with the same per-platform lines. |
| INVALID DRAFT | The draft does not load. The other posts still run. |
| FAILED | Something else went wrong for this post, such as the ledger being unreadable. The others still run. |

- **Retries are automatic.** Only successes are recorded, so a platform that
  failed is tried again on the next run, and the platforms that worked are not
  posted twice.
- **At most 3 posts per run**, oldest draft first (by when its file was first
  committed). Approving a backlog makes it trickle out over a few runs instead
  of flooding every account at once. Approving a draft for an old post
  publishes it on the next run.
- **`--json <file>`** writes the run's result: per post its state, reason or
  error, and per platform its status, URL and error. It holds no post text or
  previews. The workflow's summary and alerts are built from it.

Exit codes are as above: waiting posts are not a failure, and any invalid draft
or failed post makes it `1`.

### Scheduled publishing

The **Social publish** workflow (`.github/workflows/social-publish.yml`,
SOCIAL-17) runs `--pending` on `main` every 30 minutes, at :11 and :41. Google
Cloud Scheduler starts it (see [Cloud Scheduler](#cloud-scheduler)). So:

1. **Approve** by merging the pull request that adds `social/<slug>.yaml` with
   `approved: true`. Only `main` publishes, so a draft on a branch never posts.
   Merging with `approved: false` keeps a draft for later.
2. **Deploy** the post as usual. It works with the manual Firebase deploy today
   and with CI deploy later (MEAT-37).
3. The **next run** after the post answers 200 shares it to every platform that
   has an adapter, usually within half an hour.

Each run's page shows a summary: what was published (with links), what is
waiting and why, and what failed. A failure is retried on the next run, and one
that persists opens a GitHub issue (see [Alerts](#alerts)). A failed post does
not turn the run red; a red run means the workflow itself broke, and GitHub
emails you about it. Runs never overlap, and a run is never cancelled midway,
which could leave a post published but unrecorded.

**Run it by hand** from the Actions tab, or:

```bash
gh workflow run social-publish.yml --ref main -f dry_run=true   # preview
gh workflow run social-publish.yml --ref main                   # publish now
```

### Posting times

A post does not go to every platform at once (SOCIAL-19). The first run that
finds it live records that moment in the ledger (`liveSince`), and each
platform then posts in the first run that is both past its delay and inside its
window, in US Eastern time (`America/Indiana/Indianapolis`, so daylight saving
is handled):

| Platform | Delay after live | Window (Eastern) | Why |
| :-- | :-- | :-- | :-- |
| Bluesky | none | any day, 08:00–21:00 | The hour barely matters there (a within-account study found no difference); just not overnight. |
| X | 1 hour | Tue–Thu, 09:30–11:30 | US morning overlaps European afternoon, which suits the local-LLM audience. Most reach comes in the first hour or two. |
| Threads | 1 hour | Tue–Thu, 11:00–13:00 | Weekday late morning leads every Threads study; evenings and weekends trail. |
| LinkedIn | 2 hours | Tue–Thu, 12:30–14:30 | Tech audiences engage midweek, late morning to mid-afternoon; lunchtime leaves time to answer early comments. |

So a post deployed on Wednesday at 9 AM goes to Bluesky at once, X around 10,
Threads around 11 and LinkedIn after 12:30; one deployed on Friday evening goes
to Bluesky at once and to the others on Tuesday. A missed slot waits for the
next window rather than posting at night. Until its time, a platform is reported
as **scheduled** (in the log, the run summary and `--dry-run`), which is not an
error. The rules live in `PLATFORMS` in `platforms.mjs`.

The windows come from a round of research on 2026-12-03 (Buffer, Sprout Social
and Hootsuite studies of millions of posts, 2025–2026, plus each platform's own
statements). Treat them as a starting point: the studies are aggregates of
mostly brand accounts and disagree on the exact hour, and none covers this
niche. After 10–20 posts, the blog's own engagement data (SOCIAL-8) should
replace them. Findings worth knowing beyond the hour:

- Early replies help on every platform; answering comments in the first hour
  is the strongest lever the author has.
- LinkedIn: a link in the post cuts median reach by roughly a fifth (one study
  of 1.3M posts); a substantive summary in the text matters more than timing.
- X: link posts from non-Premium accounts get little reach; X says it no
  longer penalises links, and putting the link in a reply is untested.
- Threads: one topic tag per post is said to raise views (set it with `tag:`
  in the draft); link clicks are no longer shown in Insights.
- Bluesky: links are not de-promoted; topic feeds pick posts by keyword or
  hashtag, not time (hashtags in the text become tags).

**Override one post** with `not_before:` on a platform in the draft, an ISO 8601
timestamp with its time zone (quote it). It replaces the delay and the window:

```yaml
platforms:
  linkedin:
    text: |
      …
    not_before: "2026-12-16T08:00:00-05:00"
```

### Videos

New videos (TikTok, Instagram, YouTube) go out through Buffer, from the author's
Recipe Cut app. The same `--pending` run then shares each one on the blog's own
accounts, with a link to the video. There is no pull request for a video: the
author approves its link posts in the app, which writes them to the private
content bucket. To change or stop one that has not gone out, do it in the app.

**The file**, `gs://meatyblog-content/social-videos/<id>.json`, with a picture
for link cards beside it (`<id>.jpg`):

```json
{
  "version": 1,
  "id": "video-i-built-a-shadow-box-0a1b2c3d4e5f",
  "title": "I built a shadow box",
  "videos": {
    "instagram": { "buffer": "<Buffer post ID>", "due": "2026-12-31T15:26:47.000Z" },
    "tiktok": { "buffer": "<Buffer post ID>", "due": "2027-01-03T14:35:47.000Z" }
  },
  "platforms": {
    "threads": { "text": "…", "tag": "3D Printing", "link": "instagram" },
    "x": { "text": "…", "link": "tiktok" }
  }
}
```

`platforms` takes the same fields, limits and `not_before` as a blog post's
draft, plus `link`: which of `videos` that post links to.

For each platform, `videos.mjs`:

1. waits for the platform's [window](#posting-times), counted from when the
   linked video went up instead of when a blog post went live;
2. then asks Buffer about the video. Nothing goes out until Buffer says it was
   sent and gives a link to the video itself, not to a profile. Buffer is not
   asked earlier, because its free plan allows few requests;
3. posts, and records it in the [ledger](#the-ledger) under the video's `id`, so
   it goes out once.

A video that was deleted in Buffer, or is not up yet, waits. One that the site
refused, or that has no link a day later, is a failure, with the usual
[alerts](#alerts). A post that has not gone out 14 days after its video was due
is dropped. If a blog post or another video went out on a platform in the same
run, the video waits for the next run there.

Bluesky's card uses the video's title and picture from the bucket, because
TikTok and Instagram do not reliably give theirs to a server. Threads and X build
their own.

**The Buffer key** is Secret Manager secret `social-buffer-api-key`. Recipe Cut
saves it (**Share > Buffer settings > Turn on link posts**), with its expiry and
the same CI access as `grant-ci-access.sh` gives. Buffer keys last up to a year;
the weekly [token expiry](#token-expiry) check warns 14 days ahead. The key can
also create posts, because Buffer's free plan allows one key and the app needs
that; this job only reads with it.

### Cloud Scheduler

The workflows also carry GitHub `schedule:` triggers, but GitHub's scheduler
never fired them for this repository, and even when it works it is
best-effort (late, sometimes skipped). So three **Google Cloud Scheduler** jobs
in `meatyblog` (region `us-central1`) start them instead, by asking GitHub to
run the workflow on `main`, as the "Run workflow" button does (SOCIAL-29):

| Job | Starts | When (UTC) |
| :-- | :-- | :-- |
| `social-publish` | Social publish | :11 and :41 every hour |
| `social-token-expiry` | Social token expiry | Mondays 15:07 |
| `social-token-refresh` | Social token refresh | Wednesdays 15:29 |
| `signals-collect` | Signals collect | 11:17 and 23:17 every day |

If GitHub's own schedule starts working too, a run may start twice; the
publish lock makes the second wait and then find nothing to do.

Each job authenticates to GitHub with a **fine-grained personal access token**
that can only run this repository's workflows. Create it at GitHub → Settings →
Developer settings → [Fine-grained tokens](https://github.com/settings/personal-access-tokens/new):

- **Repository access:** only `EnriqueGalindo/meaty-blog-astro`.
- **Permissions:** Repository → **Actions: Read and write**. Nothing else.
- **Expiration:** a year. The weekly [token expiry](#token-expiry) check warns
  14 days ahead.

Then set everything up (needs a current `gcloud auth application-default login`
with owner rights on `meatyblog`):

```bash
pnpm social:scheduler-setup
```

and paste the token at the hidden prompt. The command checks it with GitHub
and starts one **Social access check** run with it, which proves it can start
workflows and not only read them (a read-only Actions permission is refused
here, not at 03:00 by the scheduler). It then stores the token in Secret
Manager secret `social-github-dispatch-token` with its expiry, turns on the
Cloud Scheduler API, and creates or updates the three jobs. To renew, create a new token and run the same command;
`--use-stored` reapplies the jobs with the token already stored.

The token is also kept in each job's request headers, where only people with
access to the `meatyblog` project can see it. CI never reads it:
`grant-ci-access.sh` lets the expiry job see its expiry date, not its value.
The first three jobs are within Cloud Scheduler's free tier; the fourth costs about $0.10 a month.

**Check the jobs:** Google Cloud console → Cloud Scheduler, or
`gcloud scheduler jobs list --project meatyblog --location us-central1`. A
failed start (an expired token, say) shows there as a failed attempt, and the
missing run is visible in the Actions tab.

If credentials fail in CI, the **Social access check** workflow
([CI access](#ci-access)) shows which part is broken.

### Alerts

After each real run (not a dry run), the workflow keeps GitHub issues labelled
`social-publish` in step with what is failing (SOCIAL-18):

| Subject | Issue opened when |
| :-- | :-- |
| A post on one platform | It fails 3 runs in a row (about an hour). |
| A post on one platform, published but not recorded | At once: the next run would post it twice. |
| A post as a whole (invalid draft, unreadable ledger record) | It fails 3 runs in a row. |
| The runs themselves | 3 runs in a row end without a result, or at once if the alert counts cannot be read. |

- One failure that the next run fixes opens nothing.
- There is never more than one open issue per subject. While the failure lasts,
  the issue gets at most one update a day with the latest error.
- Once the subject succeeds (the post goes out, or is found already recorded),
  the issue is closed with a note. Fix the cause and wait, or rerun by hand.
- For a post published but not recorded, the alert step first retries the
  ledger write itself. If that fails too, the issue says to pause the publisher
  (`gh workflow disable social-publish.yml`) or record the post straight away:

  ```bash
  pnpm social:record <slug> <platform> <post-url> [post-id]
  ```

The consecutive-failure counts live next to the ledger, at
`gs://meatyblog-content/social-ledger/_alerts.json`. Deleting that file resets
them.

## Adapters

An adapter puts one post on one platform and does nothing else. Approval, the
live check and the ledger are handled once, in `publish.mjs`, for every
platform. The interface is defined in `adapters/index.mjs`:

```js
export const bluesky = {
  platform: 'bluesky',                 // its key in platforms.mjs
  async publish({ slug, text, url }) { // throw on any failure
    return { url, id };                // the platform's post url and/or id
  },
  async preview({ slug, text, url }) { // optional, for --dry-run; must not write
    return { 'card title': '...' };
  },
};
```

Where the link goes (a card, the text, a reply) is each adapter's decision. To
add a platform, write `adapters/<name>.mjs` and register it in `ADAPTERS` in
`adapters/index.mjs`. `testing.mjs` has a fake adapter and an in-memory ledger
store for tests.

## Bluesky

### Setup

1. In Bluesky, create an app password: Settings → Privacy and Security → App
   Passwords. Use an app password, never the account password; it can be
   revoked on its own.
2. Set `BLUESKY_HANDLE` in `.env` (gitignored; copy `.env.example`). The
   handle is public, so it is a plain variable; in CI it will be a repository
   variable.
3. Store the app password, either:
   - in Secret Manager as `social-bluesky-app-password` (see
     [Credentials](#credentials)), which is what CI uses; or
   - as `BLUESKY_APP_PASSWORD` in `.env`, for local use only. When set, it wins.

   `BLUESKY_SERVICE` is only needed for an account not hosted on bsky.social.
   `pnpm social:publish` loads `.env` itself.
4. Check with a dry run. It shows the account, where the app password was
   found, the text and the link card, and never logs in to Bluesky:

   ```bash
   pnpm social:publish <slug> --dry-run
   ```

### What gets posted

- The draft's `bluesky` text, as written.
- A link card for the blog post. Bluesky does not build link previews for posts
  made through its API, so the adapter reads the live page's Open Graph tags
  (`og:title`, `og:description`, `og:image`) and uploads the image itself. An
  image over Bluesky's 1,000,000-byte limit, or in an uncommon format, is
  re-encoded as JPEG to fit.
- Any URL written in the text is made clickable.
- Any `#hashtag` in the text becomes a real tag (SOCIAL-30), as the Bluesky app
  makes them, so hashtag feeds and search find the post; topic feeds pick posts
  by keyword or hashtag, not by time. Tags made only of digits are left alone.
- The post is tagged as English.

If the page has no `og:title` or `og:image`, or the image cannot be downloaded,
the adapter fails before logging in, so nothing reaches the account. Login
errors name the handle but never print the password.

## Threads

### Setup

Threads tokens come from a Meta developer app with the Threads use case.
Posting to your own account needs no app review: adding yourself as a tester is
enough. One-time setup (SOCIAL-20):

1. **Create the app** at [developers.facebook.com/apps](https://developers.facebook.com/apps):
   Create app, choose the **Access the Threads API** use case, no business
   portfolio needed.
2. **Permissions:** under the use case's Permissions and features, make sure
   `threads_basic` and `threads_content_publish` are added.
3. **Tester:** in the use case's Settings, under User Token Generator, choose
   **Add or Remove Threads Testers** and add your Threads username. Accept the
   invite in Threads: Settings > Account > Website permissions > Invites. The
   generator only works for a **public** Threads account.

### Getting a token

**From the dashboard (simplest).** Back in Settings > User Token Generator,
your account now has a button to generate a token. The token it gives is
already long-lived (60 days). Copy it, then run:

```bash
pnpm social:threads-auth --long-lived
```

and paste the token at the prompt; what you paste is hidden. The command asks
Threads about the token (`GET /debug_token`): it must be valid, carry both
permissions, and expire more than a day from now. It then checks the account
with `GET /me` and stores the token as the latest version of
`social-threads-access-token`, with its real expiry in the `expires-at`
annotation. It prints only your username and the expiry date. No app secret is
needed.

**Through the sign-in window (fallback).** If the generator is unavailable:

1. In the use case's Settings, add `https://meaty.blog/` as a Redirect Callback
   URL (it must match `THREADS_REDIRECT_URI` exactly, trailing slash included).
2. Put the Threads app ID (shown in Settings; it is public) in `.env` as
   `THREADS_APP_ID`.
3. Put the Threads app secret in Secret Manager. Paste it at the prompt, then
   press Ctrl-D twice. Only this command reads it; CI is never granted it.

   ```bash
   gcloud secrets create social-threads-app-secret \
     --project meatyblog --replication-policy automatic --data-file -
   ```

4. Run `pnpm social:threads-auth`. It prints the sign-in address; allow access,
   copy the whole `https://meaty.blog/?code=…` address you land on, and paste
   it at the hidden prompt. The code is valid for an hour and works once.

With a short-lived token from elsewhere, `pnpm social:threads-auth --token`
exchanges it instead (also needs the app secret).

A long-lived token that has expired cannot be refreshed, only replaced by
getting a new one as above. After storing a token for the first time, rerun
`scripts/social/grant-ci-access.sh` so CI and the expiry check can see it.

### What gets posted

The Threads adapter (SOCIAL-21) posts the draft's `threads` text with the blog
post as the **link attachment**. Threads builds the preview card itself from the
page's Open Graph tags, so nothing is uploaded. Two steps, as Meta documents
them: create a text container, wait until Threads reports it `FINISHED`, then
publish it. The ledger records the post's permalink and media ID.

- A draft's `tag:` is sent as the post's **topic tag** (SOCIAL-30): one per
  post, which Threads uses to show it to people following that topic.
- At most 5 links per post (Threads' limit), counting the attachment once.
  More is refused before anything is sent.
- The token goes in the `Authorization` header, never in a URL, and is never
  printed. An expired or revoked token fails at the first call (`GET /me`), so
  nothing is created; get a new one with `pnpm social:threads-auth`.
- `--dry-run` shows the account it would post as (a read-only `GET /me`), where
  the token was found, and the link. It posts nothing.

### Token refresh

The **Social token refresh** workflow (`.github/workflows/social-token-refresh.yml`)
runs every Wednesday and refreshes each token that needs it. Each platform is
handled on its own, so one failing does not stop the other.

**Threads** (SOCIAL-22). A long-lived Threads token dies 60 days after it was
issued or last refreshed, and an expired one can only be replaced. The job:

1. reads the current token and asks Threads about it (`GET /debug_token`);
2. skips if it is less than a day old (Meta refreshes only tokens at least 24
   hours old), which is not an error;
3. otherwise refreshes it (`GET /refresh_access_token`), stores the new token
   as the latest version of `social-threads-access-token`, moves its
   `expires-at` forward, and destroys versions older than the newest two (every
   version not destroyed is billed).

**X** (SOCIAL-28). The X refresh token is used only when a post goes out, and X
documents no lifetime for an unused one, so the job trades it for a new one
each week (`POST /2/oauth2/token`, not a billed request) and stores that,
keeping the newest two versions. A check-only run makes no call to X, since a
refresh replaces the token.

The publisher picks up the new versions on its next run. The refresh job
shares the publish workflow's concurrency group, so an X refresh never swaps
the token while a publish run is using it. A failed refresh opens one GitHub
issue per platform, labelled `social-token-refresh`, which says how to get a
new token (`pnpm social:threads-auth --long-lived` or `pnpm social:x-auth`);
the next good run closes it.

The job runs in the `token-refresh` environment (deployable from `main` only),
whose identity has the custom role `socialTokenRefresher` on the Threads and X
token secrets alone (read, add a version, update annotations, list and destroy
versions) and can read the X app secret. It cannot touch the Bluesky or
LinkedIn secrets or the ledger. Tokens are masked in the log and never printed.

```bash
pnpm social:token-refresh --check   # what would happen, changes nothing
pnpm social:token-refresh           # refresh now, with your own credentials
gh workflow run social-token-refresh.yml --ref main   # or in CI
```

## LinkedIn

### Setup

LinkedIn tokens come from a LinkedIn developer app with two self-serve
products. Posting to your own profile needs no review beyond accepting their
terms. One-time setup (SOCIAL-23):

1. **Create the app** at [linkedin.com/developers/apps](https://www.linkedin.com/developers/apps).
   LinkedIn asks for a **LinkedIn Page** the app belongs to, and that page's
   admin verifies the app (Settings tab). Any page you administer works; it only
   owns the app, and posts still go to your personal profile.
2. **Products:** on the Products tab, request **Share on LinkedIn**
   (`w_member_social`) and **Sign In with LinkedIn using OpenID Connect**
   (`openid`, `profile`). Both are self-serve and granted at once.
3. **Client ID:** from the Auth tab, put the Client ID in `.env` as
   `LINKEDIN_CLIENT_ID`. It is public.
4. **Client secret:** also on the Auth tab. Put it in Secret Manager; paste it
   at the prompt, then press Ctrl-D twice. Only `pnpm social:linkedin-auth`
   reads it, to ask LinkedIn about a token; CI is never granted it.

   ```bash
   gcloud secrets create social-linkedin-app-secret \
     --project meatyblog --replication-policy automatic --data-file -
   ```

### Getting a token

In the developer portal's [Token Generator](https://www.linkedin.com/developers/tools/oauth/token-generator),
pick the app, tick `openid`, `profile` and `w_member_social`, approve the
request, and copy the token. Then run:

```bash
pnpm social:linkedin-auth
```

and paste the token at the prompt; what you paste is hidden. The command asks
LinkedIn about the token (`POST /oauth/v2/introspectToken`, with the app's
client ID and secret): it must be active, carry all three scopes, and expire
more than a day from now. It then reads whose profile it is
(`GET /v2/userinfo`) and stores the token as the latest version of
`social-linkedin-access-token`, with its real expiry in the `expires-at`
annotation, keeping only the two newest versions. It prints only your name and
the expiry date.

After storing a token for the first time, rerun
`scripts/social/grant-ci-access.sh` so CI and the expiry check can see it.

### Renewing it

LinkedIn tokens last **60 days** and cannot be refreshed: LinkedIn offers
refresh tokens to approved partners only. So about every two months the weekly
[token expiry](#token-expiry) check opens an issue 14 days ahead, and renewing
is the same two steps: generate a new token in the Token Generator, then run
`pnpm social:linkedin-auth` again. Nothing else changes.

Asking for a different set of scopes than before invalidates every earlier
token, so always tick the same three.

### What gets posted

The LinkedIn adapter (SOCIAL-25) posts the draft's `linkedin` text to your
personal profile as an **article post**: the text, then a card for the blog
post. LinkedIn builds no link preview for posts made through its API, so, as for
Bluesky, the card's title, description and image come from the live page's Open
Graph tags and the image is uploaded first. Four calls, as Microsoft Learn
documents them: `GET /v2/userinfo` (whose profile), `POST /rest/images`
(reserve an upload), a `PUT` of the image, and `POST /rest/posts`. The ledger
records the post's URN and its `https://www.linkedin.com/feed/update/<urn>/`
address.

- LinkedIn treats `\ | { } @ [ ] ( ) < > # * _ ~` as markup in post text, so
  each is escaped and shows exactly as written. Hashtags and mentions are
  therefore plain text, not links.
- The Images API takes JPG, GIF and PNG only, so the site's WebP images are
  converted to JPEG before upload.
- The REST calls send `Linkedin-Version` (`LINKEDIN_VERSION` in
  `adapters/linkedin.mjs`, now `202611`). LinkedIn supports each version for a
  year and then refuses it, so move it forward at least yearly.
- The token goes in the `Authorization` header, never in a URL, and is never
  printed. An expired or revoked token fails at the first call, before anything
  is uploaded or posted; replace it with `pnpm social:linkedin-auth`.
- `--dry-run` reads the page, converts the image, and shows the profile name
  (a read-only `GET /v2/userinfo`), the card and how many characters it would
  escape. It uploads and posts nothing.

## X

### Setup

X's API is pay-per-use: you buy credits and each request is billed, with no
subscription. X's old OAuth 1.0a keys are disabled for new apps and retire on
2027-01-31, so the pipeline signs in with OAuth 2.0 (SOCIAL-26). One-time
setup, in the [X Developer Console](https://console.x.com):

1. **Developer account and billing:** sign up with the X account that will
   post, buy a small amount of credit, and **set a spend cap** (Billing). Once
   the cap is reached, X blocks requests until the next billing cycle, so a
   runaway job cannot cost more than the cap.
2. **App:** create an app and, under its user authentication settings, turn on
   **OAuth 2.0** with:
   - **Type of App: Native App.** That makes it a *public client*: refreshing
     the token needs only the client ID, so CI never needs a client secret.
     (A Web App works too, but its client secret must then go in
     `social-x-app-secret`, and posting from CI would need it.)
   - **App permissions: Read and write.**
   - **Callback URI:** `http://127.0.0.1:8765/callback`. **Website URL:**
     `https://meaty.blog/`.
3. **Client ID:** copy the OAuth 2.0 Client ID (not the API key) into `.env`
   as `X_CLIENT_ID`. It is public.

### Getting a token

```bash
pnpm social:x-auth
```

The command opens X's sign-in page (it prints the address too). Allow access,
and X sends the browser back to `http://127.0.0.1:8765/callback`, where the
command is listening: X's code is valid for only 30 seconds, so it is caught
there rather than pasted. The command then trades it for tokens and checks
that X granted `tweet.read`, `tweet.write`, `users.read` and `offline.access`.
It reads your username (`GET /2/users/me`, a billed read, once), stores the
**refresh token** as the latest version of `social-x-refresh-token`, keeping
the two newest, and prints only the username.

Access tokens last two hours, so the adapter trades the refresh token for a
fresh one each time it posts, storing the new refresh token X returns. X
documents no fixed lifetime for a refresh token. If it is ever refused, sign
in again with the same command. Revoking the app at
[x.com/settings/connected_apps](https://x.com/settings/connected_apps)
invalidates it at once.

After storing a token for the first time, rerun
`scripts/social/grant-ci-access.sh` so CI can read it.

### Cost

From X's [pricing page](https://docs.x.com/x-api/getting-started/pricing),
read on 2026-12-02: a post costs **$0.015**, or **$0.200 if it contains a
link**. Every blog post's X post carries its link, so each costs $0.20: a few
dollars a year at the blog's pace. Reading your username at sign-in is a small
billed read; refreshing a token is not listed as billed. Prices can change;
check the page and the Console's usage view now and then.

### What gets posted

The X adapter (SOCIAL-27) posts the draft's `x` text, a blank line, then the
blog post's link. X builds the link card itself from the page's
`twitter:card` and Open Graph tags, so nothing is uploaded. The ledger records
the post's ID and `https://x.com/i/status/<id>`.

- **Length:** X counts most Latin text as 1 per character, wider characters
  and emoji as 2, and every link as 23. The draft check (`pnpm social:check`)
  counts an X draft that way *with the link the adapter adds*, so a draft's own
  text has 255 left; an over-long draft fails there, before any paid call.
- **Token:** each post trades the stored refresh token for a two-hour access
  token. X replaces the refresh token as it does so, and the new one is stored
  in `social-x-refresh-token` *before* posting; a run that cannot store it posts
  nothing. CI on `main` may therefore add versions to that one secret, and, as
  the app is a confidential client, read `social-x-app-secret` (see
  [CI access](#ci-access)). Two runs must not refresh at once: CI runs never
  overlap, but avoid publishing to X locally while a scheduled run is going.
- **Cost:** $0.20 per post (it has a link). `--dry-run` calls X not at all:
  refreshing would replace the stored token, and reads are billed. It shows the
  X length and the cost.
- `X_CLIENT_ID` comes from `.env` locally and from a **repository variable**
  in CI (`gh variable set X_CLIENT_ID --body <client id>`).

## Signals panel

A private page, for Enrique only, that will show experiment ideas,
conversations worth joining and analytics (SOCIAL-36). It runs on Cloud Run
behind Identity-Aware Proxy and is documented in [`panel/README.md`](../../panel/README.md);
deploy it with `pnpm panel:deploy`.

### Collecting signals from open sources

The **Signals collect** workflow (SOCIAL-38) runs twice a day, at 11:17 and
23:17 UTC, and gathers new items from the sources listed in
[`signals/sources.yaml`](../../signals/sources.yaml), which you can edit:

| Source | What | Cost and terms |
| :-- | :-- | :-- |
| Hacker News | Stories whose title or link matches a query, with at least `min_points` | Free (Algolia's public API) |
| Hugging Face | Daily papers mentioning a keyword; the trending models | Free public API |
| arXiv | Newest papers per query | Free; the collector waits 3 seconds between queries, as arXiv asks |
| GitHub | New releases of the listed repositories | Free; uses the workflow's token for a higher rate limit |
| Blogs | Entries of the listed RSS/Atom feeds | Free |

Reddit is not collected: it refuses requests without a registered API app,
which would be its own setup.

Items are stored unranked in `gs://meatyblog-content/signals/`: one file per
day (`items/YYYY-MM-DD.json`) and an index of what was already seen
(`seen.json`), so a link is kept once even if two sources carry it. Each item
has its source, title, link, date and a short excerpt. Day files older than 30
days are deleted. A source that fails is reported in the run and skipped.
Ranking (SOCIAL-40) decides what the panel shows.

```bash
pnpm signals:collect --dry-run   # collect and count; store nothing
gh workflow run signals-collect.yml --ref main
```

### Collecting conversations

The same run also gathers **conversations on the platforms you post to**
(SOCIAL-39), the panel's reply opportunities. They are marked
`type: "conversation"`; replies and mentions of you are marked `own` and come
first. Nothing is ever posted, liked or replied to.

| Platform | What | Cost |
| :-- | :-- | :-- |
| Bluesky | Replies, mentions and quotes of you (notifications, with the app password); recent posts matching the `conversations.keywords` | Free |
| Threads | Replies on your own posts from the last two weeks | Free |
| X | Your mentions ($0.001 each, an "owned read"), and one search combining the keywords ($0.005 per post returned) | Capped by `x.max_reads_per_day` (40: at most $0.20 a day) |

Threads keyword search and mentions are left out: without Meta's App Review
they only cover your own posts and other testers of the app. X reads leave
out authors' usernames on purpose, since X bills each user object at $0.010;
the posts link to `x.com/i/status/<id>`. The day's X reads are counted in
`signals/x-usage.json`, and your X user id is looked up once and kept in
`signals/x-user.json`. Collecting X refreshes the X token, so the workflow
shares Social publish's lock and never refreshes at the same time.
`--dry-run` leaves X out.

### Ranking signals

Right after collecting, the same workflow scores the new items with Claude
(SOCIAL-40). Each gets a **score** (0–100), a **kind** (`experiment`: could
spark an experiment or a post of your own, including an article you could
answer with a post; `reply`: a post or mention on X, Threads or Bluesky where
you could add something; or `neither`) and a one-line **reason**, judged against the
"Who is talking" section of the voice guide, so editing that section changes
what counts as relevant. Scores are written into the day files; the panel will
show the best ones (SOCIAL-41).

- **Reply means a conversation on your platforms** (SOCIAL-43): only items
  the conversation collectors (SOCIAL-39) mark as `type: "conversation"` from
  X, Threads or Bluesky can be replies. The prompt says so, and the ranker
  turns any other "reply" into `experiment`.
- Items are scored once, in batches of 40, by Claude Opus 5.5 at low effort,
  with structured output. A first run scored 54 items for about **$0.09**, so
  at two runs a day expect a few dollars a month.
- Each run stops at a **$0.50 cap** (`RUN_CAP` in `scripts/signals/rank.mjs`);
  what it did not reach, or what failed, stays unscored and the next run picks
  it up. Scores are saved after every batch.
- CI uses its own key, `SIGNALS_ANTHROPIC_API_KEY` from Secret Manager secret
  `social-anthropic-signals-key`, which runs on `main` may read; the drafting
  key stays local. Give the signals key its own monthly spend limit in the
  Anthropic Console. Locally, ranking falls back to the drafting key.

```bash
pnpm signals:rank --dry-run   # score and print the top items; write nothing (calls Claude)
```

## Credentials

Platform credentials are looked up by `credentials.mjs` in this order:

1. **The environment:** a local `.env` (loaded by `pnpm social:publish`) or the
   shell. Checked first, so local use needs no Secret Manager access.
2. **Google Secret Manager:** project `meatyblog`, the latest version of the
   secret named below, read keylessly through Application Default Credentials,
   the same way the content sync reads the bucket. This is how CI gets them.

| Environment variable | Secret Manager secret |
| :-- | :-- |
| `BLUESKY_APP_PASSWORD` | `social-bluesky-app-password` |
| `THREADS_ACCESS_TOKEN` | `social-threads-access-token` (stored by `pnpm social:threads-auth`, see [Threads](#threads)) |
| `LINKEDIN_ACCESS_TOKEN` | `social-linkedin-access-token` (stored by `pnpm social:linkedin-auth`, see [LinkedIn](#linkedin)) |
| `X_REFRESH_TOKEN` | `social-x-refresh-token` (stored by `pnpm social:x-auth`, see [X](#x)) |
| `BUFFER_API_KEY` | `social-buffer-api-key` (saved by the Recipe Cut app, see [Videos](#videos)) |

Every secret is named `social-<platform>-<what>`, so access can be granted per
secret and they stand apart from the project's other secrets. A secret ending in
`-app-secret` (a platform app's own secret, such as `social-threads-app-secret`)
is for local setup commands only: `grant-ci-access.sh` never grants it to CI. Values are never
printed: errors name the variable and the secret, and `--dry-run` says only
where each value was found.

**Add a secret** (needs a current `gcloud auth login` with access to
`meatyblog`). Paste the value at the prompt and press Ctrl-D, so it never
lands in your shell history:

```bash
gcloud secrets create social-bluesky-app-password \
  --project meatyblog --replication-policy automatic --data-file -
```

**Rotate it** by adding a new version, which becomes `latest` at once, then
revoke the old token on the platform:

```bash
gcloud secrets versions add social-bluesky-app-password --project meatyblog --data-file -
```

A trailing newline (from `echo`) is ignored. To add a credential for a new
platform, add its line to `CREDENTIALS` in `credentials.mjs` and to the table
above, then rerun `grant-ci-access.sh` so CI can read it.

### The Anthropic API key (local only)

`pnpm social:draft` (SOCIAL-35) writes drafts with the Claude API, which needs
an Anthropic API key (SOCIAL-34). Only local commands use it, so it is looked
up like the credentials above (`ANTHROPIC_API_KEY` in the environment or
`.env`, then Secret Manager secret `social-anthropic-api-key`) but is not in
`CREDENTIALS`: CI never reads it, and `grant-ci-access.sh` never grants it.

1. In the [Anthropic Console](https://console.anthropic.com), create an API key
   and set a **monthly spend limit** (Settings → Limits). Drafting a post costs
   a few cents.
2. Store it in Secret Manager. Paste it at the prompt, then press Ctrl-D twice:

   ```bash
   gcloud secrets create social-anthropic-api-key \
     --project meatyblog --replication-policy automatic --data-file -
   ```

3. Check it, which retrieves the drafting model's details and bills nothing:

   ```bash
   pnpm social:check-anthropic
   ```

**Rotate it** by creating a new key in the Console, adding it as a new version
(`gcloud secrets versions add social-anthropic-api-key --project meatyblog --data-file -`),
then deleting the old key in the Console. Anthropic keys do not expire.

## CI access

GitHub Actions reaches Google Cloud keylessly, through the Workload Identity
Federation provider the build already uses. Posting needs more than the build,
so it gets its own, narrower grant (SOCIAL-14):

| Who | Can |
| :-- | :-- |
| Any run of this repository (branches, pull requests, main) | Read objects in `meatyblog-content` (the build's content) |
| Runs on `main` only | Read each `social-*` secret except app secrets and the scheduler's GitHub token; create, update and delete objects under `social-ledger/` and `signals/` |
| Jobs in the `token-expiry` environment (deploys from `main` only) | Read each `social-*` secret's metadata, never its value (see [Token expiry](#token-expiry)) |
| Runs on `main` only, for X (SOCIAL-27) | Also add versions to `social-x-refresh-token` (X replaces it on every use) and read `social-x-app-secret` |
| Jobs in the `token-refresh` environment (deploys from `main` only) | Read, add versions to, update and prune `social-threads-access-token` and `social-x-refresh-token` only, and read `social-x-app-secret` (see [Token refresh](#token-refresh)) |

"Runs on `main`" is the federation subject
`repo:EnriqueGalindo/meaty-blog-astro:ref:refs/heads/main`. Pull requests and
other branches carry a different subject, so they are refused. A job that sets
`environment:` gets a different subject too, so posting jobs must not set one.
CI cannot read the project's other secrets (the Contentful ones) or write
anywhere else in the bucket.

`BLUESKY_HANDLE` is public, so CI takes it from a **repository variable** (not
a secret): Settings → Secrets and variables → Actions → Variables, or
`gh variable set BLUESKY_HANDLE --body <handle>`.

**Make or rebuild the grants** (needs a current `gcloud auth login` with owner
rights on `meatyblog`; safe to rerun, and rerun it after adding a secret):

```bash
scripts/social/grant-ci-access.sh
```

**Check them.** The **Social access check** workflow (Actions tab, or
`gh workflow run social-access-check.yml --ref main`) reads every social secret
without printing it, writes, reads back and deletes a test ledger object, and
confirms the Contentful secret and the rest of the bucket are refused. On `main`
it passes; run from any other branch it fails at the first secret read, as it
should. `pnpm social:check-access` runs the first two checks locally with your
own credentials.

## Token expiry

Some platform tokens expire (LinkedIn's about every 60 days; Threads' unless
refreshed). Bluesky app passwords do not. An expired token fails quietly from a
reader's point of view (posts just stop appearing), so a weekly check warns
ahead of time (SOCIAL-15).

**Record when a token expires** as an `expires-at` annotation on its secret,
an ISO 8601 date (`2027-02-01`, meaning the start of that day, UTC) or a
timestamp with a zone. Do it when you add the secret and again each time you
renew it:

```bash
gcloud secrets update social-<platform>-<what> --project meatyblog \
  --update-annotations expires-at=2027-02-01
```

An annotation is metadata, separate from the value. Do not use Secret
Manager's own expiration setting: it deletes the secret when the time comes.
To stop tracking a token, remove its annotation:
`gcloud secrets update <secret> --project meatyblog --remove-annotations expires-at`.

**What the check does.** The **Social token expiry** workflow runs on Mondays
at 15:07 UTC (and by hand: Actions tab, or
`gh workflow run social-token-expiry.yml --ref main`). For each secret in
`CREDENTIALS` with an `expires-at`:

- expiring within 14 days: it opens an issue labelled `token-expiry` that
  names the platform, the date and how to renew (the platform's own command
  for Threads and LinkedIn, otherwise the `gcloud` steps below);
- expired: the issue says so (an open warning is retitled, with a comment);
- renewed to a later date, or the annotation removed: it closes the issue
  with a note.

There is never more than one open issue per secret. Secrets without
`expires-at` are ignored. The job runs in the `token-expiry` environment,
whose identity can read secret metadata but not values. A malformed date or
unreadable metadata fails the run, so GitHub emails you about it.
`pnpm social:check-expiry` prints the same report locally without touching
issues.

**Renew a token:**

For Threads and LinkedIn, use their own command, which also records the
expiry: [Threads](#getting-a-token), [LinkedIn](#renewing-it). For any other
token:

1. Get a new token from the platform.
2. Store it as a new version. Paste it at the prompt, then press Ctrl-D:

   ```bash
   gcloud secrets versions add social-<platform>-<what> --project meatyblog --data-file -
   ```

3. Record the new `expires-at`, as above. The next weekly run closes the issue.
