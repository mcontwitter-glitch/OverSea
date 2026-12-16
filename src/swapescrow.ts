// NFT <-> token swap escrow UI (NFTSwapEscrow / NFTSwapEscrowFactory). Only imported when config/swapescrow.json has a
// factory for one of the collection's chains (see swapescrowflag.ts). The connected wallet signs every tx; this module never
// sends one itself. Collection page: Token tab (price, quotes, Deposit = sell NFTs, Withdraw = buy random NFTs).
// Founder modal: Add swap escrow (factory.create) and Deposit more NFTs (escrow.depositMore).
import { createWalletClient, custom, formatUnits, parseAbi, type Hex } from 'viem';
import CFG from '../config/collections.json';
import { wallet, readClient, ensureChain, vchain, friendly, onWallet, openConnect } from './wallet';
import { logo, esc, short } from './gx';
import { swapFactory } from './swapescrowflag';
import { ownedNfts, insightOn } from './insight';

type Dep = { chain: string; address: string };
const chains = CFG.chains as Record<string, { name: string; chainId: number; native: string; explorer: string }>;
const ZERO = '0x0000000000000000000000000000000000000000';
const TOTAL = 1_000_000_000n * 10n ** 18n;
const MAX_BATCH = 50;
const FACTORY = parseAbi([
  'function escrowOf(address) view returns (address)',
  'function isCollectionAdmin(address,address) view returns (bool)',
  'function create(address collection,uint256 nftSupply,uint256[] founderTokenIds,address fallbackRoyalty,string name,string symbol) returns (address)',
]);
const ESCROW = parseAbi([
  'function token() view returns (address)',
  'function collection() view returns (address)',
  'function founder() view returns (address)',
  'function tokensPerNFT() view returns (uint256)',
  'function nftsInEscrow() view returns (uint256)',
  'function heldIds(uint256,uint256) view returns (uint256[])',
  'function feeRecipient() view returns (address)',
  'function buyQuote(uint256) view returns (uint256 cost, uint256 fee)',
  'function sellQuote(uint256) view returns (uint256 payout, uint256 fee)',
  'function sell(uint256[] tokenIds, uint256 minOut) returns (uint256)',
  'function buy(uint256 count, uint256 maxIn) returns (uint256[])',
  'function depositMore(uint256[] tokenIds, uint256 minOut) returns (uint256)',
]);
const ERC20 = parseAbi([
  'function name() view returns (string)', 'function symbol() view returns (string)',
  'function balanceOf(address) view returns (uint256)', 'function allowance(address,address) view returns (uint256)',
  'function approve(address,uint256) returns (bool)',
]);
const ERC721 = parseAbi([
  'function isApprovedForAll(address,address) view returns (bool)', 'function setApprovalForAll(address,bool)',
  'function ownerOf(uint256) view returns (address)', 'function totalSupply() view returns (uint256)',
]);
const DEX: Record<string, string> = { ethereum: 'ethereum', base: 'base', bnb: 'bsc', apechain: 'apechain', robinhood: 'robinhood' };

const lc = (a?: string | null) => (a || '').toLowerCase();
const isAddr = (a: string) => /^0x[0-9a-fA-F]{40}$/.test(a);
const rejected = (e: any) => e?.code === 4001 || e?.cause?.code === 4001 || /user rejected|user denied|rejected in wallet|denied transaction/i.test(String(e?.shortMessage || e?.message || e || ''));
const ft = (v: bigint | null | undefined, max = 2) => v == null ? '-' : Number(formatUnits(v, 18)).toLocaleString(undefined, { maximumFractionDigits: max });
const usd = (v: bigint | null | undefined, p: number | null) => v == null || p == null ? '' : ' · $' + (Number(formatUnits(v, 18)) * p).toLocaleString(undefined, { maximumFractionDigits: 2 });
const txLink = (k: string, h: string) => chains[k]?.explorer ? ` <a href="${esc(chains[k].explorer)}/tx/${esc(h)}" target="_blank" rel="noopener">Tx ↗</a>` : '';
const addrLink = (k: string, a: string) => chains[k]?.explorer ? `<a class="mono" href="${esc(chains[k].explorer)}/address/${esc(a)}" target="_blank" rel="noopener">${esc(short(a))}</a>` : esc(short(a));
const parseIds = (s: string) => [...new Set((s || '').split(/[\s,]+/).filter(x => /^\d+$/.test(x)))].map(x => BigInt(x));
function me(): Hex { const a = wallet.address as Hex | undefined; if (!a || !wallet.provider) throw new Error('Connect your wallet first.'); return a; }
function wc(k: string) { return createWalletClient({ chain: vchain(k), transport: custom(wallet.provider) }); }

/** Simulate, send from the connected wallet, wait for the receipt. Returns the tx hash. */
async function send(k: string, req: { address: Hex; abi: any; functionName: string; args?: any[] }): Promise<Hex> {
  const account = me(); await ensureChain(k);
  const pc = readClient(k);
  await pc.simulateContract({ ...req, account } as any);
  let gas: bigint | undefined;
  try { gas = (await pc.estimateContractGas({ ...req, account } as any)) * 13n / 10n; } catch {}
  const hash = await wc(k).writeContract({ ...req, account, chain: vchain(k), ...(gas ? { gas } : {}) } as any);
  const rc = await pc.waitForTransactionReceipt({ hash, timeout: 180_000 });
  if (rc?.status !== 'success') throw new Error('Transaction reverted.');
  return hash;
}

export type EscrowRef = { chain: string; collection: Hex; escrow: Hex };
/** Escrows that exist for this collection (factory configured AND escrowOf != 0). */
export async function findEscrows(deps: Dep[] | null | undefined): Promise<EscrowRef[]> {
  const out = await Promise.all((deps || []).filter(d => d?.address && swapFactory(d.chain) && chains[d.chain]).map(async d => {
    try {
      const e = await readClient(d.chain).readContract({ address: swapFactory(d.chain) as Hex, abi: FACTORY, functionName: 'escrowOf', args: [d.address as Hex] }) as string;
      return e && lc(e) !== ZERO ? { chain: d.chain, collection: d.address as Hex, escrow: e as Hex } : null;
    } catch { return null; }
  }));
  return out.filter(Boolean) as EscrowRef[];
}

type Info = { token: Hex; name: string; symbol: string; tpn: bigint; inEscrow: bigint; founder: string; feeTo: string;
  buy1: bigint; buyFee1: bigint; sell1: bigint; sellFee1: bigint; bal: bigint | null; allow: bigint | null; nftOk: boolean | null; price: number | null; priceErr: boolean; pairUrl: string };

