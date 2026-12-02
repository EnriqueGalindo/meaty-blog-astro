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

const args = process.argv.slice(2);
const tokenMode = args.includes('--token');
const longMode = args.includes('--long-lived');
if (args.some((a) => a !== '--token' && a !== '--long-lived') || (tokenMode && longMode)) {
  console.error('usage: pnpm social:threads-auth [--long-lived | --token]');
  process.exit(2);
}

const appId = process.env.THREADS_APP_ID;
const redirectUri = process.env.THREADS_REDIRECT_URI || 'https://meaty.blog/';

/** Read one line without echoing it. Falls back to plain stdin when piped. */
function promptHidden(question) {
  const stdin = process.stdin;
  if (!stdin.isTTY) {
    return new Promise((resolve) => {
      let data = '';
      stdin.setEncoding('utf8');
      stdin.on('data', (c) => (data += c));
      stdin.on('end', () => resolve(data.trim()));
    });
  }
  return new Promise((resolve, reject) => {
    process.stdout.write(question);
    let value = '';
    const done = (fn) => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.off('data', onData);
      process.stdout.write('\n');
      fn();
    };
    const onData = (chunk) => {
      for (const c of chunk) {
        if (c === '\r' || c === '\n') return done(() => resolve(value.trim()));
        if (c === '\u0003' || c === '\u0004') return done(() => reject(new ThreadsAuthError('cancelled')));
        if (c === '\u007f' || c === '\b') value = value.slice(0, -1);
        else value += c;
      }
    };
    stdin.setRawMode(true);
    stdin.setEncoding('utf8');
    stdin.resume();
    stdin.on('data', onData);
  });
}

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
  if (!(e instanceof ThreadsAuthError) && !(e instanceof SecretReadError)) throw e;
  console.error(`social:threads-auth: ${e.message}`);
  process.exit(1);
}
