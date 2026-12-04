// The Claude API client for local social commands (SOCIAL-34): drafting
// (SOCIAL-35) and, later, ranking signals (SOCIAL-40).
//
// The key comes from ANTHROPIC_API_KEY (the environment or .env), else from
// Secret Manager secret social-anthropic-api-key, read through ADC like the
// other social credentials. CI is never granted it. It is never printed.
import Anthropic from '@anthropic-ai/sdk';
import { createCredentials, LOCAL_CREDENTIALS } from './credentials.mjs';

/** The model drafting uses (Anthropic's current default model). */
export const DRAFT_MODEL = 'claude-opus-5-5';
export const ANTHROPIC_SECRET = LOCAL_CREDENTIALS.ANTHROPIC_API_KEY;

export class AnthropicSetupError extends Error {}

/**
 * A Claude API client with the first key found among `names` (each from the
 * environment, then Secret Manager).
 * @returns {Promise<{ client: Anthropic, source: string }>}
 */
export async function anthropicClient({
  credentials = createCredentials(),
  makeClient = (apiKey) => new Anthropic({ apiKey }),
  names = ['ANTHROPIC_API_KEY'],
} = {}) {
  const tried = [];
  for (const name of names) {
    const found = await credentials.find(name);
    if (found.source !== 'missing') return { client: makeClient(found.value), source: `${found.source}, ${name}` };
    tried.push(`${name} (or Secret Manager secret ${found.secretId})`);
  }
  throw new AnthropicSetupError(`no Anthropic API key: set ${tried.join(', or ')} (see scripts/social/README.md, "Credentials")`);
}

/**
 * Check the key works and the drafting model is available. Retrieving a model
 * is free; it bills nothing.
 * @returns {Promise<{ model: string, source: string }>}
 */
export async function checkAnthropic(opts = {}) {
  const { client, source } = await anthropicClient(opts);
  try {
    const model = await client.models.retrieve(DRAFT_MODEL);
    return { model: model.display_name ?? model.id, source };
  } catch (e) {
    if (e instanceof Anthropic.AuthenticationError) {
      throw new AnthropicSetupError(`Anthropic rejected the key from ${source} (invalid or revoked); create a new one in the Anthropic Console`);
    }
    if (e instanceof Anthropic.PermissionDeniedError) {
      throw new AnthropicSetupError(`the key from ${source} is not allowed to use ${DRAFT_MODEL}`);
    }
    if (e instanceof Anthropic.NotFoundError) {
      throw new AnthropicSetupError(`model ${DRAFT_MODEL} was not found; update DRAFT_MODEL in scripts/social/anthropic.mjs`);
    }
    if (e instanceof Anthropic.APIError) throw new AnthropicSetupError(`Anthropic API error ${e.status ?? ''}: ${e.message}`);
    throw e;
  }
}