async function loadInfo(r: EscrowRef): Promise<Info> {
  const pc = readClient(r.chain), a = r.escrow;
  const rd = (fn: string, args: any[] = []) => pc.readContract({ address: a, abi: ESCROW, functionName: fn as any, args } as any) as Promise<any>;
  const [token, tpn, inEscrow, founder, feeTo, bq, sq] = await Promise.all([
    rd('token'), rd('tokensPerNFT'), rd('nftsInEscrow'), rd('founder'), rd('feeRecipient').catch(() => ''), rd('buyQuote', [1n]), rd('sellQuote', [1n]),
  ]);
  const t = token as Hex; const who = wallet.address as Hex | undefined;
  const [name, symbol, bal, allow, nftOk] = await Promise.all([
    pc.readContract({ address: t, abi: ERC20, functionName: 'name' }).catch(() => ''),
    pc.readContract({ address: t, abi: ERC20, functionName: 'symbol' }).catch(() => ''),
    who ? pc.readContract({ address: t, abi: ERC20, functionName: 'balanceOf', args: [who] }).catch(() => null) : null,
    who ? pc.readContract({ address: t, abi: ERC20, functionName: 'allowance', args: [who, a] }).catch(() => null) : null,
    who ? pc.readContract({ address: r.collection, abi: ERC721, functionName: 'isApprovedForAll', args: [who, a] }).catch(() => null) : null,
  ]);
  const info: Info = { token: t, name: String(name || ''), symbol: String(symbol || ''), tpn, inEscrow, founder: String(founder || ''), feeTo: String(feeTo || ''),
    buy1: bq?.[0] ?? 0n, buyFee1: bq?.[1] ?? 0n, sell1: sq?.[0] ?? 0n, sellFee1: sq?.[1] ?? 0n, bal: bal as any, allow: allow as any, nftOk: nftOk as any, price: null, priceErr: false, pairUrl: '' };
  try {
    const j = await (await fetch(`https://api.dexscreener.com/latest/dex/tokens/${t}`)).json();
    const want = DEX[r.chain];
    const pairs = (Array.isArray(j?.pairs) ? j.pairs : []).filter((p: any) => p && lc(p.baseToken?.address) === lc(t) && (!want || p.chainId === want) && Number(p.priceUsd) > 0);
    pairs.sort((x: any, y: any) => (Number(y?.liquidity?.usd) || 0) - (Number(x?.liquidity?.usd) || 0));
    if (pairs[0]) { info.price = Number(pairs[0].priceUsd); info.pairUrl = String(pairs[0].url || ''); }
  } catch { info.priceErr = true; }
  return info;
}

/** The wallet's NFT ids of this collection on this chain: hint (page's live owner map) + Insight where covered. */
async function ownedIds(k: string, collection: string, hint?: (chain: string, owner: string) => number[]): Promise<number[]> {
  const who = wallet.address; if (!who) return [];
  const s = new Set<number>((hint?.(k, who) || []).filter(n => Number.isFinite(n)));
  if (insightOn(k)) {
    try { for (let p = 0; p < 6; p++) { const { nfts, more } = await ownedNfts(k, who, p, 100); for (const n of nfts) if (lc(n.contract) === lc(collection)) s.add(+n.id); if (!more) break; } } catch {}
  }
  return [...s].sort((a, b) => a - b);
}

function pickerHtml(ids: number[] | null, picked: Set<number>, manual: string, key: string) {
  const list = ids == null ? '<p class="mut small"><span class="spin"></span> Loading your NFTs…</p>'
    : ids.length ? `<div class="swpick">${ids.slice(0, 400).map(id => `<label class="chk"><input type="checkbox" data-sw-pick="${key}" value="${id}" ${picked.has(id) ? 'checked' : ''}> #${id}</label>`).join('')}</div>`
    : '<p class="mut small">No NFTs of this collection found in your wallet on this chain.</p>';
  return `${list}<label class="small"><span>Or type token IDs <i class="mut">(comma separated)</i></span><input data-sw-manual="${key}" placeholder="12, 40, 41" value="${esc(manual)}"></label>`;
}
const allPicked = (picked: Set<number>, manual: string) => [...new Set([...[...picked].map(n => BigInt(n)), ...parseIds(manual)])];

// ------------------------------------------------------------------ collection page: Token tab (v2: bridge look, chart, Uniswap-style swap, escrow grid)

type Range = '1H' | '24H' | '7D';
type Market = { price: number | null; change24: number | null; liq: number | null; mcap: number | null; fdv: number | null; pool: string; pairUrl: string };
type Panel = {
  refs: EscrowRef[]; k: string; info: Info | null; err: string; ids: number[] | null; picked: Set<number>; manual: string; count: string; busy: boolean; msg: string;
  mode: 'sell' | 'buy'; pickerOpen: boolean; range: Range; mkt: Market | null; mktLoaded: boolean; candles: Partial<Record<Range, [number, number][] | null>>;
  held: number[] | null; shown: number;
};
const GT: Record<string, string> = { ethereum: 'eth', base: 'base', bnb: 'bsc', apechain: 'apechain', robinhood: 'robinhood' };
const RANGE_Q: Record<Range, string> = { '1H': 'minute?aggregate=1&limit=60', '24H': 'hour?aggregate=1&limit=24', '7D': 'hour?aggregate=1&limit=168' };
const PAGE = 24;

async function jget(url: string, ms = 12_000): Promise<any> {
  const ac = new AbortController(); const t = setTimeout(() => ac.abort(), ms);
  try { const r = await fetch(url, { signal: ac.signal }); if (!r.ok) throw new Error(String(r.status)); return await r.json(); } finally { clearTimeout(t); }
}
const num = (v: any): number | null => { const n = Number(v); return v != null && v !== '' && Number.isFinite(n) ? n : null; };

