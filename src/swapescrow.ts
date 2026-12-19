// NFT <-> token swap escrow UI (NFTSwapEscrow / NFTSwapEscrow1155 / NFTSwapEscrowFactory). Only imported when config/swapescrow.json has a
// factory for one of the collection's chains (see swapescrowflag.ts). The connected wallet signs every tx; this module never
// sends one itself. Collection page: Token tab (price, quotes, Deposit = sell NFTs, Withdraw = buy random NFTs, token info).
// Founder modal: Add swap escrow (factory.create), Deposit more (escrow.depositMore), Edit token info (token.setContractURI).
// ERC-1155 collections (factory.is1155Collection): supply = total copies, pickers choose ids + amounts, the grid shows copy counts.
import { createWalletClient, custom, formatUnits, parseAbi, type Hex } from 'viem';
import CFG from '../config/collections.json';
import { wallet, readClient, ensureChain, vchain, friendly, onWallet, openConnect } from './wallet';
import { logo, esc, short } from './gx';
import { swapFactory } from './swapescrowflag';
import { ownedNfts, insightOn } from './insight';
import { thumbSlot, hydrateThumbs } from './nftthumb';
import { ipfsPath, decodeDataJson } from './datauri';
import { THIRDWEB_CLIENT_ID } from './embedded';

