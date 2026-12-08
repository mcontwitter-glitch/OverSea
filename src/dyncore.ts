// Community (submitted / launchpad) collections render on the same page as the built-in ones (src/collection.ts).
// This module only turns the Worker's collection record + live OpenSea stats into the shapes that page expects.
// Pure helpers only (unit-tested in tests/dyncore.test.mjs); the network loaders are in src/dynload.ts.
import CFG from '../config/collections.json' with { type: 'json' };

type Stat = { volume?: number; volume_symbol?: string; sales?: number; num_owners?: number; floor_price?: number };
export const IPFS_GATEWAYS = (CFG.collections[0] as any).ipfsGateways as string[];

/** A bridge-able record: bridge listing, launchpad drop, or any record with escrows on 2+ chains. */
export function canBridgeRec(rec: any): boolean {
  return !!(rec && (rec.source === 'bridge-listing' || rec.source === 'launchpad' || ((rec.escrow || []).length && (rec.deployments || []).length > 1)));
}

/** idStart/idEnd/supply from the record (idStart defaults to 1, like the old community page). idEnd 0 = unknown. */
export function rangeOf(rec: any, chainSupply = 0): { idStart: number; idEnd: number; supply: number } {
  const idStart = Number.isInteger(rec?.idStart) ? rec.idStart : 1;
  let idEnd = Number(rec?.idEnd) || 0;
  const sup = Number(rec?.supply || rec?.maxSupply || 0);
  if (!idEnd && sup) idEnd = idStart + sup - 1;
  if (!idEnd && chainSupply) idEnd = idStart + chainSupply - 1;
  return { idStart, idEnd, supply: idEnd ? idEnd - idStart + 1 : 0 };
}

// Display-only token-standard label in the collection page header ("N chains · <label>"). Only Ohmies differs.
const STANDARD_LABEL: Record<string, string> = { ohmies: 'ERC-8004' };

/** The shape collection.ts reads from CFG.collections[], built from a Worker record. */
export function colFromRecord(rec: any, range: { idStart: number; idEnd: number; supply: number }) {
  return {
    slug: rec.slug, name: rec.name || rec.slug, description: rec.description || '', logo: rec.logo || '', banner: rec.banner || '',
    standard: STANDARD_LABEL[rec.slug] || 'ERC721', supply: range.supply, idStart: range.idStart, idEnd: range.idEnd,
    deployments: (rec.deployments || []).filter((d: any) => (CFG.chains as Record<string, unknown>)[d.chain]), // chains this site has no config for (e.g. a Solana mirror) stay on the Bridge tab
    escrow: (rec.escrow || []).filter((e: any) => (CFG.chains as Record<string, unknown>)[e.chain]).map((e: any) => ({ label: 'MultiSea bridge escrow', ...e })),
    ipfsGateways: IPFS_GATEWAYS, source: rec.source,
  };
}

/** Header numbers from OpenSea per-chain stats; same fields the built-in summary.json carries. */
export function emptySummary() {
  return { generatedAt: Date.now(), volume: {} as Record<string, number>, volumeSource: 'opensea', owners: 0, perChain: {} as Record<string, any>, floor: null as any, listedCount: null as number | null, listingsAvailable: true, listingsReason: '' };
}
export function applyStats(summary: any, stats: Record<string, Stat>) {
  const vol: Record<string, number> = {}; let owners = 0;
  for (const [chain, s] of Object.entries(stats || {})) {
    const v = s.volume || 0; const sym = (s.volume_symbol || 'ETH').replace(/^W/i, '').toUpperCase();
    if (v > 0) vol[sym] = (vol[sym] || 0) + v;
    owners += s.num_owners || 0;
    const p = summary.perChain[chain] ??= { ok: false, error: 'Reading live counts…', volume: {}, sales: 0 };
    p.volume = v > 0 ? { [sym]: v } : {}; p.sales = s.sales || 0;
  }
  summary.volume = vol; summary.generatedAt = Date.now();
  return owners;
}
