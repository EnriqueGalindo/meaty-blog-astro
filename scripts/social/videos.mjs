// Share a new video on the blog's own accounts once it is up.
//
// Videos go out through Buffer (TikTok, Instagram, YouTube), from the Recipe Cut
// app. When the author approves the link posts there, the app writes one file
// per video to the private content bucket, social-videos/<id>.json, with a
// picture for link cards beside it. Its presence is the approval. This module,
// run by `social:publish --pending`, shares each video on each platform:
//
//   - in the platform's own window (./schedule.mjs), counted from when the video
//     the post links to went up;
//   - only once Buffer says that video was sent, and gives its public link;
//   - once: the ledger (./ledger.mjs) holds videos the same way as blog posts,
//     under the video's id.
//
// Buffer allows few requests on its free plan, so it is asked only when a post
// would otherwise go out now. Format and behaviour: ./README.md, "Videos".
import { Storage } from '@google-cloud/storage';
import { createCredentials } from './credentials.mjs';
import { DraftError, SLUG_RE, parseDraft } from './draft.mjs';
import { PLATFORMS } from './platforms.mjs';
import { describeTime, whenDue } from './schedule.mjs';

export const VIDEO_PREFIX = 'social-videos/';
/** A post that could not go out this long after its video was due is dropped: it is old news. */
export const GIVE_UP_MS = 14 * 24 * 60 * 60 * 1000;
/** How long a sent video may lack a usable link before that counts as a failure. */
export const LINK_GRACE_MS = 24 * 60 * 60 * 1000;
/** Most videos one run posts about. */
export const VIDEO_CAP = 3;

