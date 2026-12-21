// Cross-chain NFT swap escrow (XSwapFactory / XSwapHub / XSwapVault, nft-swap-escrow/src/xchain). UNAUDITED.
// Hidden unless config/swapescrow.json "xchainFactory" is set (one address on every chain, CREATE2).
// Hub = home chain with the token and pool; vaults = deposit points on each chain. Messages go over LayerZero V2.
import { createWalletClient, custom, formatUnits, parseUnits, parseAbi, keccak256, toHex, type Hex } from 'viem';
import CFG from '../config/collections.json';
import { wallet, readClient, bulkClient, ensureChain, vchain, friendly, onWallet } from './wallet';
import { esc, short } from './gx';
import { ipfsPath, decodeDataJson } from './datauri';
import { THIRDWEB_CLIENT_ID } from './embedded';
import { xFactory, X_EIDS } from './swapescrowflag';
import { thumbSlot, hydrateThumbs } from './nftthumb';
import { usdRates } from './shell';

// ---- Polynium DLMM (Liquidity Book v2.2 fork on Robinhood Chain): buy the 404 token with ETH ----
const POLY_CHAIN = 'robinhood';
const POLY_FACTORY = '0x54cF40D38301B898A9F810FF56695F2f41f5A79a' as Hex;
const POLY_ROUTER = '0xC451Ab41cfdFF232223DfAc5cd7Bcb5fb9A0EBA3' as Hex;
const POLY_WETH = '0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73' as Hex;
const POLY_V22 = 3; // LBRouter Version enum: V1 = 0, V2 = 1, V2_1 = 2, V2_2 = 3 (Polynium quoter reports 3)
const POLY_GAS = 300_000n; // swapExactNATIVEForTokens estimates ~193k gas; leaves room for bin crossings
const PF = parseAbi(['function getAllLBPairs(address tokenX, address tokenY) view returns ((uint16 binStep, address LBPair, bool createdByOwner, bool ignoredForRouting)[])']);
const PP = parseAbi([
  'function getTokenX() view returns (address)', 'function getBinStep() view returns (uint16)', 'function getReserves() view returns (uint128 reserveX, uint128 reserveY)',
  'function getSwapOut(uint128 amountIn, bool swapForY) view returns (uint128 amountInLeft, uint128 amountOut, uint128 fee)',
  'function getSwapIn(uint128 amountOut, bool swapForY) view returns (uint128 amountIn, uint128 amountOutLeft, uint128 fee)',
]);
const PR = parseAbi([
  'struct Path { uint256[] pairBinSteps; uint8[] versions; address[] tokenPath; }',
  'function swapExactNATIVEForTokens(uint256 amountOutMin, Path path, address to, uint256 deadline) payable returns (uint256 amountOut)',
]);
type Poly = { pair: Hex; binStep: number; swapForY: boolean; reserveTok: bigint };
/** Active Polynium pool for (token, WETH) on Robinhood Chain with the most token reserve, or null. */
async function findPolyPool(token: Hex): Promise<Poly | null> {
  const pc = readClient(POLY_CHAIN);
  const list = await pc.readContract({ address: POLY_FACTORY, abi: PF, functionName: 'getAllLBPairs', args: [token, POLY_WETH] });
  let best: Poly | null = null;
  for (const p of list) {
    if (!p.LBPair || lc(p.LBPair) === ZERO) continue;
    try {
      const [x, res] = await Promise.all([
        pc.readContract({ address: p.LBPair, abi: PP, functionName: 'getTokenX' }),
        pc.readContract({ address: p.LBPair, abi: PP, functionName: 'getReserves' }),
      ]);
      const tokenIsX = lc(x) === lc(token);
      const reserveTok = tokenIsX ? res[0] : res[1];
      if (reserveTok <= 0n) continue;
      // Buying the token: swapForY = true means X -> Y, so it is true only when the token is Y.
      if (!best || reserveTok > best.reserveTok) best = { pair: p.LBPair, binStep: Number(p.binStep), swapForY: !tokenIsX, reserveTok };
    } catch {}
  }
  return best;
}
const U128_MAX = (1n << 128n) - 1n;
// Accepts "0.02", ".02", "0,02" (comma decimal on many phone keyboards) and spaces; rejects signs, exponents, extra separators.
const parseEthIn = (s: string): bigint | null => {
  let t = (s || '').replace(/\s+/g, '');
  if (t.includes(',') && !t.includes('.')) t = t.replace(',', '.');
  if (!/^\d*\.?\d*$/.test(t) || !/\d/.test(t)) return null;
  if ((t.split('.')[1] || '').length > 18) return null; // more precision than wei
  try { const v = parseUnits(t, 18); return v > 0n && v <= U128_MAX ? v : null; } catch { return null; }
};
// ETH amount rounded UP to 6 decimals, so a preset never buys less than quoted.
// ETH amount rounded DOWN to 6 decimals (for Max: never more than the balance allows).
const ethFloorStr = (v: bigint) => { const [x, y = ''] = formatUnits(v / 10n ** 12n * 10n ** 12n, 18).split('.'); return x + '.' + (y + '000000').slice(0, 6); };
const ethStr = (v: bigint) => { const q = 10n ** 12n; const u = (v + q - 1n) / q * q; const [x, y = ''] = formatUnits(u, 18).split('.'); return x + '.' + (y + '000000').slice(0, 6); };
const usdOf = (v: bigint, px: number | null) => px ? ' <em>≈ $' + (Number(formatUnits(v, 18)) * px).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + '</em>' : '';


type Dep = { chain: string; address: string };
const chains = CFG.chains as Record<string, { name: string; chainId: number; native: string; explorer: string }>;
const ZERO = '0x0000000000000000000000000000000000000000';
const MAX_UNITS = 20;
const XF = parseAbi([
  'function vaultOfCollection(address) view returns (address)',
  'function predictHub(uint32 hubEid, address founder, bytes32 key) view returns (address)',
  'function creationFee() view returns (uint256)',
  'function isCollectionAdmin(address collection, address account) view returns (bool)',
  'function createHub((bytes32 key, uint256 nftSupply, address fallbackRoyalty, string name, string symbol, string contractURI, address localCollection) a) payable returns (address hub, address vault)',
  'function createVault(uint32 hubEid, bytes32 hubKey, address collection) payable returns (address)',
]);
const XV = parseAbi([
  'function hub() view returns (address)', 'function hubEid() view returns (uint32)', 'function is1155() view returns (bool)', 'function founder() view returns (address)',
  'function quoteSell(uint256 units) view returns (uint256)', 'function quoteFounderDeposit(uint256 units) view returns (uint256)',
  'function sell(uint256[] ids, uint256[] amounts, address hubRecipient) payable', 'function founderDeposit(uint256[] ids, uint256[] amounts) payable',
  'function owedCount(address) view returns (uint256)', 'function claimOwed(address to, uint256 max)',
]);
const XHUBF = parseAbi(['function founder() view returns (address)']);
const XH = parseAbi([
  'function token() view returns (address)', 'function tokensPerNFT() view returns (uint256)', 'function nftSupply() view returns (uint256)', 'function totalUnits() view returns (uint256)',
  'function allSpokes() view returns (uint32[] eids, address[] vaults, address[] collections, bool[] is1155s, uint256[] units)',
  'function quoteBuy(uint32 eid, uint256 units) view returns (uint256)', 'function quoteBuyAny(uint256 units) view returns (uint256)',
  'function buyQuote(uint256 units) view returns (uint256 cost, uint256 fee)', 'function sellQuote(uint256 units) view returns (uint256 payout, uint256 fee)',
  'function buy(uint32 eid, uint256 units, address to, uint256 maxIn) payable',
]);
const ERC20 = parseAbi(['function symbol() view returns (string)', 'function balanceOf(address) view returns (uint256)', 'function allowance(address,address) view returns (uint256)', 'function approve(address,uint256) returns (bool)']);
const NFT = parseAbi(['function isApprovedForAll(address,address) view returns (bool)', 'function setApprovalForAll(address,bool)']);

const lc = (a?: string | null) => (a || '').toLowerCase();
const isAddr = (a: string) => /^0x[0-9a-fA-F]{40}$/.test(a);
const chainOfEid = (eid: number) => Object.keys(X_EIDS).find(k => X_EIDS[k] === eid) || '';
const ft = (v: bigint | null | undefined, max = 2) => v == null ? '-' : Number(formatUnits(v, 18)).toLocaleString(undefined, { maximumFractionDigits: max });
const nat = (k: string, v: bigint | null | undefined) => v == null ? '-' : Number(formatUnits(v, 18)).toPrecision(4) + ' ' + (chains[k]?.native || '');
// Native-coin check (gas + LayerZero fee). Wallets such as Rabby report a tx the account can't pay for as a vague
// "RPC Request failed", which reads like a network outage, so check the balance ourselves and say what is missing.
const GAS_UNITS = 700_000n; // a cross-chain buy/sell uses ~450-470k gas; leaves room for the estimate + price drift
const natAmt = (v: bigint) => { const n = Number(formatUnits(v, 18)); return n > 0 && n < 0.0001 ? n.toPrecision(2) : n.toLocaleString(undefined, { maximumFractionDigits: 5 }); };
const nativeSym = (k: string) => chains[k]?.native || 'ETH';
async function nativeShort(k: string, who: Hex, value: bigint, gasUnits: bigint = GAS_UNITS): Promise<{ bal: bigint; need: bigint } | null> {
  const pc = readClient(k);
  const [bal, gp] = await Promise.all([pc.getBalance({ address: who }).catch(() => null), pc.getGasPrice().catch(() => 0n)]);
  if (bal == null) return null; // RPC hiccup: don't block, the simulation / wallet will report it
  const need = value + gasUnits * gp;
  return bal < need ? { bal, need } : null;
}
function shortMsg(k: string, value: bigint, s: { bal: bigint; need: bigint }, what?: string): string {
  const sym = nativeSym(k);
  return 'Not enough ' + sym + ' on ' + chains[k]?.name + ' — need ~' + natAmt(s.need) + ' ' + sym + ' for ' + (what || (value > 0n ? 'LayerZero fee + gas' : 'gas')) + ', you have ' + natAmt(s.bal) + ' ' + sym + '.';
}
const lzLink = (h: string) => ' <a href="https://layerzeroscan.com/tx/' + esc(h) + '" target="_blank" rel="noopener">LayerZero Scan ↗</a>';
const txLink = (k: string, h: string) => chains[k]?.explorer ? ' <a href="' + esc(chains[k].explorer) + '/tx/' + esc(h) + '" target="_blank" rel="noopener">Tx ↗</a>' : '';
const cname = (k: string) => esc(chains[k]?.name || k);
function me(): Hex { const a = wallet.address as Hex | undefined; if (!a || !wallet.provider) throw new Error('Connect your wallet first.'); return a; }

async function send(k: string, req: { address: Hex; abi: any; functionName: string; args?: any[]; value?: bigint }, o: { gasUnits?: bigint; lowWhat?: string } = {}): Promise<Hex> {
  const account = me(); await ensureChain(k);
  // Slow wallets (WalletConnect, Coinbase Wallet, mobile in-app browsers) can report the old chain for a moment after a switch;
  // viem would then refuse with "chain mismatch". Wait briefly until the wallet reports the target chain.
  const wantId = chains[k]?.chainId;
  for (let i = 0; i < 12 && wallet.provider; i++) {
    const id = await wallet.provider.request({ method: 'eth_chainId' }).then((v: any) => parseInt(String(v), /^0x/i.test(String(v)) ? 16 : 10)).catch(() => null);
    if (id == null || id === wantId) break;
    await new Promise(r => setTimeout(r, 300));
  }
  const pc = readClient(k);
  const value = req.value ?? 0n;
  const low = await nativeShort(k, account, value, o.gasUnits);
  if (low) throw Object.assign(new Error(shortMsg(k, value, low, o.lowWhat)), { kind: 'stale' });
  await pc.simulateContract({ ...req, account } as any);
  let gas: bigint | undefined;
  try { gas = (await pc.estimateContractGas({ ...req, account } as any)) * 13n / 10n; } catch {}
  const hash = await createWalletClient({ chain: vchain(k), transport: custom(wallet.provider) }).writeContract({ ...req, account, chain: vchain(k), ...(gas ? { gas } : {}) } as any);
  const rc = await pc.waitForTransactionReceipt({ hash, timeout: 180_000 });
  if (rc?.status !== 'success') throw new Error('Transaction reverted.');
  return hash;
}

