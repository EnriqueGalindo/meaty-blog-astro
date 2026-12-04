// The private signals panel (SOCIAL-36), served by Cloud Run behind
// Identity-Aware Proxy. IAP lets in only the accounts granted access; this
// server also checks IAP's signed header on every request and that the email
// is the one allowed (PANEL_ALLOWED_EMAIL), so a misconfigured IAP still shows
// nothing.
//
//   GET  /         the ranked lists (SOCIAL-41)
//   POST /action   dismiss, save or unsave one item; plain HTML forms, no
//                  JavaScript. Only accepted from the panel's own pages
//                  (Origin / Sec-Fetch-Site), so another site cannot submit
//                  them with Enrique's sign-in.
import { createServer } from 'node:http';
import { iapKeys, verifyIapJwt } from './iap.mjs';
import { gcs, metadataToken } from './gcs.mjs';
import { applyAction, loadPanel, WINDOW_DAYS } from './signals.mjs';

const { PORT = '8080', PANEL_AUDIENCE, PANEL_ALLOWED_EMAIL, PANEL_BUCKET = 'meatyblog-content' } = process.env;
const keyFor = iapKeys();

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const safeUrl = (u) => (/^https?:\/\//i.test(String(u)) ? u : '#');
const when = (iso) => (iso ? new Date(iso).toISOString().slice(0, 10) : '');

function card(item, { actions }) {
  const meta = [item.source, when(item.published || item.collectedAt), item.meta?.points !== undefined ? `${item.meta.points} points` : '', item.own ? 'on your post' : '']
    .filter(Boolean)
    .join(' · ');
  const buttons = actions
    .map(([action, label]) => `<form method="post" action="/action"><input type="hidden" name="id" value="${esc(item.id)}"><input type="hidden" name="action" value="${action}"><button>${label}</button></form>`)
    .join('');
  const discussion = item.meta?.discussion && item.meta.discussion !== item.url ? ` · <a href="${esc(safeUrl(item.meta.discussion))}" rel="noreferrer" target="_blank">discussion</a>` : '';
  return `<li>
<div class="score">${esc(item.score ?? '')}</div>
<div class="body">
<a class="title" href="${esc(safeUrl(item.url))}" rel="noreferrer" target="_blank">${esc(item.title)}</a>
<div class="meta">${esc(meta)}${discussion}</div>
${item.reason ? `<div class="reason">${esc(item.reason)}</div>` : ''}
<div class="actions">${buttons}</div>
</div>
</li>`;
}

function list(title, items, empty, actions) {
  return `<section><h2>${title} <span class="n">${items.length}</span></h2>${
    items.length ? `<ul>${items.map((i) => card(i, { actions })).join('')}</ul>` : `<p class="empty">${empty}</p>`
  }</section>`;
}

export function page({ email, data, error }) {
  const body = error
    ? `<section><p class="empty">Could not load signals: ${esc(error)}</p></section>`
    : [
        list('Reply opportunities', data.replies, 'Nothing to reply to. Conversations will appear here once SOCIAL-39 collects them.', [['save', 'Save'], ['dismiss', 'Dismiss']]),
        list('Experiment ideas', data.ideas, `Nothing scored 50 or more in the last ${WINDOW_DAYS} days.`, [['save', 'Save'], ['dismiss', 'Dismiss']]),
        list('Saved ideas', data.saved.map((s) => ({ ...s.item, savedAt: s.savedAt })), 'Nothing saved yet.', [['unsave', 'Remove']]),
        '<section><h2>Analytics</h2><p class="empty">Each post\'s numbers will appear here (SOCIAL-42).</p></section>',
      ].join('\n');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>meaty.blog panel</title>
<style>
  body { font: 16px/1.45 system-ui, -apple-system, sans-serif; margin: 0; padding: 1.25rem; max-width: 46rem; color: #222; background: #faf9f7; }
  h1 { font-size: 1.25rem; margin: 0 0 .25rem; }
  .who { color: #666; font-size: .85rem; margin-bottom: 1.5rem; }
  section { background: #fff; border: 1px solid #e6e1d8; border-radius: 10px; padding: .9rem 1.1rem; margin-bottom: 1rem; }
  h2 { font-size: 1rem; margin: 0 0 .5rem; } .n { color: #999; font-weight: normal; }
  ul { list-style: none; margin: 0; padding: 0; }
  li { display: flex; gap: .75rem; padding: .7rem 0; border-top: 1px solid #f0ece5; } li:first-child { border-top: 0; }
  .score { flex: 0 0 2.2rem; font-weight: 600; color: #7a4a1e; text-align: right; }
  .body { flex: 1; min-width: 0; }
  .title { color: #1a1a1a; font-weight: 600; text-decoration: none; overflow-wrap: anywhere; } .title:hover { text-decoration: underline; }
  .meta { color: #888; font-size: .8rem; } .meta a { color: #888; }
  .reason { color: #444; font-size: .9rem; margin-top: .2rem; }
  .actions { display: flex; gap: .4rem; margin-top: .35rem; } form { margin: 0; }
  button { font: inherit; font-size: .8rem; padding: .15rem .6rem; border: 1px solid #d8d2c7; background: #fbfaf8; border-radius: 6px; cursor: pointer; }
  .empty { color: #777; margin: 0; }
</style>
</head>
<body>
<h1>meaty.blog panel</h1>
<div class="who">Signed in as ${esc(email)}</div>
${body}
</body>
</html>`;
}

/** Same-origin check for actions: another site cannot post these forms. */
export function sameOrigin(req) {
  const site = req.headers['sec-fetch-site'];
  if (site && site !== 'same-origin') return false;
  const origin = req.headers.origin;
  const host = req.headers['x-forwarded-host'] ?? req.headers.host;
  return Boolean(origin && host && new URL(origin).host === host);
}

async function formBody(req) {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 2000) break;
  }
  return Object.fromEntries(new URLSearchParams(raw));
}

const defaultStore = () => gcs({ bucket: PANEL_BUCKET, token: metadataToken() });

/** Handle one request: verify IAP, check the account, then serve or act. */
export async function handle(
  req,
  {
    audience = PANEL_AUDIENCE,
    allowed = PANEL_ALLOWED_EMAIL,
    verifyToken = (t) => verifyIapJwt(t, { audience, keyFor }),
    store = defaultStore(),
    readBody = formBody,
    now = () => new Date(),
  } = {}
) {
  if (!audience || !allowed) return { status: 500, body: 'Panel is not configured (PANEL_AUDIENCE, PANEL_ALLOWED_EMAIL).' };
  let who;
  try {
    who = await verifyToken(req.headers['x-goog-iap-jwt-assertion']);
  } catch {
    return { status: 401, body: 'Not signed in.' };
  }
  if (who.email.toLowerCase() !== allowed.toLowerCase()) return { status: 403, body: 'Not allowed.' };

  const path = req.url.split('?')[0];
  if (req.method === 'GET' && path === '/') {
    try {
      const data = await loadPanel({ store, now: now() });
      return { status: 200, body: page({ email: who.email, data }), type: 'text/html; charset=utf-8' };
    } catch (e) {
      return { status: 200, body: page({ email: who.email, error: e.message }), type: 'text/html; charset=utf-8' };
    }
  }
  if (req.method === 'POST' && path === '/action') {
    if (!sameOrigin(req)) return { status: 403, body: 'Actions only from the panel itself.' };
    const { id, action } = await readBody(req);
    try {
      await applyAction({ store, id, action, now: now() });
    } catch (e) {
      return { status: 400, body: `Could not ${action ?? 'do that'}: ${e.message}` };
    }
    return { status: 303, body: '', headers: { location: '/' } };
  }
  return { status: 404, body: 'Not found.' };
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const store = defaultStore();
  createServer(async (req, res) => {
    const { status, body, type = 'text/plain; charset=utf-8', headers = {} } = await handle(req, { store });
    res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', 'x-robots-tag': 'noindex', 'x-frame-options': 'DENY', ...headers });
    res.end(body);
  }).listen(Number(PORT), () => console.log(`panel listening on ${PORT}`));
}
