// Shorten text collected from other sites.
export const EXCERPT = 300;

/** One line of at most `n` characters. Never cuts an emoji in half: the API rejects a request with half of one in it. */
export const clip = (s, n = EXCERPT) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1).replace(/[\uD800-\uDBFF]$/, '').trimEnd()}…` : t;
};