/** "12, 40" (721) or "12:3, 40" (1155) -> ids + amounts; units = NFTs/copies. */
function parseIds(s: string, is1155: boolean): { ids: bigint[]; amounts: bigint[]; units: number; err: string } {
  const ids: bigint[] = [], amounts: bigint[] = []; let units = 0;
  for (const part of s.split(/[\s,]+/).filter(Boolean)) {
    const m = /^(\d{1,30})(?::(\d{1,6}))?$/.exec(part);
    if (!m) return { ids: [], amounts: [], units: 0, err: 'Bad entry: ' + part };
    const a = m[2] ? Number(m[2]) : 1;
    if (!is1155 && a !== 1) return { ids: [], amounts: [], units: 0, err: 'ERC-721: one per id' };
    if (a < 1) return { ids: [], amounts: [], units: 0, err: 'Amount must be 1 or more' };
    if (ids.some(x => x === BigInt(m[1]))) return { ids: [], amounts: [], units: 0, err: 'Duplicate id ' + m[1] };
    ids.push(BigInt(m[1])); amounts.push(BigInt(a)); units += a;
  }
  if (units > MAX_UNITS) return { ids, amounts, units, err: 'Max ' + MAX_UNITS + ' per transaction' };
  return { ids, amounts: is1155 ? amounts : [], units, err: '' };
}

// ------------------------------------------------------------------ discovery

export type XRef = { chain: string; collection: Hex; vault: Hex; hub: Hex; hubChain: string; is1155: boolean };

/** Vaults for this collection's chains (factory configured AND vaultOfCollection != 0), all linked to one hub. */
export async function findXRefs(deps: Dep[] | null | undefined): Promise<XRef[]> {
  const f = xFactory() as Hex; if (!f) return [];
  const out = await Promise.all((deps || []).filter(d => d?.address && X_EIDS[d.chain] && chains[d.chain]).map(async d => {
    try {
      const pc = readClient(d.chain);
      const v = await pc.readContract({ address: f, abi: XF, functionName: 'vaultOfCollection', args: [d.address as Hex] }) as string;
      if (!v || lc(v) === ZERO) return null;
      const [hub, eid, i1155] = await Promise.all([
        pc.readContract({ address: v as Hex, abi: XV, functionName: 'hub' }), pc.readContract({ address: v as Hex, abi: XV, functionName: 'hubEid' }), pc.readContract({ address: v as Hex, abi: XV, functionName: 'is1155' })]);
      const hubChain = chainOfEid(Number(eid)); if (!hubChain || !chains[hubChain]) return null;
      return { chain: d.chain, collection: d.address as Hex, vault: v as Hex, hub: hub as Hex, hubChain, is1155: !!i1155 } as XRef;
    } catch { return null; }
  }));
  const refs = out.filter(Boolean) as XRef[];
  return refs.filter(r => lc(r.hub) === lc(refs[0]?.hub));
}

export async function xFounderAccess(deps: Dep[] | null | undefined): Promise<boolean> {
  const who = wallet.address as Hex | undefined; const f = xFactory() as Hex; if (!who || !f) return false;
  const hits = await Promise.all((deps || []).filter(d => d?.address && X_EIDS[d.chain] && chains[d.chain]).map(d =>
    readClient(d.chain).readContract({ address: f, abi: XF, functionName: 'isCollectionAdmin', args: [d.address as Hex, who] }).then(Boolean).catch(() => false)));
  return hits.some(Boolean);
}

// ------------------------------------------------------------------ Token tab panel

