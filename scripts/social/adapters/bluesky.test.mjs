// Tests for the Bluesky adapter and link cards (SOCIAL-12). Run with `pnpm test`.
// A fake fetch plays the blog and the Bluesky server; nothing reaches the network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { createBlueskyAdapter, linkFacets, webUrl, MAX_THUMB_BYTES } from './bluesky.mjs';
import { parseOpenGraph, decodeEntities, fitImage } from '../link-card.mjs';
import { createCredentials } from '../credentials.mjs';

const PAGE = 'https://example.blog/posts/my-post/';
const IMAGE = 'https://example.blog/_astro/hero.webp';
const ENV = { BLUESKY_HANDLE: 'author.example', BLUESKY_APP_PASSWORD: 'abcd-efgh-ijkl-mnop' };
const PAGE_HTML = `<!doctype html><html><head>
<meta property="og:title" content="Jima: Two 2-Bit Models &amp; a 16 GB Mac">
<meta content="How I fitted &quot;two&quot; models &#8212; and what it cost." property="og:description">
<meta property="og:image" content="/_astro/hero.webp">
</head><body></body></html>`;
const SMALL_IMAGE = await sharp({ create: { width: 120, height: 63, channels: 3, background: '#9e2b25' } })
  .webp()
  .toBuffer();

/**
 * Fake fetch: serves the page and image, and plays a Bluesky server that
 * records every XRPC call. `overrides` maps a URL or XRPC method to a response.
 */
function fakeNet(overrides = {}) {
  const calls = [];
  const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const fetchImpl = async (input, init = {}) => {
    const url = String(input);
    const method = url.includes('/xrpc/') ? url.split('/xrpc/')[1] : null;
    calls.push({ url, method, init });
    const override = overrides[method ?? url];
    if (override) return typeof override === 'function' ? override(init) : override;
    if (url === PAGE) return new Response(PAGE_HTML, { status: 200, headers: { 'content-type': 'text/html' } });
    if (url === IMAGE) return new Response(SMALL_IMAGE, { status: 200, headers: { 'content-type': 'image/webp' } });
    switch (method) {
      case 'com.atproto.server.createSession':
        return json(200, { accessJwt: 'access-token', refreshJwt: 'r', handle: 'author.example', did: 'did:plc:abc123' });
      case 'com.atproto.repo.uploadBlob':
        return json(200, { blob: { $type: 'blob', ref: { $link: 'bafkrei-thumb' }, mimeType: init.headers['content-type'], size: init.body.length } });
      case 'com.atproto.repo.createRecord':
        return json(200, { uri: 'at://did:plc:abc123/app.bsky.feed.post/3kxyzrkey', cid: 'bafyrei-post' });
      default:
        return new Response('not found', { status: 404 });
    }
  };
  const xrpcCalls = () => calls.filter((c) => c.method);
  return { fetchImpl, calls, xrpcCalls };
}

// Secret Manager is faked: by default it holds nothing, so only the env counts.
const adapterOn = (net, env = ENV, readSecret = async () => null) =>
  createBlueskyAdapter({
    env,
    fetchImpl: net.fetchImpl,
    now: () => new Date('2026-12-01T12:00:00.000Z'),
    credentials: createCredentials({ env, readSecret }),
  });
const post = (text = 'How much model fits on a 16 GB Mac?') => ({ slug: 'my-post', text, url: PAGE });

test('publish logs in, uploads the card image, and creates a post with a link card', async () => {
  const net = fakeNet();
  const result = await adapterOn(net).publish(post());

  assert.deepEqual(result, {
    url: 'https://bsky.app/profile/author.example/post/3kxyzrkey',
    id: 'at://did:plc:abc123/app.bsky.feed.post/3kxyzrkey',
  });
  assert.deepEqual(
    net.xrpcCalls().map((c) => c.method),
    ['com.atproto.server.createSession', 'com.atproto.repo.uploadBlob', 'com.atproto.repo.createRecord']
  );

  const [session, upload, create] = net.xrpcCalls();
  assert.equal(session.url, 'https://bsky.social/xrpc/com.atproto.server.createSession');
  assert.deepEqual(JSON.parse(session.init.body), { identifier: 'author.example', password: ENV.BLUESKY_APP_PASSWORD });
  assert.equal(upload.init.headers.authorization, 'Bearer access-token');
  assert.equal(upload.init.headers['content-type'], 'image/webp');
  assert.ok(Buffer.from(upload.init.body).equals(SMALL_IMAGE), 'a small image is uploaded untouched');

  const body = JSON.parse(create.init.body);
  assert.equal(body.repo, 'did:plc:abc123');
  assert.equal(body.collection, 'app.bsky.feed.post');
  assert.deepEqual(body.record, {
    $type: 'app.bsky.feed.post',
    text: 'How much model fits on a 16 GB Mac?',
    createdAt: '2026-12-01T12:00:00.000Z',
    langs: ['en'],
    embed: {
      $type: 'app.bsky.embed.external',
      external: {
        uri: PAGE,
        title: 'Jima: Two 2-Bit Models & a 16 GB Mac',
        description: 'How I fitted "two" models — and what it cost.',
        thumb: { $type: 'blob', ref: { $link: 'bafkrei-thumb' }, mimeType: 'image/webp', size: SMALL_IMAGE.length },
      },
    },
  });
});