/** Market stats: DexScreener (most-liquid pair where this token is the base) + GeckoTerminal pool stats. */
async function loadMarket(k: string, token: string): Promise<Market> {
  const m: Market = { price: null, change24: null, liq: null, mcap: null, fdv: null, pool: '', pairUrl: '' };
  const [dx, gt] = await Promise.all([
    jget(`https://api.dexscreener.com/latest/dex/tokens/${token}`).catch(() => null),
    GT[k] ? jget(`https://api.geckoterminal.com/api/v2/networks/${GT[k]}/tokens/${token}/pools?page=1`).catch(() => null) : null,
  ]);
  const want = DEX[k];
  const pairs = (Array.isArray(dx?.pairs) ? dx.pairs : []).filter((p: any) => p && lc(p.baseToken?.address) === lc(token) && (!want || p.chainId === want) && Number(p.priceUsd) > 0);
  pairs.sort((x: any, y: any) => (Number(y?.liquidity?.usd) || 0) - (Number(x?.liquidity?.usd) || 0));
  const p = pairs[0];
  if (p) { m.price = num(p.priceUsd); m.change24 = num(p.priceChange?.h24); m.liq = num(p.liquidity?.usd); m.fdv = num(p.fdv); m.mcap = num(p.marketCap); m.pairUrl = String(p.url || ''); m.pool = String(p.pairAddress || ''); }
  const pools = (Array.isArray(gt?.data) ? gt.data : []).slice().sort((a: any, b: any) => (Number(b?.attributes?.reserve_in_usd) || 0) - (Number(a?.attributes?.reserve_in_usd) || 0));
  const g = pools[0]; const a = g?.attributes;
  if (a) {
    const isBase = lc(g?.relationships?.base_token?.data?.id).endsWith(lc(token));
    if (!m.pool) m.pool = String(a.address || '');
    if (m.price == null) m.price = num(isBase ? a.base_token_price_usd : a.quote_token_price_usd);
    if (m.liq == null) m.liq = num(a.reserve_in_usd);
    if (m.fdv == null) m.fdv = num(a.fdv_usd);
    if (m.mcap == null) m.mcap = num(a.market_cap_usd);
    if (m.change24 == null) m.change24 = num(a.price_change_percentage?.h24);
  }
  if (m.price != null && !(m.price > 0)) m.price = null;
  return m;
}

async function loadCandles(k: string, pool: string, token: string, range: Range): Promise<[number, number][] | null> {
  if (!GT[k] || !pool) return null;
  try {
    const j = await jget(`https://api.geckoterminal.com/api/v2/networks/${GT[k]}/pools/${pool}/ohlcv/${RANGE_Q[range]}&currency=usd&token=${token}`);
    const list = j?.data?.attributes?.ohlcv_list;
    if (!Array.isArray(list)) return null;
    const pts = list.map((c: any) => [Number(c?.[0]), Number(c?.[4])] as [number, number]).filter(c => Number.isFinite(c[0]) && Number.isFinite(c[1]) && c[1] > 0);
    pts.sort((a, b) => a[0] - b[0]);
    return pts;
  } catch { return null; }
}

const usdSmall = (v: number | null | undefined) => v == null || !Number.isFinite(v) ? '-' : v === 0 ? '$0' : v >= 1 ? '$' + v.toLocaleString(undefined, { maximumFractionDigits: 2 }) : '$' + v.toPrecision(4);
const usdBig = (v: number | null | undefined) => v == null || !Number.isFinite(v) ? '-' : v >= 1e9 ? '$' + (v / 1e9).toFixed(2) + 'B' : v >= 1e6 ? '$' + (v / 1e6).toFixed(2) + 'M' : v >= 1e3 ? '$' + (v / 1e3).toFixed(1) + 'K' : '$' + v.toFixed(0);
const tokUsd = (v: bigint, p: number | null) => p == null ? '' : `<i class="swusd">${usdSmall(Number(formatUnits(v, 18)) * p)}</i>`;

function chartSvg(pts: [number, number][] | null | undefined, flatPrice: number | null, W = 720, H = 240) {
  const pad = { l: 10, r: 10, t: 14, b: 18 };
  if (!pts || pts.length < 2) {
    // Empty state: flat dashed escrow-rate line.
    const y = H / 2;
    return `<svg class="swchart empty" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="No market yet"><line x1="${pad.l}" x2="${W - pad.r}" y1="${y}" y2="${y}" stroke="#45bdfa88" stroke-width="2" stroke-dasharray="8 8"/></svg>${flatPrice != null ? '' : ''}`;
  }
  const xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
  const x0 = Math.min(...xs), x1 = Math.max(...xs); let y0 = Math.min(...ys), y1 = Math.max(...ys);
  if (y1 - y0 < y1 * 1e-6) { y0 *= 0.999; y1 *= 1.001; }
  const X = (t: number) => pad.l + (x1 === x0 ? 0 : (t - x0) / (x1 - x0)) * (W - pad.l - pad.r);
  const Y = (v: number) => pad.t + (1 - (v - y0) / (y1 - y0)) * (H - pad.t - pad.b);
  const d = pts.map((p, i) => `${i ? 'L' : 'M'}${X(p[0]).toFixed(1)} ${Y(p[1]).toFixed(1)}`).join(' ');
  const up = ys[ys.length - 1] >= ys[0]; const col = up ? '#3ddc97' : '#ff6b6b';
  const area = `${d} L${X(x1).toFixed(1)} ${H - pad.b} L${X(x0).toFixed(1)} ${H - pad.b} Z`;
  const last = pts[pts.length - 1];
  return `<svg class="swchart" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="Price chart">
    <defs><linearGradient id="swcg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${col}" stop-opacity=".35"/><stop offset="1" stop-color="${col}" stop-opacity="0"/></linearGradient></defs>
    ${[0.25, 0.5, 0.75].map(f => `<line x1="${pad.l}" x2="${W - pad.r}" y1="${(pad.t + f * (H - pad.t - pad.b)).toFixed(1)}" y2="${(pad.t + f * (H - pad.t - pad.b)).toFixed(1)}" stroke="#1e2a36"/>`).join('')}
    <path d="${area}" fill="url(#swcg)"/><path d="${d}" fill="none" stroke="${col}" stroke-width="2.2" vector-effect="non-scaling-stroke" stroke-linejoin="round"/>
    <circle cx="${X(last[0]).toFixed(1)}" cy="${Y(last[1]).toFixed(1)}" r="3.5" fill="${col}"/></svg>
    <span class="swax hi">${usdSmall(y1)}</span><span class="swax lo">${usdSmall(y0)}</span>`;
}

export function tokenTabHtml() { return '<div id="tokenbox"></div>'; }