export function mountXTokenPanel(el: HTMLElement | null, refs: XRef[]) {
  if (!el || !refs.length) return;
  const hubChain = refs[0].hubChain, hub = refs[0].hub;
  const S = {
    token: null as Hex | null, symbol: 'TOKEN', tpn: null as bigint | null, total: 0n, supply: 0n, bal: null as bigint | null, allow: null as bigint | null,
    spokes: [] as { chain: string; eid: number; units: bigint }[], owed: new Map<string, number>(),
    sChain: refs[0].chain, sIds: '', sTo: '', sFee: null as bigint | null, sApproved: null as boolean | null,
    bUnits: '1', bDest: 'any', bTo: '', bFee: null as bigint | null, bCost: null as bigint | null,
    busy: false, msg: '', loaded: false, img: '', imgFor: '',
    // UI-only state (the swap itself still reads sIds / bUnits / bDest / sChain above).
    tab: 'sell' as 'sell' | 'buy' | 'foot', picked: new Map<string, Map<number, number>>(), manual: new Map<string, string>(), manualOpen: false, userChain: false,
    owned: new Map<string, Map<number, number> | null>(), ownedFor: '', ownedBusy: false,
    // Native coin (ETH / BNB / APE) the wallet holds on each swap chain, and that chain's gas price.
    nativeBal: new Map<string, bigint | null>(), gasPrice: new Map<string, bigint>(),
    // Polynium "Buy <token>" tab (only when an active Polynium pool exists for the token on Robinhood Chain).
    poly: null as Poly | null, polyFor: '', pEth: '', pOut: null as bigint | null, pLeft: 0n, pQuotedFor: '',
    pOneEth: null as bigint | null, pOneCost: null as bigint | null, pTopUp: false, ethUsd: null as number | null,
  };
  /** UI check: the shortfall message when the wallet can't pay `value` + gas on chain k (null = fine / unknown). */
  const nativeWarn = (k: string, value: bigint | null): { msg: string; label: string } | null => {
    if (!wallet.address || value == null) return null;
    const bal = S.nativeBal.get(k); if (bal == null) return null;
    const need = value + GAS_UNITS * (S.gasPrice.get(k) ?? 0n);
    if (bal >= need) return null;
    return { msg: shortMsg(k, value, { bal, need }), label: 'Not enough ' + nativeSym(k) + ' on ' + (chains[k]?.name || k) };
  };
  const warnHtml = (w: { msg: string } | null) => w ? '<p class="x4err x4nativewarn" role="alert">' + esc(w.msg) + '</p>' : '';
  const loadNative = async () => {
    const who = wallet.address as Hex | undefined;
    if (!who) { S.nativeBal.clear(); return; }
    await Promise.all([...new Set(refs.map(r => r.chain))].map(async k => {
      const pc = readClient(k);
      const [b, g] = await Promise.all([pc.getBalance({ address: who }).catch(() => null), pc.getGasPrice().catch(() => null)]);
      S.nativeBal.set(k, b); if (g != null) S.gasPrice.set(k, g);
    }));
  };
  const ref = (k: string) => refs.find(r => r.chain === k);
  const chainRank = (k: string) => { const i = ORDER.indexOf(k); return i < 0 ? 99 : i; };
  const refChains = [...refs].sort((a, b) => (a.chain === hubChain ? -1 : b.chain === hubChain ? 1 : chainRank(a.chain) - chainRank(b.chain)));
  // Collection behind these vaults (for the header logo and thumbnail slug).
  const COLS = ((CFG as any).collections || []) as { slug: string; name: string; deployments: Dep[] }[];
  const COLI = COLS.find(c => (c.deployments || []).some(d => refs.some(r => r.chain === d.chain && lc(d.address) === lc(r.collection))));
  const colName = COLI?.name || 'Collection';
  const colSlug = COLI?.slug || '';
  const chainLogo = (k: string) => '<img class="x4cl" src="' + import.meta.env.BASE_URL + 'logos/' + esc(k) + '.svg" alt="" width="16" height="16">';

  const load = async () => {
    const pc = readClient(hubChain), who = wallet.address as Hex | undefined;
    try {
      const [tok, tpn, total, supply, sp] = await Promise.all(['token', 'tokensPerNFT', 'totalUnits', 'nftSupply', 'allSpokes'].map(fn => pc.readContract({ address: hub, abi: XH, functionName: fn as any } as any))) as any[];
      S.token = tok; S.tpn = tpn; S.total = total; S.supply = supply;
      S.spokes = (sp[0] as number[]).map((e, i) => ({ chain: chainOfEid(Number(e)), eid: Number(e), units: sp[4][i] as bigint })).filter(x => x.chain);
      S.symbol = String(await pc.readContract({ address: tok, abi: ERC20, functionName: 'symbol' }).catch(() => 'TOKEN'));
      if (who) {
        S.bal = await pc.readContract({ address: tok, abi: ERC20, functionName: 'balanceOf', args: [who] }) as bigint;
        S.allow = await pc.readContract({ address: tok, abi: ERC20, functionName: 'allowance', args: [who, hub] }) as bigint;
        await Promise.all(refs.map(async r => { const n = await readClient(r.chain).readContract({ address: r.vault, abi: XV, functionName: 'owedCount', args: [who] }).catch(() => 0n); S.owed.set(r.chain, Number(n)); }));
      } else { S.bal = null; S.allow = null; }
    } catch (e) { S.msg = '<span class="err">' + esc(friendly(e, hubChain)) + '</span>'; }
    if (S.token && S.imgFor !== S.token) { S.imgFor = S.token; loadImg(S.token).catch(() => {}); }
    if (S.token && hubChain === POLY_CHAIN && S.polyFor !== S.token) {
      S.polyFor = S.token;
      findPolyPool(S.token).then(p => { S.poly = p; if (!p && S.tab === 'foot') S.tab = 'buy'; if (p) { usdRates().then(r => { S.ethUsd = r?.ETH ?? null; draw(); }).catch(() => {}); polyQuote(); } draw(); }).catch(() => { S.polyFor = ''; });
    }
    S.loaded = true; await quote();
    loadOwned();
  };
  /** The connected wallet's NFTs of this collection on every swap chain (same lookup the Founder picker uses). */
  const loadOwned = async () => {
    const who = lc(wallet.address);
    if (!who) { S.owned.clear(); S.ownedFor = ''; return; }
    if (S.ownedFor === who && (S.ownedBusy || refs.every(r => S.owned.get(r.chain)))) return;
    S.ownedFor = who; S.ownedBusy = true; S.owned.clear(); draw();
    const sup = Number(S.supply) || 0;
    await Promise.all(refs.map(async r => {
      const m = await founderOwned(r.chain, r.collection, r.is1155, sup).catch(() => new Map<number, number>());
      if (S.ownedFor === who) S.owned.set(r.chain, m);
    }));
    if (S.ownedFor !== who) return;
    S.ownedBusy = false;
    // Default the sell chain to one where the wallet actually holds NFTs.
    const cur = S.owned.get(S.sChain);
    if (!S.userChain && !S.picked.get(S.sChain)?.size && !(S.manual.get(S.sChain) || '').trim() && cur) {
      // Start on the chain where the wallet holds the most NFTs (hub chain wins ties).
      const alt = [...refChains].sort((a, b) => countOf(S.owned.get(b.chain)) - countOf(S.owned.get(a.chain))).find(r => countOf(S.owned.get(r.chain)) > 0);
      if (alt && countOf(S.owned.get(alt.chain)) <= countOf(cur)) { draw(); return; }
      if (alt && alt.chain !== S.sChain) { S.sChain = alt.chain; syncIds(); await quote(); return; }
    }
    draw();
  };
  const countOf = (m: Map<number, number> | null | undefined) => m ? [...m.values()].reduce((a, b) => a + b, 0) : 0;
  /** Token image from the token's contractURI metadata (ipfs:// pinned or data: JSON), same source the single-chain Token tab uses. */
  const loadImg = async (tok: Hex) => {
    const uri = String(await readClient(hubChain).readContract({ address: tok, abi: parseAbi(['function contractURI() view returns (string)']), functionName: 'contractURI' }) || '');
    if (!uri) return;
    let j: any = null;
    if (/^data:application\/json/i.test(uri)) j = decodeDataJson(uri);
    else { const u = gw(uri); if (u) { const r = await fetch(u); if (r.ok) j = await r.json().catch(() => null); } }
    const img = j && typeof j.image === 'string' ? gw(j.image) : '';
    if (img) { S.img = img; draw(); }
  };
  const gw = (u: string) => { const p = ipfsPath(u); if (p) return GW + p; return /^https:\/\/\S+$/i.test(u) ? u : (/^data:image\/(png|jpeg|gif|webp|svg\+xml)[;,]/i.test(u) ? u : ''); };
  let qn = 0;
  const quote = async () => {
    const my = ++qn; const who = wallet.address as Hex | undefined;
    const r = ref(S.sChain); const p = r ? parseIds(S.sIds, r.is1155) : null;
    S.sFee = null; S.bFee = null; S.bCost = null; S.sApproved = null;
    try {
      if (r && p && !p.err && p.units) S.sFee = await readClient(r.chain).readContract({ address: r.vault, abi: XV, functionName: 'quoteSell', args: [BigInt(p.units)] }) as bigint;
      if (r && who) S.sApproved = !!(await readClient(r.chain).readContract({ address: r.collection, abi: NFT, functionName: 'isApprovedForAll', args: [who, r.vault] }));
      const u = Number(S.bUnits);
      if (Number.isInteger(u) && u >= 1 && u <= MAX_UNITS) {
        const pc = readClient(hubChain);
        S.bCost = ((await pc.readContract({ address: hub, abi: XH, functionName: 'buyQuote', args: [BigInt(u)] })) as any)[0];
        S.bFee = S.bDest === 'any' ? await pc.readContract({ address: hub, abi: XH, functionName: 'quoteBuyAny', args: [BigInt(u)] }) as bigint
          : await pc.readContract({ address: hub, abi: XH, functionName: 'quoteBuy', args: [X_EIDS[S.bDest], BigInt(u)] }) as bigint;
      }
    } catch {}
    await loadNative();
    if (S.poly) await polyQuote(false);
    if (my === qn) draw();
  };

  // ---- sell selection: picked thumbnails + optional manual ids -> S.sIds (the string sell/quote parse) ----
  const pickedOfChain = (k: string) => { let m = S.picked.get(k); if (!m) { m = new Map(); S.picked.set(k, m); } return m; };
  const syncIds = () => {
    const r = ref(S.sChain); const is1155 = !!r?.is1155;
    const man = (S.manual.get(S.sChain) || '').trim();
    const parts = [...pickedOfChain(S.sChain)].map(([id, a]) => is1155 && a !== 1 ? id + ':' + a : String(id));
    if (man) {
      const t = parseIds(man, is1155);
      if (t.err && !t.ids.length) parts.push(man);
      else t.ids.forEach((id, i) => { if (!pickedOfChain(S.sChain).has(Number(id))) parts.push(is1155 ? id + ':' + t.amounts[i] : String(id)); });
    }
    S.sIds = parts.join(', ');
  };
  const sellUnits = () => { const r = ref(S.sChain); const p = r ? parseIds(S.sIds, r.is1155) : null; return p && !p.err ? p.units : 0; };

  // ---- stale selection guard ----
  // Drop ids from the cached "your NFTs" list for a chain (or lower ERC-1155 copies by `sold`), so the picker and the
  // Your NFTs gallery stop showing them right away instead of waiting for the indexer cache.
  const forgetOwned = (k: string, ids: bigint[], amounts: bigint[], sold: boolean) => {
    const m = S.owned.get(k); if (!m) return;
    ids.forEach((b, i) => {
      const id = Number(b); const have = m.get(id); if (have == null) return;
      const left = sold && ref(k)?.is1155 ? have - Number(amounts[i] ?? 1n) : 0;
      if (left > 0) m.set(id, left); else m.delete(id);
    });
  };
  // Remove ids from the sell selection of chain k (picked thumbnails + manually typed ids) and re-sync S.sIds.
  const unselect = (k: string, ids: bigint[]) => {
    const gone = new Set(ids.map(Number)); const pk = pickedOfChain(k);
    for (const id of gone) pk.delete(id);
    const man = S.manual.get(k) || '';
    if (man.trim()) S.manual.set(k, man.split(/[\s,]+/).filter(Boolean).filter(part => { const m = /^(\d+)/.exec(part); return !m || !gone.has(Number(m[1])); }).join(', '));
    if (k === S.sChain) syncIds();
  };
  /** Right before sell: make sure the wallet still owns every selected id on-chain. Throws a plain-English error if not. */
  const checkStillOwned = async (r: XRef, p: { ids: bigint[]; amounts: bigint[] }) => {
    const held = await ownedOnChain(r.chain, r.collection, r.is1155, me(), p.ids);
    if (!held) return; // RPC read failed: let the simulation / contract decide
    const stale = p.ids.filter((id, i) => (held.get(id.toString()) ?? 0) < (r.is1155 ? Number(p.amounts[i] ?? 1n) : 1));
    if (!stale.length) return;
    const gone = stale.filter(id => (held.get(id.toString()) ?? 0) === 0);
    forgetOwned(r.chain, gone, [], false);
    if (r.is1155) { const m = S.owned.get(r.chain); for (const id of stale) { const n = held.get(id.toString()) ?? 0; if (m && n > 0) m.set(Number(id), n); } }
    unselect(r.chain, stale);
    draw();
    const names = stale.map(id => '#' + id).join(', ');
    const left = parseIds(S.sIds, r.is1155);
    if (!left.units || left.err) throw Object.assign(new Error('Selected NFT(s) are no longer in your wallet. Pick again.'), { kind: 'stale' });
    throw Object.assign(new Error(stale.length === 1
      ? 'NFT ' + names + ' is no longer in your wallet (already sold or transferred). Removed from selection — click Sell again to continue.'
      : 'NFT ' + names + ' are no longer in your wallet (already sold or transferred). Removed from selection — click Sell again to continue.'), { kind: 'stale' });
  };

  // ---- Polynium quote ----
  let pn = 0;
  const polyQuote = async (redraw = true) => {
    const P = S.poly; if (!P) return;
    const my = ++pn; const pc = readClient(POLY_CHAIN);
    const amt = parseEthIn(S.pEth);
    let out: bigint | null = null, left = 0n;
    if (amt != null && amt <= (1n << 128n) - 1n) {
      try { const r = await pc.readContract({ address: P.pair, abi: PP, functionName: 'getSwapOut', args: [amt, P.swapForY] }); left = r[0]; out = r[1]; } catch { out = null; }
    }
    // ETH for 1 NFT's worth of token: the full buyQuote(1), or just the shortfall when the wallet holds some token but not enough for 1.
    let oneEth: bigint | null = null, oneCost: bigint | null = null, topUp = false;
    try {
      oneCost = ((await pc.readContract({ address: hub, abi: XH, functionName: 'buyQuote', args: [1n] })) as any)[0] as bigint;
      let want = oneCost;
      if (wallet.address && S.bal != null && S.bal > 0n && S.bal < oneCost) { want = oneCost - S.bal; topUp = true; }
      if (want > 0n && want <= (1n << 128n) - 1n) {
        const r = await pc.readContract({ address: P.pair, abi: PP, functionName: 'getSwapIn', args: [want, P.swapForY] });
        if (r[1] === 0n) oneEth = r[0] * 1005n / 1000n; // +0.5% so price drift still leaves a full NFT's worth
      }
    } catch {}
    if (my !== pn) return;
    S.pOut = out; S.pLeft = left; S.pQuotedFor = S.pEth; S.pOneEth = oneEth; S.pOneCost = oneCost; S.pTopUp = topUp;
    if (redraw) draw();
  };
  /** ETH (wei) needed on Polynium to buy `want` token, +0.5% buffer; null when unknown / not enough liquidity. */
  const polyEthFor = async (want: bigint): Promise<bigint | null> => {
    const P = S.poly; if (!P || want <= 0n || want > (1n << 128n) - 1n) return null;
    try { const r = await readClient(POLY_CHAIN).readContract({ address: P.pair, abi: PP, functionName: 'getSwapIn', args: [want, P.swapForY] }); return r[1] === 0n ? r[0] * 1005n / 1000n : null; } catch { return null; }
  };
  const polyMin = () => S.pOut != null ? S.pOut * 99n / 100n : null;
  const polyLow = (amt: bigint | null) => {
    if (!wallet.address || amt == null) return null;
    const bal = S.nativeBal.get(POLY_CHAIN); if (bal == null) return null;
    const need = amt + POLY_GAS * (S.gasPrice.get(POLY_CHAIN) ?? 0n);
    return bal < need ? { bal, need } : null;
  };

  // ---- rendering ----
  const sym = () => esc(S.symbol);
  const fmtTok = (v: bigint | null | undefined) => v == null ? '—' : ft(v, 2);
  const sellNet = () => S.tpn != null ? S.tpn - S.tpn * 1500n / 10000n : null;
  const buyGross = () => S.tpn != null ? S.tpn + S.tpn * 1000n / 10000n : null;
  const plural = (n: number, w = 'NFT') => n + ' ' + w + (n === 1 ? '' : 's');

  const thumb = (chain: string, id: number) => {
    const r = ref(chain);
    return r ? thumbSlot(chain, r.collection, id, colSlug || undefined) : '';
  };

  const headerHtml = () => {
    const logo = S.img ? '<img class="x4logo" src="' + esc(S.img) + '" alt="">'
      : colSlug ? '<img class="x4logo" src="' + import.meta.env.BASE_URL + 'img/' + esc(colSlug) + '/s/1.webp" alt="">'
      : '<span class="x4logo x4logo-ph">404</span>';
    return '<div class="x4head">' + logo
      + '<div class="x4title"><div class="x4name">' + esc(colName) + '</div><span class="x4badge">404 Swap</span></div>'
      + '<div class="x4tok" title="Token contract on ' + cname(hubChain) + '">' + chainLogo(hubChain) + '<b>' + sym() + '</b><span class="x4tokchain">on ' + cname(hubChain) + '</span>'
      + (S.token ? '<span class="mono x4addr">' + esc(short(S.token)) + '</span><button type="button" class="x4copy" data-xui="copy" data-x4addr="' + esc(S.token) + '" aria-label="Copy token address" title="Copy token address"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/></svg></button>' : '')
      + '</div></div>';
  };

  const balancesHtml = () => {
    const who = wallet.address;
    const totalOwned = refs.reduce((a, r) => a + countOf(S.owned.get(r.chain)), 0);
    const pills = refChains.map(r => { const m = S.owned.get(r.chain); const n = m ? countOf(m) : null;
      return '<span class="x4pill' + (n ? ' has' : '') + '">' + chainLogo(r.chain) + cname(r.chain) + ' <b>' + (n == null ? (who ? '…' : '—') : n) + '</b></span>'; }).join('');
    const poolPills = [...S.spokes].sort((a, b) => chainRank(a.chain) - chainRank(b.chain)).map(s => '<span class="x4pill' + (s.units > 0n ? ' has' : '') + '">' + chainLogo(s.chain) + cname(s.chain) + ' <b>' + s.units.toString() + '</b></span>').join('');
    const pct = S.supply > 0n ? Math.min(100, Number(S.total * 1000n / S.supply) / 10) : 0;
    return '<div class="x4stats">'
      + '<div class="x4stat x4bal"><div class="x4lbl">Your balances</div>'
      + (who
        ? '<div class="x4balrow"><div><div class="x4big">' + (S.bal != null ? fmtTok(S.bal) : '…') + ' <span>' + sym() + '</span></div><div class="x4sub">on ' + cname(hubChain) + '</div></div>'
          + '<div class="x4balnft"><div class="x4big">' + (S.ownedBusy && !refs.some(r => S.owned.get(r.chain)) ? '…' : totalOwned) + ' <span>NFT' + (totalOwned === 1 ? '' : 's') + '</span></div><div class="x4sub">' + esc(colName) + ' owned</div></div></div>'
          + '<div class="x4pills">' + pills + '</div>'
        : '<div class="x4connect"><p>Connect your wallet to see your ' + sym() + ' balance and your NFTs.</p><button type="button" class="x4btn x4btn-sm" data-xui="connect">Connect wallet</button></div>')
      + '</div>'
      + '<div class="x4stat x4pool"><div class="x4lbl">NFTs in the pool</div>'
      + '<div class="x4big">' + S.total.toString() + ' <span>/ ' + Number(S.supply).toLocaleString() + '</span></div>'
      + '<div class="x4bar"><i style="width:' + pct + '%"></i></div>'
      + '<div class="x4pills">' + (poolPills || '<span class="x4sub">No chains yet</span>') + '</div></div>'
      + '</div>';
  };

  const sellHtml = () => {
    const who = wallet.address;
    const r = ref(S.sChain); const is1155 = !!r?.is1155;
    const p = r ? parseIds(S.sIds, is1155) : null;
    const units = p && !p.err ? p.units : 0;
    const net = sellNet();
    const owned = S.owned.get(S.sChain);
    const picked = pickedOfChain(S.sChain);
    const man = S.manual.get(S.sChain) || '';
    const chainPills = refChains.map(x => { const m = S.owned.get(x.chain); const n = m ? countOf(m) : null;
      return '<button type="button" class="x4chain' + (x.chain === S.sChain ? ' on' : '') + '" data-xui="schain" data-x4chain="' + esc(x.chain) + '" aria-pressed="' + (x.chain === S.sChain) + '">' + chainLogo(x.chain) + '<span>' + cname(x.chain) + '</span>'
        + (who ? '<b>' + (n == null ? '…' : n) + '</b>' : '') + '</button>'; }).join('');
    let grid = '';
    if (!who) grid = '<div class="x4empty"><p>Connect your wallet to see the NFTs you can sell.</p><button type="button" class="x4btn x4btn-sm" data-xui="connect">Connect wallet</button></div>';
    else if (!owned) grid = '<div class="x4empty"><span class="x4spin"></span><p>Looking for your ' + esc(colName) + ' on ' + cname(S.sChain) + '…</p></div>';
    else if (!owned.size) {
      const other = refChains.filter(x => x.chain !== S.sChain && countOf(S.owned.get(x.chain)) > 0);
      grid = '<div class="x4empty"><p>You don\'t hold any ' + esc(colName) + ' on ' + cname(S.sChain) + '.</p>'
        + (other.length ? '<div class="x4emptyalts"><span>You have NFTs on</span>' + other.map(x => '<button type="button" class="x4chain" data-xui="schain" data-x4chain="' + esc(x.chain) + '">' + chainLogo(x.chain) + '<span>' + cname(x.chain) + '</span><b>' + countOf(S.owned.get(x.chain)) + '</b></button>').join('') + '</div>' : '')
        + '</div>';
    } else {
      const ids = [...owned.keys()].sort((a, b) => a - b);
      grid = '<div class="x4grid">' + ids.map(id => { const on = picked.has(id); const bal = owned.get(id) || 1;
        return '<button type="button" class="x4nft' + (on ? ' on' : '') + '" data-xui="pick" data-x4id="' + id + '" aria-pressed="' + on + '" aria-label="#' + id + (on ? ', selected' : '') + '">'
          + thumb(S.sChain, id) + '<span class="x4nftid">#' + id + (is1155 && bal > 1 ? ' ×' + bal : '') + '</span><span class="x4check" aria-hidden="true">✓</span></button>'; }).join('') + '</div>';
    }
    const canAll = !!owned && owned.size > 0;
    const tools = '<div class="x4gridhead"><span class="x4lbl">Your NFTs on ' + cname(S.sChain) + '</span>'
      + '<span class="x4count' + (units ? ' has' : '') + '">' + units + ' / ' + MAX_UNITS + ' selected</span></div>'
      + (canAll ? '<div class="x4tools"><button type="button" class="x4mini" data-xui="all">Select all (up to ' + MAX_UNITS + ')</button><button type="button" class="x4mini" data-xui="clear"' + (picked.size || man ? '' : ' disabled') + '>Clear</button></div>' : '');
    const manual = '<details class="x4manual"' + (S.manualOpen || man ? ' open' : '') + '><summary>Enter IDs manually</summary>'
      + '<input class="x4input" data-x="sManual" inputmode="' + (is1155 ? 'text' : 'numeric') + '" placeholder="' + (is1155 ? '12:3, 40' : '12, 40, 41') + '" value="' + esc(man) + '" autocomplete="off" aria-label="Token IDs"></details>';
    const cross = S.sChain !== hubChain;
    const recv = units && net != null ? fmtTok(net * BigInt(units)) + ' ' + sym() : '—';
    const rows = '<div class="x4q">'
      + '<div class="x4qr"><span>You sell</span><b>' + (units ? plural(units) + ' <i>on ' + cname(S.sChain) + '</i>' : '—') + '</b></div>'
      + '<div class="x4qr big"><span>You receive</span><b>' + recv + ' <i>on ' + cname(hubChain) + '</i></b></div>'
      + '<div class="x4qr sub"><span>Rate</span><b>' + (net != null ? fmtTok(net) + ' ' + sym() + ' per NFT' : '—') + ' <em>after 15% sell fee</em></b></div>'
      + '<div class="x4qr"><span>LayerZero fee</span><b>' + (cross ? nat(S.sChain, S.sFee) + (S.sFee == null ? '' : '') : 'None <i>(same chain)</i>') + '</b></div>'
      + '<div class="x4qr"><span>Est. arrival</span><b>' + (cross ? 'About 1–5 minutes' : 'Instant') + '</b></div>'
      + '</div>';
    const err = p?.err ? '<p class="x4err">' + esc(p.err) + '</p>' : '';
    const sLow = cross && units && S.sFee != null ? nativeWarn(S.sChain, S.sFee * 105n / 100n) : null;
    let cta = '';
    if (!who) cta = '<button type="button" class="x4btn" data-xui="connect">Connect wallet</button>';
    else if (S.sApproved === false && units) cta = '<button type="button" class="x4btn" data-xact="approveNft"' + (S.busy ? ' disabled' : '') + '>Approve NFTs on ' + cname(S.sChain) + '</button>';
    else if (sLow) cta = '<button type="button" class="x4btn" data-xact="sell" disabled>' + esc(sLow.label) + '</button>';
    else cta = '<button type="button" class="x4btn" data-xact="sell"' + (S.busy || !p || !!p.err || !units ? ' disabled' : '') + '>' + (units ? 'Sell ' + plural(units) + (net != null ? ' for ' + fmtTok(net * BigInt(units)) + ' ' + sym() : '') : 'Select NFTs to sell') + '</button>';
    return '<div class="x4pane"><div class="x4field"><span class="x4lbl">Sell from</span><div class="x4chains">' + chainPills + '</div></div>'
      + '<div class="x4picker">' + tools + grid + manual + '</div>' + rows + err + warnHtml(sLow) + cta + '</div>';
  };

  const buyHtml = () => {
    const who = wallet.address;
    const bu = Number(S.bUnits);
    const okU = Number.isInteger(bu) && bu >= 1 && bu <= MAX_UNITS;
    const gross = buyGross();
    const cost = S.bCost ?? (okU && gross != null ? gross * BigInt(bu) : null);
    const stock = S.bDest === 'any' ? Number(S.total) : Number(S.spokes.find(s => s.chain === S.bDest)?.units ?? 0n);
    const needApprove = S.bCost != null && (S.allow ?? 0n) < S.bCost;
    const approved = S.bCost != null && !needApprove && who;
    const insufficient = !!who && S.bal != null && cost != null && S.bal < cost;
    const stepper = '<div class="x4field"><div class="x4gridhead"><span class="x4lbl">How many NFTs</span><span class="x4count">' + stock.toLocaleString() + ' available' + (S.bDest === 'any' ? ' in the pool' : ' on ' + cname(S.bDest)) + '</span></div>'
      + '<div class="x4steprow"><div class="x4step"><button type="button" data-xui="bminus" aria-label="Fewer"' + (bu <= 1 ? ' disabled' : '') + '>−</button>'
      + '<input class="x4input x4qty" data-x="bUnits" inputmode="numeric" value="' + esc(S.bUnits) + '" aria-label="How many NFTs">'
      + '<button type="button" data-xui="bplus" aria-label="More"' + (bu >= MAX_UNITS ? ' disabled' : '') + '>+</button></div>'
      + '<div class="x4quick">' + [1, 2, 5].map(n => '<button type="button" class="x4mini' + (bu === n ? ' on' : '') + '" data-xui="bset" data-x4n="' + n + '">' + n + '</button>').join('')
      + '<button type="button" class="x4mini" data-xui="bset" data-x4n="' + Math.max(1, Math.min(MAX_UNITS, stock || MAX_UNITS)) + '">Max</button></div></div>'
      + (!okU && S.bUnits !== '' ? '<p class="x4err">Choose 1 to ' + MAX_UNITS + ' NFTs per transaction.</p>' : '') + '</div>';
    const dests = '<div class="x4field"><span class="x4lbl">Deliver on</span><div class="x4chains">'
      + '<button type="button" class="x4chain' + (S.bDest === 'any' ? ' on' : '') + '" data-xui="bdest" data-x4chain="any" aria-pressed="' + (S.bDest === 'any') + '"><span>Any chain (random)</span><b>' + S.total.toString() + '</b></button>'
      + [...S.spokes].sort((a, b) => chainRank(a.chain) - chainRank(b.chain)).map(s => '<button type="button" class="x4chain' + (S.bDest === s.chain ? ' on' : '') + '" data-xui="bdest" data-x4chain="' + esc(s.chain) + '" aria-pressed="' + (S.bDest === s.chain) + '">' + chainLogo(s.chain) + '<span>' + cname(s.chain) + '</span><b>' + s.units.toString() + '</b></button>').join('')
      + '</div></div>';
    const local = S.bDest === hubChain;
    const rows = '<div class="x4q">'
      + '<div class="x4qr big"><span>You pay</span><b>' + (cost != null ? fmtTok(cost) + ' ' + sym() : '—') + ' <i>on ' + cname(hubChain) + '</i></b></div>'
      + '<div class="x4qr sub"><span>Price</span><b>' + (gross != null ? fmtTok(gross) + ' ' + sym() + ' per NFT' : '—') + ' <em>includes 10% buy fee</em></b></div>'
      + '<div class="x4qr"><span>Your balance</span><b class="' + (insufficient ? 'bad' : '') + '">' + (who ? (S.bal != null ? fmtTok(S.bal) + ' ' + sym() : '…') : '—') + (insufficient ? ' <em class="bad">Not enough ' + sym() + '</em>' : '') + '</b></div>'
      + '<div class="x4qr"><span>Max LayerZero fee</span><b>' + (local ? 'None <i>(same chain)</i>' : nat(hubChain, S.bFee)) + (local ? '' : ' <i>unused refunded</i>') + '</b></div>'
      + '<div class="x4qr"><span>You receive</span><b>' + (okU ? plural(bu, 'random NFT') : '—') + ' <i>' + (S.bDest === 'any' ? 'on a random pool chain' : 'on ' + cname(S.bDest)) + '</i></b></div>'
      + '<div class="x4qr"><span>Est. arrival</span><b>' + (local ? 'Instant' : 'About 1–5 minutes') + '</b></div>'
      + '</div>';
    const bLow = okU && S.bFee != null ? nativeWarn(hubChain, S.bFee * 105n / 100n) : null;
    let btns = '';
    if (!who) btns = '<button type="button" class="x4btn" data-xui="connect">Connect wallet</button>';
    else btns = (needApprove ? '<button type="button" class="x4btn" data-xact="approveTok"' + (S.busy ? ' disabled' : '') + '>Approve ' + sym() + '</button>' : '')
      + (approved && !needApprove ? '<div class="x4approved">✓ ' + sym() + ' approved</div>' : '')
      + '<button type="button" class="x4btn' + (needApprove ? ' x4btn-2' : '') + '" data-xact="buy"' + (S.busy || needApprove || !okU || insufficient || bLow ? ' disabled' : '') + '>' + (insufficient ? 'Insufficient ' + sym() + ' balance' : bLow && !needApprove ? esc(bLow.label) : okU ? 'Buy ' + plural(bu, 'random NFT') : 'Buy') + '</button>';
    const shortLink = S.poly && insufficient && cost != null && S.bal != null
      ? '<button type="button" class="x4need" data-xui="needfoot">Need ' + fmtTok(cost - S.bal) + ' more ' + sym() + '? Buy ' + sym() + ' with ETH →</button>' : '';
    return '<div class="x4pane">' + stepper + dests + rows + shortLink + warnHtml(bLow) + btns + '</div>';
  };

  const footHtml = () => {
    const who = wallet.address; const P = S.poly!;
    const amt = parseEthIn(S.pEth);
    const bad = S.pEth.trim() !== '' && amt == null;
    const quoted = S.pQuotedFor === S.pEth;
    const out = amt != null && quoted ? S.pOut : null;
    const thin = amt != null && quoted && S.pLeft > 0n;
    const ebal = S.nativeBal.get(POLY_CHAIN);
    const low = polyLow(amt);
    const qfail = amt != null && quoted && S.pOut == null && !thin;
    const gross = buyGross();
    const nfts = out != null && gross ? Number(out * 100n / gross) / 100 : null;
    const feePct = (P.binStep / 100).toLocaleString(undefined, { maximumFractionDigits: 2 });
    const ex = chains[POLY_CHAIN]?.explorer;
    const presets = '<div class="x4quick x4pquick">'
      + (S.pOneEth != null ? '<button type="button" class="x4mini" data-xui="ppreset" data-x4eth="' + ethStr(S.pOneEth) + '">' + (S.pTopUp ? 'Top up 1 NFT' : '1 NFT') + '</button>' : '')
      + ['0.02', '0.05', '0.1'].map(v => '<button type="button" class="x4mini" data-xui="ppreset" data-x4eth="' + v + '">' + v + ' ETH</button>').join('')
      + (who && ebal != null ? '<button type="button" class="x4mini" data-xui="pmax">Max</button>' : '') + '</div>';
    const input = '<div class="x4field"><div class="x4gridhead"><span class="x4lbl">You pay in ETH</span><span class="x4count">Balance: ' + (who ? (ebal != null ? natAmt(ebal) + ' ETH' : '…') : '—') + ' on ' + cname(POLY_CHAIN) + '</span></div>'
      + '<div class="x4amtbox' + (bad ? ' bad' : '') + '"><input class="x4input x4amtin" data-x="pEth" type="text" inputmode="decimal" placeholder="0.0" value="' + esc(S.pEth) + '" autocomplete="off" aria-label="ETH amount to spend"><span class="x4amtsym">' + chainLogo(POLY_CHAIN) + 'ETH</span></div>'
      + presets + (bad ? '<p class="x4err">Enter an ETH amount, like 0.02 (digits only, up to 18 decimals).</p>' : '') + '</div>';
    const rows = '<div class="x4q">'
      + '<div class="x4qr"><span>You pay</span><b>' + (amt != null ? esc(S.pEth.trim()) + ' ETH' : '—') + usdOf(amt ?? 0n, amt != null ? S.ethUsd : null) + ' <i>on ' + cname(POLY_CHAIN) + '</i></b></div>'
      + '<div class="x4qr big"><span>You receive</span><b>' + (out != null ? '~' + fmtTok(out) + ' ' + sym() : amt != null && !quoted ? '…' : '—') + (nfts != null ? ' <em>≈ ' + nfts.toLocaleString(undefined, { maximumFractionDigits: 2 }) + ' NFT' + (nfts === 1 ? '' : 's') + '</em>' : '') + '</b></div>'
      + '<div class="x4qr sub"><span>Min received</span><b>' + (out != null ? fmtTok(polyMin()) + ' ' + sym() : '—') + ' <em>1% slippage</em></b></div>'
      + '<div class="x4qr"><span>Your ' + sym() + '</span><b>' + (who ? (S.bal != null ? fmtTok(S.bal) + ' ' + sym() : '…') : '—') + '</b></div>'
      + '<div class="x4qr sub"><span>Pool</span><b>Polynium DLMM (' + feePct + '% bin)' + (ex ? ' <a href="' + esc(ex) + '/address/' + esc(P.pair) + '" target="_blank" rel="noopener">' + esc(short(P.pair)) + ' ↗</a>' : '') + '</b></div>'
      + '</div>';
    const failMsg = qfail ? '<p class="x4err x4nativewarn" role="alert">Couldn\'t get a Polynium quote for this amount right now. Check the amount or try again in a moment.</p>' : '';
    const thinMsg = thin ? '<p class="x4err x4nativewarn" role="alert">The Polynium pool doesn\'t have enough ' + sym() + ' for this amount. Try a smaller ETH amount.</p>' : '';
    const lowMsg = low ? '<p class="x4err x4nativewarn" role="alert">Not enough ETH on ' + cname(POLY_CHAIN) + ' — need ~' + natAmt(low.need) + ' ETH for this buy + gas, you have ' + natAmt(low.bal) + ' ETH.</p>' : '';
    let cta = '';
    if (!who) cta = '<button type="button" class="x4btn" data-xui="connect">Connect wallet</button>';
    else if (low) cta = '<button type="button" class="x4btn" disabled>Not enough ETH on ' + cname(POLY_CHAIN) + '</button>';
    else cta = '<button type="button" class="x4btn" data-xact="buyfoot"' + (S.busy || amt == null || out == null || out <= 0n || thin ? ' disabled' : '') + '>' + (amt != null && out != null && out > 0n ? 'Buy ' + fmtTok(out) + ' ' + sym() + ' for ' + ethStr(amt) + ' ETH' : (amt != null && out == null && quoted ? 'No quote available' : 'Enter an ETH amount')) + '</button>';
    return '<div class="x4pane">' + input + rows + thinMsg + failMsg + lowMsg + cta + '</div>';
  };

  const yoursHtml = () => {
    const who = wallet.address;
    const groups = refChains.map(r => ({ r, m: S.owned.get(r.chain) })).filter(g => g.m && g.m.size);
    const total = groups.reduce((a, g) => a + countOf(g.m), 0);
    let body = '';
    if (!who) body = '<p class="x4sub">Connect your wallet to see your NFTs and token balance.</p>';
    else if (S.ownedBusy && !groups.length) body = '<p class="x4sub"><span class="x4spin"></span> Loading your NFTs…</p>';
    else if (!groups.length) body = '<p class="x4sub">You don\'t hold any ' + esc(colName) + ' on the swap chains yet.</p>';
    else body = groups.map(g => '<div class="x4ygroup"><div class="x4yhead">' + chainLogo(g.r.chain) + '<span>' + cname(g.r.chain) + '</span><b>' + countOf(g.m) + '</b></div><div class="x4ystrip">'
      + [...g.m!.keys()].sort((a, b) => a - b).slice(0, 40).map(id => '<button type="button" class="x4ytile" data-xui="ysell" data-x4chain="' + esc(g.r.chain) + '" data-x4id="' + id + '" title="Sell #' + id + '">' + thumb(g.r.chain, id) + '<span>#' + id + '</span></button>').join('')
      + (g.m!.size > 40 ? '<span class="x4sub">+' + (g.m!.size - 40) + ' more</span>' : '') + '</div></div>').join('');
    return '<section class="x4yours"><div class="x4gridhead"><h3>Your NFTs</h3>' + (who ? '<span class="x4count">' + total + ' owned · ' + (S.bal != null ? fmtTok(S.bal) : '…') + ' ' + sym() + '</span>' : '') + '</div>' + body + '</section>';
  };

  const draw = () => {
    if (!S.loaded) { el.innerHTML = '<div class="x4"><div class="x4card x4loading"><span class="x4spin"></span> Loading 404 swap…</div></div>'; return; }
    const act = document.activeElement as HTMLInputElement | null;
    const focusKey = act && el.contains(act) ? (act.dataset?.x || '') : '';
    const selS = focusKey && act ? act.selectionStart : null, selE = focusKey && act ? act.selectionEnd : null;
    const manOpen = el.querySelector<HTMLDetailsElement>('.x4manual')?.open;
    if (manOpen != null) S.manualOpen = manOpen;
    const owed = [...S.owed.entries()].filter(([, n]) => n > 0);
    el.innerHTML = '<div class="x4">' + headerHtml() + balancesHtml()
      + (owed.length ? '<div class="x4owed">An NFT delivery to you failed and is waiting: ' + owed.map(([k, n]) => n + ' on ' + cname(k) + ' <button type="button" class="x4mini" data-xclaim="' + esc(k) + '">Claim</button>').join(' ') + '</div>' : '')
      + '<div class="x4card"><div class="x4tabs' + (S.poly ? ' x4tabs3' : '') + '" role="tablist"><button type="button" role="tab" class="' + (S.tab === 'sell' ? 'on' : '') + '" data-xui="tab" data-x4tab="sell" aria-selected="' + (S.tab === 'sell') + '">Sell NFTs <i>NFT → ' + sym() + '</i></button>'
      + '<button type="button" role="tab" class="' + (S.tab === 'buy' ? 'on' : '') + '" data-xui="tab" data-x4tab="buy" aria-selected="' + (S.tab === 'buy') + '">Buy NFTs <i>' + sym() + ' → NFT</i></button>'
      + (S.poly ? '<button type="button" role="tab" class="' + (S.tab === 'foot' ? 'on' : '') + '" data-xui="tab" data-x4tab="foot" aria-selected="' + (S.tab === 'foot') + '">Buy ' + sym() + ' <i>ETH → ' + sym() + '</i></button>' : '') + '</div>'
      + (S.tab === 'sell' ? sellHtml() : S.tab === 'foot' && S.poly ? footHtml() : buyHtml())
      + (S.msg ? '<p class="x4msg">' + S.msg + '</p>' : '')
      + '</div>'
      + yoursHtml()
      + '<p class="x4foot">Unaudited contracts. Buys are random; the delivery chain is your choice or random over the whole pool. Tokens and NFTs arrive at your same address on the destination chain.</p>'
      + '</div>';
    hydrateThumbs(el);
    if (focusKey) { const n = el.querySelector<HTMLInputElement>('[data-x="' + focusKey + '"]'); if (n) { n.focus(); try { if (selS != null) n.setSelectionRange(selS, selE); } catch {} } }
  };
  const run = async (label: string, f: () => Promise<string>) => {
    if (S.busy) return; S.busy = true; S.msg = esc(label) + '…'; draw();
    try { S.msg = await f(); } catch (e) { S.msg = '<span class="err">' + esc(friendly(e, hubChain)) + '</span>'; }
    S.busy = false; S.ownedFor = '';
    try { await load(); } catch { draw(); } // never leave the panel stuck on "…" if the refresh fails
  };
  const requote = () => { syncIds(); quote(); };
  const setUnits = (n: number) => { S.bUnits = String(Math.max(1, Math.min(MAX_UNITS, Math.floor(n) || 1))); draw(); quote(); };

  el.addEventListener('input', (e) => {
    const t = e.target as HTMLInputElement; const k = t?.dataset?.x; if (!k) return;
    if (k === 'sManual') { S.manual.set(S.sChain, t.value); S.manualOpen = true; syncIds(); quoteSoon(); return; }
    (S as any)[k] = t.value; if (k !== 'bUnits') draw(); quoteSoon();
  });
  let qt: any = 0; const quoteSoon = () => { clearTimeout(qt); qt = setTimeout(quote, 250); };
  el.addEventListener('toggle', (e) => { const d = e.target as HTMLDetailsElement; if (d?.classList?.contains('x4manual')) S.manualOpen = d.open; }, true);
  el.addEventListener('click', async (e) => {
    const u = (e.target as HTMLElement)?.closest?.('[data-xui]') as HTMLElement | null;
    if (u) {
      const a = u.dataset.xui;
      if (a === 'connect') { (await import('./wallet')).openConnect(); return; }
      if (a === 'copy') { try { await navigator.clipboard.writeText(u.dataset.x4addr || ''); u.classList.add('done'); setTimeout(() => u.classList.remove('done'), 1200); } catch {} return; }
      if (a === 'tab') { const t = u.dataset.x4tab; S.tab = t === 'buy' ? 'buy' : t === 'foot' && S.poly ? 'foot' : 'sell'; draw(); if (S.tab === 'foot') polyQuote(); return; }
      if (a === 'ppreset') { S.pEth = u.dataset.x4eth || ''; draw(); polyQuote(); return; }
      if (a === 'pmax') {
        // Fresh balance + gas price; keep 2x the gas budget (POLY_GAS is already above the ~193k estimate) and round down.
        const who = wallet.address as Hex | undefined; if (!who) return;
        const pc = readClient(POLY_CHAIN);
        const [bal, gp] = await Promise.all([pc.getBalance({ address: who }).catch(() => S.nativeBal.get(POLY_CHAIN) ?? null), pc.getGasPrice().catch(() => S.gasPrice.get(POLY_CHAIN) ?? null)]);
        if (bal == null) return;
        S.nativeBal.set(POLY_CHAIN, bal); if (gp != null) S.gasPrice.set(POLY_CHAIN, gp);
        const keep = POLY_GAS * (gp && gp > 0n ? gp : 1_000_000_000n) * 2n;
        S.pEth = bal > keep ? ethFloorStr(bal - keep) : '0'; draw(); polyQuote(); return;
      }
      if (a === 'needfoot') {
        if (!S.poly) return;
        S.tab = 'foot'; draw();
        const bu = Number(S.bUnits); const gross = buyGross();
        const cost = S.bCost ?? (Number.isInteger(bu) && gross != null ? gross * BigInt(bu) : null);
        if (cost != null && S.bal != null && cost > S.bal) { const e = await polyEthFor(cost - S.bal); if (e != null) S.pEth = ethStr(e); }
        draw(); polyQuote(); el.querySelector('.x4card')?.scrollIntoView({ behavior: 'smooth', block: 'start' }); return;
      }
      if (a === 'schain') { S.userChain = true; const k = u.dataset.x4chain || ''; if (ref(k) && k !== S.sChain) { S.sChain = k; S.tab = 'sell'; syncIds(); draw(); quote(); } return; }
      if (a === 'pick') {
        const id = Number(u.dataset.x4id); const m = pickedOfChain(S.sChain); const owned = S.owned.get(S.sChain);
        if (m.has(id)) m.delete(id);
        else { const amt = ref(S.sChain)?.is1155 ? (owned?.get(id) || 1) : 1; if (sellUnits() + amt > MAX_UNITS) { S.msg = '<span class="err">Max ' + MAX_UNITS + ' per transaction.</span>'; draw(); return; } m.set(id, amt); }
        requote(); return;
      }
      if (a === 'all') {
        const m = pickedOfChain(S.sChain); const owned = S.owned.get(S.sChain); m.clear(); let n = 0;
        const is1155 = !!ref(S.sChain)?.is1155;
        for (const id of [...(owned?.keys() || [])].sort((x, y) => x - y)) { const amt = is1155 ? (owned!.get(id) || 1) : 1; if (n + amt > MAX_UNITS) break; m.set(id, amt); n += amt; }
        requote(); return;
      }
      if (a === 'clear') { pickedOfChain(S.sChain).clear(); S.manual.set(S.sChain, ''); requote(); return; }
      if (a === 'bminus') { setUnits((Number(S.bUnits) || 1) - 1); return; }
      if (a === 'bplus') { setUnits((Number(S.bUnits) || 1) + 1); return; }
      if (a === 'bset') { setUnits(Number(u.dataset.x4n) || 1); return; }
      if (a === 'bdest') { const k = u.dataset.x4chain || 'any'; if (k !== S.bDest) { S.bDest = k; draw(); quote(); } return; }
      if (a === 'ysell') {
        const k = u.dataset.x4chain || '', id = Number(u.dataset.x4id);
        if (ref(k)) { S.userChain = true; S.sChain = k; S.tab = 'sell'; const m = pickedOfChain(k); const amt = ref(k)?.is1155 ? (S.owned.get(k)?.get(id) || 1) : 1; if (!m.has(id) && sellUnits() + amt <= MAX_UNITS) m.set(id, amt); syncIds(); draw(); quote(); el.querySelector('.x4card')?.scrollIntoView({ behavior: 'smooth', block: 'start' }); }
        return;
      }
      return;
    }
    const t = (e.target as HTMLElement)?.closest?.('[data-xact],[data-xclaim]') as HTMLElement | null; if (!t) return;
    const claim = t.dataset.xclaim; if (claim) { const r = ref(claim); if (r) run('Claiming', async () => { const h = await send(r.chain, { address: r.vault, abi: XV, functionName: 'claimOwed', args: [me(), 20n] }); return 'Claimed.' + txLink(r.chain, h); }); return; }
    const a = t.dataset.xact; const r = ref(S.sChain);
    if (a === 'approveNft' && r) run('Approving', async () => { const h = await send(r.chain, { address: r.collection, abi: NFT, functionName: 'setApprovalForAll', args: [r.vault, true] }); return 'Approved.' + txLink(r.chain, h); });
    if (a === 'sell' && r) run('Selling', async () => {
      const p = parseIds(S.sIds, r.is1155); if (p.err || !p.units) throw new Error(p.err || 'Select the NFTs to sell.');
      await checkStillOwned(r, p);
      const fee = await readClient(r.chain).readContract({ address: r.vault, abi: XV, functionName: 'quoteSell', args: [BigInt(p.units)] }) as bigint;
      const h = await send(r.chain, { address: r.vault, abi: XV, functionName: 'sell', args: [p.ids, p.amounts, me()], value: fee * 105n / 100n });
      forgetOwned(r.chain, p.ids, p.amounts, true);
      S.sIds = ''; S.picked.clear(); S.manual.clear();
      return 'Sold. ' + (r.chain === hubChain ? 'Tokens received.' : 'Tokens arrive on ' + cname(hubChain) + ' in about 1–5 minutes.' + lzLink(h)) + txLink(r.chain, h);
    });
    if (a === 'buyfoot' && S.poly && S.token) {
      const P = S.poly, tok = S.token;
      run('Buying ' + S.symbol, async () => {
        const amt = parseEthIn(S.pEth); if (amt == null) throw new Error('Enter an ETH amount.');
        const pc = readClient(POLY_CHAIN);
        const q = await pc.readContract({ address: P.pair, abi: PP, functionName: 'getSwapOut', args: [amt, P.swapForY] });
        if (q[0] > 0n || q[1] <= 0n) throw new Error('The Polynium pool does not have enough ' + S.symbol + ' for this amount. Try a smaller ETH amount.');
        const minOut = q[1] * 99n / 100n;
        const path = { pairBinSteps: [BigInt(P.binStep)], versions: [POLY_V22], tokenPath: [POLY_WETH, tok] };
        // Deadline from the chain's own clock (latest block), not the phone clock, which can be minutes off.
        const blk = await pc.getBlock().catch(() => null);
        const deadline = (blk?.timestamp ?? BigInt(Math.floor(Date.now() / 1000))) + 1200n;
        const before = await pc.readContract({ address: tok, abi: ERC20, functionName: 'balanceOf', args: [me()] }).catch(() => null) as bigint | null;
        const h = await send(POLY_CHAIN, { address: POLY_ROUTER, abi: PR, functionName: 'swapExactNATIVEForTokens', args: [minOut, path, me(), deadline], value: amt }, { gasUnits: POLY_GAS, lowWhat: 'this buy + gas' });
        const after = await pc.readContract({ address: tok, abi: ERC20, functionName: 'balanceOf', args: [me()] }).catch(() => null) as bigint | null;
        const got = before != null && after != null && after > before ? after - before : q[1];
        S.pEth = '';
        return 'Bought ' + fmtTok(got) + ' ' + esc(S.symbol) + ' for ' + ethStr(amt) + ' ETH on Polynium.' + txLink(POLY_CHAIN, h);
      });
      return;
    }
    if (a === 'approveTok' && S.token && S.bCost != null) { const tok = S.token, amt = S.bCost; run('Approving', async () => { const h = await send(hubChain, { address: tok, abi: ERC20, functionName: 'approve', args: [hub, amt] }); return 'Approved.' + txLink(hubChain, h); }); }
    if (a === 'buy') run('Buying', async () => {
      const u = BigInt(Number(S.bUnits)); const pc = readClient(hubChain);
      const cost = ((await pc.readContract({ address: hub, abi: XH, functionName: 'buyQuote', args: [u] })) as any)[0] as bigint;
      const eid = S.bDest === 'any' ? 0 : X_EIDS[S.bDest];
      const fee = eid === 0 ? await pc.readContract({ address: hub, abi: XH, functionName: 'quoteBuyAny', args: [u] }) as bigint : await pc.readContract({ address: hub, abi: XH, functionName: 'quoteBuy', args: [eid, u] }) as bigint;
      const h = await send(hubChain, { address: hub, abi: XH, functionName: 'buy', args: [eid, u, me(), cost], value: fee * 105n / 100n });
      const local = S.bDest === hubChain;
      return 'Bought. ' + (local ? 'NFTs received.' : 'NFTs arrive in about 1–5 minutes.' + lzLink(h)) + txLink(hubChain, h);
    });
  });
  onWallet(() => { if (el.isConnected) { S.ownedFor = ''; load(); } });
  draw(); load();
}

