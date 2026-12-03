// `pnpm social:x-auth` (SOCIAL-26): sign in to X once and store the refresh
// token in Secret Manager. Setup: scripts/social/README.md, "X".
//
// Opens X's sign-in page. With the default callback
// (http://127.0.0.1:8765/callback, registered on the app) the command catches
// X's answer itself, because the code it carries is valid for only 30 seconds.
// With any other X_REDIRECT_URI it asks for the address you land on, at a
// hidden prompt. The refresh token is stored as the latest version of
// social-x-refresh-token (two newest kept). The output is only the username.
//
// Needs X_CLIENT_ID (the app's client ID, in .env) and a current
// `gcloud auth application-default login`. A confidential app's client secret,
// if it has one, is read from Secret Manager secret social-x-app-secret.
import { spawn } from 'node:child_process';
import { secretManagerReader, SecretReadError } from './credentials.mjs';
import { PromptCancelled, promptHidden, pruneVersions, secretManagerWriter, storeToken } from './token-store.mjs';
import {
  APP_SECRET_SECRET,
  DEFAULT_REDIRECT,
  TOKEN_SECRET,
  XAuthError,
  authorizeUrl,
  checkGrant,
  codeFromRedirect,
  codeToTokens,
  pkce,
  waitForRedirect,
  whoAmI,
} from './x-token.mjs';

if (process.argv.length > 2) {
  console.error('usage: pnpm social:x-auth');
  process.exit(2);
}

try {
  const clientId = process.env.X_CLIENT_ID;
  if (!clientId) {
    throw new XAuthError('X_CLIENT_ID is not set. Add the app\'s OAuth 2.0 client ID to .env (see scripts/social/README.md, "X").');
  }
  const redirectUri = process.env.X_REDIRECT_URI || DEFAULT_REDIRECT;
  const clientSecret = (await secretManagerReader()(APP_SECRET_SECRET))?.replace(/\r?\n$/, '') || undefined;

  const { verifier, challenge, state } = pkce();
  const url = authorizeUrl({ clientId, redirectUri, state, challenge });
  const loopback = /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//.test(redirectUri);
  const answer = loopback ? waitForRedirect(redirectUri) : null;

  console.log('Sign in to X and allow access:');
  console.log(`  ${url}`);
  if (process.platform === 'darwin') spawn('open', [url], { stdio: 'ignore', detached: true }).unref();

  let address;
  if (loopback) {
    console.log('Waiting for X to send you back here…');
    address = await answer;
  } else {
    address = await promptHidden(`Then paste the whole ${new URL(redirectUri).origin}/?code=… address (hidden) within 30 seconds: `);
  }

  const code = codeFromRedirect(address, state);
  const tokens = checkGrant(await codeToTokens({ code, verifier, redirectUri, clientId, clientSecret }));
  const me = await whoAmI({ accessToken: tokens.accessToken });

  const secrets = secretManagerWriter();
  const { created } = await storeToken({ token: tokens.refreshToken, expiresAt: null, secrets, secretId: TOKEN_SECRET });
  const pruned = await pruneVersions({ secrets, secretId: TOKEN_SECRET, keep: 2 });

  console.log(`social:x-auth: stored a refresh token for @${me.username} in Secret Manager secret ${TOKEN_SECRET}${created ? ' (created)' : ' (new version)'}.`);
  if (pruned.length > 0) console.log(`social:x-auth: destroyed old version(s) ${pruned.join(', ')}.`);
} catch (e) {
  if (!(e instanceof XAuthError) && !(e instanceof SecretReadError) && !(e instanceof PromptCancelled)) throw e;
  console.error(`social:x-auth: ${e.message}`);
  process.exit(1);
}
