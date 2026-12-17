// MultiSea Launchpad: drop model + DEMO data. Real drops come from the Worker (mainnet factories in config/launchpad.json,
// see src/lpchain.ts); drops in this file are demo data (clearly labeled) or local preview submissions saved in this browser.
import LP from '../config/launchpad.json';
import APP from '../config/app.json';
export type Phase = { name: string; kind: 'allowlist' | 'public'; start: number; end: number; price: number; prices?: Record<string, number>; priceUsd?: number; maxPerWallet: number; maxSupply?: number; merkleRoot?: string; allowlist?: string[]; allowCount?: number }; // prices: per-chain native price (multichain)
// supply: single-chain = that chain's edition size; multichain = unused (one shared supply, ids assigned by the Base hub).
// minted: multichain = ids whose minter picked this chain (Active here at mint; escrow copies exist on every other chain).
export type ChainAlloc = { chain: string; supply: number; minted: number; price?: number }; // price in the chain's native token (overrides public phase price)
export type Drop = {
  onchainTotal?: number; // live drops: total minted read on-chain (multichain: the Base hub's totalAssigned)
  mode?: 'single' | 'multichain' | 'ordinals'; // ordinals = paid in USDC on Base, inscribed on Bitcoin and delivered to the buyer's taproot address
  ordinals?: { priceUsdc: number | string; orderLimit: number; deliveryHours: number; feeBps: number; buyerPaysInscriptionFee?: boolean }; // multichain = one shared supply, escrow + LayerZero (MultiSeaOmniDrop)
  // multichain escrow copies: 'batched' (default) = Base queues them and sends one message per chain every batchK ids or
  // batchTMin minutes; 'at-mint' = sent with every mint. queue = demo state of the current batch on the Base hub.
  copyMode?: 'batched' | 'at-mint'; batchK?: number; batchTMin?: number; queue?: { ids: number; ageMin: number; batch: number };
  slug: string; name: string; symbol: string; creator: string; description: string; chains: ChainAlloc[];
  maxSupply: number; royaltyBps: number; reveal: 'instant' | 'delayed'; phases: Phase[]; img: string; art: string[];
  demo?: boolean; local?: boolean; remote?: boolean; addresses?: Record<string, string>; cardAddresses?: Record<string, string>; raw?: any; status?: 'pending' | 'approved' | 'rejected' | 'live'; deployed?: boolean; website?: string; x?: string; submittedAt?: string; storage?: string; metadataHost?: string; onchainStore?: 'home' | 'every'; onchainArt?: { store: 'home' | 'every'; homeChain: string }; baseURI?: string; preRevealURI?: string; payout?: string; creatorReserve?: number; nftType?: string;
  /** ERC-6551 NFT wallets chosen at launch (or turned on later in the Founder tab). */
  erc6551?: boolean;
  packs?: { packName?: string; packSymbol?: string; rarities: { name: string; weight: number; cap: number }[]; cards: { rarityId: number; weight?: number }[]; tiers: { name: string; cardsPerPack: number; guaranteedRarity: number; maxPacks: number; price?: string | number; priceUsd?: number }[] };
};
export const FEE_BPS: number = LP.platformFeeBps; // 0.5% of primary sales, paid from creator proceeds by withdraw()
export const LP_CHAINS: string[] = LP.chains;
export const MAX_PER_TX: number = LP.maxPerTx; // = MultiSeaDrop/MultiSeaOmniDrop MAX_QTY (enforced on-chain)
export const GAS_UNITS = (qty: number) => BigInt(LP.mintGasUnits.first + LP.mintGasUnits.perExtra * Math.max(0, qty - 1));
const H = 3600_000, D = 24 * H;
const img = (id: number) => `/img/lil-foots/m/${id}.webp`;
// Anchor demo times to "now" so countdowns always show a sensible state.
const t = Date.now(); const s = (ms: number) => Math.floor((t + ms) / 1000);
export const DEMO_ALLOWLIST = [...APP.adminAddresses, '0x000000000000000000000000000000000000f007'].map(a => a.toLowerCase());
export const DEMO: Drop[] = [
  { slug: 'lil-foots', name: 'LIL FOOTS', symbol: 'FOOT', creator: APP.adminAddresses[0], demo: true, status: 'live', mode: 'multichain',
    description: '4,404 tiny feet walking every chain, as ONE multichain collection: one shared supply across Base, Ethereum, ApeChain, BNB and Robinhood. Every NFT minted is Active on the chain its minter picked right away, and is also minted into MultiSea escrow on the other four in the next batch (every 50 IDs or 30 minutes). Demo drop for the MultiSea Launchpad preview: the real LIL FOOTS collection already exists, nothing here mints on-chain.',
    chains: [{ chain: 'base', supply: 0, minted: 1320, price: 0.003 }, { chain: 'ethereum', supply: 0, minted: 212, price: 0.003 }, { chain: 'apechain', supply: 0, minted: 590, price: 50 }, { chain: 'bnb', supply: 0, minted: 541, price: 0.01 }, { chain: 'robinhood', supply: 0, minted: 455, price: 0.003 }],
    copyMode: 'batched', batchK: 50, batchTMin: 30, queue: { ids: 31, ageMin: 12, batch: 63 },
    maxSupply: 4404, royaltyBps: 500, reveal: 'instant', img: img(2396), art: [2396, 1858, 3958, 4356, 4088, 1, 777, 4404].map(img),
    phases: [
      { name: 'Foot holders', kind: 'allowlist', start: s(-3 * D), end: s(-1 * D), price: 0, maxPerWallet: 1, allowlist: DEMO_ALLOWLIST, allowCount: 491 },
      { name: 'Allowlist', kind: 'allowlist', start: s(-1 * D), end: s(-2 * H), price: 0.002, prices: { apechain: 35, bnb: 0.007 }, maxPerWallet: 3, allowlist: DEMO_ALLOWLIST, allowCount: 1250 },
      { name: 'Public', kind: 'public', start: s(-2 * H), end: s(1 * D + 14 * H + 23 * 60_000), price: 0.003, maxPerWallet: 10 },
    ] },
  { slug: 'lil-foots-robinhood', name: 'LIL FOOTS: Robinhood Steps', symbol: 'STEP', creator: APP.adminAddresses[0], demo: true, status: 'approved',
    description: 'Demo upcoming drop on Robinhood Chain (chain id 4663).', chains: [{ chain: 'robinhood', supply: 1000, minted: 0 }],
    maxSupply: 1000, royaltyBps: 500, reveal: 'delayed', img: img(3958), art: [3958, 12, 345, 2222].map(img),
    phases: [{ name: 'Allowlist', kind: 'allowlist', start: s(2 * D + 5 * H), end: s(3 * D), price: 0.0015, maxPerWallet: 2, allowlist: DEMO_ALLOWLIST, allowCount: 600 }, { name: 'Public', kind: 'public', start: s(3 * D), end: 0, price: 0.0025, maxPerWallet: 5 }] },
  { slug: 'lil-foots-eth-genesis', name: 'LIL FOOTS: Ethereum Genesis', symbol: 'GFOOT', creator: APP.adminAddresses[0], demo: true, status: 'live',
    description: 'Demo ended drop on Ethereum (sold out).', chains: [{ chain: 'ethereum', supply: 404, minted: 404 }],
    maxSupply: 404, royaltyBps: 500, reveal: 'instant', img: img(1858), art: [1858, 99, 404, 1000].map(img),
    phases: [{ name: 'Public', kind: 'public', start: s(-20 * D), end: s(-18 * D), price: 0.01, maxPerWallet: 5 }] },
];
// ---- local preview submissions (browser only; the real flow POSTs /launchpad/submit to the Worker) ----
const KEY = 'multisea-lp-preview';
export const localDrops = (): Drop[] => { try { return JSON.parse(localStorage.getItem(KEY) || '[]'); } catch { return []; } };
export const saveLocal = (l: Drop[]) => localStorage.setItem(KEY, JSON.stringify(l));
export const isLocalHost = () => /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname);
export const allDrops = () => [...DEMO, ...localDrops().filter(d => d.status === 'approved' || d.status === 'live')];
export const findDrop = (slug: string) => allDrops().find(d => d.slug === slug) || localDrops().find(d => d.slug === slug);
// ---- state helpers ----
export const nowS = () => Math.floor(Date.now() / 1000);
export const minted = (d: Drop) => d.onchainTotal ?? d.chains.reduce((a, c) => a + c.minted, 0);
export function activePhase(d: Drop): number { const n = nowS(); return d.phases.findIndex(p => n >= p.start && (!p.end || n < p.end)); }
export function nextPhase(d: Drop): number { const n = nowS(); return d.phases.findIndex(p => p.start > n); }
// Worker drops that are approved but have no contract verified on-chain yet (no 'live' marking) are "Coming soon":
// no phase status, no countdown, mint disabled. Demo data and browser-only previews keep their own labels.
export const comingSoon = (d: Drop) => !d.demo && !d.local && !d.deployed;
export function dropState(d: Drop): 'live' | 'upcoming' | 'ended' {
  if (minted(d) >= d.maxSupply) return 'ended';
  if (activePhase(d) >= 0) return 'live';
  return nextPhase(d) >= 0 ? 'upcoming' : 'ended';
}
export function countdown(toS: number) {
  let x = Math.max(0, toS - nowS()); const d = Math.floor(x / 86400); x %= 86400; const h = Math.floor(x / 3600); x %= 3600; const m = Math.floor(x / 60); const sec = x % 60;
  return { d, h, m, s: sec, text: d ? `${d}d ${h}h ${m}m` : h ? `${h}h ${m}m ${sec}s` : `${m}m ${sec}s` };
}
export const pct = (a: number, b: number) => (b ? Math.min(100, (a / b) * 100) : 0);
// ---- multichain (escrow) helpers ----
export const isMulti = (d: Drop) => d.mode === 'multichain';
/** Price of phase p on chain k in k's native token. */
export function priceOn(d: Drop, p: Phase, k: string) { const c = d.chains.find(x => x.chain === k); if (p.prices?.[k] != null) return p.prices[k]; return p.kind === 'public' && c?.price != null ? c.price : p.price; }
// LayerZero V2 fee ESTIMATES in USD per message (fork quotes, 2 DVNs, Oct 17 2026: foot-wallets FORK_DRYRUN.md). Real fees come
// from escrow.quoteMove() / quoteFanout() / quoteRequest().
const LZ = LP.lzEstUsd as unknown as Record<string, Record<string, number>> & { requestExtra: number; requestExtraBatched: number };
export function lzUsd(src: string, dst: string) { return LZ[src]?.[dst] ?? 0.27; }
export const HUB: string = LP.hubChain;
/** One leg of the cross-chain work a multichain mint triggers. */
export type Leg = { kind: 'request' | 'confirm' | 'copy' | 'share'; from: string; to: string; usd: number };
/** Every LayerZero message one mint of `qty` on `origin` sends (default model: escrow copies on every other chain at mint).
 *  Base (hub) mints: 1 COPY per other chain. Other chains: REQUEST to Base, CONFIRM back, COPY to the 3 remaining chains.
 *  One message per destination carries all `qty` ids (batched); extra ids only add destination gas. */
