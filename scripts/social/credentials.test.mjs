// Tests for credential lookup (SOCIAL-13). Run with `pnpm test`.
// Secret Manager is faked; the last test fakes Google's HTTP client instead, to
// check how real responses are read. Nothing reaches the network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCredentials, secretManagerReader, CredentialError, CREDENTIALS } from './credentials.mjs';

const NAME = 'BLUESKY_APP_PASSWORD';
const SECRET = 'social-bluesky-app-password';
const FAKE = 'fake-test-value'; // gitleaks: obviously not a credential

/** Fake Secret Manager holding `secrets`; records which IDs were read. */
function fakeSecrets(secrets = {}) {
  const reads = [];
  const readSecret = async (id) => {
    reads.push(id);
    return Object.hasOwn(secrets, id) ? secrets[id] : null;
  };
  return { reads, readSecret };
}

test('every credential maps to a social- secret', () => {
  for (const [name, id] of Object.entries(CREDENTIALS)) {
    assert.match(name, /^[A-Z][A-Z0-9_]+$/);
    assert.match(id, /^social-[a-z0-9-]+$/);
  }
});

test('the environment wins, and Secret Manager is not contacted', async () => {
  const sm = fakeSecrets({ [SECRET]: 'from-secret-manager' });
  const creds = createCredentials({ env: { [NAME]: FAKE }, readSecret: sm.readSecret });
  assert.equal(await creds.get(NAME), FAKE);
  assert.equal(await creds.describe(NAME), 'found in the environment (.env)');
  assert.deepEqual(sm.reads, []);
});

test('without the environment variable, the latest secret version is used', async () => {
  const sm = fakeSecrets({ [SECRET]: `${FAKE}\n` });
  const creds = createCredentials({ env: {}, readSecret: sm.readSecret });
  assert.equal(await creds.get(NAME), FAKE); // trailing newline from `echo` dropped
  assert.equal(await creds.describe(NAME), `found in Secret Manager (${SECRET})`);
  assert.deepEqual(sm.reads, [SECRET]); // read once, then cached
});

test('an empty environment variable does not count as set', async () => {
  const sm = fakeSecrets({ [SECRET]: FAKE });
  const creds = createCredentials({ env: { [NAME]: '' }, readSecret: sm.readSecret });
  assert.equal(await creds.get(NAME), FAKE);
});

test('missing everywhere: the error names the variable and the secret', async () => {
  for (const secrets of [{}, { [SECRET]: '' }, { [SECRET]: '\n' }]) {
    const creds = createCredentials({ env: {}, readSecret: fakeSecrets(secrets).readSecret });
    await assert.rejects(creds.get(NAME), (e) => {
      assert.ok(e instanceof CredentialError);
      assert.match(e.message, new RegExp(`${NAME} is not set, and Secret Manager secret ${SECRET} does not exist or is empty`));
      return true;
    });
    assert.match(await creds.describe(NAME), /^MISSING — /);
  }
});

test('an unreadable Secret Manager is an error naming the secret, and can be retried', async () => {
  let calls = 0;
  const readSecret = async () => {
    calls += 1;
    if (calls === 1) throw new Error('HTTP 403: Permission denied');
    return FAKE;
  };
  const creds = createCredentials({ env: {}, readSecret });
  await assert.rejects(creds.get(NAME), (e) => {
    assert.ok(e instanceof CredentialError);
    assert.match(e.message, new RegExp(`${SECRET} could not be read \\(HTTP 403: Permission denied\\)`));
    return true;
  });
  assert.equal(await creds.get(NAME), FAKE); // a failure is not cached
});

test('describe never returns the value', async () => {
  const creds = createCredentials({ env: {}, readSecret: fakeSecrets({ [SECRET]: FAKE }).readSecret });
  assert.ok(!(await creds.describe(NAME)).includes(FAKE));
  const fromEnv = createCredentials({ env: { [NAME]: FAKE }, readSecret: async () => null });
  assert.ok(!(await fromEnv.describe(NAME)).includes(FAKE));
});

test('unknown credential names are refused', async () => {
  const creds = createCredentials({ env: { NOT_A_CREDENTIAL: 'x' }, readSecret: async () => null });
  await assert.rejects(creds.get('NOT_A_CREDENTIAL'), /unknown credential/);
});

test('the Secret Manager reader decodes the payload and maps 404 to missing', async () => {
  const requests = [];
  const respond = (handler) => ({
    getClient: async () => ({
      request: async (opts) => {
        requests.push(opts.url);
        return handler();
      },
    }),
  });
  const ok = secretManagerReader({
    project: 'demo',
    auth: respond(() => ({ data: { payload: { data: Buffer.from(FAKE).toString('base64') } } })),
  });
  assert.equal(await ok(SECRET), FAKE);
  assert.equal(requests[0], `https://secretmanager.googleapis.com/v1/projects/demo/secrets/${SECRET}/versions/latest:access`);

  const httpError = (status, message) => () => {
    throw Object.assign(new Error(`Request failed with status ${status}`), {
      response: { status, data: { error: { message } } },
    });
  };
  assert.equal(await secretManagerReader({ auth: respond(httpError(404, 'not found')) })(SECRET), null);
  await assert.rejects(
    secretManagerReader({ auth: respond(httpError(403, 'Permission denied on secret')) })(SECRET),
    /HTTP 403: Permission denied on secret/
  );
  await assert.rejects(
    secretManagerReader({ auth: { getClient: async () => { throw new Error('Could not load the default credentials.\nMore'); } } })(SECRET),
    /^Error: Could not load the default credentials\. Google sign-in needs renewing: run `gcloud auth application-default login`$/m
  );
  // An expired sign-in fails at the token refresh, with an OAuth error body.
  const expired = () => {
    throw Object.assign(new Error('{"error":"invalid_grant",...}'), {
      response: { status: 400, data: { error: 'invalid_grant', error_description: 'reauth related error (invalid_rapt)' } },
    });
  };
  await assert.rejects(
    secretManagerReader({ auth: respond(expired) })(SECRET),
    /^Error: HTTP 400: reauth related error \(invalid_rapt\)\. Google sign-in needs renewing: run `gcloud auth application-default login`$/m
  );
});
