// `pnpm social:check-anthropic` (SOCIAL-34): check the Anthropic API key
// works, without spending anything (it retrieves the drafting model's details).
import { SecretReadError, CredentialError } from './credentials.mjs';
import { AnthropicSetupError, DRAFT_MODEL, checkAnthropic } from './anthropic.mjs';

try {
  const { model, source } = await checkAnthropic();
  console.log(`social:check-anthropic: the key (${source}) works; ${model} (${DRAFT_MODEL}) is available.`);
} catch (e) {
  if (!(e instanceof AnthropicSetupError) && !(e instanceof SecretReadError) && !(e instanceof CredentialError)) throw e;
  console.error(`social:check-anthropic: ${e.message}`);
  process.exit(1);
}
