// Platforms a social draft can target, and the text limit for each (SOCIAL-9).
//
// One table, shared by the draft validator and (later) the platform adapters,
// so a limit is never written down twice.
//
// Limits are counted in graphemes — what a reader sees as one character — so an
// emoji or an accented letter counts once. X actually weights some characters
// (every URL counts as 23, some scripts count double); that refinement belongs
// to the X adapter card, not here.
export const PLATFORMS = {
  bluesky: { label: 'Bluesky', limit: 300 },
  threads: { label: 'Threads', limit: 500 },
  x: { label: 'X', limit: 280 },
  linkedin: { label: 'LinkedIn', limit: 3000 },
};

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/** Number of user-perceived characters in `text`. */
export function countGraphemes(text) {
  let n = 0;
  for (const _ of segmenter.segment(text)) n += 1;
  return n;
}
