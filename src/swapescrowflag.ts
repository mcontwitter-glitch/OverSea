// Tiny sync check (no viem, no network) for whether any of a collection's chains has a swap-escrow factory configured.
import CFG from '../config/swapescrow.json';
const F = (CFG as { factories?: Record<string, string> }).factories || {};
export const swapFactory = (chain: string): string => { const a = F[chain] || ''; return /^0x[0-9a-fA-F]{40}$/.test(a) ? a : ''; };
export const swapConfigured = (chain: string) => !!swapFactory(chain);
export const swapAny = (deps: { chain: string }[] | null | undefined) => (deps || []).some(d => d && swapConfigured(d.chain));