// ------------------------------------------------------------------ Founder section

/** Deterministic hub key for a collection (lets every chain find the hub with predictHub). */
const hubKey = (deps: Dep[]) => keccak256(toHex('multisea-xswap:' + [...deps].map(d => lc(d.address)).sort()[0]));

const ORDER = ['base', 'ethereum', 'bnb', 'apechain', 'robinhood'];
type StepSt = 'todo' | 'pending' | 'done' | 'failed' | 'skipped';
type Step = { chain: string; kind: 'hub' | 'vault'; st: StepSt; tx?: string; note?: string };
type FRow = { chain: string; collection: Hex; vault: Hex | null; vaultHub: string; admin: boolean; fee: bigint | null; is1155: boolean;
  owned: Map<number, number> | null; picked: Map<number, number>; manual: string };
type DStep = { chain: string; kind: 'approve' | 'deposit'; ids: bigint[]; amounts: bigint[]; units: number; lz: bigint | null; st: StepSt; tx?: string; note?: string };

const rejected = (e: any) => e?.code === 4001 || e?.cause?.code === 4001 || /user rejected|user denied|rejected in wallet|denied transaction/i.test(String(e?.shortMessage || e?.message || e || ''));

/** The wallet's NFT ids of this collection on one chain (Insight where covered, ERC-721 ownerOf sweep, ERC-1155 balanceOfBatch). */
async function founderOwned(k: string, collection: Hex, is1155: boolean, supply: number): Promise<Map<number, number>> {
  const who = wallet.address as Hex | undefined; const out = new Map<number, number>();
  if (!who) return out;
  const s = new Set<number>();
  try {
    const ins = await import('./insight');
    if (ins.insightOn(k)) for (let p = 0; p < 8; p++) { const { nfts, more } = await ins.ownedNfts(k, who, p, 100); for (const n of nfts) if (lc(n.contract) === lc(collection) && /^\d+$/.test(n.id)) s.add(+n.id); if (!more) break; }
  } catch {}
  const pc = readClient(k);
  const insight = new Set(s); // Insight can lag behind the chain (e.g. right after a sell), so its ids are confirmed on-chain below.
  const unverified = new Set<number>(); // Insight ids whose on-chain check could not run (RPC error): kept as a fallback.
  if (!is1155) {
    const hi = Math.min(Math.max(supply || 0, 0), 20_000);
    const checked = new Set<number>();
    const scan = async (ids: number[]) => {
      try {
        const res = await bulkClient(k).multicall({ multicallAddress: MC3, contracts: ids.map(id => ({ address: collection, abi: ERC721O, functionName: 'ownerOf', args: [BigInt(id)] })), allowFailure: true } as any);
        ids.forEach((id, j) => {
          const r: any = res?.[j];
          if (r?.status === 'success') { checked.add(id); if (lc(String(r.result)) === lc(who)) s.add(id); else s.delete(id); }
          else if (isRevert(r?.error)) { checked.add(id); s.delete(id); } // ownerOf reverts for burned / nonexistent tokens
        });
      } catch {}
    };
    for (let a = 1; a <= hi; a += 250) await scan(Array.from({ length: Math.min(250, hi - a + 1) }, (_, j) => a + j));
    const rest = [...insight].filter(id => !checked.has(id) && (id < 1 || id > hi));
    for (let i = 0; i < rest.length; i += 250) await scan(rest.slice(i, i + 250));
    for (const id of insight) if (!checked.has(id)) unverified.add(id);
    for (const id of unverified) s.add(id);
    [...s].sort((a, b) => a - b).forEach(id => out.set(id, 1));
    return out;
  }
  const hi = Math.min(Math.max(supply || 0, 0), 5000);
  for (let i = 0; i <= hi; i++) s.add(i);
  const cand = [...s].sort((a, b) => a - b);
  for (let i = 0; i < cand.length; i += 200) {
    const part = cand.slice(i, i + 200);
    try {
      const r = await pc.readContract({ address: collection, abi: ERC1155B, functionName: 'balanceOfBatch', args: [part.map(() => who), part.map(n => BigInt(n))] }) as bigint[];
      (r || []).forEach((b, j) => { if (b > 0n) out.set(part[j], Number(b)); });
    } catch { for (const id of part) if (insight.has(id)) out.set(id, 1); }
  }
  return out;
}
/** True when a failed contract read reverted on-chain (as opposed to an RPC / network error). */
function isRevert(e: any): boolean {
  for (let c = e, i = 0; c && i < 8; c = c.cause, i++) if (/ContractFunctionRevertedError|ContractFunctionZeroDataError/.test(String(c.name)) || /reverted/i.test(String(c.shortMessage || ''))) return true;
  return false;
}
/**
 * On-chain ownership of specific ids for `who` on chain `k`.
 * Returns id -> copies held (0 = not owned), or null if the RPC read itself failed (caller should not block on that).
 */