export function mountTokenPanel(el: HTMLElement | null, refs: EscrowRef[], opts: { name?: string; slug?: string; hint?: (chain: string, owner: string) => number[]; thumb?: (id: number) => string } = {}) {
  if (!el || !refs?.length) return;
  const P: Panel = { refs, k: refs[0].chain, info: null, err: '', ids: null, picked: new Set(), manual: '', count: '1', busy: false, msg: '',
    mode: 'buy', pickerOpen: false, range: '24H', mkt: null, mktLoaded: false, candles: {}, held: null, shown: PAGE };
  const ref = () => P.refs.find(r => r.chain === P.k) || P.refs[0];
  const thumb = (id: number) => { try { return opts.thumb?.(id) || ''; } catch { return ''; } };
  const imgHtml = (id: number) => { const u = thumb(id); return u ? `<img src="${esc(u)}" alt="" loading="lazy" width="96" height="96">` : '<i class="bph"></i>'; };

  const loadHeld = async () => {
    const i = P.info; if (!i) return;
    try {
      const n = Number(i.inEscrow);
      const ids = await readClient(P.k).readContract({ address: ref().escrow, abi: ESCROW, functionName: 'heldIds', args: [0n, BigInt(Math.min(n, 2000))] }) as bigint[];
      P.held = (ids || []).map(x => Number(x));
    } catch { P.held = []; }
    draw();
  };
  const loadMkt = async () => {
    const i = P.info; if (!i) return;
    P.mkt = await loadMarket(P.k, i.token); P.mktLoaded = true;
    if (P.mkt?.price != null && i.price == null) i.price = P.mkt.price;
    draw();
    if (P.mkt?.price != null && P.mkt.pool) await loadRange(P.range);
  };
  const loadRange = async (rg: Range) => {
    if (!P.mkt?.pool || !P.info) return;
    if (P.candles[rg] === undefined) { P.candles[rg] = await loadCandles(P.k, P.mkt.pool, P.info.token, rg); draw(); }
  };
  const reload = async () => {
    P.err = ''; try { P.info = await loadInfo(ref()); } catch (e) { P.info = null; P.err = friendly(e, P.k); }
    P.mktLoaded = false; P.mkt = null; P.candles = {}; P.held = null; P.shown = PAGE;
    draw();
    if (P.info) { loadMkt(); loadHeld(); }
    P.ids = null; P.ids = await ownedIds(P.k, ref().collection, opts.hint); draw();
  };

  const chartBlock = (i: Info) => {
    const m = P.mkt; const price = m?.price ?? i.price ?? null; const sym = esc(i.symbol || 'TOKEN');
    const has = P.mktLoaded && price != null;
    const ch = m?.change24;
    const chHtml = !has ? '' : ch == null ? '' : `<span class="swchg ${ch >= 0 ? 'up' : 'dn'}">${ch >= 0 ? '▲' : '▼'} ${Math.abs(ch).toFixed(2)}% <em>24h</em></span>`;
    const floorUsd = has && price != null ? Number(formatUnits(i.tpn, 18)) * price : null;
    const ranges = (['1H', '24H', '7D'] as Range[]).map(r => `<button type="button" class="swrg${P.range === r ? ' on' : ''}" data-sw-range="${r}">${r}</button>`).join('');
    const body = !P.mktLoaded ? '<div class="swchartbox"><div class="swload"><span class="spin"></span> Loading market…</div></div>'
      : has ? `<div class="swchartbox">${P.candles[P.range] === undefined ? '<div class="swload"><span class="spin"></span></div>' : chartSvg(P.candles[P.range], price)}</div>`
      : `<div class="swchartbox empty">${chartSvg(null, null)}<div class="swempty"><b>No market yet: price set by escrow</b><span>${ft(i.tpn)} ${sym} per NFT · buy ${ft(i.buy1)} ${sym} (10% fee) · sell ${ft(i.sell1)} ${sym} (15% fee)</span></div></div>`;
    return `<div class="swtop">
      <div class="swprice"><div><div class="swbig">${has ? usdSmall(price) : '<span class="mut">No market yet</span>'}${m?.pairUrl ? ` <a class="small" href="${esc(m.pairUrl)}" target="_blank" rel="noopener">chart ↗</a>` : ''}</div>${chHtml}</div>
        ${has ? `<div class="swrgs">${ranges}</div>` : ''}</div>
      ${body}
      <div class="swstats">
        <div><span>Price</span><b>${has ? usdSmall(price) : 'No market yet'}</b></div>
        <div><span>24h change</span><b class="${ch == null ? '' : ch >= 0 ? 'up' : 'dn'}">${has && ch != null ? (ch >= 0 ? '+' : '') + ch.toFixed(2) + '%' : '-'}</b></div>
        <div><span>Liquidity</span><b>${has ? usdBig(m?.liq) : '-'}</b></div>
        <div><span>Market cap / FDV</span><b>${has ? `${usdBig(m?.mcap)} / ${usdBig(m?.fdv)}` : '-'}</b></div>
        <div><span>NFT floor (escrow rate)</span><b>${floorUsd != null ? usdSmall(floorUsd) : `${ft(i.tpn)} ${sym}`}</b></div>
        <div><span>NFTs in escrow</span><b>${i.inEscrow.toString()}</b></div>
      </div></div>`;
  };

  const pickerBlock = () => {
    if (!P.pickerOpen) return '';
    const ids = P.ids;
    const list = !wallet.address ? `<div class="bempty"><p class="mut">Connect your wallet to see your NFTs.</p><button class="bbtn" data-sw="connect">Connect wallet</button></div>`
      : ids == null ? '<div class="spin"></div>'
      : ids.length ? ids.slice(0, 400).map(id => `<button type="button" class="bnft ${P.picked.has(id) ? 'on' : ''}" data-sw-nft="${id}" aria-pressed="${P.picked.has(id)}">${imgHtml(id)}<span>#${id}</span></button>`).join('')
      : '<p class="mut">No NFTs of this collection found in your wallet on this chain.</p>';
    return `<div class="swpicker"><div class="gh">Your NFTs <span class="mut small">(tap to select, max ${MAX_BATCH})</span></div><div class="bnfts">${list}</div>
      <label class="bl">Or type token IDs (comma separated)<input data-sw-manual="sell" placeholder="12, 40, 41" value="${esc(P.manual)}"></label>
      <button class="bbtn sm" data-sw="picker-done">Done${allPicked(P.picked, P.manual).length ? ` · ${allPicked(P.picked, P.manual).length} selected` : ''}</button></div>`;
  };

  const swapBlock = (i: Info, r: EscrowRef) => {
    const sym = esc(i.symbol || 'TOKEN'); const price = P.mkt?.price ?? i.price ?? null;
    const sel = allPicked(P.picked, P.manual); const n = sel.length;
    const maxC = Math.min(MAX_BATCH, Number(i.inEscrow));
    const cnt = Math.max(0, Math.min(maxC, Math.floor(Number(P.count) || 0)));
    const chainB = `<span class="swchain">${logo(P.k)} ${esc(chains[P.k]?.name || P.k)}</span>`;
    let top = '', bot = '', fees = '', btn = '', dis = true;
    if (P.mode === 'sell') {
      const out = i.sell1 * BigInt(n), fee = i.sellFee1 * BigInt(n);
      const thumbs = sel.slice(0, 6).map(id => `<span class="swth">${imgHtml(Number(id))}</span>`).join('');
      top = `<div class="swside"><div class="swlbl"><span>You give</span><span class="mut">${wallet.address ? `Balance: ${P.ids == null ? '…' : P.ids.length} NFT${P.ids?.length === 1 ? '' : 's'}` : ''}</span></div>
        <button type="button" class="swpickbtn" data-sw="picker"><span class="swthumbs">${thumbs}</span><b>${n ? `${n} NFT${n === 1 ? '' : 's'}` : 'Select NFTs'}</b><span class="swcaret">▾</span></button>${chainB}</div>`;
      bot = `<div class="swside"><div class="swlbl"><span>You get</span><span class="mut">${i.bal != null ? `Balance: ${ft(i.bal)} ${sym}` : ''}</span></div>
        <div class="swamt">${n ? ft(out) : '0'} <b>${sym}</b> ${n ? tokUsd(out, price) : ''}</div></div>`;
      fees = `<div><span>Fee (15%)</span><b>${ft(fee)} ${sym}</b></div><div><span>Rate</span><b>${ft(i.sell1)} ${sym} per NFT</b></div>${n ? `<div><span>Min received</span><b>${ft(out)} ${sym}</b></div>` : ''}`;
      if (!wallet.address) { btn = 'Connect wallet'; dis = false; }
      else if (!n) btn = 'Select NFTs';
      else if (n > MAX_BATCH) btn = `Max ${MAX_BATCH} at a time`;
      else { btn = i.nftOk ? `Swap ${n} NFT${n === 1 ? '' : 's'} for ${sym}` : 'Approve NFTs, then swap'; dis = false; }
    } else {
      const cost = i.buy1 * BigInt(cnt), fee = i.buyFee1 * BigInt(cnt);
      top = `<div class="swside"><div class="swlbl"><span>You pay</span><span class="mut">${i.bal != null ? `Balance: ${ft(i.bal)} ${sym}` : ''}</span></div>
        <div class="swamt">${cnt ? ft(cost) : '0'} <b>${sym}</b> ${cnt ? tokUsd(cost, price) : ''}</div></div>`;
      bot = `<div class="swside"><div class="swlbl"><span>You get <em class="swrand">🎲 random</em></span><span class="mut">${Number(i.inEscrow)} in escrow</span></div>
        <div class="swstep"><button type="button" data-sw-step="-1" aria-label="Fewer" ${cnt <= 1 ? 'disabled' : ''}>−</button><input data-sw-count inputmode="numeric" value="${esc(P.count)}" aria-label="Number of NFTs"><button type="button" data-sw-step="1" aria-label="More" ${cnt >= maxC ? 'disabled' : ''}>+</button><b>NFT${cnt === 1 ? '' : 's'}</b></div>${chainB}</div>`;
      fees = `<div><span>Fee (10%)</span><b>${ft(fee)} ${sym}</b></div><div><span>Rate</span><b>${ft(i.buy1)} ${sym} per NFT</b></div>${cnt ? `<div><span>Max paid</span><b>${ft(cost)} ${sym}</b></div>` : ''}<p class="mut small">NFTs are picked at random from the escrow. You can't choose which ones.</p>`;
      const needTok = cnt > 0 && (i.allow ?? 0n) < cost;
      if (!wallet.address) { btn = 'Connect wallet'; dis = false; }
      else if (!cnt) btn = i.inEscrow === 0n ? 'Escrow is empty' : 'Enter a count';
      else if (i.bal != null && i.bal < cost) btn = `Not enough ${sym}`;
      else { btn = needTok ? 'Approve tokens, then swap' : `Swap for ${cnt} random NFT${cnt === 1 ? '' : 's'}`; dis = false; }
    }
    return `<div class="swbox">
      <div class="swmodes"><button type="button" class="swmode${P.mode === 'buy' ? ' on' : ''}" data-sw-mode="buy">Withdraw · ${sym} → NFT</button><button type="button" class="swmode${P.mode === 'sell' ? ' on' : ''}" data-sw-mode="sell">Deposit · NFT → ${sym}</button></div>
      ${top}
      <div class="swfliprow"><button type="button" class="bswap swflip" data-sw="flip" title="Flip" aria-label="Flip swap direction">⇅</button></div>
      ${bot}
      ${P.mode === 'sell' ? pickerBlock() : ''}
      <div class="bfee swfees">${fees}</div>
      <button class="bbtn go" data-sw="${P.mode}" ${P.busy || dis ? 'disabled' : ''}>${P.busy ? 'Working…' : btn}</button>
      ${P.msg ? `<p class="msg fndmsg">${P.msg}</p>` : ''}</div>`;
  };

  const gridBlock = (i: Info) => {
    const held = P.held; const n = Number(i.inEscrow);
    const cells = held == null ? '<div class="spin"></div>' : held.length ? held.slice(0, P.shown).map(id => `<div class="bnft swheld" aria-disabled="true">${imgHtml(id)}<span>#${id}</span></div>`).join('')
      : '<p class="mut">The escrow holds no NFTs right now.</p>';
    return `<div class="swgrid"><div class="gh swgh"><span>NFTs in escrow · ${n}</span><span class="mut small">Withdrawals are random from this pool.</span></div>
      <div class="bnfts swhelds">${cells}</div>
      ${held && held.length > P.shown ? `<button class="bbtn sm swmore" data-sw="more">Show more (${held.length - P.shown})</button>` : ''}</div>`;
  };

  const draw = () => {
    const r = ref(); const i = P.info;
    const chainChips = P.refs.length > 1 ? `<div class="chips">${P.refs.map(x => `<button class="chip${x.chain === P.k ? ' on' : ''}" data-sw-chain="${x.chain}">${logo(x.chain)} ${esc(chains[x.chain]?.name || x.chain)}</button>`).join('')}</div>` : '';
    if (!i) { el.innerHTML = `<div class="bridge swapv2">${chainChips}${P.err ? `<p class="msg err">${esc(P.err)}</p>` : '<p class="mut"><span class="spin"></span> Loading token…</p>'}</div>`; return; }
    const sym = esc(i.symbol || 'TOKEN');
    el.innerHTML = `<div class="bridge swapv2">${chainChips}
      <div class="bhead"><div><h2>${esc(i.name || opts.name || 'Token')} <span class="mut">${sym}</span></h2><p class="mut">Swap NFTs for ${sym} and back through the escrow. Deposit an NFT to get tokens; pay tokens to withdraw a random NFT. Fixed supply 1,000,000,000 ${sym}.</p></div><span class="tnet">${logo(P.k)} ${esc(chains[P.k]?.name || P.k)}</span></div>
      <div class="bcol swids"><span class="mut small">Token ${addrLink(P.k, i.token)} · Escrow ${addrLink(P.k, r.escrow)}${i.feeTo ? ` · Fees to ${addrLink(P.k, i.feeTo)}` : ''}</span></div>
      ${chartBlock(i)}
      ${swapBlock(i, r)}
      ${gridBlock(i)}
    </div>`;
  };

  const doSell = async () => {
    const i = P.info; if (!i || P.busy) return; const r = ref(); const ids = allPicked(P.picked, P.manual);
    if (!ids.length || ids.length > MAX_BATCH) return;
    P.busy = true; P.msg = ''; draw();
    try {
      if (!i.nftOk) { P.msg = 'Approve the escrow for your NFTs in your wallet…'; draw(); await send(P.k, { address: r.collection, abi: ERC721, functionName: 'setApprovalForAll', args: [r.escrow, true] }); }
      P.msg = 'Confirm the swap in your wallet…'; draw();
      const h = await send(P.k, { address: r.escrow, abi: ESCROW, functionName: 'sell', args: [ids, i.sell1 * BigInt(ids.length)] });
      P.picked.clear(); P.manual = ''; P.msg = `Swapped ${ids.length} NFT${ids.length === 1 ? '' : 's'} for ${esc(i.symbol)}.${txLink(P.k, h)}`;
    } catch (e) { P.msg = rejected(e) ? 'Rejected in wallet.' : `<span class="err">${esc(friendly(e, P.k))}</span>`; }
    P.busy = false; const m = P.msg; await reload(); P.msg = m; draw();
  };
  const doBuy = async () => {
    const i = P.info; if (!i || P.busy) return; const r = ref();
    const cnt = Math.max(0, Math.min(MAX_BATCH, Number(i.inEscrow), Math.floor(Number(P.count) || 0))); if (!cnt) return;
    const cost = i.buy1 * BigInt(cnt);
    P.busy = true; P.msg = ''; draw();
    try {
      if ((i.allow ?? 0n) < cost) { P.msg = `Approve ${ft(cost)} ${esc(i.symbol)} for the escrow in your wallet…`; draw(); await send(P.k, { address: i.token, abi: ERC20, functionName: 'approve', args: [r.escrow, cost] }); }
      P.msg = 'Confirm in your wallet…'; draw();
      const h = await send(P.k, { address: r.escrow, abi: ESCROW, functionName: 'buy', args: [BigInt(cnt), cost] });
      P.msg = `Received ${cnt} random NFT${cnt === 1 ? '' : 's'}.${txLink(P.k, h)}`;
    } catch (e) { P.msg = rejected(e) ? 'Rejected in wallet.' : `<span class="err">${esc(friendly(e, P.k))}</span>`; }
    P.busy = false; const m = P.msg; await reload(); P.msg = m; draw();
  };
  el.addEventListener('click', e => {
    const t = e.target as HTMLElement;
    const ch = t.closest<HTMLElement>('[data-sw-chain]'); if (ch?.dataset.swChain && ch.dataset.swChain !== P.k) { P.k = ch.dataset.swChain; P.info = null; P.picked.clear(); P.manual = ''; P.msg = ''; draw(); reload(); return; }
    const rg = t.closest<HTMLElement>('[data-sw-range]'); if (rg?.dataset.swRange) { P.range = rg.dataset.swRange as Range; draw(); loadRange(P.range); return; }
    const md = t.closest<HTMLElement>('[data-sw-mode]'); if (md?.dataset.swMode) { P.mode = md.dataset.swMode === 'sell' ? 'sell' : 'buy'; P.msg = ''; if (P.mode !== 'sell') P.pickerOpen = false; draw(); return; }
    const nf = t.closest<HTMLElement>('[data-sw-nft]'); if (nf?.dataset.swNft) { const id = +nf.dataset.swNft; P.picked.has(id) ? P.picked.delete(id) : P.picked.add(id); draw(); return; }
    const stp = t.closest<HTMLElement>('[data-sw-step]'); if (stp?.dataset.swStep && P.info) {
      const maxC = Math.min(MAX_BATCH, Number(P.info.inEscrow)); const cur = Math.max(0, Math.floor(Number(P.count) || 0));
      P.count = String(Math.max(1, Math.min(maxC || 1, cur + (+stp.dataset.swStep)))); draw(); return; }
    const b = t.closest<HTMLElement>('[data-sw]'); if (!b) return;
    switch (b.dataset.sw) {
      case 'connect': openConnect(); return;
      case 'flip': P.mode = P.mode === 'buy' ? 'sell' : 'buy'; P.pickerOpen = P.mode === 'sell'; P.msg = ''; draw(); return;
      case 'picker': P.pickerOpen = !P.pickerOpen; draw(); return;
      case 'picker-done': P.pickerOpen = false; draw(); return;
      case 'more': P.shown += PAGE * 2; draw(); return;
      case 'sell': doSell(); return;
      case 'buy': doBuy(); return;
    }
  });
  el.addEventListener('input', e => { const t = e.target as HTMLInputElement;
    if (t.dataset.swManual != null) { P.manual = t.value; schedule('m'); }
    if (t.dataset.swCount != null) { P.count = t.value.trim(); schedule('c'); } });
  let tm: ReturnType<typeof setTimeout> | undefined;
  // Redraw after typing pauses so the caret isn't lost on every keystroke.
  const schedule = (key: 'm' | 'c') => { clearTimeout(tm); tm = setTimeout(() => { draw(); const n = el.querySelector<HTMLInputElement>(key === 'm' ? '[data-sw-manual]' : '[data-sw-count]'); if (n) { n.focus(); const v = n.value.length; n.setSelectionRange?.(v, v); } }, 450); };
  onWallet(() => { if (el.isConnected) reload(); });
  draw(); reload();
}

