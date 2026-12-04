// `pnpm signals:rank [--dry-run]` (SOCIAL-40): score the unscored signals of
// the last two days with Claude. Logic: ./rank.mjs.
//
// Run by the Signals collect workflow right after collecting. The key is
// SIGNALS_ANTHROPIC_API_KEY (Secret Manager social-anthropic-signals-key, which
// runs on main may read), or locally the drafting key ANTHROPIC_API_KEY.
// --dry-run scores and prints, and writes nothing (it still calls Claude).
import { CredentialError, SecretReadError } from '../social/credentials.mjs';
import { AnthropicSetupError, anthropicClient } from '../social/anthropic.mjs';
import { RANK_MODEL, RankError, pillars, rankStore, rankSystem } from './rank.mjs';
import { gcsSignalsStore } from './store.mjs';

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
if (args.some((a) => a !== '--dry-run')) {
  console.error('usage: pnpm signals:rank [--dry-run]');
  process.exit(2);
}

try {
  const real = gcsSignalsStore();
  const written = new Map();
  const store = dryRun ? { ...real, write: async (n, v) => void written.set(n, v) } : real;
  const { client, source } = await anthropicClient({ names: ['SIGNALS_ANTHROPIC_API_KEY', 'ANTHROPIC_API_KEY'] });
  const system = rankSystem(await pillars());
  console.log(`signals:rank: scoring with ${RANK_MODEL} (key from ${source})…`);
  const r = await rankStore({ store, client, system, log: (m) => console.log(`signals:rank: ${m}`) });
  console.log(`signals:rank: scored ${r.scored}, ${r.left} left, about $${r.cost.toFixed(3)}${dryRun ? ' (dry run: nothing written)' : ''}.`);
  if (dryRun) {
    const all = [...written.values()].flat().filter((i) => i.score !== undefined).sort((a, b) => b.score - a.score);
    for (const i of all.slice(0, 12)) console.log(`  ${String(i.score).padStart(3)} ${i.kind.padEnd(10)} [${i.source}] ${i.title}\n      ${i.reason}`);
  }
} catch (e) {
  if (![RankError, AnthropicSetupError, CredentialError, SecretReadError].some((c) => e instanceof c)) throw e;
  console.error(`signals:rank: ${e.message}`);
  process.exit(1);
}