async function ownedOnChain(k: string, collection: Hex, is1155: boolean, who: Hex, ids: bigint[]): Promise<Map<string, number> | null> {
  const out = new Map<string, number>();
  if (!ids.length) return out;
  try {
    if (is1155) {
      const r = await readClient(k).readContract({ address: collection, abi: ERC1155B, functionName: 'balanceOfBatch', args: [ids.map(() => who), ids] }) as bigint[];
      if (!Array.isArray(r) || r.length !== ids.length) return null;
      ids.forEach((id, i) => out.set(id.toString(), Number(r[i])));
      return out;
    }
    const res = await bulkClient(k).multicall({ multicallAddress: MC3, contracts: ids.map(id => ({ address: collection, abi: ERC721O, functionName: 'ownerOf', args: [id] })), allowFailure: true } as any);
    if (!Array.isArray(res) || res.length !== ids.length) return null;
    for (let i = 0; i < ids.length; i++) {
      const r: any = res[i];
      if (r?.status === 'success') out.set(ids[i].toString(), lc(String(r.result)) === lc(who) ? 1 : 0);
      else if (isRevert(r?.error)) out.set(ids[i].toString(), 0);
      else return null; // RPC hiccup on this call: don't block the sale
    }
    return out;
  } catch { return null; }
}
const MC3 = '0xcA11bde05977b3631167028862bE2a173976CA11' as Hex;
const ERC721O = parseAbi(['function ownerOf(uint256) view returns (address)']);
const ERC1155B = parseAbi(['function balanceOfBatch(address[] accounts, uint256[] ids) view returns (uint256[])']);