export function mintLegs(d: Drop, origin: string, qty = 1): Leg[] {
  if (isBatched(d)) return batchedLegs(d, origin, qty);
  const per = (to: string) => (qty - 1) * (to === 'ethereum' ? LP.perIdLzUsd.ethereum : LP.perIdLzUsd.other);
  const others = d.chains.map(c => c.chain).filter(k => k !== HUB && k !== origin);
  const legs: Leg[] = [];
  if (origin !== HUB) {
    legs.push({ kind: 'request', from: origin, to: HUB, usd: lzUsd(origin, HUB) + LZ.requestExtra });
    legs.push({ kind: 'confirm', from: HUB, to: origin, usd: lzUsd(HUB, origin) + per(origin) });
  }
  for (const k of others) legs.push({ kind: 'copy', from: HUB, to: k, usd: lzUsd(HUB, k) + per(k) });
  return legs;
}
export const legsUsd = (l: Leg[]) => l.reduce((a, x) => a + x.usd, 0);
// ---- BATCHED escrow copies (default) ----
export const BATCH = LP.batch;
export const isBatched = (d: Drop) => isMulti(d) && (d.copyMode ?? BATCH.defaultMode) === 'batched';
export const batchK = (d: Drop) => d.batchK ?? BATCH.defaultK;
export const batchT = (d: Drop) => d.batchTMin ?? BATCH.defaultTMin;
const perIdUsd = (k: string) => (k === 'ethereum' ? LP.perIdLzUsd.ethereum : LP.perIdLzUsd.other);
/** Copy-pool share per NFT (USD): one K-id batch message from Base to every other chain, / K, + buffer. Mirrors
 *  MultiSeaOmniEscrow.quoteBatchShare. Real value comes from the contract; this is the Oct 17 quote table. */
