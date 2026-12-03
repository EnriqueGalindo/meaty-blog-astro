// Tests for the LinkedIn adapter (SOCIAL-25). A fake fetch plays the blog and
// LinkedIn; nothing reaches the network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { createLinkedInAdapter, escapeCommentary, postUrl, LINKEDIN_VERSION } from './linkedin.mjs';
import { createCredentials } from '../credentials.mjs';

const TOKEN = 'AQVlinkedin-token-value';
const PAGE = 'https://example.blog/posts/my-post/';
const IMAGE = 'https://example.blog/_astro/hero.webp';
const UPLOAD = 'https://www.linkedin.com/dms-uploads/sp/abc/uploadedImage/0?ca=vector_feedshare';
const PAGE_HTML = `<!doctype html><html><head>
<meta property="og:title" content="Jima: Two 2-Bit Models &amp; a 16 GB Mac">
<meta property="og:description" content="How much model fits on a 16 GB Mac.">
<meta property="og:image" content="/_astro/hero.webp">
</head></html>`;
const WEBP = await sharp({ create: { width: 120, height: 63, channels: 3, background: '#9e2b25' } }).webp().toBuffer();
const POST = { slug: 'my-post', text: 'How much model fits on a 16 GB Mac?', url: PAGE };

/** Fake blog + LinkedIn. `fail` maps a step name to a response. */
function fakeNet({ fail = {}, postHeaders = { 'x-restli-id': 'urn:li:share:7400000000000000000' } } = {}) {
  const calls = [];
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const step =
      url === PAGE ? 'page'
      : url === IMAGE ? 'image'
      : u.pathname === '/v2/userinfo' ? 'me'
      : u.pathname === '/rest/images' ? 'reserve'
      : url === UPLOAD ? 'upload'
      : u.pathname === '/rest/posts' ? 'post'
      : 'unknown';
    calls.push({ step, url, method: init.method ?? 'GET', headers: init.headers ?? {}, body: init.body });
    if (fail[step]) return fail[step]();
    switch (step) {
      case 'page':
        return new Response(PAGE_HTML, { status: 200, headers: { 'content-type': 'text/html' } });
      case 'image':
        return new Response(WEBP, { status: 200, headers: { 'content-type': 'image/webp' } });
      case 'me':
        return json({ sub: 'abc123', name: 'Enrique Galindo' });
      case 'reserve':
        return json({ value: { uploadUrlExpiresAt: 1, uploadUrl: UPLOAD, image: 'urn:li:image:C4E10AQ' } });
      case 'upload':
        return new Response('', { status: 201 });
      case 'post':
        return new Response('', { status: 201, headers: postHeaders });
      default:
        return json({ message: `no route ${url}` }, 404);
    }
  };
  return { fetchImpl, calls, linkedin: () => calls.filter((c) => !['page', 'image'].includes(c.step)) };
}

const adapterOn = (net, { env = { LINKEDIN_ACCESS_TOKEN: TOKEN }, readSecret = async () => null } = {}) =>
  createLinkedInAdapter({ env, fetchImpl: net.fetchImpl, credentials: createCredentials({ env, readSecret }) });

test('posts the text as an article for the blog post, with the uploaded image, and returns the post URL and URN', async () => {
  const net = fakeNet();
  assert.deepEqual(await adapterOn(net).publish(POST), {
    url: 'https://www.linkedin.com/feed/update/urn:li:share:7400000000000000000/',
    id: 'urn:li:share:7400000000000000000',
  });
  assert.deepEqual(net.linkedin().map((c) => `${c.method} ${c.step}`), ['GET me', 'POST reserve', 'PUT upload', 'POST post']);

  const [, reserve, upload, created] = net.linkedin();
  assert.deepEqual(JSON.parse(reserve.body), { initializeUploadRequest: { owner: 'urn:li:person:abc123' } });
  assert.equal(upload.headers['content-type'], 'image/jpeg'); // WebP is converted: LinkedIn takes JPG, GIF, PNG
  assert.deepEqual([...upload.body.subarray(0, 3)], [0xff, 0xd8, 0xff]);

  const body = JSON.parse(created.body);
  assert.deepEqual(body, {
    author: 'urn:li:person:abc123',
    commentary: POST.text,
    visibility: 'PUBLIC',
    distribution: { feedDistribution: 'MAIN_FEED', targetEntities: [], thirdPartyDistributionChannels: [] },
    content: {
      article: {
        source: PAGE,
        title: 'Jima: Two 2-Bit Models & a 16 GB Mac',
        thumbnail: 'urn:li:image:C4E10AQ',
        description: 'How much model fits on a 16 GB Mac.',
      },
    },
    lifecycleState: 'PUBLISHED',
    isReshareDisabledByAuthor: false,
  });
});

test('REST calls carry the version headers, and the token only ever in the Authorization header', async () => {
  const net = fakeNet();
  await adapterOn(net).publish(POST);
  for (const c of net.linkedin()) {
    assert.equal(c.headers.authorization, `Bearer ${TOKEN}`);
    assert.doesNotMatch(c.url, new RegExp(TOKEN));
    if (c.step === 'reserve' || c.step === 'post') {
      assert.equal(c.headers['linkedin-version'], LINKEDIN_VERSION);
      assert.equal(c.headers['x-restli-protocol-version'], '2.0.0');
    }
  }
  assert.match(LINKEDIN_VERSION, /^20\d{2}(0[1-9]|1[0-2])$/);
});

