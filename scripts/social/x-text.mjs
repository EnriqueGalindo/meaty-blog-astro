// How X counts a post's length (SOCIAL-27), after the twitter-text rules X
// documents ("Counting characters"): the limit is 280 weighted characters;
// most Latin text, punctuation and common symbols weigh 1, other characters
// (CJK, most emoji, …) weigh 2, and every URL counts as 23 whatever its length,
// because X shortens it to a t.co link.
//
// The X adapter appends the blog post's link after a blank line, so a draft's
// X text has 280 - 25 left for itself.

export const X_LIMIT = 280;
export const X_URL_LENGTH = 23;
const URL_IN_TEXT = /https?:\/\/[^\s<>"'`]+[^\s<>"'`.,;:!?)\]}]/g;
// Code point ranges that weigh 1 (twitter-text v3 config); the rest weigh 2.
const LIGHT = [
  [0, 4351],
  [8192, 8205],
  [8208, 8223],
  [8242, 8247],
];
const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const EMOJI = /\p{Extended_Pictographic}/u;

function weigh(text) {
  let n = 0;
  for (const { segment } of segmenter.segment(text.normalize('NFC'))) {
    if (EMOJI.test(segment)) {
      n += 2; // an emoji, even a joined sequence, counts once as 2
      continue;
    }
    for (const ch of segment) {
      const cp = ch.codePointAt(0);
      n += LIGHT.some(([lo, hi]) => cp >= lo && cp <= hi) ? 1 : 2;
    }
  }
  return n;
}

/** X's weighted length of `text`, with each URL in it counted as 23. */
export function xWeightedLength(text) {
  let n = 0;
  let last = 0;
  for (const m of text.matchAll(URL_IN_TEXT)) {
    n += weigh(text.slice(last, m.index)) + X_URL_LENGTH;
    last = m.index + m[0].length;
  }
  return n + weigh(text.slice(last));
}

/** The post the adapter sends: the draft text, a blank line, the link. */
export function xPostText(text, url) {
  return `${text.trimEnd()}\n\n${url}`;
}

/** X's length of the post the adapter would send for this draft text. */
export function xPostLength(text) {
  return xWeightedLength(xPostText(text, 'https://x.invalid/'));
}
