// The private signals panel (SOCIAL-36), served by Cloud Run behind
// Identity-Aware Proxy. IAP lets in only the accounts granted access; this
// server also checks IAP's signed header on every request and that the email
// is the one allowed (PANEL_ALLOWED_EMAIL), so a misconfigured IAP still shows
// nothing. For now the page is empty (SOCIAL-37); later cards fill it.
import { createServer } from 'node:http';
import { iapKeys, verifyIapJwt } from './iap.mjs';

const { PORT = '8080', PANEL_AUDIENCE, PANEL_ALLOWED_EMAIL } = process.env;
const keyFor = iapKeys();

const escape = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

export function page({ email }) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>meaty.blog panel</title>
<style>
  body { font: 16px/1.5 system-ui, -apple-system, sans-serif; margin: 0; padding: 1.5rem; max-width: 46rem; color: #222; background: #faf9f7; }
  h1 { font-size: 1.25rem; margin: 0 0 .25rem; }
  .who { color: #666; font-size: .9rem; margin-bottom: 2rem; }
  section { background: #fff; border: 1px solid #e6e1d8; border-radius: 10px; padding: 1rem 1.25rem; margin-bottom: 1rem; }
  h2 { font-size: 1rem; margin: 0 0 .5rem; }
  p { margin: 0; color: #555; }
</style>
</head>
<body>
<h1>meaty.blog panel</h1>
<div class="who">Signed in as ${escape(email)}</div>
<section><h2>Reply opportunities</h2><p>Nothing yet. Conversations worth joining will appear here (SOCIAL-39, SOCIAL-41).</p></section>
<section><h2>Experiment ideas</h2><p>Nothing yet. Signals from the sources you follow will appear here (SOCIAL-38, SOCIAL-41).</p></section>
<section><h2>Analytics</h2><p>Nothing yet. Each post's numbers will appear here (SOCIAL-42).</p></section>
</body>
</html>`;
}

/** Handle one request: verify IAP, check the account, serve the page. */
export async function handle(req, { audience = PANEL_AUDIENCE, allowed = PANEL_ALLOWED_EMAIL, verifyToken = (t) => verifyIapJwt(t, { audience, keyFor }) } = {}) {
  if (!audience || !allowed) return { status: 500, body: 'Panel is not configured (PANEL_AUDIENCE, PANEL_ALLOWED_EMAIL).' };
  let who;
  try {
    who = await verifyToken(req.headers['x-goog-iap-jwt-assertion']);
  } catch {
    return { status: 401, body: 'Not signed in.' };
  }
  if (who.email.toLowerCase() !== allowed.toLowerCase()) return { status: 403, body: 'Not allowed.' };
  if (req.method !== 'GET' || (req.url !== '/' && !req.url.startsWith('/?'))) return { status: 404, body: 'Not found.' };
  return { status: 200, body: page(who), type: 'text/html; charset=utf-8' };
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  createServer(async (req, res) => {
    const { status, body, type = 'text/plain; charset=utf-8' } = await handle(req);
    res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', 'x-robots-tag': 'noindex', 'x-frame-options': 'DENY' });
    res.end(body);
  }).listen(Number(PORT), () => console.log(`panel listening on ${PORT}`));
}
