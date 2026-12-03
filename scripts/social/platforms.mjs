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

export const PLATFORMS = {
  bluesky: { label: 'Bluesky', limit: 300 },
  threads: { label: 'Threads', limit: 500 },
  x: { label: 'X', limit: 280, measure: xPostLength, unit: 'X characters, with the link' },
  linkedin: { label: 'LinkedIn', limit: 3000 },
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
