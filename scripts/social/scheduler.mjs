// Start the social workflows from Google Cloud Scheduler (SOCIAL-29).
//
// GitHub's own `schedule:` triggers never fired for this repository, so Cloud
// Scheduler in the `meatyblog` project starts each workflow on a timer by
// asking GitHub to run it, the same as pressing "Run workflow":
//
//   POST https://api.github.com/repos/<repo>/actions/workflows/<file>/dispatches
//        {"ref":"main"}  ->  204
//
// It authenticates with a fine-grained GitHub token limited to this repository
// and to Actions read and write. The token lives in Secret Manager secret
// `social-github-dispatch-token` (with its expiry, for the weekly check) and in
// each job's request headers. CI never reads it.
//
// Jobs are written through the Cloud Scheduler REST API with ADC, so the token
// never appears in a command line.
import { GoogleAuth } from 'google-auth-library';
import { SECRETS_PROJECT } from './credentials.mjs';

export const REPO = 'EnriqueGalindo/meaty-blog-astro';
export const REGION = 'us-central1';
export const GITHUB_API = 'https://api.github.com';

/** The timers. Times are UTC and match the workflows' own `schedule:` lines. */
export const JOBS = [
  { id: 'social-publish', workflow: 'social-publish.yml', schedule: '11,41 * * * *', what: 'Social publish, every 30 minutes' },
  { id: 'social-token-expiry', workflow: 'social-token-expiry.yml', schedule: '7 15 * * 1', what: 'Social token expiry, Mondays 15:07 UTC' },
  { id: 'social-token-refresh', workflow: 'social-token-refresh.yml', schedule: '29 15 * * 3', what: 'Social token refresh, Wednesdays 15:29 UTC' },
  // The fourth job is past Cloud Scheduler's free tier of three: about $0.10 a month.
  { id: 'signals-collect', workflow: 'signals-collect.yml', schedule: '17 11,23 * * *', what: 'Signals collect, 11:17 and 23:17 UTC' },
];

export class SchedulerError extends Error {}

/**
 * Check a GitHub token can see this repository's workflows, and read its
 * expiry from GitHub's `github-authentication-token-expiration` header.
 * @returns {Promise<{ expiresAt: Date | null }>}
 */
export async function checkGithubToken({ token, repo = REPO, fetchImpl = fetch }) {
  let res;
  try {
    res = await fetchImpl(`${GITHUB_API}/repos/${repo}/actions/workflows`, {
      headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' },
      signal: AbortSignal.timeout(20000),
    });
  } catch (e) {
    throw new SchedulerError(`checking the GitHub token failed: ${e.message}`);
  }
  if (res.status === 401) throw new SchedulerError('GitHub does not accept this token (expired, revoked or mistyped)');
  if (res.status === 403 || res.status === 404) {
    throw new SchedulerError(`this token cannot see ${repo}'s workflows: give it access to that repository with Actions read and write`);
  }
  if (!res.ok) throw new SchedulerError(`checking the GitHub token failed (HTTP ${res.status})`);
  const raw = res.headers.get('github-authentication-token-expiration');
  const expiresAt = raw ? new Date(raw.replace(' UTC', 'Z').replace(' ', 'T')) : null;
  return { expiresAt: expiresAt && !Number.isNaN(expiresAt.getTime()) ? expiresAt : null };
}

/**
 * Prove the token can start workflows, not just read them: dispatch one run of
 * `workflow` on main (the harmless Social access check by default). GitHub
 * answers 204; 403 means the token's Actions permission is read-only.
 */
export async function dispatchWorkflow({ token, workflow = 'social-access-check.yml', repo = REPO, fetchImpl = fetch }) {
  let res;
  try {
    res = await fetchImpl(`${GITHUB_API}/repos/${repo}/actions/workflows/${workflow}/dispatches`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ ref: 'main' }),
      signal: AbortSignal.timeout(20000),
    });
  } catch (e) {
    throw new SchedulerError(`starting ${workflow} failed: ${e.message}`);
  }
  if (res.status === 403) {
    throw new SchedulerError('this token can read the workflows but not start them: set its Actions permission to "Read and write"');
  }
  if (res.status !== 204) throw new SchedulerError(`starting ${workflow} failed (HTTP ${res.status})`);
}

/** The Cloud Scheduler job resource for one timer. */
export function jobResource(job, { token, project = SECRETS_PROJECT, region = REGION, repo = REPO }) {
  return {
    name: `projects/${project}/locations/${region}/jobs/${job.id}`,
    description: `${job.what}: starts .github/workflows/${job.workflow} on main (SOCIAL-29)`,
    schedule: job.schedule,
    timeZone: 'Etc/UTC',
    attemptDeadline: '30s',
    retryConfig: { retryCount: 1 },
    httpTarget: {
      uri: `${GITHUB_API}/repos/${repo}/actions/workflows/${job.workflow}/dispatches`,
      httpMethod: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'Content-Type': 'application/json',
      },
      body: Buffer.from(JSON.stringify({ ref: 'main' })).toString('base64'),
    },
  };
}

/**
 * Google API calls through ADC: `(method, url, data?)` resolves with the JSON
 * body, or null on 404. Errors carry Google's message, never request headers.
 */
export function googleRequest({ auth } = {}) {
  let client;
  return async (method, url, data) => {
    try {
      client ??= await (auth ?? new GoogleAuth({ scopes: 'https://www.googleapis.com/auth/cloud-platform' })).getClient();
      return (await client.request({ url, method, data, timeout: 30000 })).data;
    } catch (e) {
      const status = e.response?.status;
      if (status === 404) return null;
      const why = e.response?.data?.error?.message ?? String(e.message).split('\n')[0];
      throw new SchedulerError(status ? `HTTP ${status}: ${why}` : why);
    }
  };
}

/**
 * Cloud Scheduler for one project: enable the API, create or update jobs, and
 * run one now.
 */
export function cloudScheduler({ project = SECRETS_PROJECT, region = REGION, auth, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const call = googleRequest({ auth });
  const base = `https://cloudscheduler.googleapis.com/v1/projects/${project}/locations/${region}/jobs`;
  return {
    /** Turn on cloudscheduler.googleapis.com and wait until it is on. */
    async enable() {
      let op = await call('POST', `https://serviceusage.googleapis.com/v1/projects/${project}/services/cloudscheduler.googleapis.com:enable`, {});
      for (let i = 0; op && !op.done && i < 30; i += 1) {
        await sleep(2000);
        op = await call('GET', `https://serviceusage.googleapis.com/v1/${op.name}`);
      }
      if (op && !op.done) throw new SchedulerError('enabling the Cloud Scheduler API did not finish within a minute; run the command again');
    },
    /** Create the job, or replace its settings. @returns {'created' | 'updated'} */
    async upsert(resource) {
      const id = resource.name.split('/').pop();
      if ((await call('GET', `${base}/${id}`)) === null) {
        await call('POST', base, resource);
        return 'created';
      }
      const mask = 'description,schedule,timeZone,attemptDeadline,retryConfig,httpTarget';
      await call('PATCH', `${base}/${id}?updateMask=${mask}`, resource);
      return 'updated';
    },
    /** Run a job once, now. */
    async run(id) {
      await call('POST', `${base}/${id}:run`, {});
    },
  };
}
