// `pnpm social:scheduler-setup [--use-stored]` (SOCIAL-29): set up the Cloud
// Scheduler jobs that start the social workflows. Logic: ./scheduler.mjs;
// README: "Cloud Scheduler".
//
// Asks for a fine-grained GitHub token at a hidden prompt (this repository
// only, Actions read and write), checks it with GitHub, stores it in Secret
// Manager secret social-github-dispatch-token with its expiry, turns on the
// Cloud Scheduler API, creates or updates the three jobs, and starts one
// Social publish run to prove the chain works. --use-stored skips the prompt
// and reapplies the jobs with the stored token.
//
// Needs a current `gcloud auth application-default login` with owner rights on
// meatyblog. Prints no token.
import { GITHUB_DISPATCH_SECRET, secretManagerReader, SecretReadError } from './credentials.mjs';
import { PromptCancelled, promptHidden, pruneVersions, secretManagerWriter, storeToken } from './token-store.mjs';
import { JOBS, REPO, SchedulerError, checkGithubToken, cloudScheduler, jobResource } from './scheduler.mjs';

const args = process.argv.slice(2);
const useStored = args.includes('--use-stored');
if (args.some((a) => a !== '--use-stored')) {
  console.error('usage: pnpm social:scheduler-setup [--use-stored]');
  process.exit(2);
}
const day = (d) => (d ? d.toISOString().slice(0, 10) : 'never (no expiry set)');

try {
  let token;
  if (useStored) {
    token = (await secretManagerReader()(GITHUB_DISPATCH_SECRET))?.replace(/\r?\n$/, '');
    if (!token) throw new SchedulerError(`Secret Manager secret ${GITHUB_DISPATCH_SECRET} does not exist or is empty; run without --use-stored`);
  } else {
    token = await promptHidden(`Paste the fine-grained GitHub token for ${REPO} (hidden), then press Enter: `);
    if (!token) throw new SchedulerError('no token entered');
  }
  const { expiresAt } = await checkGithubToken({ token });
  console.log(`social:scheduler-setup: GitHub accepts the token; it expires ${day(expiresAt)}.`);

  if (!useStored) {
    const secrets = secretManagerWriter();
    const { created } = await storeToken({ token, expiresAt, secrets, secretId: GITHUB_DISPATCH_SECRET });
    await pruneVersions({ secrets, secretId: GITHUB_DISPATCH_SECRET, keep: 2 });
    console.log(`social:scheduler-setup: stored it in Secret Manager secret ${GITHUB_DISPATCH_SECRET}${created ? ' (created)' : ' (new version)'}.`);
  }

  const scheduler = cloudScheduler();
  await scheduler.enable();
  for (const job of JOBS) {
    const action = await scheduler.upsert(jobResource(job, { token }));
    console.log(`social:scheduler-setup: ${action} job ${job.id} (${job.what}).`);
  }
  await scheduler.run('social-publish');
  console.log('social:scheduler-setup: started one Social publish run through the scheduler; it appears in the Actions tab within a minute.');
} catch (e) {
  if (!(e instanceof SchedulerError) && !(e instanceof SecretReadError) && !(e instanceof PromptCancelled)) throw e;
  console.error(`social:scheduler-setup: ${e.message}`);
  process.exit(1);
}
