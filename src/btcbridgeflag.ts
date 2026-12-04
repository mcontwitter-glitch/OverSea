// Tiny sync check (no viem, no network) for whether any of a collection's chains has the Bitcoin bridge configured.
import CFG from '../config/btcbridge.json';
const CHAINS = ['ethereum', 'base', 'bnb', 'robinhood', 'apechain'];
export const btcConfigured = (chain: string) => CHAINS.includes(chain) && !!(CFG.factories as Record<string, string>)[chain] && !!(CFG.coordinatorApi as Record<string, string>)[chain];
export const btcAny = (deps: { chain: string }[]) => deps.some(d => btcConfigured(d.chain));