type Dep = { chain: string; address: string };
type Std = 721 | 1155;
const chains = CFG.chains as Record<string, { name: string; chainId: number; native: string; explorer: string }>;
const ZERO = '0x0000000000000000000000000000000000000000';
const TOTAL = 1_000_000_000n * 10n ** 18n;
const MAX_BATCH = 50;
/** Per-call cap: 50 NFTs (721 escrow) or 100 copies (1155 escrow). */
const maxOf = (std: Std | null | undefined) => std === 1155 ? 100 : MAX_BATCH;
const FACTORY = parseAbi([
  'function escrowOf(address) view returns (address)',
  'function isCollectionAdmin(address,address) view returns (bool)',
  'function is1155Collection(address) view returns (bool)',
  'function creationFee() view returns (uint256)',
  'function create(address collection,uint256 nftSupply,uint256[] founderTokenIds,address fallbackRoyalty,string name,string symbol,string contractURI) returns (address)',
  'function create(address collection,uint256 nftSupply,uint256[] founderTokenIds,uint256[] founderAmounts,address fallbackRoyalty,string name,string symbol,string contractURI) returns (address)',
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
const ESCROW1155 = parseAbi([
  'function standard() view returns (uint256)',
  'function distinctIds() view returns (uint256)',
  'function heldEntries(uint256 start, uint256 max) view returns (uint256[] ids, uint256[] counts)',
  'function sell(uint256[] ids, uint256[] amounts, uint256 minOut) returns (uint256)',
  'function depositMore(uint256[] ids, uint256[] amounts, uint256 minOut) returns (uint256)',
]);
const TOKENMETA = parseAbi(['function contractURI() view returns (string)', 'function setContractURI(string uri)', 'function metadataUpdater() view returns (address)']);
const ERC20 = parseAbi([
  'function name() view returns (string)', 'function symbol() view returns (string)',
  'function balanceOf(address) view returns (uint256)', 'function allowance(address,address) view returns (uint256)',
  'function approve(address,uint256) returns (bool)',
]);
const ERC721 = parseAbi([
  'function isApprovedForAll(address,address) view returns (bool)', 'function setApprovalForAll(address,bool)',
  'function ownerOf(uint256) view returns (address)', 'function totalSupply() view returns (uint256)',
]);
const ERC1155 = parseAbi(['function balanceOfBatch(address[] accounts, uint256[] ids) view returns (uint256[])']);
const DEX: Record<string, string> = { ethereum: 'ethereum', base: 'base', bnb: 'bsc', apechain: 'apechain', robinhood: 'robinhood' };

const lc = (a?: string | null) => (a || '').toLowerCase();
const isAddr = (a: string) => /^0x[0-9a-fA-F]{40}$/.test(a);
const rejected = (e: any) => e?.code === 4001 || e?.cause?.code === 4001 || /user rejected|user denied|rejected in wallet|denied transaction/i.test(String(e?.shortMessage || e?.message || e || ''));
const ft = (v: bigint | null | undefined, max = 2) => v == null ? '-' : Number(formatUnits(v, 18)).toLocaleString(undefined, { maximumFractionDigits: max });
const usd = (v: bigint | null | undefined, p: number | null) => v == null || p == null ? '' : ' · $' + (Number(formatUnits(v, 18)) * p).toLocaleString(undefined, { maximumFractionDigits: 2 });
const txLink = (k: string, h: string) => chains[k]?.explorer ? ` <a href="${esc(chains[k].explorer)}/tx/${esc(h)}" target="_blank" rel="noopener">Tx ↗</a>` : '';
const addrLink = (k: string, a: string) => chains[k]?.explorer ? `<a class="mono" href="${esc(chains[k].explorer)}/address/${esc(a)}" target="_blank" rel="noopener">${esc(short(a))}</a>` : esc(short(a));
function me(): Hex { const a = wallet.address as Hex | undefined; if (!a || !wallet.provider) throw new Error('Connect your wallet first.'); return a; }
function wc(k: string) { return createWalletClient({ chain: vchain(k), transport: custom(wallet.provider) }); }
const plural = (n: number, w: string) => `${n} ${w === 'copy' ? (n === 1 ? 'copy' : 'copies') : w + (n === 1 ? '' : 's')}`;
const unit = (std: Std | null | undefined) => std === 1155 ? 'copy' : 'NFT';

/** Simulate, send from the connected wallet, wait for the receipt. Returns the tx hash. */
async function send(k: string, req: { address: Hex; abi: any; functionName: string; args?: any[]; value?: bigint }): Promise<Hex> {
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

// ------------------------------------------------------------------ token metadata (ERC-7572 contractURI on the SwapToken)

const GW = 'https://gateway.pinata.cloud/ipfs/';
/** http(s) URL safe for href/src, ipfs:// and gateway URLs rewritten to the Pinata gateway. '' for anything else. */
export function safeUrl(u: unknown): string {
  const s = typeof u === 'string' ? u.trim() : '';
  if (!s || s.length > 2048) return '';
  const p = ipfsPath(s); if (p) return GW + p;
  if (/^ipfs:/i.test(s)) return '';
  try { const x = new URL(s); return x.protocol === 'https:' || x.protocol === 'http:' ? x.href : ''; } catch { return ''; }
}
type TMeta = { description: string; image: string; website: string; x: string; telegram: string; raw: Record<string, any> };
/** USD price of a chain's native coin (Coinbase rates used elsewhere on MultiSea). null when unknown. */
async function nativeUsd(k: string): Promise<number | null> {
  try {
    const r: any = await (await import('./shell')).usdRates(); const sym = chains[k]?.native || '';
    const v = r?.[sym]; return typeof v === 'number' && v > 0 ? v : null;
  } catch { return null; }
}

async function loadTokenMeta(k: string, token: Hex): Promise<TMeta | null> {
  let uri = '';
  try { uri = String(await readClient(k).readContract({ address: token, abi: TOKENMETA, functionName: 'contractURI' }) || ''); } catch { return null; }
  if (!uri) return null;
  let j: any = null;
  if (/^data:application\/json/i.test(uri)) j = decodeDataJson(uri);
  else { const u = safeUrl(uri); if (u) j = await jget(u, 10_000).catch(() => null); }
  if (!j || typeof j !== 'object') return null;
  const so = j.socials && typeof j.socials === 'object' ? j.socials : {};
  const str = (v: any, n = 2048) => typeof v === 'string' ? v.slice(0, n) : '';
  return { description: str(j.description, 600), image: safeUrl(j.image), website: safeUrl(so.website || j.external_link), x: safeUrl(so.x), telegram: safeUrl(so.telegram), raw: j };
}
type MetaForm = { image: string; file: File | null; preview: string; desc: string; website: string; x: string; telegram: string };
const emptyMeta = (): MetaForm => ({ image: '', file: null, preview: '', desc: '', website: '', x: '', telegram: '' });
const pinningReady = () => !!THIRDWEB_CLIENT_ID;
const withScheme = (s: string) => /^[a-z][a-z0-9+.-]*:/i.test(s) ? s : 'https://' + s;
const normWeb = (s: string) => { s = s.trim(); return s ? safeUrl(withScheme(s)) : ''; };
const normHandle = (s: string, base: string, re: RegExp) => { s = s.trim(); if (!s) return ''; if (re.test(s)) return base + s.replace(/^@/, ''); return safeUrl(withScheme(s)); };
const normX = (s: string) => normHandle(s, 'https://x.com/', /^@?[A-Za-z0-9_]{1,15}$/);
const normTg = (s: string) => normHandle(s, 'https://t.me/', /^@?[A-Za-z0-9_]{5,32}$/);
function b64utf8(s: string) { const b = new TextEncoder().encode(s); let o = ''; for (let i = 0; i < b.length; i += 0x8000) o += String.fromCharCode(...b.subarray(i, i + 0x8000)); return btoa(o); }
/** Builds the token-info JSON and returns its URI: pinned to IPFS through the launchpad's thirdweb storage when this site has a
 * client id, else a data: URI. '' when every field is empty. Throws on invalid input. */
async function buildContractURI(name: string, symbol: string, m: MetaForm, onStep: (s: string) => void): Promise<string> {
  let image = m.image.trim();
  const web = normWeb(m.website), x = normX(m.x), tg = normTg(m.telegram);
  if (m.website.trim() && !web) throw new Error('Website must be an http(s) link.');
  if (m.x.trim() && !x) throw new Error('X must be a handle or an x.com link.');
  if (m.telegram.trim() && !tg) throw new Error('Telegram must be a handle or a t.me link.');
  if (!m.file && image && !/^(ipfs:\/\/\S+|https:\/\/\S+)$/i.test(image)) throw new Error('Token image must be an ipfs:// or https:// URL.');
  if (m.file) {
    if (!pinningReady()) throw new Error('Image upload is not available on this site; paste an image URL (ipfs:// or https://).');
    onStep('Uploading the token image to IPFS…');
    image = await (await import('./lpmedia')).pinImage(m.file);
  }
  const desc = m.desc.trim().slice(0, 600);
  if (!image && !desc && !web && !x && !tg) return '';
  const obj = { name, symbol, description: desc, image, external_link: web, socials: { x, telegram: tg, website: web } };
  if (pinningReady()) { onStep('Pinning token info to IPFS…'); return (await import('./lpmedia')).pinJson('token.json', obj); }
  return 'data:application/json;base64,' + b64utf8(JSON.stringify(obj));
}
function metaFieldsHtml(m: MetaForm, i: number, title: string) {
  const prev = m.preview || safeUrl(m.image);
  return `<div class="swmeta"><div class="gh small">${esc(title)} <span class="mut">(optional)</span></div>
    <div class="swmetaimg">${prev ? `<img src="${esc(prev)}" alt="" width="56" height="56">` : '<i class="bph"></i>'}
      <div>${pinningReady() ? `<label class="small swfile"><span>Token image</span><input type="file" accept="image/png,image/jpeg,image/gif,image/webp,image/svg+xml" data-swm-file data-swi="${i}"></label>` : ''}
      <label class="small"><span>${pinningReady() ? 'or image URL' : 'Token image URL'} <i class="mut">(ipfs:// or https://)</i></span><input data-swm="image" data-swi="${i}" placeholder="ipfs://… or https://…" value="${esc(m.file ? '' : m.image)}" ${m.file ? 'disabled' : ''}></label></div></div>
    <label class="small"><span>Description</span><input data-swm="desc" data-swi="${i}" maxlength="600" value="${esc(m.desc)}"></label>
    <div class="swmeta3"><label class="small"><span>Website</span><input data-swm="website" data-swi="${i}" placeholder="https://…" value="${esc(m.website)}"></label>
    <label class="small"><span>X</span><input data-swm="x" data-swi="${i}" placeholder="@handle" value="${esc(m.x)}"></label>
    <label class="small"><span>Telegram</span><input data-swm="telegram" data-swi="${i}" placeholder="@group or t.me/…" value="${esc(m.telegram)}"></label></div></div>`;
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

type Info = { token: Hex; name: string; symbol: string; tpn: bigint; inEscrow: bigint; founder: string; feeTo: string; std: Std; meta: TMeta | null;
  buy1: bigint; buyFee1: bigint; sell1: bigint; sellFee1: bigint; bal: bigint | null; allow: bigint | null; nftOk: boolean | null; price: number | null; priceErr: boolean; pairUrl: string };

async function loadInfo(r: EscrowRef): Promise<Info> {
  const pc = readClient(r.chain), a = r.escrow;
  const rd = (fn: string, args: any[] = []) => pc.readContract({ address: a, abi: ESCROW, functionName: fn as any, args } as any) as Promise<any>;
  const [token, tpn, inEscrow, founder, feeTo, bq, sq, std] = await Promise.all([
    rd('token'), rd('tokensPerNFT'), rd('nftsInEscrow'), rd('founder'), rd('feeRecipient').catch(() => ''), rd('buyQuote', [1n]), rd('sellQuote', [1n]),
    pc.readContract({ address: a, abi: ESCROW1155, functionName: 'standard' }).then((v: unknown) => Number(v) === 1155 ? 1155 : 721).catch(() => 721),
  ]);
  const t = token as Hex; const who = wallet.address as Hex | undefined;
  const [name, symbol, bal, allow, nftOk, meta] = await Promise.all([
    pc.readContract({ address: t, abi: ERC20, functionName: 'name' }).catch(() => ''),
    pc.readContract({ address: t, abi: ERC20, functionName: 'symbol' }).catch(() => ''),
    who ? pc.readContract({ address: t, abi: ERC20, functionName: 'balanceOf', args: [who] }).catch(() => null) : null,
    who ? pc.readContract({ address: t, abi: ERC20, functionName: 'allowance', args: [who, a] }).catch(() => null) : null,
    who ? pc.readContract({ address: r.collection, abi: ERC721, functionName: 'isApprovedForAll', args: [who, a] }).catch(() => null) : null,
    loadTokenMeta(r.chain, t).catch(() => null),
  ]);
  const info: Info = { token: t, name: String(name || ''), symbol: String(symbol || ''), tpn, inEscrow, founder: String(founder || ''), feeTo: String(feeTo || ''), std: std as Std, meta,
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

type Owned = { ids: number[]; bals: Map<number, number> };
/** The wallet's NFT ids of this collection on this chain: hint (page's live owner map) + Insight where covered.
 * ERC-1155: candidate ids (hint + Insight + the caller's id list, max 2000) checked with balanceOfBatch, so balances are exact. */
async function ownedIds(k: string, collection: string, std: Std, hint?: (chain: string, owner: string) => number[], candidates?: () => number[]): Promise<Owned> {
  const who = wallet.address; const bals = new Map<number, number>(); if (!who) return { ids: [], bals };
  const s = new Set<number>((hint?.(k, who) || []).filter(n => Number.isFinite(n)));
  if (insightOn(k)) {
    try { for (let p = 0; p < 6; p++) { const { nfts, more } = await ownedNfts(k, who, p, 100); for (const n of nfts) if (lc(n.contract) === lc(collection) && /^\d+$/.test(n.id)) s.add(+n.id); if (!more) break; } } catch {}
  }
  if (std !== 1155) { const ids = [...s].sort((a, b) => a - b); for (const id of ids) bals.set(id, 1); return { ids, bals }; }
  try { for (const n of candidates?.() || []) if (Number.isSafeInteger(n) && n >= 0) s.add(n); } catch {}
  const cand = [...s].sort((a, b) => a - b).slice(0, 2000);
  const pc = readClient(k);
  for (let i = 0; i < cand.length; i += 200) {
    const part = cand.slice(i, i + 200);
    try {
      const r = await pc.readContract({ address: collection as Hex, abi: ERC1155, functionName: 'balanceOfBatch', args: [part.map(() => who as Hex), part.map(n => BigInt(n))] }) as bigint[];
      (r || []).forEach((b, j) => { if (b > 0n) bals.set(part[j], Number(b > 1_000_000n ? 1_000_000n : b)); });
    } catch {}
  }
  return { ids: [...bals.keys()].sort((a, b) => a - b), bals };
}
const copiesOwned = (o: Owned | null) => o ? [...o.bals.values()].reduce((a, b) => a + b, 0) : 0;

/** Selected ids + amounts: picker map plus typed "12, 40:3" (id or id:amount; typed entries override the picker). */
type Sel = { ids: bigint[]; amts: bigint[]; copies: number };
function selection(picked: Map<number, number>, manual: string, std: Std): Sel {
  const m = new Map<string, number>();
  for (const [id, a] of picked) if (a > 0) m.set(String(id), std === 1155 ? a : 1);
  for (const tok of (manual || '').split(/[\s,]+/)) {
    const x = tok.match(/^(\d+)(?:[:x×](\d+))?$/i); if (!x) continue;
    const a = std === 1155 ? Math.max(1, Math.min(1_000_000, +(x[2] || 1))) : 1;
    m.set(BigInt(x[1]).toString(), a);
  }
  const ids = [...m.keys()].map(s => BigInt(s)), amts = [...m.values()].map(a => BigInt(a));
  return { ids, amts, copies: [...m.values()].reduce((a, b) => a + b, 0) };
}
const manualHint = (std: Std) => std === 1155 ? 'Or type token IDs with amounts (id:amount, comma separated)' : 'Or type token IDs (comma separated)';
const manualPh = (std: Std) => std === 1155 ? '12:3, 40, 41:2' : '12, 40, 41';

/** Founder picker (checkbox list). ERC-1155: each checked id gets an amount box (max = your balance). */
function pickerHtml(o: Owned | null, picked: Map<number, number>, manual: string, key: string, std: Std, chain = '', collection = '', slug?: string) {
  const list = o == null ? '<p class="mut small"><span class="spin"></span> Loading your NFTs…</p>'
    : o.ids.length ? `<div class="swpick${std === 1155 ? ' sw1155p' : ''}">${o.ids.slice(0, 400).map(id => { const on = picked.has(id); const b = o.bals.get(id) || 1;
      const lab = `<label class="chk${chain ? ' nthl' : ''}"><input type="checkbox" data-sw-pick="${key}" value="${id}" ${on ? 'checked' : ''}> ${chain ? thumbSlot(chain, collection, id, slug) + ' ' : ''}#${id}${std === 1155 ? ` <i class="mut">×${b}</i>` : ''}</label>`;
      return std === 1155 ? `<div class="swrow1155${on ? ' on' : ''}">${lab}${on ? `<input class="swqin" type="number" min="1" max="${b}" data-sw-qf="${key}" data-id="${id}" value="${picked.get(id) || 1}" aria-label="Copies of #${id}"><span class="mut small">of ${b}</span>` : ''}</div>` : lab; }).join('')}</div>`
    : '<p class="mut small">No NFTs of this collection found in your wallet on this chain.</p>';
  return `${list}<label class="small"><span>${manualHint(std)}</span><input data-sw-manual="${key}" placeholder="${manualPh(std)}" value="${esc(manual)}"></label>`;
}

// ------------------------------------------------------------------ collection page: Token tab (v2: bridge look, chart, Uniswap-style swap, escrow grid)

type Range = '1H' | '24H' | '7D';
type Market = { price: number | null; change24: number | null; liq: number | null; mcap: number | null; fdv: number | null; pool: string; pairUrl: string };
type Held = { id: number; n: number };
type Panel = {
  refs: EscrowRef[]; k: string; info: Info | null; err: string; ids: Owned | null; picked: Map<number, number>; manual: string; count: string; busy: boolean; msg: string;
  mode: 'sell' | 'buy'; pickerOpen: boolean; range: Range; mkt: Market | null; mktLoaded: boolean; candles: Partial<Record<Range, [number, number][] | null>>;
  held: Held[] | null; shown: number;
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

export function mountTokenPanel(el: HTMLElement | null, refs: EscrowRef[], opts: { name?: string; slug?: string; logo?: string; hint?: (chain: string, owner: string) => number[]; thumb?: (id: number) => string; candidates?: () => number[] } = {}) {
  if (!el || !refs?.length) return;
  const P: Panel = { refs, k: refs[0].chain, info: null, err: '', ids: null, picked: new Map(), manual: '', count: '1', busy: false, msg: '',
    mode: 'buy', pickerOpen: false, range: '24H', mkt: null, mktLoaded: false, candles: {}, held: null, shown: PAGE };
  const ref = () => P.refs.find(r => r.chain === P.k) || P.refs[0];
  const thumb = (id: number) => { try { return opts.thumb?.(id) || ''; } catch { return ''; } };
  const imgHtml = (id: number) => { const u = thumb(id); return u ? `<img src="${esc(u)}" alt="" loading="lazy" width="96" height="96">` : '<i class="bph"></i>'; };
  const std = (): Std => P.info?.std === 1155 ? 1155 : 721;

  const loadHeld = async () => {
    const i = P.info; if (!i) return;
    const pc = readClient(P.k);
    try {
      if (i.std === 1155) {
        const d = Number(await pc.readContract({ address: ref().escrow, abi: ESCROW1155, functionName: 'distinctIds' }));
        const [ids, counts] = await pc.readContract({ address: ref().escrow, abi: ESCROW1155, functionName: 'heldEntries', args: [0n, BigInt(Math.min(d, 2000))] }) as readonly [readonly bigint[], readonly bigint[]];
        P.held = (ids || []).map((x, j) => ({ id: Number(x), n: Number(counts?.[j] ?? 0n) })).filter(h => h.n > 0);
      } else {
        const n = Number(i.inEscrow);
        const ids = await pc.readContract({ address: ref().escrow, abi: ESCROW, functionName: 'heldIds', args: [0n, BigInt(Math.min(n, 2000))] }) as bigint[];
        P.held = (ids || []).map(x => ({ id: Number(x), n: 1 }));
      }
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
    P.ids = null; P.ids = await ownedIds(P.k, ref().collection, std(), opts.hint, opts.candidates); draw();
  };

  const chartBlock = (i: Info) => {
    const m = P.mkt; const price = m?.price ?? i.price ?? null; const sym = esc(i.symbol || 'TOKEN'); const u = unit(i.std);
    const has = P.mktLoaded && price != null;
    const ch = m?.change24;
    const chHtml = !has ? '' : ch == null ? '' : `<span class="swchg ${ch >= 0 ? 'up' : 'dn'}">${ch >= 0 ? '▲' : '▼'} ${Math.abs(ch).toFixed(2)}% <em>24h</em></span>`;
    const floorUsd = has && price != null ? Number(formatUnits(i.tpn, 18)) * price : null;
    const ranges = (['1H', '24H', '7D'] as Range[]).map(r => `<button type="button" class="swrg${P.range === r ? ' on' : ''}" data-sw-range="${r}">${r}</button>`).join('');
    const body = !P.mktLoaded ? '<div class="swchartbox"><div class="swload"><span class="spin"></span> Loading market…</div></div>'
      : has ? `<div class="swchartbox">${P.candles[P.range] === undefined ? '<div class="swload"><span class="spin"></span></div>' : chartSvg(P.candles[P.range], price)}</div>`
      : `<div class="swchartbox empty">${chartSvg(null, null)}<div class="swempty"><b>No market yet: price set by escrow</b><span>${ft(i.tpn)} ${sym} per ${u} · buy ${ft(i.buy1)} ${sym} (10% fee) · sell ${ft(i.sell1)} ${sym} (15% fee)</span></div></div>`;
    return `<div class="swtop">
      <div class="swprice"><div><div class="swbig">${has ? usdSmall(price) : '<span class="mut">No market yet</span>'}${m?.pairUrl ? ` <a class="small" href="${esc(safeUrl(m.pairUrl))}" target="_blank" rel="noopener">chart ↗</a>` : ''}</div>${chHtml}</div>
        ${has ? `<div class="swrgs">${ranges}</div>` : ''}</div>
      ${body}
      <div class="swstats">
        <div><span>Price</span><b>${has ? usdSmall(price) : 'No market yet'}</b></div>
        <div><span>24h change</span><b class="${ch == null ? '' : ch >= 0 ? 'up' : 'dn'}">${has && ch != null ? (ch >= 0 ? '+' : '') + ch.toFixed(2) + '%' : '-'}</b></div>
        <div><span>Liquidity</span><b>${has ? usdBig(m?.liq) : '-'}</b></div>
        <div><span>Market cap / FDV</span><b>${has ? `${usdBig(m?.mcap)} / ${usdBig(m?.fdv)}` : '-'}</b></div>
        <div><span>${i.std === 1155 ? 'Copy floor' : 'NFT floor'} (escrow rate)</span><b>${floorUsd != null ? usdSmall(floorUsd) : `${ft(i.tpn)} ${sym}`}</b></div>
        <div><span>${i.std === 1155 ? 'Copies in escrow' : 'NFTs in escrow'}</span><b>${i.inEscrow.toString()}</b></div>
      </div></div>`;
  };

  const pickerBlock = () => {
    if (!P.pickerOpen) return '';
    const o = P.ids; const s = std(); const mx = maxOf(s);
    const tile = (id: number) => {
      const on = P.picked.has(id);
      if (s !== 1155) return `<button type="button" class="bnft ${on ? 'on' : ''}" data-sw-nft="${id}" aria-pressed="${on}">${imgHtml(id)}<span>#${id}</span></button>`;
      const b = o?.bals.get(id) || 1, a = P.picked.get(id) || 0;
      return `<div class="bnft sw1155 ${on ? 'on' : ''}" data-sw-nft="${id}" role="button" tabindex="0" aria-pressed="${on}"><span class="swimgw">${imgHtml(id)}<em class="swcnt" title="You own ${b}">×${b}</em></span><span>#${id}</span>
        ${on ? `<span class="swq"><button type="button" data-sw-q="${id}" data-d="-1" aria-label="Fewer" ${a <= 1 ? 'disabled' : ''}>−</button><b>${a}</b><button type="button" data-sw-q="${id}" data-d="1" aria-label="More" ${a >= b ? 'disabled' : ''}>+</button></span>` : ''}</div>`;
    };
    const list = !wallet.address ? `<div class="bempty"><p class="mut">Connect your wallet to see your NFTs.</p><button class="bbtn" data-sw="connect">Connect wallet</button></div>`
      : o == null ? '<div class="spin"></div>'
      : o.ids.length ? o.ids.slice(0, 400).map(tile).join('')
      : '<p class="mut">No NFTs of this collection found in your wallet on this chain.</p>';
    const n = selection(P.picked, P.manual, s).copies;
    return `<div class="swpicker"><div class="gh">Your NFTs <span class="mut small">(tap to select${s === 1155 ? ', then set copies' : ''}, max ${mx}${s === 1155 ? ' copies' : ''})</span></div><div class="bnfts">${list}</div>
      <label class="bl">${manualHint(s)}<input data-sw-manual="sell" placeholder="${manualPh(s)}" value="${esc(P.manual)}"></label>
      <button class="bbtn sm" data-sw="picker-done">Done${n ? ` · ${plural(n, s === 1155 ? 'copy' : 'NFT')} selected` : ''}</button></div>`;
  };

  const swapBlock = (i: Info, r: EscrowRef) => {
    const sym = esc(i.symbol || 'TOKEN'); const price = P.mkt?.price ?? i.price ?? null; const s = i.std; const u = unit(s); const mx = maxOf(s);
    const sel = selection(P.picked, P.manual, s); const n = sel.copies;
    const maxC = Math.min(mx, Number(i.inEscrow));
    const cnt = Math.max(0, Math.min(maxC, Math.floor(Number(P.count) || 0)));
    const chainB = `<span class="swchain">${logo(P.k)} ${esc(chains[P.k]?.name || P.k)}</span>`;
    let top = '', bot = '', fees = '', btn = '', dis = true;
    if (P.mode === 'sell') {
      const out = i.sell1 * BigInt(n), fee = i.sellFee1 * BigInt(n);
      const thumbs = sel.ids.slice(0, 6).map(id => `<span class="swth">${imgHtml(Number(id))}</span>`).join('');
      const owned = s === 1155 ? copiesOwned(P.ids) : (P.ids?.ids.length ?? 0);
      top = `<div class="swside"><div class="swlbl"><span>You give</span><span class="mut">${wallet.address ? `Balance: ${P.ids == null ? '…' : plural(owned, u)}` : ''}</span></div>
        <button type="button" class="swpickbtn" data-sw="picker"><span class="swthumbs">${thumbs}</span><b>${n ? plural(n, u) + (s === 1155 ? ` · ${plural(sel.ids.length, 'ID')}` : '') : 'Select NFTs'}</b><span class="swcaret">▾</span></button>${chainB}</div>`;
      bot = `<div class="swside"><div class="swlbl"><span>You get</span><span class="mut">${i.bal != null ? `Balance: ${ft(i.bal)} ${sym}` : ''}</span></div>
        <div class="swamt">${n ? ft(out) : '0'} <b>${sym}</b> ${n ? tokUsd(out, price) : ''}</div></div>`;
      fees = `<div><span>Fee (15%)</span><b>${ft(fee)} ${sym}</b></div><div><span>Rate</span><b>${ft(i.sell1)} ${sym} per ${u}</b></div>${n ? `<div><span>Min received</span><b>${ft(out)} ${sym}</b></div>` : ''}`;
      if (!wallet.address) { btn = 'Connect wallet'; dis = false; }
      else if (!n) btn = 'Select NFTs';
      else if (n > mx) btn = `Max ${mx} ${s === 1155 ? 'copies' : ''} at a time`.replace('  ', ' ');
      else { btn = i.nftOk ? `Swap ${plural(n, u)} for ${sym}` : 'Approve NFTs, then swap'; dis = false; }
    } else {
      const cost = i.buy1 * BigInt(cnt), fee = i.buyFee1 * BigInt(cnt);
      top = `<div class="swside"><div class="swlbl"><span>You pay</span><span class="mut">${i.bal != null ? `Balance: ${ft(i.bal)} ${sym}` : ''}</span></div>
        <div class="swamt">${cnt ? ft(cost) : '0'} <b>${sym}</b> ${cnt ? tokUsd(cost, price) : ''}</div></div>`;
      bot = `<div class="swside"><div class="swlbl"><span>You get <em class="swrand">🎲 random</em></span><span class="mut">${Number(i.inEscrow)} in escrow</span></div>
        <div class="swstep"><button type="button" data-sw-step="-1" aria-label="Fewer" ${cnt <= 1 ? 'disabled' : ''}>−</button><input data-sw-count inputmode="numeric" value="${esc(P.count)}" aria-label="Number of NFTs"><button type="button" data-sw-step="1" aria-label="More" ${cnt >= maxC ? 'disabled' : ''}>+</button><b>${s === 1155 ? (cnt === 1 ? 'copy' : 'copies') : (cnt === 1 ? 'NFT' : 'NFTs')}</b></div>${chainB}</div>`;
      fees = `<div><span>Fee (10%)</span><b>${ft(fee)} ${sym}</b></div><div><span>Rate</span><b>${ft(i.buy1)} ${sym} per ${u}</b></div>${cnt ? `<div><span>Max paid</span><b>${ft(cost)} ${sym}</b></div>` : ''}<p class="mut small">${s === 1155 ? 'Copies are picked at random from the escrow, so IDs with more copies come up more often.' : 'NFTs are picked at random from the escrow.'} You can't choose which ones.</p>`;
      const needTok = cnt > 0 && (i.allow ?? 0n) < cost;
      if (!wallet.address) { btn = 'Connect wallet'; dis = false; }
      else if (!cnt) btn = i.inEscrow === 0n ? 'Escrow is empty' : 'Enter a count';
      else if (i.bal != null && i.bal < cost) btn = `Not enough ${sym}`;
      else { btn = needTok ? 'Approve tokens, then swap' : `Swap for ${cnt} random ${s === 1155 ? (cnt === 1 ? 'copy' : 'copies') : (cnt === 1 ? 'NFT' : 'NFTs')}`; dis = false; }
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
    const held = P.held; const n = Number(i.inEscrow); const is1155 = i.std === 1155;
    const cells = held == null ? '<div class="spin"></div>' : held.length ? held.slice(0, P.shown).map(h => `<div class="bnft swheld" aria-disabled="true"><span class="swimgw">${imgHtml(h.id)}${is1155 ? `<em class="swcnt" title="${plural(h.n, 'copy')} in escrow">×${h.n}</em>` : ''}</span><span>#${h.id}</span></div>`).join('')
      : '<p class="mut">The escrow holds no NFTs right now.</p>';
    return `<div class="swgrid"><div class="gh swgh"><span>${is1155 ? `Copies in escrow · ${n}${held ? ` <i class="mut">(${plural(held.length, 'ID')})</i>` : ''}` : `NFTs in escrow · ${n}`}</span><span class="mut small">Withdrawals are random from this pool${is1155 ? ', weighted by copies' : ''}.</span></div>
      <div class="bnfts swhelds">${cells}</div>
      ${held && held.length > P.shown ? `<button class="bbtn sm swmore" data-sw="more">Show more (${held.length - P.shown})</button>` : ''}</div>`;
  };

  const headBlock = (i: Info) => {
    const sym = esc(i.symbol || 'TOKEN'); const mt = i.meta;
    const fb = safeUrl(opts.logo) || (opts.logo && opts.logo.startsWith('/') ? opts.logo : '');
    const img = mt?.image || fb;
    const links = ([['Website', mt?.website], ['X', mt?.x], ['Telegram', mt?.telegram]] as [string, string | undefined][])
      .filter(([, u]) => !!u).map(([t, u]) => `<a class="swsoc" href="${esc(u)}" target="_blank" rel="noopener nofollow">${t} ↗</a>`).join('');
    const u = unit(i.std);
    return `<div class="bhead"><div class="swtokhead">${img ? `<img class="swtokimg" src="${esc(img)}" alt="" width="52" height="52">` : ''}<div><h2>${esc(i.name || opts.name || 'Token')} <span class="mut">${sym}</span></h2>
        <p class="mut">${mt?.description ? esc(mt.description) + ' · ' : ''}Swap ${i.std === 1155 ? 'NFT copies' : 'NFTs'} for ${sym} and back through the escrow. Deposit an ${u === 'copy' ? 'NFT copy' : 'NFT'} to get tokens; pay tokens to withdraw a random one. Fixed supply 1,000,000,000 ${sym}.</p>
        <div class="swlinks">${links}<button type="button" class="swsoc swmm" data-sw="watch">🦊 Add to MetaMask</button></div></div></div><span class="tnet">${logo(P.k)} ${esc(chains[P.k]?.name || P.k)}</span></div>`;
  };

  const draw = () => {
    const r = ref(); const i = P.info;
    const chainChips = P.refs.length > 1 ? `<div class="chips">${P.refs.map(x => `<button class="chip${x.chain === P.k ? ' on' : ''}" data-sw-chain="${x.chain}">${logo(x.chain)} ${esc(chains[x.chain]?.name || x.chain)}</button>`).join('')}</div>` : '';
    if (!i) { el.innerHTML = `<div class="bridge swapv2">${chainChips}${P.err ? `<p class="msg err">${esc(P.err)}</p>` : '<p class="mut"><span class="spin"></span> Loading token…</p>'}</div>`; return; }
    el.innerHTML = `<div class="bridge swapv2">${chainChips}
      ${headBlock(i)}
      <div class="bcol swids"><span class="mut small">Token ${addrLink(P.k, i.token)} · Escrow ${addrLink(P.k, r.escrow)}${i.feeTo ? ` · Fees to ${addrLink(P.k, i.feeTo)}` : ''}${i.std === 1155 ? ' · ERC-1155' : ''}</span></div>
      ${chartBlock(i)}
      ${swapBlock(i, r)}
      ${gridBlock(i)}
    </div>`;
  };

  const doWatch = async () => {
    const i = P.info; if (!i) return;
    if (!wallet.provider) { openConnect(); return; }
    const img = [i.meta?.image, safeUrl(opts.logo)].find(u => !!u && u.startsWith('https://'));
    try {
      await ensureChain(P.k);
      const ok = await wallet.provider.request({ method: 'wallet_watchAsset', params: { type: 'ERC20', options: { address: i.token, symbol: (i.symbol || 'TOKEN').slice(0, 11), decimals: 18, ...(img ? { image: img } : {}) } } });
      P.msg = ok === false ? 'Not added.' : `${esc(i.symbol || 'Token')} added to your wallet.`;
    } catch (e) { P.msg = rejected(e) ? 'Rejected in wallet.' : `<span class="err">${esc(friendly(e, P.k))}</span>`; }
    draw();
  };
  const doSell = async () => {
    const i = P.info; if (!i || P.busy) return; const r = ref(); const sel = selection(P.picked, P.manual, i.std);
    if (!sel.copies || sel.copies > maxOf(i.std)) return;
    P.busy = true; P.msg = ''; draw();
    try {
      if (!i.nftOk) { P.msg = 'Approve the escrow for your NFTs in your wallet…'; draw(); await send(P.k, { address: r.collection, abi: ERC721, functionName: 'setApprovalForAll', args: [r.escrow, true] }); }
      P.msg = 'Confirm the swap in your wallet…'; draw();
      const minOut = i.sell1 * BigInt(sel.copies);
      const h = i.std === 1155
        ? await send(P.k, { address: r.escrow, abi: ESCROW1155, functionName: 'sell', args: [sel.ids, sel.amts, minOut] })
        : await send(P.k, { address: r.escrow, abi: ESCROW, functionName: 'sell', args: [sel.ids, minOut] });
      P.picked.clear(); P.manual = ''; P.msg = `Swapped ${plural(sel.copies, unit(i.std))} for ${esc(i.symbol)}.${txLink(P.k, h)}`;
    } catch (e) { P.msg = rejected(e) ? 'Rejected in wallet.' : `<span class="err">${esc(friendly(e, P.k))}</span>`; }
    P.busy = false; const m = P.msg; await reload(); P.msg = m; draw();
  };
  const doBuy = async () => {
    const i = P.info; if (!i || P.busy) return; const r = ref();
    const cnt = Math.max(0, Math.min(maxOf(i.std), Number(i.inEscrow), Math.floor(Number(P.count) || 0))); if (!cnt) return;
    const cost = i.buy1 * BigInt(cnt);
    P.busy = true; P.msg = ''; draw();
    try {
      if ((i.allow ?? 0n) < cost) { P.msg = `Approve ${ft(cost)} ${esc(i.symbol)} for the escrow in your wallet…`; draw(); await send(P.k, { address: i.token, abi: ERC20, functionName: 'approve', args: [r.escrow, cost] }); }
      P.msg = 'Confirm in your wallet…'; draw();
      const h = await send(P.k, { address: r.escrow, abi: ESCROW, functionName: 'buy', args: [BigInt(cnt), cost] });
      P.msg = `Received ${cnt} random ${i.std === 1155 ? (cnt === 1 ? 'copy' : 'copies') : (cnt === 1 ? 'NFT' : 'NFTs')}.${txLink(P.k, h)}`;
    } catch (e) { P.msg = rejected(e) ? 'Rejected in wallet.' : `<span class="err">${esc(friendly(e, P.k))}</span>`; }
    P.busy = false; const m = P.msg; await reload(); P.msg = m; draw();
  };
  const toggleNft = (id: number) => { if (P.picked.has(id)) P.picked.delete(id); else P.picked.set(id, 1); draw(); };
  el.addEventListener('click', e => {
    const t = e.target as HTMLElement;
    const ch = t.closest<HTMLElement>('[data-sw-chain]'); if (ch?.dataset.swChain && ch.dataset.swChain !== P.k) { P.k = ch.dataset.swChain; P.info = null; P.picked.clear(); P.manual = ''; P.msg = ''; draw(); reload(); return; }
    const rg = t.closest<HTMLElement>('[data-sw-range]'); if (rg?.dataset.swRange) { P.range = rg.dataset.swRange as Range; draw(); loadRange(P.range); return; }
    const md = t.closest<HTMLElement>('[data-sw-mode]'); if (md?.dataset.swMode) { P.mode = md.dataset.swMode === 'sell' ? 'sell' : 'buy'; P.msg = ''; if (P.mode !== 'sell') P.pickerOpen = false; draw(); return; }
    const q = t.closest<HTMLElement>('[data-sw-q]'); if (q?.dataset.swQ) { const id = +q.dataset.swQ; const b = P.ids?.bals.get(id) || 1;
      P.picked.set(id, Math.max(1, Math.min(b, (P.picked.get(id) || 1) + (+(q.dataset.d || 0))))); draw(); return; }
    const nf = t.closest<HTMLElement>('[data-sw-nft]'); if (nf?.dataset.swNft) { toggleNft(+nf.dataset.swNft); return; }
    const stp = t.closest<HTMLElement>('[data-sw-step]'); if (stp?.dataset.swStep && P.info) {
      const maxC = Math.min(maxOf(P.info.std), Number(P.info.inEscrow)); const cur = Math.max(0, Math.floor(Number(P.count) || 0));
      P.count = String(Math.max(1, Math.min(maxC || 1, cur + (+stp.dataset.swStep)))); draw(); return; }
    const b = t.closest<HTMLElement>('[data-sw]'); if (!b) return;
    switch (b.dataset.sw) {
      case 'connect': openConnect(); return;
      case 'flip': P.mode = P.mode === 'buy' ? 'sell' : 'buy'; P.pickerOpen = P.mode === 'sell'; P.msg = ''; draw(); return;
      case 'picker': P.pickerOpen = !P.pickerOpen; draw(); return;
      case 'picker-done': P.pickerOpen = false; draw(); return;
      case 'more': P.shown += PAGE * 2; draw(); return;
      case 'watch': doWatch(); return;
      case 'sell': doSell(); return;
      case 'buy': doBuy(); return;
    }
  });
  el.addEventListener('keydown', e => { const t = e.target as HTMLElement; if ((e.key === 'Enter' || e.key === ' ') && t.matches?.('div[data-sw-nft]')) { e.preventDefault(); toggleNft(+(t.dataset.swNft || -1)); } });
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

type FRow = { k: string; collection: Hex; factory: Hex; escrow: Hex | null; token: Hex | null; std: Std; isFounder: boolean; isAdmin: boolean; tpn: bigint | null; ids: Owned | null; picked: Map<number, number>; manual: string;
  supply: string; fallback: string; name: string; symbol: string; busy: boolean; msg: string; meta: MetaForm; editOpen: boolean; editLoaded: boolean; metaMsg: string; fee: bigint | null; feeUsd: number | null };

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

export function mountFounderSwap(slot: HTMLElement | null, deps: Dep[] | null | undefined, col: { name?: string; supply?: number; slug?: string } = {}) {
  if (!slot) return;
  const ds = (deps || []).filter(d => d?.address && swapFactory(d.chain) && chains[d.chain]);
  if (!ds.length) return;
  slot.hidden = false;
  const rows: FRow[] = ds.map(d => ({ k: d.chain, collection: d.address as Hex, factory: swapFactory(d.chain) as Hex, escrow: null, token: null, std: 721 as Std, isFounder: false, isAdmin: false, tpn: null, ids: null,
    picked: new Map(), manual: '', supply: col.supply ? String(col.supply) : '', fallback: wallet.address || '', name: col.name ? col.name + ' Token' : '', symbol: '', busy: false, msg: '',
    meta: emptyMeta(), editOpen: false, editLoaded: false, metaMsg: '', fee: null, feeUsd: null }));
  // 1155 owned-id discovery: ids 0..supply (max 2000) checked with balanceOfBatch, on top of Insight.
  const cands = () => { const n = Math.min(2000, Number(col.supply) || 0); return Array.from({ length: n + 1 }, (_, j) => j); };
  let loaded = false;
  const load = async () => {
    const who = wallet.address as Hex | undefined;
    await Promise.all(rows.map(async r => {
      const pc = readClient(r.k);
      try {
        const [e, is1155] = await Promise.all([
          pc.readContract({ address: r.factory, abi: FACTORY, functionName: 'escrowOf', args: [r.collection] }) as Promise<string>,
          pc.readContract({ address: r.factory, abi: FACTORY, functionName: 'is1155Collection', args: [r.collection] }).catch(() => false),
        ]);
        r.std = is1155 ? 1155 : 721;
        r.escrow = e && lc(e) !== ZERO ? e as Hex : null;
        if (r.escrow) {
          const [f, tpn, tok] = await Promise.all([pc.readContract({ address: r.escrow, abi: ESCROW, functionName: 'founder' }), pc.readContract({ address: r.escrow, abi: ESCROW, functionName: 'tokensPerNFT' }), pc.readContract({ address: r.escrow, abi: ESCROW, functionName: 'token' })]);
          r.isFounder = !!who && lc(String(f)) === lc(who); r.tpn = tpn as bigint; r.token = tok as Hex;
        } else {
          r.isAdmin = !!who && !!(await pc.readContract({ address: r.factory, abi: FACTORY, functionName: 'isCollectionAdmin', args: [r.collection, who] }));
          if (!r.supply) { const ts = await pc.readContract({ address: r.collection, abi: ERC721, functionName: 'totalSupply' }).catch(() => null); if (ts != null) r.supply = String(ts); }
          r.fee = await pc.readContract({ address: r.factory, abi: FACTORY, functionName: 'creationFee' }).catch(() => null) as bigint | null;
          if (r.fee != null && r.isAdmin) r.feeUsd = await nativeUsd(r.k);
        }
      } catch (e) { r.msg = `<span class="err">${esc(friendly(e, r.k))}</span>`; }
    }));
    loaded = true; draw();
    for (const r of rows) if ((r.escrow && r.isFounder) || (!r.escrow && r.isAdmin)) { r.ids = await ownedIds(r.k, r.collection, r.std, undefined, cands); draw(); }
  };
  const selLine = (r: FRow, sel: Sel, per: bigint, extra = 0n) => sel.copies && per > 0n
    ? `<p class="small">${plural(sel.copies, unit(r.std))}${r.std === 1155 ? ` (${plural(sel.ids.length, 'ID')})` : ''} in → <b>${ft(per * BigInt(sel.copies) + extra)}</b> tokens to you</p>` : '';
  const rowHtml = (r: FRow, i: number) => {
    const head = `<b>${logo(r.k)} ${esc(chains[r.k]?.name || r.k)}</b>${r.std === 1155 ? ' <span class="mut small">ERC-1155</span>' : ''}`;
    const msg = r.msg ? `<p class="small fndmsg">${r.msg}</p>` : '';
    const u = unit(r.std); const mx = maxOf(r.std);
    if (r.escrow) {
      if (!r.isFounder) return `<div class="fndr">${head}<span class="mut small">Escrow ${addrLink(r.k, r.escrow)} · only its founder can deposit more.</span></div>${msg}`;
      const sel = selection(r.picked, r.manual, r.std);
      return `<div class="swfr">${head} <span class="mut small">escrow ${addrLink(r.k, r.escrow)}</span>
        <p class="mut small">Deposit more ${r.std === 1155 ? 'copies' : 'NFTs'} into the escrow. You receive ${ft(r.tpn)} tokens per ${u} from the reserve with no fee, like the allocation at creation. Max ${mx} ${r.std === 1155 ? 'copies' : 'NFTs'} per transaction.</p>
        ${pickerHtml(r.ids, r.picked, r.manual, 'f' + i, r.std, r.k, r.collection, col.slug)}
        ${r.tpn != null ? selLine(r, sel, r.tpn) : ''}
        <button class="bbtn" data-swf="dep" data-swi="${i}" ${r.busy || !sel.copies || sel.copies > mx ? 'disabled' : ''}>${r.busy ? 'Working…' : `Approve escrow &amp; deposit more ${r.std === 1155 ? 'copies' : 'NFTs'}`}</button>${msg}
        <details class="swedit" data-swf-edit="${i}" ${r.editOpen ? 'open' : ''}><summary>Edit token info</summary>
          ${!r.editLoaded ? '<p class="mut small"><span class="spin"></span> Loading current token info…</p>' : `${metaFieldsHtml(r.meta, i, 'Token info')}
          <p class="mut small">Saved as the token's contractURI (ERC-7572). Only you, the founder, can change it.</p>
          <button class="bbtn" data-swf="meta" data-swi="${i}" ${r.busy ? 'disabled' : ''}>${r.busy ? 'Working…' : 'Save token info'}</button>${r.metaMsg ? `<p class="small fndmsg">${r.metaMsg}</p>` : ''}`}
        </details></div>`;
    }
    if (!r.isAdmin) return `<div class="fndr">${head}<span class="mut small">No swap escrow yet. Only the collection's owner/admin can add one.</span></div>${msg}`;
    const sel = selection(r.picked, r.manual, r.std); const sup = /^\d+$/.test(r.supply) ? BigInt(r.supply) : 0n;
    const tpn = sup > 0n ? TOTAL / sup : null; const rem = sup > 0n ? TOTAL % sup : 0n;
    const ok = sup > 0n && BigInt(sel.copies) <= sup && isAddr(r.fallback) && r.name.trim() && r.symbol.trim();
    return `<div class="swfr">${head}
      <p class="mut small">Creates a token with a fixed supply of <b>1,000,000,000</b> and an escrow for this collection on this chain (one per collection, can't be changed or removed). Tokens per ${u} = 1,000,000,000 ÷ ${r.std === 1155 ? 'total copies' : 'NFT supply'}. The ${r.std === 1155 ? 'copies' : 'NFTs'} you pick go into the escrow and you receive their tokens (plus the rounding remainder) for liquidity and treasury. Buy fee 10% (random ${u}), sell fee 15%, paid to the collection's ERC-2981 royalty wallet, or the fallback wallet if there is none.</p>
      <label class="small">${r.std === 1155 ? '<span>Total copies <i class="mut">(all token IDs together)</i></span>' : 'NFT supply'}<input data-swf-in="supply" data-swi="${i}" inputmode="numeric" value="${esc(r.supply)}"></label>
      ${tpn != null ? `<p class="mut small">${ft(tpn)} tokens per ${u}${rem ? ` · remainder ${rem.toString()} wei to you` : ''}</p>` : ''}
      <label class="small">Token name<input data-swf-in="name" data-swi="${i}" value="${esc(r.name)}"></label>
      <label class="small">Token symbol<input data-swf-in="symbol" data-swi="${i}" value="${esc(r.symbol)}"></label>
      <label class="small"><span>Fallback fee wallet <i class="mut">(used if the collection has no ERC-2981 royalty)</i></span><input data-swf-in="fallback" data-swi="${i}" placeholder="0x…" value="${esc(r.fallback)}"></label>
      ${metaFieldsHtml(r.meta, i, 'Token info')}
      <p class="small">Your ${r.std === 1155 ? 'copies' : 'NFTs'} to put in the escrow <span class="mut">(optional)</span></p>
      ${pickerHtml(r.ids, r.picked, r.manual, 'f' + i, r.std, r.k, r.collection, col.slug)}
      ${tpn != null ? selLine(r, sel, tpn, rem) : ''}
      ${r.fee != null ? `<p class="small swcfee">Creation fee: <b>${ft(r.fee, 6)} ${esc(chains[r.k]?.native || '')}</b>${r.feeUsd != null && r.fee > 0n ? ` (~$${(Number(formatUnits(r.fee, 18)) * r.feeUsd).toLocaleString(undefined, { maximumFractionDigits: 2 })})` : ''} <span class="mut">(paid in ${esc(chains[r.k]?.native || 'native coin')} with the create transaction; any extra sent is refunded)</span></p>` : ''}
      <button class="bbtn" data-swf="create" data-swi="${i}" ${r.busy || !ok ? 'disabled' : ''}>${r.busy ? 'Working…' : sel.copies ? 'Approve factory &amp; add swap escrow' : 'Add swap escrow'}</button>${msg}</div>`;
  };
  const draw = () => {
    if (!slot.isConnected && !loaded) return;
    slot.innerHTML = `<h4>Swap escrow (NFT ⇄ token)</h4>${loaded ? rows.map(rowHtml).join('') : '<p class="mut small"><span class="spin"></span> Loading…</p>'}`;
    hydrateThumbs(slot);
  };
  const err = (e: any, k: string) => rejected(e) ? 'Rejected in wallet.' : `<span class="err">${esc(friendly(e, k))}</span>`;
  const doDeposit = async (r: FRow) => {
    if (!r.escrow || r.tpn == null || r.busy) return; const sel = selection(r.picked, r.manual, r.std); if (!sel.copies || sel.copies > maxOf(r.std)) return;
    r.busy = true; r.msg = ''; draw();
    try {
      const who = me();
      const ok = await readClient(r.k).readContract({ address: r.collection, abi: ERC721, functionName: 'isApprovedForAll', args: [who, r.escrow] }).catch(() => false);
      if (!ok) { r.msg = 'Approve the escrow for your NFTs in your wallet…'; draw(); await send(r.k, { address: r.collection, abi: ERC721, functionName: 'setApprovalForAll', args: [r.escrow, true] }); }
      r.msg = 'Confirm depositMore in your wallet…'; draw();
      const minOut = r.tpn * BigInt(sel.copies);
      const h = r.std === 1155
        ? await send(r.k, { address: r.escrow, abi: ESCROW1155, functionName: 'depositMore', args: [sel.ids, sel.amts, minOut] })
        : await send(r.k, { address: r.escrow, abi: ESCROW, functionName: 'depositMore', args: [sel.ids, minOut] });
      r.picked.clear(); r.manual = ''; r.msg = `Deposited ${plural(sel.copies, unit(r.std))}.${txLink(r.k, h)}`;
      r.ids = await ownedIds(r.k, r.collection, r.std, undefined, cands);
    } catch (e) { r.msg = err(e, r.k); }
    r.busy = false; draw();
  };
  const doCreate = async (r: FRow) => {
    if (r.escrow || r.busy) return; const sel = selection(r.picked, r.manual, r.std); const sup = /^\d+$/.test(r.supply) ? BigInt(r.supply) : 0n;
    if (!sup || !isAddr(r.fallback) || !r.name.trim() || !r.symbol.trim()) return;
    r.busy = true; r.msg = ''; draw();
    try {
      const who = me();
      const uri = await buildContractURI(r.name.trim(), r.symbol.trim(), r.meta, s => { r.msg = s; draw(); });
      if (sel.ids.length) {
        const ok = await readClient(r.k).readContract({ address: r.collection, abi: ERC721, functionName: 'isApprovedForAll', args: [who, r.factory] }).catch(() => false);
        if (!ok) { r.msg = 'Approve the factory for your NFTs in your wallet…'; draw(); await send(r.k, { address: r.collection, abi: ERC721, functionName: 'setApprovalForAll', args: [r.factory, true] }); }
      }
      r.msg = 'Confirm create in your wallet…'; draw();
      const args = r.std === 1155
        ? [r.collection, sup, sel.ids, sel.amts, r.fallback as Hex, r.name.trim(), r.symbol.trim(), uri]
        : [r.collection, sup, sel.ids, r.fallback as Hex, r.name.trim(), r.symbol.trim(), uri];
      const fee = await readClient(r.k).readContract({ address: r.factory, abi: FACTORY, functionName: 'creationFee' }).catch(() => null) as bigint | null;
      if (fee == null) throw new Error("Couldn't read the creation fee. Try again.");
      r.fee = fee;
      const h = await send(r.k, { address: r.factory, abi: FACTORY, functionName: 'create', args, value: fee });
      r.msg = `Swap escrow created.${txLink(r.k, h)}`; r.picked.clear(); r.manual = '';
      const m = r.msg; await load(); r.msg = m;
    } catch (e) { r.msg = err(e, r.k); }
    r.busy = false; draw();
  };
  const loadEdit = async (r: FRow) => {
    if (r.editLoaded || !r.token) return;
    const m = await loadTokenMeta(r.k, r.token).catch(() => null);
    const raw = m?.raw || {}; const so = raw.socials && typeof raw.socials === 'object' ? raw.socials : {};
    const s = (v: any) => typeof v === 'string' ? v.slice(0, 2048) : '';
    r.meta = { ...emptyMeta(), image: s(raw.image), desc: s(raw.description).slice(0, 600), website: s(so.website || raw.external_link), x: s(so.x), telegram: s(so.telegram) };
    r.editLoaded = true; draw();
  };
  const doSaveMeta = async (r: FRow) => {
    if (!r.token || r.busy) return;
    r.busy = true; r.metaMsg = ''; draw();
    try {
      me();
      const pc = readClient(r.k);
      const [nm, sy] = await Promise.all([pc.readContract({ address: r.token, abi: ERC20, functionName: 'name' }).catch(() => ''), pc.readContract({ address: r.token, abi: ERC20, functionName: 'symbol' }).catch(() => '')]);
      const uri = await buildContractURI(String(nm || ''), String(sy || ''), r.meta, s => { r.metaMsg = s; draw(); });
      r.metaMsg = 'Confirm in your wallet…'; draw();
      const h = await send(r.k, { address: r.token, abi: TOKENMETA, functionName: 'setContractURI', args: [uri] });
      if (r.meta.file) { if (r.meta.preview) URL.revokeObjectURL(r.meta.preview); r.meta = emptyMeta(); r.editLoaded = false; loadEdit(r); }
      r.metaMsg = `Token info saved.${txLink(r.k, h)}`;
    } catch (e) { r.metaMsg = err(e, r.k); }
    r.busy = false; draw();
  };
  slot.addEventListener('click', e => {
    const b = (e.target as HTMLElement).closest<HTMLElement>('[data-swf]'); if (!b) return; e.preventDefault();
    const r = rows[+(b.dataset.swi || -1)]; if (!r) return;
    if (b.dataset.swf === 'dep') doDeposit(r);
    if (b.dataset.swf === 'create') doCreate(r);
    if (b.dataset.swf === 'meta') doSaveMeta(r);
  });
  // <details> toggle doesn't bubble: capture it to remember open state across redraws.
  slot.addEventListener('toggle', e => { const d = e.target as HTMLDetailsElement; const k = d?.dataset?.swfEdit; if (k == null) return; const r = rows[+k]; if (!r) return;
    if (r.editOpen !== d.open) { r.editOpen = d.open; if (d.open) loadEdit(r); } }, true);
  slot.addEventListener('change', e => { const t = e.target as HTMLInputElement;
    const k = t.dataset.swPick; if (k?.startsWith('f')) { const r = rows[+k.slice(1)]; if (!r) return; const id = +t.value; if (t.checked) r.picked.set(id, 1); else r.picked.delete(id); draw(); return; }
    const q = t.dataset.swQf; if (q?.startsWith('f')) { const r = rows[+q.slice(1)]; if (!r) return; const id = +(t.dataset.id || -1); const b = r.ids?.bals.get(id) || 1;
      r.picked.set(id, Math.max(1, Math.min(b, Math.floor(+t.value) || 1))); draw(); return; }
    if (t.dataset.swmFile != null) { const r = rows[+(t.dataset.swi || -1)]; if (!r) return; const f = t.files?.[0] || null;
      if (r.meta.preview) URL.revokeObjectURL(r.meta.preview);
      if (f && (!/^image\//.test(f.type) || f.size > 20 * 1048576)) { r.meta.file = null; r.meta.preview = ''; r.msg = r.metaMsg = '<span class="err">Token image must be an image of at most 20 MB.</span>'; draw(); return; }
      r.meta.file = f; r.meta.preview = f ? URL.createObjectURL(f) : ''; draw(); }
  });
  let tm: ReturnType<typeof setTimeout> | undefined;
  slot.addEventListener('input', e => { const t = e.target as HTMLInputElement;
    const mk = t.dataset.swManual; const fk = t.dataset.swfIn; const mf = t.dataset.swm;
    const r = mk?.startsWith('f') ? rows[+mk.slice(1)] : fk || mf ? rows[+(t.dataset.swi || -1)] : undefined; if (!r) return;
    if (mk) r.manual = t.value; else if (fk === 'supply') r.supply = t.value.trim(); else if (fk === 'name') r.name = t.value; else if (fk === 'symbol') r.symbol = t.value; else if (fk === 'fallback') r.fallback = t.value.trim();
    else if (mf === 'image' || mf === 'desc' || mf === 'website' || mf === 'x' || mf === 'telegram') r.meta[mf] = t.value;
    clearTimeout(tm); tm = setTimeout(() => { const sel = mk ? `[data-sw-manual="${mk}"]` : fk ? `[data-swf-in="${fk}"][data-swi="${t.dataset.swi}"]` : `[data-swm="${mf}"][data-swi="${t.dataset.swi}"]`; draw(); const n = slot.querySelector<HTMLInputElement>(sel); if (n) { n.focus(); const v = n.value.length; n.setSelectionRange?.(v, v); } }, 450); });
  draw(); load();
}
