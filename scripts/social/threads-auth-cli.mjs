// `pnpm social:threads-auth [--long-lived | --token]` (SOCIAL-20): store a
// long-lived Threads token in Secret Manager. Setup: scripts/social/README.md,
// "Threads".
//
//   --long-lived  asks for a long-lived token, such as one from the app
//                 dashboard's User Token Generator, checks it with Threads
//                 (valid, can post, real expiry) and stores it. No app secret.
//   --token       asks for a short-lived token and exchanges it for a long-lived
//                 one (needs the app secret).
//   (neither)     prints the Threads sign-in URL, asks for the authorization
//                 code or the whole redirect address, and does both exchanges
//                 (needs THREADS_APP_ID in .env and the app secret).
//
// The app secret is read from Secret Manager secret social-threads-app-secret.
// Everything needs a current `gcloud auth application-default login`. Codes and
// tokens are read at a hidden prompt, never from arguments, and nothing secret
// is printed: the output is the account's username and the token's expiry date.
import {
  APP_SECRET_SECRET,
  TOKEN_SECRET,
  ThreadsAuthError,
  authorizeUrl,
  checkLongLived,
  cleanCode,
  codeToShortLived,
  secretManagerWriter,
  shortToLongLived,
  storeToken,
  whoAmI,
} from './threads-token.mjs';
import { secretManagerReader, SecretReadError } from './credentials.mjs';
import { PromptCancelled, promptHidden } from './token-store.mjs';

const args = process.argv.slice(2);
const tokenMode = args.includes('--token');
const longMode = args.includes('--long-lived');
if (args.some((a) => a !== '--token' && a !== '--long-lived') || (tokenMode && longMode)) {
  console.error('usage: pnpm social:threads-auth [--long-lived | --token]');
  process.exit(2);
}

const appId = process.env.THREADS_APP_ID;
const redirectUri = process.env.THREADS_REDIRECT_URI || 'https://meaty.blog/';

async function appSecret() {
  const value = (await secretManagerReader()(APP_SECRET_SECRET))?.replace(/\r?\n$/, '');
  if (!value) {
    throw new ThreadsAuthError(
      `Secret Manager secret ${APP_SECRET_SECRET} does not exist or is empty. Create it with the Threads app secret ` +
        '(see scripts/social/README.md, "Threads"), or use --long-lived with a token from the app dashboard.'
    );
  }
  return value;
}

try {
  let long;
  if (longMode) {
    const token = await promptHidden('Paste the long-lived Threads token (hidden), then press Enter: ');
    if (!token) throw new ThreadsAuthError('no token entered');
    const { expiresAt } = await checkLongLived({ token });
    long = { accessToken: token, expiresAt };
  } else {
    if (!tokenMode && !appId) {
      throw new ThreadsAuthError('THREADS_APP_ID is not set. Add the Threads app ID to .env (see scripts/social/README.md, "Threads").');
    }
    const secret = await appSecret();
    let shortToken;
    if (tokenMode) {
      shortToken = await promptHidden('Paste the short-lived Threads token (hidden), then press Enter: ');
      if (!shortToken) throw new ThreadsAuthError('no token entered');
    } else {
      console.log('1. Open this address and allow access:');
      console.log(`   ${authorizeUrl({ appId, redirectUri })}`);
      console.log(`2. You land on ${redirectUri} with ?code=… in the address bar. Copy the whole address.`);
      const code = cleanCode(await promptHidden('3. Paste it here (hidden), then press Enter: '));
      ({ accessToken: shortToken } = await codeToShortLived({ code, appId, appSecret: secret, redirectUri }));
    }
    long = await shortToLongLived({ shortToken, appSecret: secret });
  }

  const me = await whoAmI({ token: long.accessToken });
  const { created } = await storeToken({ token: long.accessToken, expiresAt: long.expiresAt, secrets: secretManagerWriter() });

  console.log(
    `social:threads-auth: stored a long-lived token for @${me.username} in Secret Manager secret ${TOKEN_SECRET}` +
      `${created ? ' (created)' : ' (new version)'}. It expires on ${long.expiresAt.toISOString().slice(0, 10)}.`
  );
} catch (e) {
  if (!(e instanceof ThreadsAuthError) && !(e instanceof SecretReadError) && !(e instanceof PromptCancelled)) throw e;
  console.error(`social:threads-auth: ${e.message}`);
  process.exit(1);
}
