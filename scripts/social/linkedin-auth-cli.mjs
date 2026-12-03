// `pnpm social:linkedin-auth` (SOCIAL-23): store a LinkedIn access token in
// Secret Manager. Setup and renewal: scripts/social/README.md, "LinkedIn".
//
// Asks for a token from the developer portal's Token Generator at a hidden
// prompt, checks it with LinkedIn (active, has every scope in SCOPES, real
// expiry, whose profile) and stores it as the latest version of
// social-linkedin-access-token with its expiry. Run it again with a new token
// to renew: LinkedIn tokens last 60 days and cannot be refreshed.
//
// Needs LINKEDIN_CLIENT_ID (the app's client ID, in .env), the client secret in
// Secret Manager secret social-linkedin-app-secret (never granted to CI), and a
// current `gcloud auth application-default login`. Nothing secret is printed:
// the output is the profile name and the token's expiry date.
import { APP_SECRET_SECRET, LinkedInAuthError, TOKEN_SECRET, checkToken } from './linkedin-token.mjs';
import { secretManagerReader, SecretReadError } from './credentials.mjs';
import { PromptCancelled, promptHidden, pruneVersions, secretManagerWriter, storeToken } from './token-store.mjs';

if (process.argv.length > 2) {
  console.error('usage: pnpm social:linkedin-auth');
  process.exit(2);
}

try {
  const clientId = process.env.LINKEDIN_CLIENT_ID;
  if (!clientId) {
    throw new LinkedInAuthError('LINKEDIN_CLIENT_ID is not set. Add the app\'s client ID to .env (see scripts/social/README.md, "LinkedIn").');
  }
  const clientSecret = (await secretManagerReader()(APP_SECRET_SECRET))?.replace(/\r?\n$/, '');
  if (!clientSecret) {
    throw new LinkedInAuthError(
      `Secret Manager secret ${APP_SECRET_SECRET} does not exist or is empty. Store the app's client secret there ` +
        '(see scripts/social/README.md, "LinkedIn").'
    );
  }

  const token = await promptHidden('Paste the LinkedIn access token (hidden), then press Enter: ');
  if (!token) throw new LinkedInAuthError('no token entered');
  let checked;
  try {
    checked = await checkToken({ token, clientId, clientSecret });
  } catch (e) {
    // Say what was pasted looks like, never what it is.
    if (e instanceof LinkedInAuthError && /Unable to parse access token/.test(e.message)) {
      throw new LinkedInAuthError(
        `${e.message}. What was pasted is ${token.length} characters${/\s/.test(token) ? ' and contains spaces' : ''}; ` +
          'a LinkedIn access token is several hundred characters with no spaces. Copy it again with the Token Generator\'s "Copy token" button.'
      );
    }
    throw e;
  }
  const { expiresAt, name } = checked;
  const secrets = secretManagerWriter();
  const { created } = await storeToken({ token, expiresAt, secrets, secretId: TOKEN_SECRET });
  // Keep the new token and the one before it; older versions are only billed.
  const pruned = await pruneVersions({ secrets, secretId: TOKEN_SECRET, keep: 2 });

  console.log(
    `social:linkedin-auth: stored a token for ${name} in Secret Manager secret ${TOKEN_SECRET}` +
      `${created ? ' (created)' : ' (new version)'}. It expires on ${expiresAt.toISOString().slice(0, 10)}.`
  );
  if (pruned.length > 0) console.log(`social:linkedin-auth: destroyed old version(s) ${pruned.join(', ')}.`);
} catch (e) {
  if (!(e instanceof LinkedInAuthError) && !(e instanceof SecretReadError) && !(e instanceof PromptCancelled)) throw e;
  console.error(`social:linkedin-auth: ${e.message}`);
  process.exit(1);
}