/** Selected ids + amounts for one chain: ticked ids plus typed ids ("12, 40" or "12:3" for 1155). */
function pickedOf(r: FRow): { ids: bigint[]; amounts: bigint[]; units: number; err: string } {
  const m = new Map<string, bigint>();
  for (const [id, a] of r.picked) if (a > 0) m.set(String(id), BigInt(r.is1155 ? a : 1));
  const t = parseIds(r.manual, r.is1155);
  if (r.manual.trim() && t.err && !/Max/.test(t.err)) return { ids: [], amounts: [], units: 0, err: t.err };
  t.ids.forEach((id, i) => m.set(id.toString(), r.is1155 ? t.amounts[i] : 1n));
  const ids = [...m.keys()].map(x => BigInt(x)), amounts = [...m.values()];
  return { ids, amounts, units: amounts.reduce((a, b) => a + Number(b), 0), err: '' };
}

const GW = 'https://gateway.pinata.cloud/ipfs/';
const pinReady = () => !!THIRDWEB_CLIENT_ID;
export function mountXFounder(slot: HTMLElement | null, deps: Dep[] | null | undefined, col: { name?: string; supply?: number; slug?: string } = {}) {
  function imgPreviewSrc(file: File | null, preview: string, url: string) {
    if (file && preview) return preview;
    const u = url.trim(); if (!u) return '';
    const p = ipfsPath(u); if (p) return GW + p;
    return /^https:\/\/\S+$/i.test(u) ? u : '';
  }

  const f = xFactory() as Hex;
  const ds = (deps || []).filter(d => d?.address && X_EIDS[d.chain] && chains[d.chain])
    .sort((a, b) => ORDER.indexOf(a.chain) - ORDER.indexOf(b.chain));
  if (!slot || !f || !ds.length) return;
  slot.hidden = false;
  const key = hubKey(ds);
  const S = {
    hub: null as Hex | null, hubChain: '', hubFounder: '',
    rows: ds.map(d => ({ chain: d.chain, collection: d.address as Hex, vault: null, vaultHub: '', admin: false, fee: null, is1155: false,
      owned: null, picked: new Map<number, number>(), manual: '' } as FRow)),
    home: (ds.find(d => d.chain === 'base') || ds[0]).chain,
    supply: col.supply ? String(col.supply) : '', name: col.name ? col.name + ' Token' : '', symbol: '',
    imgFile: null as File | null, imgPreview: '', imgUrl: '', imgPinned: '', uriDone: '',
    steps: [] as Step[], dsteps: [] as DStep[], busy: false, msg: '', loaded: false, ownedLoaded: false, ownedFor: '',
  };
  const nm = (k: string) => esc(chains[k]?.name || k);

  const load = async () => {
    const who = wallet.address as Hex | undefined;
    S.hub = null; S.hubChain = ''; S.hubFounder = '';
    if (who) {
      // hub of this wallet (new setup) ...
      const found = await Promise.all(Object.keys(X_EIDS).filter(k => chains[k]).map(async k => {
        try { const pc = readClient(k); const h = await pc.readContract({ address: f, abi: XF, functionName: 'predictHub', args: [X_EIDS[k], who, key] }) as Hex; const code = await pc.getCode({ address: h }); return code && code !== '0x' ? { k, h } : null; } catch { return null; }
      }));
      const hit = found.find(Boolean); if (hit) { S.hub = hit.h; S.hubChain = hit.k; S.hubFounder = who; }
    }
    await Promise.all(S.rows.map(async r => {
      const pc = readClient(r.chain);
      try {
        const [v, adm, fee, i1155] = await Promise.all([
          pc.readContract({ address: f, abi: XF, functionName: 'vaultOfCollection', args: [r.collection] }) as Promise<string>,
          who ? pc.readContract({ address: f, abi: XF, functionName: 'isCollectionAdmin', args: [r.collection, who] }) as Promise<boolean> : Promise.resolve(false),
          pc.readContract({ address: f, abi: XF, functionName: 'creationFee' }).catch(() => null) as Promise<bigint | null>,
          pc.readContract({ address: f, abi: XF, functionName: 'is1155Collection', args: [r.collection] }).catch(() => false) as Promise<boolean>,
        ]);
        r.vault = v && lc(v) !== ZERO ? v as Hex : null;
        r.admin = !!adm; r.fee = fee; r.is1155 = !!i1155;
        r.vaultHub = r.vault ? lc(String(await pc.readContract({ address: r.vault, abi: XV, functionName: 'hub' }))) : '';
      } catch {}
    }));
    // ... or a hub another admin wallet created (found through an existing vault of this collection).
    if (!S.hub) {
      const v = S.rows.find(r => r.vault);
      if (v?.vault) {
        try {
          const pc = readClient(v.chain);
          const [h, eid] = await Promise.all([pc.readContract({ address: v.vault, abi: XV, functionName: 'hub' }) as Promise<Hex>, pc.readContract({ address: v.vault, abi: XV, functionName: 'hubEid' })]);
          const hc = Object.keys(X_EIDS).find(k => X_EIDS[k] === Number(eid)) || '';
          if (hc && chains[hc]) { S.hub = h; S.hubChain = hc; S.hubFounder = lc(String(await readClient(hc).readContract({ address: h, abi: XHUBF, functionName: 'founder' }))); }
        } catch {}
      }
    }
    S.loaded = true; draw();
    if (S.hub && S.rows.some(r => r.vault)) loadOwned();
  };
  const loadOwned = async () => {
    const who = lc(wallet.address); if (!who || S.ownedFor === who && S.ownedLoaded) return;
    S.ownedFor = who; S.ownedLoaded = false;
    const sup = Number(col.supply) || 0;
    await Promise.all(S.rows.filter(r => r.vault).map(async r => { r.owned = await founderOwned(r.chain, r.collection, r.is1155, sup); }));
    S.ownedLoaded = true; draw(); await quoteDeposits();
  };

  // ---------------------------------------------------------------- setup steps
  const planSteps = (): Step[] => {
    const out: Step[] = [];
    if (!S.hub) {
      out.push({ chain: S.home, kind: 'hub', st: 'todo' });
      for (const r of S.rows) if (r.chain !== S.home) out.push({ chain: r.chain, kind: 'vault', st: 'todo' });
    } else {
      for (const r of S.rows) if (!r.vault) out.push({ chain: r.chain, kind: 'vault', st: 'todo' });
    }
    for (const s of out) {
      const r = S.rows.find(x => x.chain === s.chain);
      if (s.kind === 'vault' && r?.vault) { s.st = 'skipped'; s.note = 'already set up for another 404 swap'; }
      else if (r && !r.admin) { s.st = 'skipped'; s.note = 'your wallet is not admin of the collection here'; }
    }
    return out;
  };
  const feeOf = (k: string) => S.rows.find(r => r.chain === k)?.fee ?? null;

  /** Token metadata JSON (same shape as the single-chain escrow): image pinned to IPFS, JSON pinned to IPFS, stored as the token's contractURI. */
  const buildURI = async (): Promise<string> => {
    if (S.uriDone) return S.uriDone;
    let image = S.imgUrl.trim();
    if (!S.imgFile && image && !/^(ipfs:\/\/\S+|https:\/\/\S+)$/i.test(image)) throw new Error('Token image must be an ipfs:// or https:// URL.');
    if (S.imgFile) {
      if (!pinReady()) throw new Error('Image upload is not available on this site; paste an image URL (ipfs:// or https://).');
      if (!S.imgPinned) { st_msg('Uploading the token image to IPFS…'); S.imgPinned = await (await import('./lpmedia')).pinImage(S.imgFile); }
      image = S.imgPinned;
    }
    if (!image) return '';
    const obj = { name: S.name.trim(), symbol: S.symbol.trim(), description: '', image, external_link: '', socials: { x: '', telegram: '', website: '' } };
    if (pinReady()) { st_msg('Pinning token info to IPFS…'); S.uriDone = await (await import('./lpmedia')).pinJson('token.json', obj); }
    else S.uriDone = 'data:application/json;base64,' + btoa(unescape(encodeURIComponent(JSON.stringify(obj))));
    return S.uriDone;
  };
  const st_msg = (m: string) => { S.msg = esc(m); draw(); };

  const runSetup = async () => {
    if (S.busy) return;
    if (!wallet.address) { S.msg = '<span class="err">Connect your wallet first.</span>'; draw(); return; }
    if (!S.hub) {
      if (!(BigInt(S.supply.trim() || '0') > 0n)) { S.msg = '<span class="err">Enter the total NFT count.</span>'; draw(); return; }
      if (!S.name.trim() || !S.symbol.trim()) { S.msg = '<span class="err">Enter the token name and symbol.</span>'; draw(); return; }
      const hr = S.rows.find(r => r.chain === S.home);
      if (hr && !hr.admin) { S.msg = '<span class="err">Your wallet is not admin of the collection on ' + nm(S.home) + '. Pick another home chain or connect the admin wallet.</span>'; draw(); return; }
    } else if (lc(S.hubFounder) !== lc(wallet.address)) {
      S.msg = '<span class="err">Only the wallet that created this 404 swap (' + esc(short(S.hubFounder)) + ') can add chains.</span>'; draw(); return;
    }
    S.busy = true; S.msg = ''; S.steps = planSteps(); draw();
    for (const st of S.steps) {
      if (st.st === 'skipped') continue;
      st.st = 'pending'; draw();
      try {
        const fee = await readClient(st.chain).readContract({ address: f, abi: XF, functionName: 'creationFee' }) as bigint;
        if (st.kind === 'hub') {
          const uri = await buildURI();
          const local = S.rows.find(x => x.chain === S.home);
          const h = await send(st.chain, { address: f, abi: XF, functionName: 'createHub', args: [{ key, nftSupply: BigInt(S.supply.trim()), fallbackRoyalty: me(), name: S.name.trim(), symbol: S.symbol.trim(), contractURI: uri, localCollection: (local && local.admin ? local.collection : ZERO) as Hex }], value: fee });
          st.tx = h;
        } else {
          if (!S.hubChain) await load();
          const r = S.rows.find(x => x.chain === st.chain)!;
          const h = await send(st.chain, { address: f, abi: XF, functionName: 'createVault', args: [X_EIDS[S.hubChain], key, r.collection], value: fee });
          st.tx = h;
        }
        st.st = 'done';
      } catch (e) {
        st.st = 'failed'; st.note = rejected(e) ? 'Rejected in wallet. Press Resume to continue.' : friendly(e, st.chain);
        break;
      }
      draw();
    }
    S.busy = false; await load();
  };

  // ---------------------------------------------------------------- deposits
  const planDeposits = async (): Promise<DStep[]> => {
    const who = me(); const out: DStep[] = [];
    for (const r of S.rows) {
      if (!r.vault) continue;
      const p = pickedOf(r); if (p.err || !p.units) continue;
      const ok = await readClient(r.chain).readContract({ address: r.collection, abi: NFT, functionName: 'isApprovedForAll', args: [who, r.vault] }).catch(() => false);
      if (!ok) out.push({ chain: r.chain, kind: 'approve', ids: [], amounts: [], units: 0, lz: null, st: 'todo' });
      // batches of at most MAX_UNITS copies
      let ids: bigint[] = [], amts: bigint[] = [], u = 0;
      const flush = () => { if (u) out.push({ chain: r.chain, kind: 'deposit', ids, amounts: r.is1155 ? amts : [], units: u, lz: null, st: 'todo' }); ids = []; amts = []; u = 0; };
      p.ids.forEach((id, i) => {
        let left = r.is1155 ? Number(p.amounts[i]) : 1;
        while (left > 0) {
          const take = Math.min(left, MAX_UNITS - u);
          ids.push(id); amts.push(BigInt(take)); u += take; left -= take;
          if (u >= MAX_UNITS) flush();
        }
      });
      flush();
    }
    for (const d of out) if (d.kind === 'deposit') d.lz = await readClient(d.chain).readContract({ address: S.rows.find(r => r.chain === d.chain)!.vault!, abi: XV, functionName: 'quoteFounderDeposit', args: [BigInt(d.units)] }).catch(() => null) as bigint | null;
    return out;
  };
  const quoteDeposits = async () => { if (S.busy || !wallet.address) return; try { S.dsteps = S.dsteps.some(d => d.st !== 'todo') ? S.dsteps : await planDeposits(); } catch {} draw(); };

  const runDeposits = async () => {
    if (S.busy) return;
    S.busy = true; S.msg = ''; draw();
    try {
      S.dsteps = await planDeposits();
      if (!S.dsteps.length) throw new Error('Pick at least one NFT.');
      for (const d of S.dsteps) {
        const r = S.rows.find(x => x.chain === d.chain)!;
        d.st = 'pending'; draw();
        try {
          if (d.kind === 'approve') d.tx = await send(d.chain, { address: r.collection, abi: NFT, functionName: 'setApprovalForAll', args: [r.vault!, true] });
          else {
            const fee = await readClient(d.chain).readContract({ address: r.vault!, abi: XV, functionName: 'quoteFounderDeposit', args: [BigInt(d.units)] }) as bigint;
            d.lz = fee;
            d.tx = await send(d.chain, { address: r.vault!, abi: XV, functionName: 'founderDeposit', args: [d.ids, d.amounts], value: fee > 0n ? fee * 105n / 100n : 0n });
            // Drop deposited NFTs from this chain's picker right away (the indexer can lag behind the chain).
            if (r.owned) d.ids.forEach((b, i) => { const id = Number(b); const have = r.owned!.get(id); if (have == null) return; const left = r.is1155 ? have - Number(d.amounts[i] ?? 1n) : 0; if (left > 0) r.owned!.set(id, left); else { r.owned!.delete(id); r.picked.delete(id); } });
          }
          d.st = 'done';
        } catch (e) { d.st = 'failed'; d.note = rejected(e) ? 'Rejected in wallet. Press Deposit again to continue.' : friendly(e, d.chain); break; }
        draw();
      }
      if (S.dsteps.every(d => d.st === 'done')) {
        for (const r of S.rows) { r.picked.clear(); r.manual = ''; }
        S.msg = 'Deposited. Tokens arrive on ' + nm(S.hubChain) + '.';
        S.dsteps = [];
      }
    } catch (e) { S.msg = '<span class="err">' + esc(friendly(e, S.hubChain)) + '</span>'; }
    S.busy = false;
    const keep = S.dsteps, msg = S.msg;
    S.ownedFor = ''; await load(); S.dsteps = keep; S.msg = msg; draw();
  };

  // ---------------------------------------------------------------- render
  const stLabel = (s: StepSt) => s === 'done' ? '<span class="ok">✓ done</span>' : s === 'pending' ? '⏳ confirm in wallet…' : s === 'failed' ? '<span class="err">✗ failed</span>' : s === 'skipped' ? '<span class="mut">skipped</span>' : '<span class="mut">waiting</span>';
  const stepsHtml = (list: (Step | DStep)[]) => list.length ? '<ul class="small" style="padding-left:18px;margin:6px 0">' + list.map(s => {
    const what = 'kind' in s && s.kind === 'hub' ? 'Create 404 swap on ' : 'kind' in s && s.kind === 'vault' ? 'Add ' : 'kind' in s && s.kind === 'approve' ? 'Approve NFTs on ' : 'Deposit ' + (('units' in s) ? s.units + ' on ' : '');
    const lz = 'lz' in s && s.kind === 'deposit' && s.lz != null && s.lz > 0n ? ' <span class="mut">(LayerZero fee ' + nat(s.chain, s.lz) + ')</span>' : '';
    return '<li>' + what + (what.endsWith('on ') || s.kind !== 'deposit' ? nm(s.chain) : nm(s.chain)) + (s.kind === 'hub' ? ' (home)' : '') + ': ' + stLabel(s.st) + (s.tx ? txLink(s.chain, s.tx) : '') + lz + (s.note ? ' <span class="mut">' + esc(s.note) + '</span>' : '') + '</li>';
  }).join('') + '</ul>' : '';

  const draw = () => {
    if (!slot) return;
    if (!S.loaded) { slot.innerHTML = '<h4>404 swap</h4><p class="small">Loading…</p>'; return; }
    const who = wallet.address;
    let h = '';
    if (!S.hub) {
      h += setupFormHtml(who);
    } else {
      const missing = S.rows.filter(r => !r.vault);
      h += '<h4>404 swap</h4><p class="small">✓ Set up. Home chain (token + pool): <b>' + nm(S.hubChain) + '</b>.</p>';
      if (S.steps.length) h += stepsHtml(S.steps);
      if (missing.length) {
        const addable = missing.filter(r => r.admin);
        h += '<p class="small">Not added yet: ' + missing.map(r => nm(r.chain) + (r.admin ? '' : ' <span class="mut">(your wallet is not admin there)</span>')).join(', ') + '.</p>';
        if (addable.length && lc(S.hubFounder) === lc(who)) h += '<p class="small">Creation fee: ' + addable.map(r => nm(r.chain) + ' ' + nat(r.chain, r.fee)).join(' · ') + '</p>'
          + '<button class="bbtn go" data-xf4="setup"' + (S.busy ? ' disabled' : '') + '>' + (S.steps.some(s => s.st === 'failed') ? 'Resume' : 'Add remaining chains') + '</button>';
      }
      h += fundHtml(who);
    }
    slot.innerHTML = h + (S.msg ? '<p class="small">' + S.msg + '</p>' : '');
    hydrateThumbs(slot);
  };

  const imgFieldHtml = () => {
    const prev = imgPreviewSrc(S.imgFile, S.imgPreview, S.imgUrl);
    return '<div class="small" style="margin:6px 0"><span>Token image <i class="mut">(optional)</i></span><div style="display:flex;gap:10px;align-items:center;margin-top:4px">'
      + (prev ? '<img src="' + esc(prev) + '" alt="" width="56" height="56" style="object-fit:cover;border-radius:8px">' : '<i class="bph" style="display:inline-block;width:56px;height:56px;border-radius:8px;background:#222"></i>')
      + '<div style="flex:1">' + (pinReady() ? '<label class="small swfile"><input type="file" accept="image/png,image/jpeg,image/gif,image/webp,image/svg+xml" data-xfimg></label>' : '')
      + '<label class="small"><span>' + (pinReady() ? 'or image URL' : 'Image URL') + ' <i class="mut">(ipfs:// or https://)</i></span><input data-xf="imgUrl" placeholder="ipfs://… or https://…" value="' + esc(S.imgFile ? '' : S.imgUrl) + '"' + (S.imgFile ? ' disabled' : '') + '></label>'
      + (S.imgFile ? '<button class="bbtn sm" data-xf4="imgclear"' + (S.busy ? ' disabled' : '') + '>Remove image</button>' : '') + '</div></div></div>';
  };

  const setupFormHtml = (who: string | null | undefined) => {
    const steps = planSteps();
    const pay = steps.filter(s => s.st !== 'skipped');
    const notAdmin = S.rows.filter(r => !r.admin);
    const hr = S.rows.find(r => r.chain === S.home);
    const blocked = !who || !pay.length || !!(hr && !hr.admin);
    let h = '<h4>Create 404 swap</h4><p class="small">One token and trading pool on a home chain. Holders can swap NFTs in from any chain.</p>';
    if (!who) return h + '<p class="small">Connect the wallet that is admin of this collection.</p>';
    h += '<label class="small"><span>Token name</span><input data-xf="name" value="' + esc(S.name) + '"></label>'
      + '<label class="small"><span>Symbol</span><input data-xf="symbol" placeholder="FOOTS" value="' + esc(S.symbol) + '"></label>'
      + imgFieldHtml()
      + '<label class="small"><span>Home chain (token + pool)</span><select data-xf="home">' + Object.keys(X_EIDS).filter(k => chains[k]).map(k => '<option value="' + k + '"' + (k === S.home ? ' selected' : '') + '>' + nm(k) + '</option>').join('') + '</select></label>'
      + '<label class="small"><span>Total NFTs across all chains</span><input data-xf="supply" inputmode="numeric" value="' + esc(S.supply) + '"></label>';
    h += '<p class="small"><b>Creation fee:</b> ' + (pay.length ? pay.map(s => nm(s.chain) + ' ' + nat(s.chain, feeOf(s.chain))).join(' · ') + ' <span class="mut">(about $4 per chain, paid on that chain)</span>' : 'nothing to create') + '</p>';
    h += '<p class="small">Chains: ' + S.rows.map(r => nm(r.chain)).join(', ') + '. Steps: ' + steps.filter(s => s.st !== 'skipped').length + ' transaction' + (steps.filter(s => s.st !== 'skipped').length === 1 ? '' : 's') + '; MetaMask switches chains for you.</p>';
    if (notAdmin.length) h += '<p class="small err">Your wallet is not admin of the collection on: ' + notAdmin.map(r => nm(r.chain)).join(', ') + '. ' + (hr && !hr.admin ? 'It is the home chain, so creation is blocked: pick another home chain or connect the admin wallet.' : 'Those chains are skipped; an admin wallet can add them later.') + '</p>';
    if (S.steps.length) h += stepsHtml(S.steps);
    const resume = S.steps.some(s => s.st === 'failed');
    h += '<button class="bbtn go" data-xf4="setup"' + (S.busy || blocked ? ' disabled' : '') + '>' + (S.busy ? 'Working…' : resume ? 'Resume' : 'Create 404 swap') + '</button>';
    return h;
  };

  const fundHtml = (who: string | null | undefined) => {
    const vs = S.rows.filter(r => r.vault);
    let h = '<h5 style="margin:12px 0 4px">Fund with NFTs</h5>';
    if (!who) return h + '<p class="small">Connect your wallet.</p>';
    if (!vs.length) return h + '<p class="small">No chain is added yet.</p>';
    if (S.hubFounder && lc(S.hubFounder) !== lc(who)) return h + '<p class="small">Only the founder wallet (' + esc(short(S.hubFounder)) + ') can fund this 404 swap.</p>';
    h += '<p class="small">Pick NFTs on any chain. You get their tokens on ' + nm(S.hubChain) + ', no fee. Up to ' + MAX_UNITS + ' per transaction.</p>';
    let total = 0;
    for (const r of vs) {
      const p = pickedOf(r); total += p.err ? 0 : p.units;
      const all = !!r.owned && r.owned.size > 0 && [...r.owned.keys()].every(id => r.picked.has(id));
      h += '<div class="small" style="margin:8px 0;padding:6px 0;border-top:1px solid #222"><b>' + nm(r.chain) + '</b> · ';
      if (!r.owned) h += '<span class="mut">loading your NFTs…</span>';
      else if (!r.owned.size) h += '<span class="mut">none found in your wallet</span>';
      else {
        h += '<label class="chk"><input type="checkbox" data-xfall="' + esc(r.chain) + '"' + (all ? ' checked' : '') + (S.busy ? ' disabled' : '') + '> select all (' + r.owned.size + ')</label>';
        h += '<div class="swpick" style="max-height:180px;overflow:auto">' + [...r.owned.entries()].slice(0, 1000).map(([id, b]) => '<label class="chk nthl"><input type="checkbox" data-xfpick="' + esc(r.chain) + '" value="' + id + '"' + (r.picked.has(id) ? ' checked' : '') + (S.busy ? ' disabled' : '') + '>' + thumbSlot(r.chain, r.collection, id, col.slug) + ' #' + id + (r.is1155 ? ' <i class="mut">×' + b + '</i>' : '') + '</label>').join('') + '</div>';
      }
      h += '<input data-xfman="' + esc(r.chain) + '" placeholder="' + (r.is1155 ? 'Or type IDs: 12:3, 40' : 'Or type IDs: 12, 40, 41') + '" value="' + esc(r.manual) + '">'
        + (p.err ? ' <span class="err">' + esc(p.err) + '</span>' : p.units ? ' <span class="mut">' + p.units + ' selected</span>' : '') + '</div>';
    }
    const pend = S.dsteps.filter(d => d.st !== 'done');
    const lz = S.dsteps.filter(d => d.kind === 'deposit' && d.lz && d.lz > 0n);
    if (lz.length) h += '<p class="small">LayerZero fee: ' + lz.map(d => nm(d.chain) + ' ' + nat(d.chain, d.lz)).join(' · ') + '</p>';
    if (S.dsteps.length) h += stepsHtml(S.dsteps);
    h += '<button class="bbtn go" data-xf4="deposit"' + (S.busy || (!total && !pend.length) ? ' disabled' : '') + '>' + (S.busy ? 'Working…' : pend.length && S.dsteps.some(d => d.st === 'failed') ? 'Deposit (resume)' : 'Deposit' + (total ? ' ' + total : '')) + '</button>';
    return h;
  };

  // ---------------------------------------------------------------- events
  let qT: any, imgT: any;
  const requote = () => { clearTimeout(qT); qT = setTimeout(() => { if (!S.dsteps.some(d => d.st === 'failed')) S.dsteps = []; quoteDeposits(); }, 400); };
  slot.addEventListener('input', (e) => {
    const t = e.target as HTMLInputElement; if (!t?.dataset) return;
    if (t.dataset.xf === 'imgUrl') { S.imgUrl = t.value; S.uriDone = ''; clearTimeout(imgT); imgT = setTimeout(draw, 700); return; }
    if (t.dataset.xf && t.dataset.xf !== 'home') { (S as any)[t.dataset.xf] = t.value; return; }
    if (t.dataset.xfman) { const r = S.rows.find(x => x.chain === t.dataset.xfman); if (r) { r.manual = t.value; requote(); } }
  });
  slot.addEventListener('change', (e) => {
    const t = e.target as HTMLInputElement; if (!t?.dataset) return;
    if (t.dataset.xf === 'home') { S.home = t.value; S.steps = []; draw(); return; }
    if ('xfimg' in t.dataset) {
      const fl = t.files && t.files[0];
      if (fl && (!/^image\//.test(fl.type) || fl.size > 20 * 1048576)) { S.msg = '<span class="err">Token image must be an image of at most 20 MB.</span>'; draw(); return; }
      if (S.imgPreview) URL.revokeObjectURL(S.imgPreview);
      S.imgFile = fl || null; S.imgPreview = fl ? URL.createObjectURL(fl) : ''; S.imgPinned = ''; S.uriDone = ''; S.msg = ''; draw(); return;
    }
    const pc = t.dataset.xfpick, ac = t.dataset.xfall;
    if (pc) { const r = S.rows.find(x => x.chain === pc); if (r) { const id = Number(t.value); if (t.checked) r.picked.set(id, r.owned?.get(id) || 1); else r.picked.delete(id); draw(); requote(); } }
    if (ac) { const r = S.rows.find(x => x.chain === ac); if (r?.owned) { if (t.checked) for (const [id, b] of r.owned) r.picked.set(id, b); else r.picked.clear(); draw(); requote(); } }
  });
  slot.addEventListener('click', (e) => {
    const t = (e.target as HTMLElement)?.closest?.('[data-xf4]') as HTMLElement | null; if (!t) return;
    if (t.dataset.xf4 === 'imgclear') { if (S.imgPreview) URL.revokeObjectURL(S.imgPreview); S.imgFile = null; S.imgPreview = ''; S.imgPinned = ''; S.uriDone = ''; draw(); return; }
    if (t.dataset.xf4 === 'setup') runSetup();
    if (t.dataset.xf4 === 'deposit') runDeposits();
  });
  draw(); load();
}
