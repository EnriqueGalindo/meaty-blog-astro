// Platform adapters (SOCIAL-11): the one interface every platform implements,
// and the registry the publish command reads.
//
// An adapter knows how to put one post on one platform and nothing else. It does
// not read drafts, check approval, check the post is live, or touch the ledger —
// scripts/social/publish.mjs does all of that the same way for every platform.
//
// To add a platform: write scripts/social/adapters/<name>.mjs exporting an
// adapter, and register it below under its key from ../platforms.mjs.

/**
 * What an adapter is given: the blog post's slug, the approved text for this
 * platform (already validated against the platform's limit), and the post's
 * public URL. Where the link goes — a card, the text, a reply — is the
 * adapter's decision.
 *
 * `tag`: the draft's topic tag, for platforms that take one (Threads, SOCIAL-30).
 * `card`: what a link card should show, for a link whose page cannot supply it
 * (a video, ../videos.mjs). Adapters that build no card ignore it.
 *
 * @typedef {{ title: string, description: string, image: () => Promise<{ bytes: Buffer, type: string }> }} GivenCard
 * @typedef {{ slug: string, text: string, url: string, tag?: string, card?: GivenCard }} SocialPost
 */

/**
 * @typedef {object} Adapter
 * @property {string} platform
 *   Its key in PLATFORMS.
 * @property {(post: SocialPost) => Promise<{ url?: string, id?: string }>} publish
 *   Publish the post. Resolve with the platform's post `url`, its `id`, or both
 *   (at least one — it is what the ledger records). Throw on any failure; never
 *   resolve unless the post is really up.
 * @property {(post: SocialPost) => Promise<Record<string, string>>} [preview]
 *   Optional, for `--dry-run`: extra fields this adapter would send besides the
 *   text (for example a link card's title and image), as label → value. May
 *   read; must not write anything to the platform.
 */

import { createBlueskyAdapter } from './bluesky.mjs';
import { createLinkedInAdapter } from './linkedin.mjs';
import { createThreadsAdapter } from './threads.mjs';
import { createXAdapter } from './x.mjs';

/** @type {Record<string, Adapter>} Platform key → adapter. */
export const ADAPTERS = {
  bluesky: createBlueskyAdapter(),
  threads: createThreadsAdapter(),
  linkedin: createLinkedInAdapter(),
  x: createXAdapter(),
};