/** The sites a video can be on, and what a link to a video there (not a profile) looks like. */
export const SITES = {
  tiktok: { label: 'TikTok', video: /^https:\/\/(?:(?:www|m)\.tiktok\.com\/(?:@[^/?#]+\/(?:video|photo)\/\d+|v\/\d+)|v[mt]\.tiktok\.com\/\w+)/ },
  instagram: { label: 'Instagram', video: /^https:\/\/(?:www\.)?instagram\.com\/(?:[^/?#]+\/)?(?:reels?|p)\/[\w-]+/ },
  youtube: { label: 'YouTube', video: /^https:\/\/(?:(?:www\.|m\.)?youtube\.com\/(?:shorts\/|watch\?v=)|youtu\.be\/)[\w-]+/ },
};

const isMapping = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isText = (v) => typeof v === 'string' && v.trim() !== '';

/**
 * Check a video file and return it ready to use. The texts follow the same rules
 * as a blog post's draft, so ./draft.mjs checks them.
 * @throws {DraftError} naming every problem found.
 */
export function parseVideo(source, { id, file = `${VIDEO_PREFIX}${id}.json` }) {
  let data;
  try {
    data = JSON.parse(source);
  } catch {
    throw new DraftError(file, ['not valid JSON']);
  }
  if (!isMapping(data)) throw new DraftError(file, ['expected an object']);
  const problems = [];
  if (data.version !== 1) problems.push(`\`version\` is ${JSON.stringify(data.version)}; this job reads version 1`);
  if (data.id !== id || !SLUG_RE.test(String(id))) problems.push('`id` must match the file name, in lowercase words joined by hyphens');
  if (!isText(data.title)) problems.push('missing `title`');

  const videos = {};
  for (const [site, v] of Object.entries(isMapping(data.videos) ? data.videos : {})) {
    const due = new Date(v?.due);
    if (!Object.hasOwn(SITES, site)) problems.push(`unknown site \`videos.${site}\` (known: ${Object.keys(SITES).join(', ')})`);
    else if (!isText(v?.buffer) || !isText(v?.due) || Number.isNaN(due.getTime())) problems.push(`\`videos.${site}\` needs \`buffer\` (the post's ID there) and \`due\` (a time)`);
    else videos[site] = { buffer: v.buffer, due };
  }

  // Every link post turned off is a valid choice; a draft always has some.
  const entries = isMapping(data.platforms) ? Object.entries(data.platforms) : [];
  let platforms = {};
  if (entries.length > 0) {
    const draft = { approved: true, platforms: Object.fromEntries(entries.map(([name, e]) => (isMapping(e) ? [name, (({ link, ...rest }) => rest)(e)] : [name, e]))) };
    try {
      ({ platforms } = parseDraft(JSON.stringify(draft), { slug: id, file }));
    } catch (e) {
      if (!(e instanceof DraftError)) throw e;
      problems.push(...e.problems);
    }
    for (const [name, e] of entries) {
      if (!Object.hasOwn(videos, String(e?.link))) problems.push(`\`platforms.${name}.link\` must name a site in \`videos\``);
      else if (platforms[name]) platforms[name].link = e.link;
    }
  }
  if (problems.length > 0) throw new DraftError(file, problems);
  return { id, title: data.title.trim(), videos, platforms };
}

/** Video files in the content bucket. Reading needs no more than the site build has. */
export function videoStore({ bucket = process.env.GCS_CONTENT_BUCKET ?? 'meatyblog-content', projectId = process.env.GCS_PROJECT_ID ?? 'meatyblog' } = {}) {
  const b = new Storage({ projectId }).bucket(bucket);
  return {
    /** Every video's id, oldest first. */
    async list() {
      const [files] = await b.getFiles({ prefix: VIDEO_PREFIX });
      return files
        .filter((f) => f.name.endsWith('.json') && !f.name.slice(VIDEO_PREFIX.length).includes('/'))
        .sort((a, z) => Date.parse(a.metadata.timeCreated) - Date.parse(z.metadata.timeCreated))
        .map((f) => f.name.slice(VIDEO_PREFIX.length, -'.json'.length));
    },
    async read(id) {
      const [buf] = await b.file(`${VIDEO_PREFIX}${id}.json`).download();
      return buf.toString('utf8');
    },
    async image(id) {
      const [bytes] = await b.file(`${VIDEO_PREFIX}${id}.jpg`).download();
      return { bytes, type: 'image/jpeg' };
    },
  };
}

/**
 * Ask Buffer about one post. The key is sent in the Authorization header and
 * never printed.
 * @returns {(id: string) => Promise<{ status: string, dueAt?: string, sentAt?: string, externalLink?: string, error?: { message: string } }>}
 *   `status` is Buffer's own, or `gone` if it no longer has the post.
 */
export function bufferLookUp({ env = process.env, fetchImpl = fetch, credentials: creds = createCredentials({ env }) } = {}) {
  return async (id) => {
    const key = await creds.find('BUFFER_API_KEY');
    if (key.source === 'missing') {
      throw new Error(`there is no Buffer key in Secret Manager secret ${key.secretId}. Turn on link posts in Recipe Cut's Buffer settings`);
    }
    let res;
    let data;
    try {
      res = await fetchImpl('https://api.buffer.com', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${key.value}` },
        body: JSON.stringify({ query: 'query Post($id: PostId!) { post(input: { id: $id }) { status dueAt sentAt externalLink error { message } } }', variables: { id } }),
        signal: AbortSignal.timeout(30000),
      });
      data = JSON.parse(await res.text());
    } catch (e) {
      throw new Error(`could not ask Buffer about the video${res ? ` (HTTP ${res.status})` : `: ${e.message}`}`);
    }
    const first = data?.errors?.[0];
    const code = String(first?.extensions?.code ?? '');
    if (code === 'NOT_FOUND') return { status: 'gone' };
    if (res.status === 401 || code.startsWith('UNAUTH')) throw new Error("Buffer refused the key; it might have expired. Save a new one in Recipe Cut's Buffer settings");
    if (res.status === 429 || code === 'RATE_LIMIT_EXCEEDED') throw new Error('Buffer is limiting requests right now');
    if (!res.ok || first || !data?.data?.post) throw new Error(`Buffer could not answer (HTTP ${res.status}${first?.message ? `: ${first.message}` : ''})`);
    return data.data.post;
  };
}

/** What Buffer's answer means for a post that links to this video: a link, a reason to wait, or an error. */
function judge(site, video, post, now) {
  const { label, video: isVideo } = SITES[site];
  const since = new Date(post.sentAt ?? post.dueAt ?? video.due);
  const late = now - since > LINK_GRACE_MS;
  if (post.status === 'gone') return { wait: `the ${label} post was deleted in Buffer` };
  if (post.status === 'error') return { error: `${label} did not take the video: ${post.error?.message ?? 'Buffer gives no reason'}` };
  if (post.status === 'sent') {
    if (isVideo.test(post.externalLink ?? '')) return { link: post.externalLink, since };
    if (late) return { error: `Buffer sent the video to ${label} but gives ${post.externalLink ? `a link that is not to a video (${post.externalLink})` : 'no link to it'}` };
    return { wait: `Buffer has no link to the ${label} video yet` };
  }
  if (since > now) return { later: since };
  if (late) return { error: `the ${label} video was due on ${describeTime(since)}, and Buffer still says "${post.status}"` };
  return { wait: `the ${label} video is not up yet (Buffer says "${post.status}")` };
}

const HELD = new Set(['scheduled', 'waiting']);

/**
 * Share every video that is due. Results have the shape of publishPending()'s
 * (./publish.mjs), so the log, summary and alerts treat both alike.
 *
 * @param {object} opts
 * @param {ReturnType<typeof videoStore>} opts.store
 * @param {ReturnType<typeof bufferLookUp>} opts.lookUp
 * @param {Iterable<string>} [opts.taken]  Platforms something already went out on
 *   in this run. A video waits for the next run there, so two posts never land together.
 */
export async function publishVideos({ store, lookUp, adapters, ledger, dryRun = false, cap = VIDEO_CAP, taken = [], now = () => new Date(), rules = PLATFORMS }) {
  const posts = [];
  const busy = new Set(taken);
  const clock = now();
  let count = 0;

  for (const id of await store.list()) {
    let video;
    try {
      video = parseVideo(await store.read(id), { id });
    } catch (e) {
      posts.push({ slug: id, state: e instanceof DraftError ? 'invalid' : 'failed', error: e.message });
      continue;
    }

    let record;
    try {
      record = await ledger.get(id);
    } catch (e) {
      posts.push({ slug: id, state: 'failed', error: e.message });
      continue;
    }
    const open = Object.keys(PLATFORMS).filter(
      (p) => Object.hasOwn(video.platforms, p) && Object.hasOwn(adapters, p) && !Object.hasOwn(record.posts, p) && clock - video.videos[video.platforms[p].link].due < GIVE_UP_MS
    );
    if (open.length === 0) {
      posts.push({ slug: id, state: 'up-to-date' });
      continue;
    }

    const answers = new Map(); // site -> judge() result, so Buffer is asked once per video
    const ask = async (site) => {
      if (!answers.has(site)) {
        const v = video.videos[site];
        answers.set(site, await lookUp(v.buffer).then((a) => judge(site, v, a, clock), (e) => ({ error: e.message })));
      }
      return answers.get(site);
    };

    const outcomes = [];
    let used = false;
    for (const platform of open) {
      const { text, tag, notBefore, link: site } = video.platforms[platform];
      const slotFrom = (liveSince) => whenDue({ platform, liveSince, now: clock, notBefore, rules });
      const say = (status, more) => outcomes.push({ platform, status, ...more });

      let slot = slotFrom(video.videos[site].due);
      if (slot.due) {
        const a = await ask(site);
        if (a.error) { say('failed', { text, error: a.error }); continue; }
        if (a.wait) { say('waiting', { reason: a.wait }); continue; }
        slot = slotFrom(a.later ?? a.since);
        // A `not_before` in the past must not let a post out before its video.
        if (a.later && slot.due) slot = { due: false, at: a.later };
      }
      if (!slot.due) { say('scheduled', { at: slot.at.toISOString() }); continue; }
      if (busy.has(platform)) { say('waiting', { reason: 'something else just went out there; the next run takes it' }); continue; }
      if (!used && count >= cap) { say('waiting', { reason: `over this run's cap of ${cap} videos; the next run takes it` }); continue; }
      if (!used) { used = true; count += 1; }

      const { link } = answers.get(site);
      const post = {
        slug: id,
        text,
        url: link,
        ...(tag ? { tag } : {}),
        card: { title: video.title, description: `Watch the video on ${SITES[site].label}.`, image: () => store.image(id) },
      };
      const adapter = adapters[platform];
      if (dryRun) {
        try {
          say('would-publish', { text, link, at: slot.at.toISOString(), preview: adapter.preview ? await adapter.preview(post) : undefined });
        } catch (e) {
          say('failed', { text, link, error: `preview failed: ${e.message}` });
        }
        continue;
      }
      let posted;
      try {
        posted = await adapter.publish(post);
      } catch (e) {
        say('failed', { text, link, error: e.message });
        continue;
      }
      busy.add(platform);
      const done = { text, link, url: posted?.url, id: posted?.id };
      try {
        await ledger.record(id, platform, { url: posted?.url, id: posted?.id });
        say('published', done);
      } catch (e) {
        say('unrecorded', { ...done, error: e.message }); // public, but the next run would not know
      }
    }

    if (outcomes.every((o) => HELD.has(o.status))) {
      const reason = outcomes.map((o) => `${PLATFORMS[o.platform].label}: ${o.status === 'scheduled' ? describeTime(new Date(o.at)) : o.reason}`).join('; ');
      posts.push({ slug: id, state: 'waiting', reason });
      continue;
    }
    const ok = !outcomes.some((o) => o.status === 'failed' || o.status === 'unrecorded');
    posts.push({ slug: id, state: dryRun ? 'would-publish' : 'published', result: { slug: id, dryRun, ok, blockers: [], outcomes } });
  }
  return posts;
}