test('markup characters are escaped so the post shows the text as written', () => {
  assert.equal(escapeCommentary('Jima (27B) #ai [1] a_b *c* ~d~ @me <x> {y} | \\'), 'Jima \\(27B\\) \\#ai \\[1\\] a\\_b \\*c\\* \\~d\\~ \\@me \\<x\\> \\{y\\} \\| \\\\');
  assert.equal(escapeCommentary('Plain text, 144 of 168.'), 'Plain text, 144 of 168.');
});

test('a draft with markup characters is posted escaped', async () => {
  const net = fakeNet();
  await adapterOn(net).publish({ ...POST, text: 'Jima-27B (8.86 GiB) #llm' });
  const created = net.linkedin().find((c) => c.step === 'post');
  assert.equal(JSON.parse(created.body).commentary, 'Jima-27B \\(8.86 GiB\\) \\#llm');
});

test('a broken page or image fails before anything is sent to LinkedIn', async () => {
  const noPage = fakeNet({ fail: { page: () => new Response('gone', { status: 404 }) } });
  await assert.rejects(adapterOn(noPage).publish(POST), /could not read .* for its link card \(HTTP 404\)/);
  assert.deepEqual(noPage.linkedin(), []);

  const noImage = fakeNet({ fail: { image: () => new Response('gone', { status: 404 }) } });
  await assert.rejects(adapterOn(noImage).publish(POST), /could not download the card image/);
  assert.deepEqual(noImage.linkedin(), []);
});

test('a failure names the step and LinkedIn\'s error, never the token or the text, and posts nothing', async () => {
  const expired = fakeNet({ fail: { me: () => new Response(JSON.stringify({ message: 'Invalid access token', status: 401 }), { status: 401 }) } });
  await assert.rejects(adapterOn(expired).publish(POST), (e) => {
    assert.match(e.message, /checking the token \(GET \/v2\/userinfo\) failed \(HTTP 401\): Invalid access token\. An expired or revoked token needs replacing: pnpm social:linkedin-auth/);
    assert.doesNotMatch(e.message, new RegExp(TOKEN));
    return true;
  });
  assert.equal(expired.linkedin().some((c) => c.step === 'post'), false);

  const refused = fakeNet({ fail: { post: () => new Response(JSON.stringify({ message: 'Field Value validation failed in REQUEST_BODY: Data Processing Exception while processing fields [/commentary]', status: 422 }), { status: 422 }) } });
  await assert.rejects(adapterOn(refused).publish(POST), (e) => {
    assert.match(e.message, /creating the post \(POST \/rest\/posts\) failed \(HTTP 422: Field Value validation failed/);
    assert.doesNotMatch(e.message, /How much model/);
    return true;
  });

  const badUpload = fakeNet({ fail: { upload: () => new Response('', { status: 400 }) } });
  await assert.rejects(adapterOn(badUpload).publish(POST), /uploading the image failed \(HTTP 400\)/);
  assert.equal(badUpload.linkedin().some((c) => c.step === 'post'), false);
});

test('once the post is created, a missing post id still returns success', async () => {
  const net = fakeNet({ postHeaders: {} });
  const r = await adapterOn(net).publish(POST);
  assert.equal(r.id, undefined);
  assert.match(r.url, /^https:\/\/www\.linkedin\.com\//);
  assert.equal(postUrl('urn:li:ugcPost:1'), 'https://www.linkedin.com/feed/update/urn:li:ugcPost:1/');
});

test('missing credentials fail before any call, naming where to put them; the token can come from Secret Manager', async () => {
  const none = fakeNet();
  await assert.rejects(adapterOn(none, { env: {} }).publish(POST), /set LINKEDIN_ACCESS_TOKEN in \.env, or store Secret Manager secret social-linkedin-access-token/);
  assert.deepEqual(none.calls, []);

  const fromSecret = fakeNet();
  await adapterOn(fromSecret, { env: {}, readSecret: async (id) => (id === 'social-linkedin-access-token' ? `${TOKEN}\n` : null) }).publish(POST);
  assert.equal(fromSecret.linkedin()[0].headers.authorization, `Bearer ${TOKEN}`);
});

test('the dry-run preview shows the account, card and conversion, and uploads or posts nothing', async () => {
  const net = fakeNet();
  const fields = await adapterOn(net).preview({ ...POST, text: 'Jima (27B)' });
  assert.equal(fields.token, 'found in the environment (.env)');
  assert.equal(fields.account, 'Enrique Galindo');
  assert.equal(fields['card title'], 'Jima: Two 2-Bit Models & a 16 GB Mac');
  assert.match(fields['card image'], /image\/webp, converted to .* image\/jpeg/);
  assert.match(fields['escaped characters'], /^2 /);
  assert.deepEqual(net.linkedin().map((c) => c.step), ['me']);
});