export function batchShareUsd(d: Drop) {
  const k = batchK(d); const dst = d.chains.map(c => c.chain).filter(x => x !== HUB);
  return dst.reduce((a, x) => a + lzUsd(HUB, x) / k + ((k - 1) / k) * perIdUsd(x), 0) * (1 + BATCH.shareBufferBps / 10_000);
}
/** BATCHED: Base mints pay only the pool share; other chains also pay REQUEST + CONFIRM (so the NFT is Active right away). */
export function batchedLegs(d: Drop, origin: string, qty = 1): Leg[] {
  const legs: Leg[] = [];
  if (origin !== HUB) {
    legs.push({ kind: 'request', from: origin, to: HUB, usd: lzUsd(origin, HUB) + LZ.requestExtraBatched });
    legs.push({ kind: 'confirm', from: HUB, to: origin, usd: lzUsd(HUB, origin) + (qty - 1) * perIdUsd(origin) });
  }
  legs.push({ kind: 'share', from: HUB, to: HUB, usd: batchShareUsd(d) * qty });
  return legs;
}
/** Demo: where the current batch stands after a mint of qty (ids left until K, minutes left until T). */
export function batchEta(d: Drop, qty = 0) {
  const q = d.queue ?? { ids: 0, ageMin: 0, batch: 1 }; const k = batchK(d), t = batchT(d);
  const ids = q.ids + qty;
  return { ids, k, t, mintsLeft: Math.max(0, k - ids), minLeft: Math.max(0, t - q.ageMin), full: ids >= k, batch: q.batch };
}
export const lzEta = (src: string, dst: string) => (src === 'ethereum' || dst === 'ethereum' ? '≈ 3-5 min' : '≈ 1-3 min');
export const MOVE_FEE_USD: number = LP.moveFeeUsd;
export const MOVE_GAS_UNITS = BigInt(LP.moveGasUnits);
// Origin-chain gas: Base AT_MINT also sends the 4 COPY messages in the minter's tx; Base BATCHED only queues them (a mint that
// completes a batch also flushes it, ≈ +1.3M gas once per K ids, not included); other chains send 1 REQUEST.
export const OMNI_GAS_UNITS = (qty: number, hub: boolean, batched = false) => { const g = hub ? (batched ? LP.omniMintGasUnits.hubBatched : LP.omniMintGasUnits.hub) : LP.omniMintGasUnits.remote; return BigInt(g.first + g.perExtra * Math.max(0, qty - 1)); };
// Demo "your NFTs" in a multichain drop (in-memory; a move just flips the Active chain after a short fake delay).
export type Held = { id: number; active: string; moving?: string; minting?: number; queued?: boolean }; // minting: demo step 1-4 of a pending mint
const HKEY = 'multisea-lp-held';
export const demoHeld = (): Held[] => { try { const h = JSON.parse(sessionStorage.getItem(HKEY) || 'null'); if (Array.isArray(h)) return h; } catch {} return [{ id: 2396, active: 'base' }, { id: 1858, active: 'apechain' }, { id: 3958, active: 'robinhood' }]; };
export const saveHeld = (h: Held[]) => sessionStorage.setItem(HKEY, JSON.stringify(h));
