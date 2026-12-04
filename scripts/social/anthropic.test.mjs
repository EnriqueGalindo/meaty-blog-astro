// Tests for the Anthropic key lookup and check (SOCIAL-34). No network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Anthropic from '@anthropic-ai/sdk';
import { anthropicClient, checkAnthropic, DRAFT_MODEL, ANTHROPIC_SECRET } from './anthropic.mjs';
import { CREDENTIALS, createCredentials } from './credentials.mjs';

const KEY = 'sk-ant-test-key';

test('the key is a local credential: looked up like the others, but not one CI reads', async () => {
  assert.equal(ANTHROPIC_SECRET, 'social-anthropic-api-key');
  assert.equal(Object.values(CREDENTIALS).includes(ANTHROPIC_SECRET), false);
  const fromEnv = createCredentials({ env: { ANTHROPIC_API_KEY: KEY }, readSecret: async () => assert.fail('env wins') });
  assert.deepEqual(await fromEnv.find('ANTHROPIC_API_KEY'), { value: KEY, source: 'environment', secretId: ANTHROPIC_SECRET });
  const fromSecret = createCredentials({ env: {}, readSecret: async (id) => (id === ANTHROPIC_SECRET ? `${KEY}\n` : null) });
  assert.equal((await fromSecret.find('ANTHROPIC_API_KEY')).value, KEY);
});

test('a missing key says where to put it, without calling Anthropic', async () => {
  const credentials = createCredentials({ env: {}, readSecret: async () => null });
  await assert.rejects(
    anthropicClient({ credentials, makeClient: () => assert.fail('no client without a key') }),
    /no Anthropic API key: set ANTHROPIC_API_KEY \(or Secret Manager secret social-anthropic-api-key\)/
  );
});

test('the check retrieves the drafting model with the key, and explains a rejected key', async () => {
  const credentials = createCredentials({ env: { ANTHROPIC_API_KEY: KEY }, readSecret: async () => null });
  let seen;
  const ok = await checkAnthropic({
    credentials,
    makeClient: (apiKey) => ({ models: { retrieve: async (id) => ((seen = { apiKey, id }), { id, display_name: 'Claude Opus 5.5' }) } }),
  });
  assert.deepEqual(ok, { model: 'Claude Opus 5.5', source: 'environment, ANTHROPIC_API_KEY' });
  assert.deepEqual(seen, { apiKey: KEY, id: DRAFT_MODEL });

  const rejected = new Anthropic.AuthenticationError(401, { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }, 'invalid x-api-key', new Headers());
  await assert.rejects(
    checkAnthropic({ credentials, makeClient: () => ({ models: { retrieve: async () => { throw rejected; } } }) }),
    (e) => {
      assert.match(e.message, /Anthropic rejected the key from environment, ANTHROPIC_API_KEY/);
      assert.doesNotMatch(e.message, new RegExp(KEY));
      return true;
    }
  );
});

test('a caller can list several key names; the first one found wins', async () => {
  const credentials = createCredentials({ env: { ANTHROPIC_API_KEY: KEY }, readSecret: async () => null });
  const { source } = await anthropicClient({ credentials, makeClient: () => ({}), names: ['SIGNALS_ANTHROPIC_API_KEY', 'ANTHROPIC_API_KEY'] });
  assert.equal(source, 'environment, ANTHROPIC_API_KEY');
  await assert.rejects(
    anthropicClient({ credentials: createCredentials({ env: {}, readSecret: async () => null }), names: ['SIGNALS_ANTHROPIC_API_KEY'] }),
    /set SIGNALS_ANTHROPIC_API_KEY \(or Secret Manager secret social-anthropic-signals-key\)/
  );
});