// ------------------------------------------------------------------ founder modal

type FRow = { k: string; collection: Hex; factory: Hex; escrow: Hex | null; isFounder: boolean; isAdmin: boolean; tpn: bigint | null; ids: number[] | null; picked: Set<number>; manual: string;
  supply: string; fallback: string; name: string; symbol: string; busy: boolean; msg: string };

/** True when the wallet can use a founder swap-escrow action on any configured chain (escrow founder or collection admin). */
export async function swapFounderAccess(deps: Dep[] | null | undefined): Promise<boolean> {
  const who = lc(wallet.address); if (!who) return false;
  const hits = await Promise.all((deps || []).filter(d => d?.address && swapFactory(d.chain) && chains[d.chain]).map(async d => {
    const pc = readClient(d.chain), f = swapFactory(d.chain) as Hex;
    try {
      const e = await pc.readContract({ address: f, abi: FACTORY, functionName: 'escrowOf', args: [d.address as Hex] }) as string;
      if (e && lc(e) !== ZERO) return lc(String(await pc.readContract({ address: e as Hex, abi: ESCROW, functionName: 'founder' }))) === who;
      return !!(await pc.readContract({ address: f, abi: FACTORY, functionName: 'isCollectionAdmin', args: [d.address as Hex, who as Hex] }));
    } catch { return false; }
  }));
  return hits.some(Boolean);
}

