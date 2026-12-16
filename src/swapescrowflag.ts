// Tiny sync check (no viem, no network) for whether any of a collection's chains has a swap-escrow factory configured.
import CFG from '../config/swapescrow.json';
const F = (CFG as { factories?: Record<string, string> }).factories || {};
export const swapFactory = (chain: string): string => { const a = F[chain] || ''; return /^0x[0-9a-fA-F]{40}$/.test(a) ? a : ''; };
export const swapConfigured = (chain: string) => !!swapFactory(chain);
export const swapAny = (deps: { chain: string }[] | null | undefined) => (deps || []).some(d => d && swapConfigured(d.chain));
// Cross-chain swap escrow (XSwapFactory, same address on every chain). Empty = hidden everywhere.
const XFA = String((CFG as { xchainFactory?: string }).xchainFactory || '');
export const X_EIDS: Record<string, number> = { ethereum: 30101, bnb: 30102, base: 30184, apechain: 30312, robinhood: 30416 };
export const xFactory = (): string => /^0x[0-9a-fA-F]{40}$/.test(XFA) ? XFA : '';
export const xAny = (deps: { chain: string }[] | null | undefined) => !!xFactory() && (deps || []).some(d => d && !!X_EIDS[d.chain]);
