// Platforms a social draft can target, and the text limit for each (SOCIAL-9).
//
// One table, shared by the draft validator and (later) the platform adapters,
// so a limit is never written down twice.
//
// Limits are counted in graphemes — what a reader sees as one character — so an
// emoji or an accented letter counts once. X is the exception: it weighs some
// characters double and counts every URL as 23, and the adapter appends the
// post's link, so X drafts are measured with x-text.mjs (SOCIAL-27).
import { xPostLength } from './x-text.mjs';

// `when` says when each platform posts after the blog post goes live
// (SOCIAL-19, applied by schedule.mjs): wait `afterMinutes`, then post in the
// first run inside the window, `days` (1 = Monday) and local `hours` in
// SCHEDULE_TZ (US Eastern). A draft's `not_before:` overrides it. Windows come
// from published studies of when posts get engagement (Buffer, Sprout Social,
// Hootsuite, 2025–2026), summarised in scripts/social/README.md, "Posting
// times". They are a starting point for the blog's own data (SOCIAL-8).
const MIDWEEK = [2, 3, 4]; // Tue, Wed, Thu: every study's best days for tech audiences
export const PLATFORMS = {
  // The hour barely matters on Bluesky; post promptly, just not overnight.
  bluesky: { label: 'Bluesky', limit: 300, when: { afterMinutes: 0, hours: ['08:00', '21:00'] } },
  // Late morning midweek; after X, so the two do not land at once.
  threads: { label: 'Threads', limit: 500, when: { afterMinutes: 60, days: MIDWEEK, hours: ['11:00', '13:00'] } },
  // US morning overlapping European afternoon, for the local-LLM crowd.
  x: { label: 'X', limit: 280, measure: xPostLength, unit: 'X characters, with the link', when: { afterMinutes: 60, days: MIDWEEK, hours: ['09:30', '11:30'] } },
  // Midday midweek, when the author can answer early comments over lunch.
  linkedin: { label: 'LinkedIn', limit: 3000, when: { afterMinutes: 120, days: MIDWEEK, hours: ['12:30', '14:30'] } },
};

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/** Number of user-perceived characters in `text`. */
export function countGraphemes(text) {
  let n = 0;
  for (const _ of segmenter.segment(text)) n += 1;
  return n;
}

/** A draft text's length as its platform counts it, against PLATFORMS[name].limit. */
export function measureText(name, text) {
  const measure = PLATFORMS[name]?.measure;
  return measure ? measure(text) : countGraphemes(text);
}
