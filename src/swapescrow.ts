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

// ------------------------------------------------------------------ collection page: Token tab

type Panel = { refs: EscrowRef[]; k: string; info: Info | null; err: string; ids: number[] | null; picked: Set<number>; manual: string; count: string; busy: boolean; msg: string };

export function tokenTabHtml() { return '<div id="tokenbox"></div>'; }

export function mountTokenPanel(el: HTMLElement | null, refs: EscrowRef[], opts: { name?: string; hint?: (chain: string, owner: string) => number[] } = {}) {
  if (!el || !refs?.length) return;
  const P: Panel = { refs, k: refs[0].chain, info: null, err: '', ids: null, picked: new Set(), manual: '', count: '1', busy: false, msg: '' };
  const ref = () => P.refs.find(r => r.chain === P.k) || P.refs[0];
  const reload = async () => {
    P.err = ''; try { P.info = await loadInfo(ref()); } catch (e) { P.info = null; P.err = friendly(e, P.k); }
    draw();
    P.ids = null; draw(); P.ids = await ownedIds(P.k, ref().collection, opts.hint); draw();
  };
  const draw = () => {
    const r = ref(); const i = P.info; const c = chains[P.k];
    const chainChips = P.refs.length > 1 ? `<div class="chips">${P.refs.map(x => `<button class="chip${x.chain === P.k ? ' on' : ''}" data-sw-chain="${x.chain}">${logo(x.chain)} ${esc(chains[x.chain]?.name || x.chain)}</button>`).join('')}</div>` : '';
    if (!i) { el.innerHTML = `<div class="swap">${chainChips}<div class="cc"><div>${P.err ? `<p class="err small">${esc(P.err)}</p>` : '<span class="spin"></span> Loading token…'}</div></div></div>`; return; }
    const sel = allPicked(P.picked, P.manual); const n = sel.length;
    const cnt = Math.max(0, Math.min(MAX_BATCH, Number(i.inEscrow), Math.floor(Number(P.count) || 0)));
    const sellOut = i.sell1 * BigInt(n), sellFee = i.sellFee1 * BigInt(n);
    const buyCost = i.buy1 * BigInt(cnt), buyFee = i.buyFee1 * BigInt(cnt);
    const needTok = cnt > 0 && (i.allow ?? 0n) < buyCost;
    const sym = esc(i.symbol || 'TOKEN');
    const price = i.price != null ? `$${i.price.toLocaleString(undefined, { maximumSignificantDigits: 6 })}${i.pairUrl ? ` <a href="${esc(i.pairUrl)}" target="_blank" rel="noopener">DexScreener ↗</a>` : ''}` : '<span class="mut">no market yet</span>';
    el.innerHTML = `<div class="swap">${chainChips}
      <div class="cc"><div style="flex:1">
        <h3>${esc(i.name || 'Token')} <span class="mut">${sym}</span></h3>
        <div class="mut small">${logo(P.k)} ${esc(c?.name || P.k)} · token ${addrLink(P.k, i.token)} · escrow ${addrLink(P.k, r.escrow)}</div>
        <div class="kv">
          <span>Market price</span><b>${price}</b>
          <span>Tokens per NFT</span><b>${ft(i.tpn)}</b>
          <span>Buy 1 NFT (random, 10% fee)</span><b>${ft(i.buy1)} ${sym}${usd(i.buy1, i.price)}</b>
          <span>Sell 1 NFT (15% fee)</span><b>${ft(i.sell1)} ${sym}${usd(i.sell1, i.price)}</b>
          <span>NFTs in escrow</span><b>${i.inEscrow.toString()}</b>
          ${i.bal != null ? `<span>Your balance</span><b>${ft(i.bal)} ${sym}</b>` : ''}
        </div>
        <p class="mut small">Fixed supply 1,000,000,000 ${sym}. Every NFT outside the escrow is backed 1:1 by tokens inside it. Fees go to the collection's royalty wallet${i.feeTo ? ` (${addrLink(P.k, i.feeTo)})` : ''}.</p>
      </div></div>
      <div class="cc"><div style="flex:1"><h3>Deposit NFTs → ${sym}</h3>
        <p class="mut small">Pick your NFTs. You get ${ft(i.sell1)} ${sym} each (15% fee ${ft(i.sellFee1)} ${sym}). Max ${MAX_BATCH} per transaction.</p>
        ${wallet.address ? pickerHtml(P.ids, P.picked, P.manual, 'sell') : '<button class="obtn sm" data-sw="connect">Connect wallet</button>'}
        ${n ? `<p class="small">${n} NFT${n === 1 ? '' : 's'} → you receive <b>${ft(sellOut)} ${sym}</b>${usd(sellOut, i.price)} · fee ${ft(sellFee)} ${sym} · min out ${ft(sellOut)}</p>` : ''}
        <button class="bbtn" data-sw="sell" ${P.busy || !n || n > MAX_BATCH || !wallet.address ? 'disabled' : ''}>${P.busy ? 'Working…' : !wallet.address ? 'Connect wallet to deposit' : n > MAX_BATCH ? `Max ${MAX_BATCH} at a time` : i.nftOk ? 'Sell for tokens' : 'Approve NFTs, then sell'}</button>
      </div></div>
      <div class="cc"><div style="flex:1"><h3>Withdraw ${sym} → random NFTs</h3>
        <p class="mut small">You can't choose which NFT: each one is picked at random from the escrow. ${ft(i.buy1)} ${sym} per NFT including the 10% fee (${ft(i.buyFee1)} ${sym}).</p>
        <label class="small"><span>How many NFTs <i class="mut">(1–${Math.min(MAX_BATCH, Number(i.inEscrow))})</i></span><input data-sw-count inputmode="numeric" value="${esc(P.count)}"></label>
        ${cnt ? `<p class="small">Pay <b>${ft(buyCost)} ${sym}</b>${usd(buyCost, i.price)} · fee ${ft(buyFee)} ${sym} · max in ${ft(buyCost)}</p>` : ''}
        <button class="bbtn" data-sw="buy" ${P.busy || !cnt || !wallet.address || (i.bal != null && i.bal < buyCost) ? 'disabled' : ''}>${P.busy ? 'Working…' : !wallet.address ? 'Connect wallet to withdraw' : !cnt ? (i.inEscrow === 0n ? 'Escrow is empty' : 'Enter a count') : i.bal != null && i.bal < buyCost ? `Not enough ${sym}` : needTok ? 'Approve tokens, then get NFTs' : 'Get random NFTs'}</button>
      </div></div>
      ${P.msg ? `<p class="small fndmsg">${P.msg}</p>` : ''}</div>`;
  };
  const doSell = async () => {
    const i = P.info; if (!i || P.busy) return; const r = ref(); const ids = allPicked(P.picked, P.manual);
    if (!ids.length || ids.length > MAX_BATCH) return;
    P.busy = true; P.msg = ''; draw();
    try {
      if (!i.nftOk) { P.msg = 'Approve the escrow for your NFTs in your wallet…'; draw(); await send(P.k, { address: r.collection, abi: ERC721, functionName: 'setApprovalForAll', args: [r.escrow, true] }); }
      P.msg = 'Confirm the sell in your wallet…'; draw();
      const h = await send(P.k, { address: r.escrow, abi: ESCROW, functionName: 'sell', args: [ids, i.sell1 * BigInt(ids.length)] });
      P.picked.clear(); P.manual = ''; P.msg = `Sold ${ids.length} NFT${ids.length === 1 ? '' : 's'}.${txLink(P.k, h)}`;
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
    const b = t.closest<HTMLElement>('[data-sw]'); if (!b) return;
    if (b.dataset.sw === 'connect') { openConnect(); return; }
    if (b.dataset.sw === 'sell') doSell();
    if (b.dataset.sw === 'buy') doBuy();
  });
  el.addEventListener('change', e => { const t = e.target as HTMLInputElement; if (t.dataset.swPick) { const id = +t.value; t.checked ? P.picked.add(id) : P.picked.delete(id); draw(); } });
  el.addEventListener('input', e => { const t = e.target as HTMLInputElement;
    if (t.dataset.swManual != null) { P.manual = t.value; schedule(); }
    if (t.dataset.swCount != null) { P.count = t.value.trim(); schedule(); } });
  let tm: ReturnType<typeof setTimeout> | undefined;
  // Redraw after typing pauses so the caret isn't lost on every keystroke.
  const schedule = () => { clearTimeout(tm); tm = setTimeout(() => { const a = document.activeElement as HTMLInputElement | null; const key = a?.dataset?.swManual != null ? 'm' : a?.dataset?.swCount != null ? 'c' : ''; draw(); if (key) { const n = el.querySelector<HTMLInputElement>(key === 'm' ? '[data-sw-manual]' : '[data-sw-count]'); if (n) { n.focus(); const v = n.value.length; n.setSelectionRange?.(v, v); } } }, 450); };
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