export function mountFounderSwap(slot: HTMLElement | null, deps: Dep[] | null | undefined, col: { name?: string; supply?: number } = {}) {
  if (!slot) return;
  const ds = (deps || []).filter(d => d?.address && swapFactory(d.chain) && chains[d.chain]);
  if (!ds.length) return;
  slot.hidden = false;
  const rows: FRow[] = ds.map(d => ({ k: d.chain, collection: d.address as Hex, factory: swapFactory(d.chain) as Hex, escrow: null, isFounder: false, isAdmin: false, tpn: null, ids: null,
    picked: new Set(), manual: '', supply: col.supply ? String(col.supply) : '', fallback: wallet.address || '', name: col.name ? col.name + ' Token' : '', symbol: '', busy: false, msg: '' }));
  let loaded = false;
  const load = async () => {
    const who = wallet.address as Hex | undefined;
    await Promise.all(rows.map(async r => {
      const pc = readClient(r.k);
      try {
        const e = await pc.readContract({ address: r.factory, abi: FACTORY, functionName: 'escrowOf', args: [r.collection] }) as string;
        r.escrow = e && lc(e) !== ZERO ? e as Hex : null;
        if (r.escrow) {
          const [f, tpn] = await Promise.all([pc.readContract({ address: r.escrow, abi: ESCROW, functionName: 'founder' }), pc.readContract({ address: r.escrow, abi: ESCROW, functionName: 'tokensPerNFT' })]);
          r.isFounder = !!who && lc(String(f)) === lc(who); r.tpn = tpn as bigint;
        } else {
          r.isAdmin = !!who && !!(await pc.readContract({ address: r.factory, abi: FACTORY, functionName: 'isCollectionAdmin', args: [r.collection, who] }));
          if (!r.supply) { const ts = await pc.readContract({ address: r.collection, abi: ERC721, functionName: 'totalSupply' }).catch(() => null); if (ts != null) r.supply = String(ts); }
        }
      } catch (e) { r.msg = `<span class="err">${esc(friendly(e, r.k))}</span>`; }
    }));
    loaded = true; draw();
    for (const r of rows) if ((r.escrow && r.isFounder) || (!r.escrow && r.isAdmin)) { r.ids = await ownedIds(r.k, r.collection); draw(); }
  };
  const rowHtml = (r: FRow, i: number) => {
    const head = `<b>${logo(r.k)} ${esc(chains[r.k]?.name || r.k)}</b>`;
    const msg = r.msg ? `<p class="small fndmsg">${r.msg}</p>` : '';
    if (r.escrow) {
      if (!r.isFounder) return `<div class="fndr">${head}<span class="mut small">Escrow ${addrLink(r.k, r.escrow)} · only its founder can deposit more.</span></div>${msg}`;
      const sel = allPicked(r.picked, r.manual);
      return `<div class="swfr">${head} <span class="mut small">escrow ${addrLink(r.k, r.escrow)}</span>
        <p class="mut small">Deposit more NFTs into the escrow. You receive ${ft(r.tpn)} tokens per NFT from the reserve with no fee, like the allocation at creation. Max ${MAX_BATCH} per transaction.</p>
        ${pickerHtml(r.ids, r.picked, r.manual, 'f' + i)}
        ${sel.length && r.tpn != null ? `<p class="small">${sel.length} NFT${sel.length === 1 ? '' : 's'} → <b>${ft(r.tpn * BigInt(sel.length))}</b> tokens to you</p>` : ''}
        <button class="bbtn" data-swf="dep" data-swi="${i}" ${r.busy || !sel.length || sel.length > MAX_BATCH ? 'disabled' : ''}>${r.busy ? 'Working…' : 'Approve escrow &amp; deposit more NFTs'}</button>${msg}</div>`;
    }
    if (!r.isAdmin) return `<div class="fndr">${head}<span class="mut small">No swap escrow yet. Only the collection's owner/admin can add one.</span></div>${msg}`;
    const sel = allPicked(r.picked, r.manual); const sup = /^\d+$/.test(r.supply) ? BigInt(r.supply) : 0n;
    const tpn = sup > 0n ? TOTAL / sup : null; const rem = sup > 0n ? TOTAL % sup : 0n;
    const ok = sup > 0n && BigInt(sel.length) <= sup && isAddr(r.fallback) && r.name.trim() && r.symbol.trim();
    return `<div class="swfr">${head}
      <p class="mut small">Creates a token with a fixed supply of <b>1,000,000,000</b> and an escrow for this collection on this chain (one per collection, can't be changed or removed). Tokens per NFT = 1,000,000,000 ÷ NFT supply. The NFTs you pick go into the escrow and you receive their tokens (plus the rounding remainder) for liquidity and treasury. Buy fee 10% (random NFT), sell fee 15%, paid to the collection's ERC-2981 royalty wallet, or the fallback wallet if there is none.</p>
      <label class="small">NFT supply<input data-swf-in="supply" data-swi="${i}" inputmode="numeric" value="${esc(r.supply)}"></label>
      ${tpn != null ? `<p class="mut small">${ft(tpn)} tokens per NFT${rem ? ` · remainder ${rem.toString()} wei to you` : ''}</p>` : ''}
      <label class="small">Token name<input data-swf-in="name" data-swi="${i}" value="${esc(r.name)}"></label>
      <label class="small">Token symbol<input data-swf-in="symbol" data-swi="${i}" value="${esc(r.symbol)}"></label>
      <label class="small"><span>Fallback fee wallet <i class="mut">(used if the collection has no ERC-2981 royalty)</i></span><input data-swf-in="fallback" data-swi="${i}" placeholder="0x…" value="${esc(r.fallback)}"></label>
      <p class="small">Your NFTs to put in the escrow <span class="mut">(optional)</span></p>
      ${pickerHtml(r.ids, r.picked, r.manual, 'f' + i)}
      ${sel.length && tpn != null ? `<p class="small">${sel.length} NFT${sel.length === 1 ? '' : 's'} in → <b>${ft(tpn * BigInt(sel.length) + rem)}</b> tokens to you</p>` : ''}
      <button class="bbtn" data-swf="create" data-swi="${i}" ${r.busy || !ok ? 'disabled' : ''}>${r.busy ? 'Working…' : sel.length ? 'Approve factory &amp; add swap escrow' : 'Add swap escrow'}</button>${msg}</div>`;
  };
  const draw = () => {
    if (!slot.isConnected && !loaded) return;
    slot.innerHTML = `<h4>Swap escrow (NFT ⇄ token)</h4>${loaded ? rows.map(rowHtml).join('') : '<p class="mut small"><span class="spin"></span> Loading…</p>'}`;
  };
  const doDeposit = async (r: FRow) => {
    if (!r.escrow || r.tpn == null || r.busy) return; const ids = allPicked(r.picked, r.manual); if (!ids.length || ids.length > MAX_BATCH) return;
    r.busy = true; r.msg = ''; draw();
    try {
      const who = me();
      const ok = await readClient(r.k).readContract({ address: r.collection, abi: ERC721, functionName: 'isApprovedForAll', args: [who, r.escrow] }).catch(() => false);
      if (!ok) { r.msg = 'Approve the escrow for your NFTs in your wallet…'; draw(); await send(r.k, { address: r.collection, abi: ERC721, functionName: 'setApprovalForAll', args: [r.escrow, true] }); }
      r.msg = 'Confirm depositMore in your wallet…'; draw();
      const h = await send(r.k, { address: r.escrow, abi: ESCROW, functionName: 'depositMore', args: [ids, r.tpn * BigInt(ids.length)] });
      r.picked.clear(); r.manual = ''; r.msg = `Deposited ${ids.length} NFT${ids.length === 1 ? '' : 's'}.${txLink(r.k, h)}`;
      r.ids = await ownedIds(r.k, r.collection);
    } catch (e) { r.msg = rejected(e) ? 'Rejected in wallet.' : `<span class="err">${esc(friendly(e, r.k))}</span>`; }
    r.busy = false; draw();
  };
  const doCreate = async (r: FRow) => {
    if (r.escrow || r.busy) return; const ids = allPicked(r.picked, r.manual); const sup = /^\d+$/.test(r.supply) ? BigInt(r.supply) : 0n;
    if (!sup || !isAddr(r.fallback) || !r.name.trim() || !r.symbol.trim()) return;
    r.busy = true; r.msg = ''; draw();
    try {
      const who = me();
      if (ids.length) {
        const ok = await readClient(r.k).readContract({ address: r.collection, abi: ERC721, functionName: 'isApprovedForAll', args: [who, r.factory] }).catch(() => false);
        if (!ok) { r.msg = 'Approve the factory for your NFTs in your wallet…'; draw(); await send(r.k, { address: r.collection, abi: ERC721, functionName: 'setApprovalForAll', args: [r.factory, true] }); }
      }
      r.msg = 'Confirm create in your wallet…'; draw();
      const h = await send(r.k, { address: r.factory, abi: FACTORY, functionName: 'create', args: [r.collection, sup, ids, r.fallback as Hex, r.name.trim(), r.symbol.trim()] });
      r.msg = `Swap escrow created.${txLink(r.k, h)}`; r.picked.clear(); r.manual = '';
      const m = r.msg; await load(); r.msg = m;
    } catch (e) { r.msg = rejected(e) ? 'Rejected in wallet.' : `<span class="err">${esc(friendly(e, r.k))}</span>`; }
    r.busy = false; draw();
  };
  slot.addEventListener('click', e => {
    const b = (e.target as HTMLElement).closest<HTMLElement>('[data-swf]'); if (!b) return; e.preventDefault();
    const r = rows[+(b.dataset.swi || -1)]; if (!r) return;
    if (b.dataset.swf === 'dep') doDeposit(r);
    if (b.dataset.swf === 'create') doCreate(r);
  });
  slot.addEventListener('change', e => { const t = e.target as HTMLInputElement; const k = t.dataset.swPick; if (k?.startsWith('f')) { const r = rows[+k.slice(1)]; if (!r) return; const id = +t.value; t.checked ? r.picked.add(id) : r.picked.delete(id); draw(); } });
  let tm: ReturnType<typeof setTimeout> | undefined;
  slot.addEventListener('input', e => { const t = e.target as HTMLInputElement;
    const mk = t.dataset.swManual; const fk = t.dataset.swfIn; const r = mk?.startsWith('f') ? rows[+mk.slice(1)] : fk ? rows[+(t.dataset.swi || -1)] : undefined; if (!r) return;
    if (mk) r.manual = t.value; else if (fk === 'supply') r.supply = t.value.trim(); else if (fk === 'name') r.name = t.value; else if (fk === 'symbol') r.symbol = t.value; else if (fk === 'fallback') r.fallback = t.value.trim();
    clearTimeout(tm); tm = setTimeout(() => { const sel = mk ? `[data-sw-manual="${mk}"]` : `[data-swf-in="${fk}"][data-swi="${t.dataset.swi}"]`; draw(); const n = slot.querySelector<HTMLInputElement>(sel); if (n) { n.focus(); const v = n.value.length; n.setSelectionRange?.(v, v); } }, 450); });
  draw(); load();
}