test('URLs written in the text become clickable link facets', async () => {
  const net = fakeNet();
  await adapterOn(net).publish(post('Models: https://huggingface.co/meatlo4f/Jima-27B.'));
  const { record } = JSON.parse(net.xrpcCalls()[2].init.body);
  assert.deepEqual(record.facets, [
    {
      index: { byteStart: 8, byteEnd: 48 },
      features: [{ $type: 'app.bsky.richtext.facet#link', uri: 'https://huggingface.co/meatlo4f/Jima-27B' }],
    },
  ]);
});

test('facet offsets are UTF-8 bytes, so non-ASCII text before a link shifts them', () => {
  const text = 'Café 🧪 → https://meaty.blog/x and https://b.example';
  const facets = linkFacets(text);
  const bytes = new TextEncoder().encode(text);
  const slice = ({ byteStart, byteEnd }) => new TextDecoder().decode(bytes.slice(byteStart, byteEnd));
  assert.deepEqual(facets.map((f) => slice(f.index)), ['https://meaty.blog/x', 'https://b.example']);
  assert.equal(facets[0].index.byteStart, 15); // 'Café 🧪 → ' is 10 characters but 15 bytes
  assert.deepEqual(linkFacets('no links here'), []);
});

test('missing credentials fail before any network call, naming what is missing', async () => {
  const net = fakeNet();
  await assert.rejects(
    adapterOn(net, {}).publish(post()),
    /set BLUESKY_HANDLE .* and BLUESKY_APP_PASSWORD \(in \.env, or Secret Manager secret social-bluesky-app-password\)/
  );
  await assert.rejects(
    adapterOn(net, { BLUESKY_HANDLE: 'author.example' }).publish(post()),
    (e) => /set BLUESKY_APP_PASSWORD/.test(e.message) && !/BLUESKY_HANDLE \(/.test(e.message)
  );
  assert.equal(net.calls.length, 0);
});

test('rejected credentials fail with a clear message that never contains the password', async () => {
  const net = fakeNet({
    'com.atproto.server.createSession': new Response(
      JSON.stringify({ error: 'AuthenticationRequired', message: 'Invalid identifier or password' }),
      { status: 401 }
    ),
  });
  await assert.rejects(adapterOn(net).publish(post()), (e) => {
    assert.match(e.message, /rejected the login for author\.example/);
    assert.match(e.message, /AuthenticationRequired: Invalid identifier or password/);
    assert.ok(!e.message.includes(ENV.BLUESKY_APP_PASSWORD), 'password leaked into the error');
    return true;
  });
  assert.deepEqual(net.xrpcCalls().map((c) => c.method), ['com.atproto.server.createSession']);
});

test('a page without card tags fails before logging in', async () => {
  const net = fakeNet({ [PAGE]: new Response('<html><head></head></html>', { status: 200 }) });
  await assert.rejects(adapterOn(net).publish(post()), /no og:title or og:image/);
  assert.equal(net.xrpcCalls().length, 0);
});

test('a card image that is not an image fails before logging in', async () => {
  const net = fakeNet({ [IMAGE]: new Response('<html>', { status: 200, headers: { 'content-type': 'text/html' } }) });
  await assert.rejects(adapterOn(net).publish(post()), /is not an image/);
  assert.equal(net.xrpcCalls().length, 0);
});

test('a failed post creation is an error, so nothing is recorded as published', async () => {
  const net = fakeNet({
    'com.atproto.repo.createRecord': new Response(JSON.stringify({ error: 'InvalidRequest', message: 'bad record' }), {
      status: 400,
    }),
  });
  await assert.rejects(adapterOn(net).publish(post()), /createRecord failed \(HTTP 400 — InvalidRequest: bad record\)/);
});

test('text over 3000 bytes is refused before any network call', async () => {
  const net = fakeNet();
  await assert.rejects(adapterOn(net).publish(post('👨‍👩‍👧‍👦'.repeat(200))), /bytes; Bluesky allows 3000/);
  assert.equal(net.calls.length, 0);
});

test('a self-hosted account uses BLUESKY_SERVICE', async () => {
  const net = fakeNet();
  await adapterOn(net, { ...ENV, BLUESKY_SERVICE: 'https://pds.example/' }).publish(post());
  assert.ok(net.xrpcCalls().every((c) => c.url.startsWith('https://pds.example/xrpc/')));
});

test('preview shows the card and account, and never contacts Bluesky', async () => {
  const net = fakeNet();
  const fields = await adapterOn(net).preview(post('See https://example.com/x'));
  assert.deepEqual(fields, {
    account: '@author.example',
    'app password': 'found in the environment (.env)',
    'card title': 'Jima: Two 2-Bit Models & a 16 GB Mac',
    'card description': 'How I fitted "two" models — and what it cost.',
    'card image': `${IMAGE} (${SMALL_IMAGE.length} bytes image/webp)`,
    'links in text': 'https://example.com/x',
  });
  assert.equal(net.xrpcCalls().length, 0);

  const noCreds = await adapterOn(net, {}).preview(post());
  assert.equal(noCreds.account, '(BLUESKY_HANDLE not set)');
  assert.match(noCreds['app password'], /^MISSING — set BLUESKY_APP_PASSWORD in \.env or create Secret Manager secret social-bluesky-app-password$/);
});

test('an oversized card image is resized under the upload limit before upload', async () => {
  // Random noise compresses badly, so this PNG is well over 1 MB.
  const big = await sharp({
    create: { width: 1600, height: 900, channels: 3, noise: { type: 'gaussian', mean: 128, sigma: 60 } },
  })
    .png()
    .toBuffer();
  assert.ok(big.length > MAX_THUMB_BYTES, `fixture is only ${big.length} bytes`);

  const net = fakeNet({ [IMAGE]: new Response(big, { status: 200, headers: { 'content-type': 'image/png' } }) });
  await adapterOn(net).publish(post());
  const upload = net.xrpcCalls()[1];
  assert.equal(upload.init.headers['content-type'], 'image/jpeg');
  assert.ok(upload.init.body.length <= MAX_THUMB_BYTES, `uploaded ${upload.init.body.length} bytes`);
  const meta = await sharp(upload.init.body).metadata();
  assert.equal(meta.format, 'jpeg');
  assert.ok(meta.width <= 1200);
});

test('fitImage leaves a small common image alone and converts other formats', async () => {
  const kept = await fitImage({ bytes: SMALL_IMAGE, type: 'image/webp' }, MAX_THUMB_BYTES);
  assert.equal(kept.resized, false);
  assert.ok(kept.bytes.equals(SMALL_IMAGE));

  const gif = await sharp({ create: { width: 40, height: 20, channels: 4, background: '#00000000' } }).gif().toBuffer();
  const converted = await fitImage({ bytes: gif, type: 'image/gif' }, MAX_THUMB_BYTES);
  assert.equal(converted.resized, true);
  assert.equal(converted.type, 'image/jpeg');
});

test('Open Graph parsing handles attribute order, quoting, entities and first-wins', () => {
  const og = parseOpenGraph(`
    <meta content='Second &#x27;quoted&#x27;' property='og:description'>
    <META PROPERTY="og:title" CONTENT="A &amp; B">
    <meta name="og:image" content=https://x.example/i.png>
    <meta property="og:title" content="Ignored duplicate">
    <meta name="description" content="not og">`);
  assert.deepEqual(og, {
    'og:description': "Second 'quoted'",
    'og:title': 'A & B',
    'og:image': 'https://x.example/i.png',
  });
  assert.equal(decodeEntities('&lt;b&gt; &#169; &unknown;'), '<b> © &unknown;');
});

test('web URLs use the handle and the record key', () => {
  assert.equal(
    webUrl('at://did:plc:abc/app.bsky.feed.post/3kabc', 'me.example'),
    'https://bsky.app/profile/me.example/post/3kabc'
  );
});

test('the app password comes from Secret Manager when it is not in the environment', async () => {
  const net = fakeNet();
  const asked = [];
  const readSecret = async (id) => {
    asked.push(id);
    return 'from-secret-manager\n'; // as created with `echo`
  };
  await adapterOn(net, { BLUESKY_HANDLE: 'author.example' }, readSecret).publish(post());
  assert.deepEqual(asked, ['social-bluesky-app-password']);
  const session = net.xrpcCalls()[0];
  assert.deepEqual(JSON.parse(session.init.body), { identifier: 'author.example', password: 'from-secret-manager' });

  const fields = await adapterOn(net, { BLUESKY_HANDLE: 'author.example' }, readSecret).preview(post());
  assert.equal(fields['app password'], 'found in Secret Manager (social-bluesky-app-password)');
});

test('an unreadable Secret Manager fails before any network call, naming the secret', async () => {
  const net = fakeNet();
  const readSecret = async () => {
    throw new Error('HTTP 403: Permission denied');
  };
  await assert.rejects(
    adapterOn(net, { BLUESKY_HANDLE: 'author.example' }, readSecret).publish(post()),
    /social-bluesky-app-password could not be read \(HTTP 403: Permission denied\)/
  );
  assert.equal(net.calls.length, 0);
  const fields = await adapterOn(net, { BLUESKY_HANDLE: 'author.example' }, readSecret).preview(post());
  assert.match(fields['app password'], /^could not check: .*HTTP 403/);
});
