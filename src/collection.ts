import { shareBtns } from './share';
import { ISLAND_CHAINS, islandTba, islandWalletUrl, islandWallet2, iwLive, iwLiveCached } from './islandkit';
import type { FwChain } from './footkit';
import GATES from '../config/gates.json';
import { applyBridgeFlag, bridgeEnabled, bridgeOffFor } from './bridgeflag';
import * as D from './dyncore';
import * as L from './dynload';
import { putColCache } from './colcache';
import { imageSrc, installNftImgFallback } from './datauri';
import { agentBadgeHtml, type AgentInfo } from './agentbadge';
import { listSupport, sellBtnState, sellBtnHtml } from './sellui';
import { btcAny } from './btcbridgeflag';
import { swapAny, xAny } from './swapescrowflag';
import './style.css';
import * as SHK from './sharks';
import CFG from '../config/collections.json';
import { wallet, onWallet, checkApi, onApiUp, startBuy, apiReady, apiFeatures, API, readClient, openConnect, unauthorized } from './wallet';
import { SIGN_DENIED } from './walletauth';
import { navHtml, bindNav, soon, media , usdRates, type UsdRates, mcapFromFloor, mcapStatHtml, priceInEth, usdTitle } from './shell';
import { nftNameHtml, nftTitle } from './nftname';
import { anyOffersLive, loadOffers, offerStatHtml, bestOfferOn, myOpenOffers, openMakeOffer, openAccept, openCancel, offerUsd, type OffersPayload, type Offer } from './offers';
import { openEdit, linksHtml } from './edit';
import { sol, onSol, shortSol, signSolMessage } from './solconnect';
import { openSolConnect } from './solmenu';
import { openFounder, isFounder, founderBtn } from './founder';
import { tbaOn, tbaModalRow, tbaTag } from './tbakit';
import { revshareBadgeHtml, loadRevshareConfig, type RsConfig } from './rsbadge';
import { vaultCardHtml, loadVaultView, runVaultClaim, type VaultView } from './rsvault';
import { addrHtml } from './names';
import { mergeHolders, mergedAway } from './holdersmerge';
import { resolveProfiles } from './walletlinks';
// EVM addresses link to their profile (/u/<address>); other addresses stay plain text. The name inside still paints (names.ts).
const addrLink = (a?: string | null) => (a && /^0x[0-9a-fA-F]{40}$/.test(a) && !/^0x0{40}$/.test(a) ? `<a class="ulink" href="/u/${a.toLowerCase()}">${addrHtml(a)}</a>` : addrHtml(a));
import { collectionTransfers, insightOn } from './insight';
import { makeRpc, rpcTransfers, annotateSales, assemble, escrowSet, unpairedBridges, applyLegs, markSwaps, swapPoolSet, type Raw, type Row, type Kv, type Leg } from './activitycore';
const perf: Record<string, number> = ((window as any).__msPerf ??= {}); const t0 = performance.now();

type Chain = { name: string; chainId: number; native: string; openseaSlug: string | null; openseaLinkSlug?: string; explorer: string; note?: string };
// OpenSea link slug: the API slug, or a link-only slug for chains whose OpenSea API support is not used (BNB: "bsc").
const osLinkSlug = (chain: string) => chains[chain]?.openseaSlug || chains[chain]?.openseaLinkSlug || null;
type Item = { id: number; name: string; image: string; attrs: [string, string][]; score: number; rank: number; color?: string };
type Listing = { chain: string; id: number; price: number; currency: string; priceEth?: number | null; orderHash: string; protocolAddress: string; seller?: string; source?: 'opensea' | 'multisea' };
type Loc = { chain: string; owner: string; also?: { chain: string; owner: string }[] };
const chains = { ...CFG.chains } as Record<string, Chain>; // own copy: the Bitcoin entry added below must not leak into the shared EVM chain list (checkout, balances)
const params = new URLSearchParams(location.search);
const pathSlug = location.pathname.match(/^\/c\/([a-z0-9-]+)/)?.[1] || CFG.default;
const app = document.getElementById('app')!;
// Built-in collections (config/collections.json) read their snapshot from /data/<slug>/. Any other slug is a community
// (submitted / launchpad) collection: same page, same renderers, but its record, items, owners and listings come live from
// the Worker (src/dyncore.ts). Ranks and trait filters only appear when trait data exists, which community collections lack.
const BUILTIN = CFG.collections.find(c => c.slug === pathSlug);
const SHARKS = SHK.isSharks(pathSlug); // Sharks (LNFT) on Robinhood Chain: frontend-known, read straight from chain (src/sharks.ts)
const DYN = !BUILTIN;
let dynRec: any = null, dynSnap: import('./colcache').ColSnap | null = null, dynRange = { idStart: 1, idEnd: 0, supply: 0 };
if (DYN) {
  app.innerHTML = `${navHtml()}<section class="page"><div class="spin"></div> Loading…</section>`;
  const r: Awaited<ReturnType<typeof L.loadRecord>> = SHARKS ? { state: 'ok', rec: SHK.sharksRecord, cached: null } : await L.loadRecord(pathSlug);
  if (r.state !== 'ok') {
    app.innerHTML = `${navHtml()}<section class="page">${r.state === 'offline' ? soon('This collection page') : '<h2>Collection not found</h2><p><a href="/">Back to collections</a></p>'}</section>`;
    bindNav(); await new Promise<void>(() => {});
  } else {
    dynRec = r.rec; dynSnap = r.cached; dynRange = D.rangeOf(dynRec);
    if (SHARKS) { const ids = await SHK.sharksRange().then(r => r.ids).catch(() => [] as number[]); if (ids.length) dynRange = { idStart: 1, idEnd: Math.max(...ids), supply: ids.length }; }
    if (!dynRange.idEnd) dynRange = D.rangeOf(dynRec, await L.chainSupply(dynRec));
    installNftImgFallback();
  }
}
const COL = (BUILTIN || D.colFromRecord(dynRec, dynRange)) as (typeof CFG.collections)[number];
const DATA = `/data/${COL.slug}/`;
// Live listings start now, in parallel with the snapshot JSON, and do not wait for /health.
const listingsLiveP: Promise<[Response | null, Response | null]> = API && !SHARKS
  ? Promise.all([
      fetch(`${API}/os/${COL.slug}/listings`).catch(() => null),
      fetch(`${API}/native/${COL.slug}/listings`).catch(() => null),
    ])
  : Promise.resolve([null, null]);
// Owner-editable overrides (logo, banner, description, links) served by the Worker when online.
let ovr: any = DYN ? dynRec : {}; let editable = false; let founder = false;
let rsCfg: (RsConfig & { vaults?: Record<string, string>; supply?: number }) | null = null;
let rsOpen = false; // 💰 claim panel is hidden until the user taps the 💰 chip
let descOpen = false; // collection description 'Read more' stays open across re-renders
let vview: VaultView | null = null; // on-chain RevShareVault claim card (only when the founder set vaults up)
document.title = `${COL.name} · MultiSea`;
const $ = (s: string, r: ParentNode = document) => r.querySelector(s) as HTMLElement;
const esc = (s: any) => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));
const PERPS_ON = COL.slug === 'multi-islands'; // Perps tab: Island's page only
const LOCK_SVG = '<svg class="lk" viewBox="0 0 16 16" width="11" height="11" aria-hidden="true"><path fill="currentColor" d="M8 1a3.5 3.5 0 0 0-3.5 3.5V6H4a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1V7a1 1 0 0 0-1-1h-.5V4.5A3.5 3.5 0 0 0 8 1Zm-2 3.5a2 2 0 1 1 4 0V6H6V4.5Z"/></svg>';
const short = (a?: string) => (a ? a.slice(0, 6) + '…' + a.slice(-4) : '-');
const logo = (k: string, cls = 'cl') => `<img class="${cls}" src="/logos/${k}.svg" alt="${esc(chains[k]?.name)}" title="${esc(chains[k]?.name)}">`;
const fmt = (n: number | null | undefined, d = 4) => (n == null || isNaN(n) ? '-' : n >= 1000 ? n.toLocaleString(undefined, { maximumFractionDigits: 0 }) : (+n.toFixed(d)).toString());
const gw = (COL.ipfsGateways as string[]);
const img = (p: string) => `<img loading="lazy" decoding="async" src="${gw[0]}${p}" data-p="${p}" data-g="0" onerror="window.__imgFallback(this)">`;
// Local WebP thumbnails served by the site (scripts/thumbs.mjs). Falls back to IPFS if a thumb is missing.
const BASE = import.meta.env.BASE_URL;
const thumbUrl = (id: number, tier: 's' | 'm' = 's') => (DYN ? imageSrc(itemIdx.get(id)?.image, API) : `${BASE}img/${COL.slug}/${tier}/${id}.webp`);
const thumb = (it: Item, eager = false, size = 384) => DYN ? dynImg(it, eager, size) : `<img src="${thumbUrl(it.id)}" width="${size}" height="${size}" alt="${esc(nftTitle(it.name, it.id))}" decoding="async" ${eager ? 'loading="eager" fetchpriority="high"' : 'loading="lazy"'} data-p="${it.image}" data-g="-1" onerror="window.__imgFallback(this)">`;
(window as any).__imgFallback = (el: HTMLImageElement) => { const g = +el.dataset.g! + 1; if (g === 0 && el.dataset.hi) { el.removeAttribute('data-hi'); } if (g < gw.length) { el.dataset.g = String(g); el.src = gw[g] + el.dataset.p; } else el.classList.add('broken'); };
const ago = (ts: number | null) => { if (!ts) return '-'; const s = Date.now() / 1000 - ts; return s < 3600 ? `${Math.max(1, Math.floor(s / 60))}m ago` : s < 86400 ? `${Math.floor(s / 3600)}h ago` : `${Math.floor(s / 86400)}d ago`; };
const osUrl = (chain: string, id: number) => { const dep = COL.deployments.find(d => d.chain === chain); const s = osLinkSlug(chain); return dep && s ? `https://opensea.io/item/${s}/${dep.address.toLowerCase()}/${id}` : null; };

async function j<T>(f: string, d: T): Promise<T> { try { const r = await fetch(DATA + f); return r.ok ? await r.json() : d; } catch { return d; } }
// First paint loads only compact data; activity is fetched when its tab is opened.
type ItemsMin = { types: string[]; vals: string[][]; namePrefix: string | null; imgBase: string | null; i: any[][] };
const decodeItems = (m: ItemsMin | null): Item[] => !m ? [] : m.i.map(r => ({ id: r[0], rank: r[1], score: r[2], color: '#' + r[3],
  attrs: (r[4] as number[]).map((v, k) => (v < 0 ? null : [m.types[k], m.vals[k][v]])).filter(Boolean) as [string, string][],
  name: m.namePrefix != null ? m.namePrefix + r[0] : r[5], image: m.imgBase != null ? m.imgBase + r[0] : r[m.namePrefix != null ? 5 : 6] }));
const decodeOwners = (m: any): Record<string, Loc> => { const o: Record<string, Loc> = {}; if (!m) return o;
  for (const [id, a] of Object.entries(m.d as Record<string, number[]>)) { o[id] = { chain: m.chains[a[0]], owner: m.addrs[a[1]] }; for (let k = 2; k < a.length; k += 2) (o[id].also ??= []).push({ chain: m.chains[a[k]], owner: m.addrs[a[k + 1]] }); }
  return o; };
const dynInit: [any, ItemsMin | null, any, any, Listing[]] = [D.emptySummary(), null, { traits: {} }, null, []];
const [summary, itemsMin, traits, ownersMin, listings] = DYN ? dynInit : await Promise.all([
  j<any>('summary.json', null), j<ItemsMin | null>('items.min.json', null), j<any>('traits.json', { traits: {} }),
  j<any>('owners.min.json', null), j<Listing[]>('listings.json', []),
]);
const items = itemsMin ? decodeItems(itemsMin) : DYN ? [] as Item[] : await j<Item[]>('items.json', []);
const owners = ownersMin ? decodeOwners(ownersMin) : DYN ? {} as Record<string, Loc> : await j<Record<string, Loc>>('owners.json', {});
// The snapshot above is from build time; overlay live ownerOf reads so bridged / transferred items show on their current chain.
let ownersLiveAt: number | null = null;
// Multi-wallet profiles: wallet -> profile wallet for linked holders; merged into one Holders row / one Owner.
let holderMap: Record<string, string> = {}, holderCut = 0;
async function loadHolderMap() {
  const locs = Object.values(owners); const addrs = [...new Set(locs.flatMap(l => [l, ...(l.also || [])]).map(x => x.owner).filter(a => /^0x[0-9a-fA-F]{40}$/.test(a) || /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(a)))];
  if (!addrs.length) return;
  const m = await resolveProfiles(addrs); holderMap = m; const cut = Object.keys(m).length ? mergedAway(locs, m) : 0;
  if (cut !== holderCut || Object.keys(m).length) { holderCut = cut; render(); }
}
async function loadLiveOwners() {
  try {
    const tl = performance.now(); const r = await (await import('./liveowners')).liveOwners(COL as any, owners); perf.liveOwnersMs = performance.now() - tl; perf.liveOwnersSinceLoadMs = performance.now() - t0;
    if (r) {
      for (const k of Object.keys(owners)) if (+k >= 0) delete owners[k]; Object.assign(owners, r.owners); ownersLiveAt = r.at; applySolana(); dynSync();
      if (summary) {
        const uniq = new Set(Object.values(owners).flatMap(l => [l, ...(l.also || [])]).map(l => l.owner.toLowerCase()));
        if (uniq.size) summary.owners = uniq.size;
        summary.perChain ??= {};
        for (const c of deployedChains) {
          if (c === 'bitcoin' || r.failed.includes(c) || !r.stats[c]) continue;
          const st = r.stats[c]; const p = summary.perChain[c] ??= { ok: true, error: null, volume: {}, sales: 0 };
          p.ok = true; p.minted = st.held; p.inEscrow = st.inEscrow; p.live = st.live; p.holders = st.holders;
        }
      }
      loadHolderMap(); render(); // an open item modal is rebuilt so owner, chain and the buy/list button follow the live data
      const mr = document.querySelector<HTMLElement>('.modal [data-mrow]'); if (mr) { const id = +mr.dataset.mrow!; mr.closest('.modal')!.remove(); modal(id); }
    }
  } catch {}
  document.documentElement.dataset.ownersLive = ownersLiveAt ? '1' : '0';
}
// ---- Community collections (DYN): items come live from the Worker's OpenSea proxy, a page at a time, plus every listed or held id. ----
const itemIdx = new Map<number, Item>(); // id -> item; the grid, search and the item card all read `items`
let dynPrefix = ''; // "Ohmie" from "Ohmie #226", to name items the proxy has not returned yet
const dynDep = (chain?: string) => COL.deployments.find(d => d.chain === chain) || COL.deployments[0];
const dynName = (id: number) => (dynPrefix ? `${dynPrefix} #${id}` : `#${id}`);
function dynAdd(n: any): Item | null {
  const id = Number(n?.id); if (!Number.isInteger(id)) return null;
  const cur = itemIdx.get(id) as any;
  if (!dynPrefix && typeof n.name === 'string') { const p = n.name.replace(/\s*#?\s*\d+\s*$/, '').trim(); if (p && p !== n.name.trim()) dynPrefix = p; }
  if (cur) {
    if (n.image && (cur.ph || !cur.image)) { cur.image = n.image; cur.ph = false; if (n.name) cur.name = n.name; }
    if (n.imageAlt && !cur.imageAlt) cur.imageAlt = n.imageAlt;
    return cur;
  }
  const chain = n.chain || owners[id]?.chain || COL.deployments[0].chain;
  const real = !!n.image;
  const it: any = { id, name: n.name || dynName(id), image: n.image || (SHARKS ? '' : API ? `${API}/img/nft/${chain}/${dynDep(chain).address}/${id}` : ''), attrs: [], score: 0, rank: 0, color: '#1a1a1a', chain, imageAlt: n.imageAlt, ph: !real };
  itemIdx.set(id, it); items.push(it); return it;
}
const itemById = (id: number): Item | undefined => items.find(i => i.id === id) || (DYN && id >= 0 ? dynAdd({ id }) || undefined : undefined);
function dynImg(it: Item, eager = false, size = 384) {
  const x = it as any; const s = imageSrc(x.image, API); if (!s) return '';
  const altSrc = x.imageAlt && x.imageAlt !== x.image ? (imageSrc(x.imageAlt, API) || x.imageAlt) : '';
  const dep = x.chain ? COL.deployments.find(d => d.chain === x.chain) : null;
  const resolve = dep && API && !SHARKS ? `${API}/img/nft/${x.chain}/${dep.address}/${it.id}` : '';
  return `<img src="${esc(s)}" width="${size}" height="${size}" alt="" ${eager ? 'loading="eager" fetchpriority="high"' : 'loading="lazy"'} data-img="${esc(x.image || '')}" data-img-api="${esc(API)}"${altSrc ? ` data-img-alt="${esc(altSrc)}"` : ''}${resolve ? ` data-img-resolve="${esc(resolve)}"` : ''} onerror="window.__nftImgFb&&window.__nftImgFb(this)">`;
}
// Listed ids and ids the connected wallet holds always have an item, even before the proxy's pages reach them.
function dynSync() {
  if (!DYN) return;
  listMap.forEach((l: any, id) => { dynAdd({ id, name: l.name, image: l.image, imageAlt: l.imageAlt, chain: l.chain }); });
  const me = wallet.address?.toLowerCase();
  if (me) for (const [k, loc] of Object.entries(owners)) { const id = +k; if (!itemIdx.has(id) && (loc.owner.toLowerCase() === me || loc.also?.some(a => a.owner.toLowerCase() === me))) dynAdd({ id, chain: loc.chain }); }
  // Chains OpenSea doesn't index, plus BNB as a fallback if OpenSea's BNB listing is empty: the items proxy returns nothing there, so add every id the live ownerOf snapshot
  // shows on such a chain (Claymons #5051 on BNB was missing from the BNB chain filter).
  if (ownersLiveAt) for (const [k, loc] of Object.entries(owners)) {
    const id = +k; if (id < 0 || itemIdx.has(id)) continue;
    const l = [loc, ...(loc.also || [])].find(x => chains[x.chain] && ((chains[x.chain] as any).openseaSlug === null || x.chain === 'bnb') && x.chain !== 'bitcoin');
    if (l) dynAdd({ id, chain: l.chain });
  }
}
const dynNext = new Map<string, string | null>(); // chain -> next cursor; absent = first page not fetched, null = no more
const dynBusy = new Set<string>();
const dynChains = () => (st.chains.size ? [...st.chains].filter(c => COL.deployments.some(d => d.chain === c)) : [COL.deployments[0].chain]);
const dynHasMore = () => DYN && st.status === 'all' && !st.q && dynChains().some(c => dynNext.get(c) !== null);
async function dynPage(c: string): Promise<boolean> {
  if (dynBusy.has(c) || dynNext.get(c) === null) return false; dynBusy.add(c);
  try {
    if (SHARKS) { // on-chain tokenURI per shark (SVG + traits), no OpenSea
      dynNext.set(c, null);
      await SHK.sharksLoadAll(mm => { const it = dynAdd({ id: mm.id, name: mm.name, image: mm.image, chain: SHK.SHARKS_CHAIN }) as any; if (it) { it.attrs = mm.attrs; it.name = mm.name; } if (!sharksMetas.some(x => x.id === mm.id)) sharksMetas.push(mm); sharksTraits(); render(); });
      render(); return true;
    }
    const nx = dynNext.get(c); const r = await fetch(`${API}/os/${COL.slug}/items?chain=${c}${nx ? '&next=' + encodeURIComponent(nx) : ''}`);
    if (!r.ok) return false;
    const j = await r.json(); for (const n of j.nfts || []) dynAdd({ ...n, chain: n.chain || c });
    dynNext.set(c, j.next || null); render(); dynPersist(); return true;
  } catch { return false; } finally { dynBusy.delete(c); }
}
// Fetch pages until the grid has a screenful for the current chain / filters.
async function dynFill() {
  if (!DYN || st.status !== 'all' || st.q) return;
  for (let g = 0; g < 4; g++) {
    if (filtered().length >= st.limit) return;
    const c = dynChains().find(x => dynNext.get(x) !== null && !dynBusy.has(x)); if (!c) return;
    if (!(await dynPage(c))) return;
  }
}
const sharksMetas: SHK.SharkMeta[] = [];
function sharksTraits() { if (!SHARKS) return; (traits as any).traits = SHK.sharksTraitIndex(sharksMetas).traits; }
function dynPersist() { if (DYN) putColCache(COL.slug, { at: Date.now(), collection: { ...ovr, supply: COL.supply, idStart: (COL as any).idStart, idEnd: (COL as any).idEnd }, stats: dynStats, items: items.slice(0, 200) as any[], chain: '', next: null }).catch(() => {}); }
let dynStats: Record<string, any> = {};
function dynApplyStats(st2: Record<string, any>) {
  dynStats = st2; const owned = D.applyStats(summary, st2);
  if (!ownersLiveAt && owned) summary.owners = owned;
}
// Community pages load items a page at a time, so with no filter the item count is the supply (or the chain's live count).
const dynTotal = (traitFilter: boolean): string | null => {
  if (!DYN || st.status !== 'all' || st.q || traitFilter) return null;
  if (!st.chains.size) return COL.supply ? COL.supply.toLocaleString() : null;
  return ownersLiveAt ? Object.values(owners).filter(l => onChain(l, st.chains)).length.toLocaleString() : null;
};
const dynCanBridge = () => D.canBridgeRec(dynRec);
let dynBridgeOff = false;
let dynNative: { chains?: Record<string, unknown> } | null = null;
// Search by id for a token the proxy has not returned yet.
function dynFindId() { if (!DYN || !/^\d+$/.test(st.q)) return; const id = +st.q; if (id >= ((COL as any).idStart ?? 1) && id <= (COL as any).idEnd && !itemIdx.has(id)) dynAdd({ id }); }
async function dynBoot() {
  if (dynSnap?.items) for (const n of dynSnap.items) dynAdd(n);
  if (dynSnap?.stats) dynApplyStats(dynSnap.stats);
  dynFill();
  if (!SHARKS) fetch(`${API}/os/${COL.slug}/stats`).then(r => r.ok ? r.json() : null).then(j => { if (j?.stats) { dynApplyStats(j.stats); render(); dynPersist(); } }).catch(() => {});
  if (!SHARKS) fetch(`${API}/native/config/${COL.slug}`).then(r => r.ok ? r.json() : null).then(j => { if (j) { dynNative = j; render(); } }).catch(() => {});
  bridgeOffFor(COL.slug).then(o => { if (o) { dynBridgeOff = true; if (st.tab === 'bridge') st.tab = 'items'; render(); } });
}
let activity: Row[] = []; let activityLoaded = false; let activityState: 'loading' | 'ok' | 'error' = 'loading';
// 404 swap pools of this collection ("<chain>:<vault/escrow>"). Activity rows into / out of them are labelled 404 Sell / 404 Buy.
let swapPools = new Set<string>();
function addSwapPools(refs: { chain: string; address: string }[]) { for (const k of swapPoolSet(refs)) swapPools.add(k); activity = markSwaps(activity, swapPools); }
let activityMore = false; // browser fallback or LayerZero legs still running after the first paint
// Activity: live on-chain events only (mint, sent, sale, bridged) on every chain the collection is on. The API returns
// precomputed transfers with sale prices (GET /activity/<slug>, KV + SWR; includes Robinhood via Blockscout on the Worker).
// Rows from that snapshot are painted immediately. Any chain listed in `browser` or `failed` (Worker couldn't read it)
// is still scanned here from the chain RPC as a fallback, and unpaired bridges are filled in from /activity/lz; both
// merge into the list in the background. src/activitycore.ts turns the raw transfers into rows. Robinhood log cursors
// (`ms-act:rl:…` in localStorage) mean a repeat visit only scans new blocks if the Worker still left it to the browser.
const actKv: Kv = {
  async get(k) { try { return JSON.parse(localStorage.getItem('ms-act:' + k) || 'null') ?? undefined; } catch { return undefined; } },
  async put(k, v) { try { localStorage.setItem('ms-act:' + k, JSON.stringify(v)); } catch {} },
};
function paintActivity(state: 'loading' | 'ok' | 'error') {
  activityState = state;
  document.documentElement.dataset.activity = activityState;
  document.documentElement.dataset.activityMore = activityMore ? '1' : '0';
  perf.newestTs = Math.max(0, ...activity.map(a => +a.ts || 0));
  if (st.tab === 'activity') render();
}
async function loadActivity() {
  if (activityLoaded) return; activityLoaded = true; const t = performance.now();
  const esc = escrowSet(COL); const R = makeRpc(CFG.chains as any); let raw: Raw[] = []; let todo: string[];
  try {
    if (SHARKS) throw new Error('on-chain activity'); // Sharks (LNFT) is not in the Worker: read Transfer logs from Robinhood Chain below
    const r = await fetch(`${API}/activity/${COL.slug}`, { signal: AbortSignal.timeout(30_000) }); if (!r.ok) throw new Error('HTTP ' + r.status);
    const v = await r.json(); raw = v.raw || []; todo = [...(v.browser || []), ...(v.failed || [])];
  } catch (e: any) { console.warn('[activity api]', e?.message); todo = COL.deployments.map(d => d.chain); }
  if (raw.length) {
    activity = markSwaps(assemble(raw, esc), swapPools);
    activityMore = !!(todo.length);
    paintActivity('ok');
  }
  let ok = 0;
  if (todo.length) {
    activityMore = true; if (st.tab === 'activity' && activity.length) paintActivity(activityState);
    await Promise.all(COL.deployments.filter(d => todo.includes(d.chain)).map(async d => {
      try {
        const rows = insightOn(d.chain)
          ? (await collectionTransfers(d.chain, d.address, 200)).map(x => ({ chain: x.chain, contract: d.address.toLowerCase(), id: x.id, from: x.from.toLowerCase(), to: x.to.toLowerCase(), tx: x.tx.toLowerCase(), log: 0, block: x.block, ts: x.ts }))
          : await rpcTransfers(R, actKv, d.chain, d.address);
        await annotateSales(R, actKv, CFG.chains as any, d.chain, rows, esc).catch(() => {});
        raw.push(...rows); ok++;
        activity = markSwaps(assemble(raw, esc), swapPools);
        if (st.tab === 'activity') paintActivity('ok');
      } catch (e: any) { console.warn('[activity]', d.chain, e?.message); }
    }));
  }
  // Locks/releases with no transfer on another EVM chain (Solana legs, or a leg outside the window): ask LayerZero Scan.
  const un = unpairedBridges(activity);
  if (un.length) {
    activityMore = true; if (st.tab === 'activity') paintActivity(activity.length || ok ? 'ok' : activityState);
    try {
      const legs: Record<string, Leg> = {}; const need: string[] = [];
      for (const k of un) { const c = await actKv.get('lz1:' + k.split(':')[1]); if (c) legs[k.split(':')[1]] = c; else need.push(k); }
      for (let i = 0; i < need.length; i += 40) {
        const r = await fetch(`${API}/activity/lz?txs=${need.slice(i, i + 40).join(',')}`, { signal: AbortSignal.timeout(30_000) }); if (!r.ok) break;
        const j = await r.json(); for (const [tx, l] of Object.entries(j.legs || {}) as [string, Leg][]) { legs[tx] = l; if (l?.peerTx && (l.peer !== 'solana' || l.ts)) await actKv.put('lz1:' + tx, l); }
      }
      activity = markSwaps(applyLegs(activity, legs), swapPools);
    } catch (e: any) { console.warn('[activity lz]', e?.message); }
  }
  activityMore = false;
  perf.activityMs = performance.now() - t;
  paintActivity(activity.length || ok ? 'ok' : 'error');
}
let primVol: Record<string, number> | null = null; // launchpad drops: primary mint volume read from chain
let offerData: OffersPayload = { offers: [], contracts: {}, best: {} };
let offerRates: UsdRates | null = null;
const listMap = new Map<number, Listing>();
const fillMap = (ls: Listing[]) => { listMap.clear(); ls.forEach(l => { const c = listMap.get(l.id); if (!c || (l.priceEth ?? Infinity) < (c.priceEth ?? Infinity)) listMap.set(l.id, l); }); };
let listsReady = false;
function syncListedHeader() {
  if (!summary) return;
  let f: Listing | null = null;
  listMap.forEach(l => { if (l.priceEth != null && (!f || l.priceEth < f.priceEth!)) f = l; });
  summary.floor = f; summary.listedCount = listMap.size;
}
const pricePending = () => listsReady ? '<span class="mut">Not listed</span>' : '<span class="mut">…</span>';
// Live listings from the Worker (OpenSea + MultiSea, 60s fresh / 60s SWR). Empty snapshot is not shown as "Not listed".
let listingsReq: Promise<[Response | null, Response | null]> | null = listingsLiveP;
let listingsInflight: Promise<void> | null = null;
async function loadLiveListings() {
  if (listingsInflight) return listingsInflight;
  listingsInflight = (async () => {
    try {
      if (!rates) rates = await usdRates().catch(() => rates);
      const reqs = listingsReq || Promise.all([fetch(`${API}/os/${COL.slug}/listings`).catch(() => null), fetch(`${API}/native/${COL.slug}/listings`).catch(() => null)]);
      listingsReq = null;
      const [osr, nr] = await reqs;
      const os: Listing[] = osr?.ok ? (await osr.json()).listings || [] : []; const nat: Listing[] = nr?.ok ? (await nr.json()).listings || [] : [];
      // Live APE/BNB/ETH USD first; snapshot listing ratios only for unknown currencies.
      const rate: Record<string, number> = {};
      if (rates?.ETH) for (const [c, v] of Object.entries(rates)) if (typeof v === 'number' && v > 0 && c !== 'ETH' && c !== 'SOL') rate[c] = v / rates.ETH;
      listings.forEach(l => { if (l.priceEth && l.price && rate[l.currency] == null) rate[l.currency] = l.priceEth / l.price; });
      const eth = (l: Listing) => ({ ...l, priceEth: priceInEth(l.price, l.currency, rates) ?? (rate[l.currency] ? l.price * rate[l.currency] : /^W?ETH$/.test(l.currency) ? l.price : null) });
      // OpenSea (live, else static snapshot) + MultiSea native listings; cheapest per item wins.
      fillMap([...(os.length ? os : listings).map(l => eth({ ...l, source: 'opensea' as const })), ...nat.map(l => eth({ ...l, source: 'multisea' as const }))]);
      ordById.forEach((o, id) => { if (o.priceSats != null) addOrdListing(id, o); });
    } catch { fillMap(listings); ordById.forEach((o, id) => { if (o.priceSats != null) addOrdListing(id, o); }); }
    listsReady = true; syncListedHeader(); dynSync();
  })();
  try { await listingsInflight; } finally { listingsInflight = null; }
}
const deployedChains = COL.deployments.map(d => d.chain);
// ---- Bitcoin Ordinals as one more chain (only for collections whose config/override marks `ordinals`; see src/ordlayer.ts) ----
// Ordinals items get negative synthetic ids so the existing grid/filters/sort treat them like any other chain's items.
type OL = import('./ordlayer').OrdLayer; let ORD: OL | null = null; const ordById = new Map<number, import('./ordlayer').OrdItem>();
let ordKit: typeof import('./ordlayer') | null = null; let btcUsdR: number | null = null;
const isOrd = (id: number) => id < 0;
const ordCfg = () => (ovr.ordinals ?? (COL as any).ordinals) || null;
// `ordinals.comingSoon` (and not enabled): a Bitcoin chip labelled Coming soon + an empty state; nothing is fetched or mocked.
// A `bridge` source turns the chip on by itself once the delivery Worker lists >= 1 delivered inscription.
let bridgedN = 0; const onBtc = new Map<number, import('./ordlayer').OrdItem>(); // EVM token id -> its Ordinal
const ordSoon = () => { const c = ordCfg(); return !!(c?.comingSoon && !c.enabled && !bridgedN && !btcGw); };
// Bitcoin (Ordinals) bridge gateway (config/btcbridge.json + src/btcbridgeui.ts). Live = Bridge tab shows a Bitcoin option and
// the "Coming soon" chip goes away. Nothing is imported or fetched unless a factory is configured for one of this collection's chains.
let btcGw: { chain: string; nft: string; gw: `0x${string}` } | null = null;
if (btcAny(COL.deployments)) import('./btcbridgeui').then(u => u.liveGateway(COL.deployments)).then(g => { if (g) { btcGw = g; if (st.tab !== 'bridge') render(); } }).catch(() => {});
// NFT <-> token swap escrow (config/swapescrow.json + src/swapescrow.ts). The Token tab appears only when a factory is configured for
// one of this collection's chains AND factory.escrowOf(collection) is set there. Nothing is imported or fetched otherwise.
let swapRefs: import('./swapescrow').EscrowRef[] = []; let tokenEl: HTMLElement | null = null;
if (swapAny(COL.deployments)) import('./swapescrow').then(s => s.findEscrows(COL.deployments)).then(r => { if (r?.length) { swapRefs = r; addSwapPools(r.map(x => ({ chain: x.chain, address: x.escrow }))); render(); } }).catch(() => {});
let xRefs: import('./xswap').XRef[] = [];
if (xAny(COL.deployments)) import('./xswap').then(s => s.findXRefs(COL.deployments)).then(r => { if (r?.length) { xRefs = r; tokenEl = null; addSwapPools(r.map(x => ({ chain: x.chain, address: x.vault }))); render(); } }).catch(() => {});
const swapOwnedHint = (chain: string, owner: string): number[] => { const o = owner.toLowerCase();
  return Object.entries(owners).filter(([id, l]) => +id >= 0 && l && [l, ...(l.also || [])].some(x => x?.chain === chain && String(x.owner || '').toLowerCase() === o)).map(([id]) => +id); };
let soonOn = false;
const btcSoonChip = () => ordSoon() ? `<button class="chip soonchip ${soonOn ? 'on' : ''}" data-btcsoon>${logo('bitcoin')}Bitcoin <i class="soon">Coming soon</i></button>` : '';
const btcSoonView = () => `<div class="btcsoon"><img src="/logos/bitcoin.svg" alt="" width="56" height="56"><h3>Bitcoin Ordinals coming soon</h3><p>${esc(COL.name)} on Bitcoin is on the way. When inscriptions go live you'll browse, buy and list them right here, next to every other chain.</p><button class="obtn sm" data-btcsoon>Back to all chains</button></div>`;
// ---- Solana for existing multichain collections (e.g. Island's): once Solana is switched on and the collection's Solana side
// exists, every id has a Core copy on Solana, locked in the Store (escrow) until someone bridges it there. Active copies
// (owner != Store) show as items on Solana, like any other chain; the Chains tab shows the copies and the escrow count.
let solState: { cid: string; collection: string; created: number; locked: number; active: Map<number, string> } | null = null;
async function loadSolana() {
  if (COL.deployments.length < 2 || !(COL as any).escrow?.length) return;
  const F = await import('./solflag'); await F.solanaReady; if (!F.SOLANA_ON) return;
  try {
    const orig = COL.deployments.find(d => (d as any).original) || COL.deployments[0];
    const SX = await import('./solexist');
    const cid = await (readClient(orig.chain) as any).readContract({ address: orig.address, abi: SX.DROP_CID, functionName: 'collectionId' }) as string;
    if (!(await SX.hasSolanaSide(cid))) return;
    const m = await SX.solCopies(cid, DYN ? Array.from({ length: (COL as any).idEnd - ((COL as any).idStart ?? 1) + 1 }, (_, i) => ((COL as any).idStart ?? 1) + i) : items.filter(it => it.id >= 0).map(it => it.id));
    const vals = [...m.values()];
    solState = { cid, collection: SX.collectionOf(cid), created: vals.filter(v => v).length, locked: vals.filter(v => v === 'locked').length, active: new Map([...m].filter(([, o]) => o && o !== 'locked') as [number, string][]) };
    (chains as any).solana = { name: 'Solana', chainId: 0, native: 'SOL', openseaSlug: null, explorer: 'https://solscan.io' };
    if (!deployedChains.includes('solana')) deployedChains.push('solana');
    applySolana(); if (st.tab !== 'bridge') render(); // the Bridge tab detects Solana itself; a re-render would reset its picks
  } catch { /* Solana RPC unavailable: the EVM chains render as before */ }
}
function applySolana() {
  if (!solState) return;
  for (const [id, o] of solState.active) { const cur = owners[id]; const loc = { chain: 'solana', owner: o };
    if (!cur) owners[id] = loc; else if (cur.chain !== 'solana' && !cur.also?.some(a => a.chain === 'solana')) cur.also = [...(cur.also || []), loc]; }
  if (summary) (summary.perChain ??= {}).solana = { ok: true, error: null, minted: solState.created, inEscrow: solState.locked, live: solState.active.size, holders: new Set(solState.active.values()).size, volume: {}, sales: 0, historyComplete: false };
}
async function loadOrdinals() {
  const c = ordCfg(); if (!c || (ordSoon() && !c.bridge)) return; ordKit ??= await import('./ordlayer');
  const br = c.bridge && !c.enabled ? await ordKit.loadBridged(c.bridge) : [];
  if (!br.length && ordSoon()) return; bridgedN = br.length;
  const L = await ordKit.loadOrdLayer(c, br).catch(() => null); if (!L || ORD) return; ORD = L; btcUsdR = L.btcUsd;
  chains.bitcoin = { name: 'Bitcoin', chainId: 0, native: 'BTC', openseaSlug: null, explorer: ordKit.D.explorer(L.net), note: L.demo ? 'DEMO' : undefined };
  if (!deployedChains.includes('bitcoin')) deployedChains.push('bitcoin');
  const tr = traits.traits as Record<string, { value: string; count: number; pct: number }[]>;
  L.items.forEach((o, k) => { const id = -(k + 1); ordById.set(id, o);
    if (o.tokenId) { const t = +o.tokenId; onBtc.set(t, o); const evm = items.find(x => x.id === t); if (evm) { o.name = evm.name; if (!o.attrs.length) o.attrs = evm.attrs; (o as any).rank = evm.rank; } }
    items.push({ id, name: o.name, image: '', attrs: o.attrs, score: 0, rank: (o as any).rank ?? o.num ?? 0, color: '#111' });
    owners[id] = { chain: 'bitcoin', owner: o.owner };
    for (const [t, v] of o.attrs) { const a = (tr[t] ??= []); const e = a.find(x => x.value === v); e ? e.count++ : a.push({ value: v, count: 1, pct: 0 }); }
    if (o.priceSats != null) addOrdListing(id, o); });
  const listed = L.items.filter(o => o.priceSats != null).map(o => o.priceSats!);
  if (summary) { (summary.perChain ??= {}).bitcoin = { ok: true, live: L.items.length, holders: new Set(L.items.map(o => o.owner)).size, minted: L.items.length, inEscrow: 0, sales: 0, volume: {}, historyComplete: false, floorSats: listed.length ? Math.min(...listed) : null };
    syncListedHeader(); }
  render();
}
// BTC listings carry priceEth (via USD) so the mixed-chain price sort works like APE/BNB do.
function addOrdListing(id: number, o: import('./ordlayer').OrdItem) {
  const btc = o.priceSats! / 1e8; const pe = btcUsdR && rates?.ETH ? (btc * btcUsdR) / rates.ETH : null;
  listMap.set(id, { chain: 'bitcoin', id, price: btc, currency: 'BTC', priceEth: pe, orderHash: o.iid, protocolAddress: '', seller: o.owner, source: 'multisea' });
}
const ordHref = (id: number) => `/btc/i/${encodeURIComponent(ordById.get(id)!.iid)}`;

// Always open on 'Price: low to high': never restore a sort from URL or storage; clear any old saved values.
try { Object.keys(localStorage).filter(k => /sort/i.test(k)).forEach(k => localStorage.removeItem(k)); } catch {}
if (params.has('sort')) { params.delete('sort'); history.replaceState(null, '', location.pathname + (params.toString() ? '?' + params : '') + location.hash); }
const st = { tab: 'items', chains: new Set<string>(), traits: new Map<string, Set<string>>(), sort: 'price-asc', q: '', status: 'all', limit: 60, sidebar: window.innerWidth > 900 };

let rates: UsdRates | null = null; usdRates().then(r => { if (r.ETH || r.APE) { rates = r; refreshListingEth(); ordById.forEach((o, id) => { if (o.priceSats != null) addOrdListing(id, o); }); render(); } });
// "≈ $9.32" from the listing's own currency (APE converts from APE); falls back to the ETH equivalent.
const usdOf = (l: Listing) => { if (l.currency === 'BTC') return btcUsdR ? l.price * btcUsdR : null; if (!rates) return null; const c = l.currency.replace(/^W/, ''); const r = (rates as any)[c]; const v = r ? l.price * r : l.priceEth != null && rates.ETH ? l.priceEth * rates.ETH : null; return v == null ? null : v; };
const usdTxt = (v: number) => '$' + v.toLocaleString(undefined, { minimumFractionDigits: v < 1000 ? 2 : 0, maximumFractionDigits: v < 1000 ? 2 : 0 });
// "Cancel all my listings" (per chain) in My items, for chains where I have MultiSea listings.
function myNative() { const me = wallet.address?.toLowerCase(); const by: Record<string, number> = {}; if (!me) return by; listMap.forEach(l => { if (l.source === 'multisea' && l.seller?.toLowerCase() === me) by[l.chain] = (by[l.chain] || 0) + 1; }); return by; }
function cancelAllBar() {
  if (st.status !== 'mine') return ''; const by = myNative(); const ks = Object.keys(by); if (!ks.length) return '';
  return `<div class="cabar"><span>Your MultiSea listings: ${ks.map(k => `${logo(k)} ${by[k]}`).join(' · ')}</span>${ks.map(k => `<button class="obtn sm" data-cancelall="${k}">Cancel all on ${esc(chains[k]?.name)}</button>`).join('')}</div>`;
}
function myOffersBar() {
  const mine = myOpenOffers(offerData.offers, wallet.address);
  if (!mine.length) return '';
  const now = Math.floor(Date.now() / 1000);
  return `<div class="cabar"><span>Your collection offers: ${mine.map(o => `${logo(o.chain)} ${fmt(Number(o.pricePerItem) / 1e18)} ${esc(chains[o.chain]?.native || '')} × ${o.remaining}${Number(o.expiry) <= now ? ' (expired)' : ''}`).join(' · ')}</span>${mine.map(o => `<button class="obtn sm" data-canceloffer="${o.chain}:${o.id}">${Number(o.expiry) <= now ? 'Claim refund' : 'Cancel offer'}</button>`).join('')}</div>`;
}
const srcBadge = (l: Listing) => l.source === 'multisea' ? ' <span class="src ms" title="Listed on MultiSea">MultiSea</span>' : ' <span class="src os" title="Listed on OpenSea">OpenSea</span>';
const usd = (l: Listing) => { const v = usdOf(l); return v == null ? '' : ` <span class="usd"${usdTitle(rates) ? ` title="${usdTitle(rates)}"` : ''}>≈ ${usdTxt(v)}</span>`; };
function refreshListingEth() {
  if (!rates) return;
  listMap.forEach((l, id) => {
    const pe = priceInEth(l.price, l.currency, rates);
    if (pe != null) listMap.set(id, { ...l, priceEth: pe });
  });
}
function header() {
  const pc = summary?.perChain || {};
  const vol: Record<string, number> = { ...(summary?.volume || {}) }; if (primVol) for (const [c, v] of Object.entries(primVol)) if (v > 0) vol[c] = (vol[c] || 0) + v;
  const volMain = Object.keys(vol).length ? Object.entries(vol).map(([c, v]) => `${fmt(v as number)} ${c}`).join(' + ') : '-';
  const volTip = deployedChains.map(c => `<div class="tipr">${logo(c)}<span>${chains[c].name}</span><b>${pc[c] && Object.keys(pc[c].volume).length ? Object.entries(pc[c].volume).map(([k, v]) => fmt(v as number) + ' ' + k).join(' + ') : pc[c]?.historyComplete ? '0' : '-'}</b></div>`).join('');
  const fl = listsReady ? summary?.floor : undefined;
  const listedPct = !listsReady ? '…' : summary?.listedCount != null && COL.supply ? ((100 * summary.listedCount) / COL.supply).toFixed(1) + '%' : '-';
  const flTip = listsReady && fl && !/^W?ETH$/.test(fl.currency) ? ` title="${esc(`${fmt(fl.price)} ${fl.currency} ≈ ${fmt(fl.priceEth)} ETH`)}"` : '';
  const flVal = !listsReady ? '…' : fl ? `${logo(fl.chain)}<div class="flpx">${fmt(fl.price)} ${esc(fl.currency)}${/^W?ETH$/.test(fl.currency) ? '' : ` ≈ ${fmt(fl.priceEth)} ETH`}</div>` : '-';
  const avatarSrc = media(ovr.logo) || COL.logo || (items[0] ? thumbUrl(items[0].id) : '');
  return `
  <div class="banner ${ovr.banner || COL.banner ? 'has-img' : ''}" style="${ovr.banner || COL.banner ? `background-image:url(${media(ovr.banner) || COL.banner})` : ''}">
    ${ovr.banner || COL.banner ? '' : `<div class="banner-art">${items.slice(0, 12).map(i => `<span style="background:${i.color}">${thumb(i).replace('loading="lazy"', 'loading="lazy" fetchpriority="low"')}</span>`).join('')}</div>`}<div class="banner-fade"></div>
    <div class="hero">
      <img class="avatar" src="${avatarSrc}" alt="">
      <div class="hero-txt">
        <h1>${esc(COL.name)}${DYN ? '' : ' <span class="verified">✓</span>'}${revshareBadgeHtml(COL.slug, rsCfg)}${tbaOn(COL.slug, ovr) ? tbaTag() : ''}</h1>
        <div class="by">${deployedChains.map(c => logo(c)).join('')}<span>${ordSoon() ? `${deployedChains.length} chains · Bitcoin coming soon` : ORD?.demo ? `${deployedChains.length - 1} chains + Bitcoin (demo)` : `${deployedChains.length} chains`} · ${COL.standard}</span></div>
        ${shareBtns(COL.slug, COL.name)}
      </div>
    </div>
    <div class="stats">
      <div class="stat tip"><b>${volMain}</b><span>Total volume ⓘ</span><div class="tipbox">${volTip}${pc.bitcoin ? `<div class="tipr">${logo('bitcoin')}<span>Bitcoin floor</span><b>${pc.bitcoin.floorSats ? ordKit!.D.fmtBtc(pc.bitcoin.floorSats) : '-'}</b></div>` : ''}<div class="tipnote">${summary?.volumeSource === 'opensea' ? 'Source: OpenSea API' : 'On-chain Seaport 1.6 sales'}${primVol ? ' + primary mints' : ''}</div></div></div>
      <div class="stat floorstat"><b${flTip}>${flVal}</b><span>Floor price${summary?.listingsAvailable ? '' : ' <i class="need" title="' + esc(summary?.listingsReason) + '">needs OpenSea API key</i>'}</span></div>
      <div class="stat"><b>${COL.supply ? COL.supply.toLocaleString() : '-'}</b><span>Items</span></div>
      <div class="stat tip"><b>${summary ? Math.max(1, summary.owners - holderCut).toLocaleString() : '-'}</b><span>Owners ⓘ</span><div class="tipbox">${deployedChains.map(c => `<div class="tipr">${logo(c)}<span>${chains[c].name}</span><b>${pc[c]?.ok ? pc[c].holders : '-'}</b></div>`).join('')}<div class="tipnote">Unique across chains, vault/escrow excluded${holderCut ? ', wallets linked to one profile counted once' : ''}</div></div></div>
      <div class="stat"><b>${listedPct}</b><span>Listed</span></div>
      ${offerStatHtml(offerData.best, st.chains.size === 1 ? [...st.chains][0] : null, offerRates, COL.deployments)}
      ${mcapStatHtml(mcapFromFloor(fl?.price ?? null, fl?.currency ?? null, COL.supply, rates))}
    </div>
  </div>
  <div class="descrow"><div class="descmore${descOpen ? ' open' : ''}"><p class="desc">${esc(ovr.description || COL.description)}</p>${(ovr.description || COL.description) ? `<button type="button" class="desctog" data-act="descmore" hidden>${descOpen ? 'Read less' : 'Read more'}</button>` : ''}</div><div class="links">${linksHtml(ovr)}${(GATES as any).gates[COL.slug] || (DYN && dynCanBridge()) ? `<a class="obtn sm" href="/holders/${COL.slug}">💬 Holders chat</a>` : ''}${anyOffersLive(COL.deployments) ? '<button class="obtn sm" data-act="makeoffer">Make collection offer</button>' : ''}${rsCfg?.vaults && Object.keys(rsCfg.vaults).length ? `<button class="obtn sm rsvtoggle${rsOpen ? ' on' : ''}" data-act="rsvtoggle" title="Revenue share · claim" aria-label="Revenue share · claim" aria-expanded="${rsOpen}">💰</button>` : ''}${editable ? '<button class="editbtn" data-act="edit">✎ Edit collection</button>' : ''}${founderBtn(founder)}</div></div>
  ${rsOpen ? vaultCardHtml(vview, rsCfg, !!wallet.address) : ''}
  <div class="tabs"><button data-tab="items" class="${st.tab === 'items' ? 'on' : ''}">Items</button><button data-tab="activity" class="${st.tab === 'activity' ? 'on' : ''}">Activity</button><button data-tab="holders" class="${st.tab === 'holders' ? 'on' : ''}">Holders</button><button data-tab="chains" class="${st.tab === 'chains' ? 'on' : ''}">Chains</button>${DYN && (!dynCanBridge() || dynBridgeOff) ? '' : `<button data-tab="bridge" ${btcGw ? '' : 'data-bridge-flag hidden'} class="${st.tab === 'bridge' ? 'on' : ''}">Bridge</button>`}${(swapRefs.length || xRefs.length) ? `<button data-tab="token" class="${st.tab === 'token' ? 'on' : ''}">Token</button>` : ''}${PERPS_ON ? `<button data-tab="perps" class="${st.tab === 'perps' ? 'on' : ''}">Perps ${LOCK_SVG}</button>` : ''}</div>
  <div class="chips"${st.tab === 'perps' ? ' style="display:none"' : ''}><button class="chip allchip ${st.chains.size ? '' : 'on'}" data-chain="">All <em>${(DYN && COL.supply ? COL.supply : items.length).toLocaleString()}</em></button>${deployedChains.map(c => `<button class="chip ${st.chains.has(c) ? 'on' : ''}" data-chain="${c}">${logo(c)}${chains[c].name}${(DYN ? ownersLiveAt && pc[c] : pc[c]) || c === 'bitcoin' ? ` <em>${chipCount(c).toLocaleString()}</em>` : ''}${c === 'bitcoin' && pc[c]?.floorSats ? ` <span class="chfl">floor ${ordKit!.D.fmtBtc(pc[c].floorSats)} · ${ordKit!.D.fmtSats(pc[c].floorSats)}${btcUsdR ? ' · ' + ordKit!.D.fmtUsd(pc[c].floorSats, btcUsdR) : ''}</span>` : ''}${chains[c].note ? ' <i class="need">' + esc(chains[c].note) + '</i>' : ''}</button>`).join('')}${btcSoonChip()}</div>`;
}

const mobMq = matchMedia('(max-width:640px)'); const isMob = () => mobMq.matches;
mobMq.addEventListener('change', () => render());
// One predicate for both the chip counts and the grid: an item is on a chain if its primary or any `also` location is there.
const onChain = (loc: Loc | undefined, cs: Set<string>) => !!loc && (cs.has(loc.chain) || !!loc.also?.some(a => cs.has(a.chain)));
const chipCount = (c: string) => DYN ? Object.values(owners).filter(l => onChain(l, new Set([c]))).length : items.reduce((n, it) => n + (onChain(owners[it.id], new Set([c])) ? 1 : 0), 0);
function filtered() {
  let arr = items.filter(it => {
    const loc = owners[it.id];
    if (st.chains.size && !onChain(loc, st.chains)) return false;
    if (st.status === 'listed' && !listMap.has(it.id)) return false;
    if (st.status === 'mine') { const me = wallet.address?.toLowerCase(); if (!me || !(loc && (loc.owner.toLowerCase() === me || loc.also?.some(a => a.owner.toLowerCase() === me)))) return false; }
    if (st.q && !(it.name.toLowerCase().includes(st.q) || String(it.id) === st.q || it.attrs.some(a => String(a[1]).toLowerCase().includes(st.q)))) return false;
    for (const [t, vs] of st.traits) { if (!vs.size) continue; const v = it.attrs.find(a => a[0] === t)?.[1]; if (!v || !vs.has(v)) return false; }
    return true;
  });
  // Price sort: all listings by ETH equivalent (rates from summary.json), listings without a rate after by price, then unlisted by id.
  const tier = (i: Item) => { const l = listMap.get(i.id); return !l ? 2 : l.priceEth != null ? 0 : 1; };
  const pr = (i: Item) => { const l = listMap.get(i.id); return l ? l.priceEth ?? l.price : 0; };
  const s: Record<string, (a: Item, b: Item) => number> = {
    'id-asc': (a, b) => a.id - b.id, 'id-desc': (a, b) => b.id - a.id, 'rarity': (a, b) => a.rank - b.rank, 'rarity-desc': (a, b) => b.rank - a.rank,
    'price-asc': (a, b) => tier(a) - tier(b) || (tier(a) < 2 ? pr(a) - pr(b) : 0) || a.id - b.id,
    'price-desc': (a, b) => tier(a) - tier(b) || (tier(a) < 2 ? pr(b) - pr(a) : 0) || a.id - b.id,
  };
  return arr.sort(s[st.sort]);
}

function sidebar() {
  const T = traits.traits as Record<string, { value: string; count: number; pct: number }[]>;
  return `<aside class="side ${st.sidebar ? 'open' : ''}">
   <div class="side-h"><b>Filters</b><button class="x" data-act="close-side">✕</button></div>
   <div class="grp"><div class="gh">Status</div><label><input type="radio" name="status" value="all" ${st.status === 'all' ? 'checked' : ''}> All</label><label><input type="radio" name="status" value="listed" ${st.status === 'listed' ? 'checked' : ''} ${summary?.listingsAvailable ? '' : 'disabled'}> Listed ${summary?.listingsAvailable ? '' : '<i class="need">needs API key</i>'}</label><label><input type="radio" name="status" value="mine" ${st.status === 'mine' ? 'checked' : ''}> My items ${wallet.address ? `<em>${myCount()}</em>` : '<i class="need">connect wallet</i>'}</label></div>
   <div class="grp"><div class="gh">Chains</div>${deployedChains.map(c => `<label><input type="checkbox" data-chain-cb="${c}" ${st.chains.has(c) ? 'checked' : ''}> ${logo(c)} ${chains[c].name}<em>${summary?.perChain?.[c]?.live ?? '-'}</em></label>`).join('')}</div>
   ${Object.keys(T).length ? '<div class="gh pad">Traits</div>' : ''}
   ${Object.entries(T).map(([t, vals]) => `<details class="grp" ${st.traits.get(t)?.size ? 'open' : ''}><summary>${esc(t)}<em>${vals.length}</em></summary>${vals.map(v => `<label><input type="checkbox" data-trait="${esc(t)}" value="${esc(v.value)}" ${st.traits.get(t)?.has(v.value) ? 'checked' : ''}> ${esc(v.value)}<em>${v.count}</em></label>`).join('')}</details>`).join('')}
  </aside>`;
}

const sold = new Set<number>();
const myCount = () => { const me = wallet.address?.toLowerCase(); return me ? Object.values(owners).filter(l => l.owner.toLowerCase() === me || l.also?.some(a => a.owner.toLowerCase() === me)).length : 0; };
// Which chain (if any) the connected wallet holds this id on.
const myChain = (id: number) => { const me = wallet.address?.toLowerCase(); const loc = owners[id]; if (!me || !loc) return null; if (loc.owner.toLowerCase() === me) return loc.chain; return loc.also?.find(a => a.owner.toLowerCase() === me)?.chain || null; };
const sellOn = () => apiReady && (apiFeatures.includes('native') || apiFeatures.includes('sell'));
const sellBtn = (id: number, cls = '') => {
  const ch = myChain(id); if (!ch) return null; const l = listMap.get(id); const me = wallet.address!.toLowerCase();
  if (l && l.seller?.toLowerCase() === me) return sellOn() ? `<button class="buy ghost ${cls}" data-cancel="${id}">Cancel listing</button>` : '';
  return sellOn() ? `<button class="buy ${cls}" data-sell="${id}">List for sale</button>` : '';
};
const acceptLabel = (o: Offer) => {
  const c = chains[o.chain]; const price = `${fmt(Number(o.pricePerItem) / 1e18)} ${esc(c?.native || '')}`;
  const u = offerUsd(o, offerRates); const usd = u == null ? '' : ` (${usdTxt(u)})`;
  return `Accept offer · ${price}${usd}`;
};
const acceptBtn = (id: number, cls = '') => { const o = acceptOfferOf(id); if (!o) return ''; return `<button class="buy accept-offer ${cls}" data-accept="${id}">${acceptLabel(o)}</button>`; };
// Holder: Accept (primary, with native + USD) beside List/Sell (secondary). Hidden for non-holders and when no offer on this item's chain.
const itemActions = (id: number, cls = '') => {
  if (DYN) { // Community collections: List / Cancel / Buy state follows which chains MultiSea can list on (/native/config).
    const l = listMap.get(id); const mine = myChain(id); const loc = owners[id];
    const ch = mine || l?.chain || loc?.chain || COL.deployments[0].chain;
    const base = sellBtnHtml(sellBtnState({ me: wallet.address, ownsOnChain: !!mine, listing: l as any, support: listSupport(ch, dynNative?.chains), osSlug: chains[l?.chain || ch]?.openseaSlug }), String(id), cls, fmt);
    const acc = acceptBtn(id, cls); return acc ? `<div class="offer-actions">${acc}${base}</div>` : base;
  }
  const acc = acceptBtn(id, cls);
  const held = sellBtn(id, acc ? `ghost ${cls}` : cls);
  if (held !== null) return (acc || held) ? `<div class="offer-actions">${acc}${held || ''}</div>` : '';
  const l = listMap.get(id); if (!l || (l.source !== 'multisea' && !chains[l.chain]?.openseaSlug)) return '';
  return `<button class="buy ${cls}" data-buy="${id}">Buy</button>`;
};
const buyBtn = (id: number, cls = '') => itemActions(id, cls);
function doBuy(id: number) {
  const l = listMap.get(id); const it = itemById(id); if (!l || !it) return;
  if (l.source === 'multisea') { import('./sell').then(s => s.buyNative(sellItem(id, l.chain), l.orderHash, sid => { listMap.delete(sid); sold.add(sid); owners[sid] = { chain: l.chain, owner: wallet.address! }; render(); }, gid => { listMap.delete(gid); render(); })); return; }
  const dep = COL.deployments.find(d => d.chain === l.chain)!;
  startBuy({ id, name: it.name, img: thumbUrl(it.id), chain: l.chain, contract: dep.address, listing: l },
    sid => { listMap.delete(sid); sold.add(sid); const me = wallet.address!; owners[sid] = { chain: l.chain, owner: me }; render(); },
    gid => { listMap.delete(gid); render(); });
}
const sellItem = (id: number, chain: string) => { const it = itemById(id)!; return { id, name: it.name, img: thumbUrl(id), chain, contract: COL.deployments.find(d => d.chain === chain)!.address, slug: COL.slug }; };
// Accept is shown only if this wallet holds the token on a chain that has a live offer (liveowners already excludes omni-escrowed / not isActiveHere).
const acceptOfferOf = (id: number): Offer | null => { const ch = myChain(id); if (!ch || !anyOffersLive(COL.deployments.filter(d => d.chain === ch))) return null; return bestOfferOn(offerData.offers, ch); };
const doAccept = (id: number) => { const o = acceptOfferOf(id); const ch = myChain(id); if (!o || !ch) return; const it = itemById(id); if (!it) return; openAccept({ id, name: it.name, img: thumbUrl(id), chain: ch, contract: COL.deployments.find(d => d.chain === ch)!.address, slug: COL.slug, offer: o }, () => { loadOfferData().then(() => render()); }); };
// Buyable listings as cart items (cheapest per item; excludes my own listings).
function cartItems() {
  const me = wallet.address?.toLowerCase(); const out: any[] = [];
  listMap.forEach((l, id) => { const it = items.find(i => i.id === id); const dep = COL.deployments.find(d => d.chain === l.chain); if (!it || !dep || (l.seller && l.seller.toLowerCase() === me)) return; if (l.source !== 'multisea' && !chains[l.chain]?.openseaSlug) return;
    out.push({ key: `${l.chain}:${dep.address.toLowerCase()}:${id}`, chain: l.chain, contract: dep.address, id, name: it.name, img: thumbUrl(id), price: l.price, currency: l.currency, source: l.source || 'opensea', orderHash: l.orderHash, protocolAddress: l.protocolAddress, slug: COL.slug }); });
  return out;
}
function doSell(id: number) { const ch = myChain(id); if (!ch) return; import('./sell').then(s => s.openSell(sellItem(id, ch), () => { loadLiveListings().then(() => render()); })); }
function doCancel(id: number) { const l = listMap.get(id); if (!l) return; import('./sell').then(s => s.cancelListing(sellItem(id, l.chain), l.orderHash, () => { listMap.delete(id); render(); }, l.source === 'multisea' ? 'multisea' : 'opensea')); }
const eq = (l: Listing) => (!/^W?ETH$/.test(l.currency) && l.priceEth != null ? ` <span class="mut eq">≈ ${fmt(l.priceEth)} ETH</span>` : '');
// LIL FOOTS foot wallets: "Wallet: $X" badge for feet whose wallet holds tokens (live, all 5 chains; see /w/<id>).
const FW_ON = COL.slug === 'lil-foots'; const IW_ON = COL.slug === 'multi-islands'; if (IW_ON && iwLiveCached() == null) iwLive().catch(() => {}); const fwv = new Map<number, number | null>(); const fwPending = new Set<number>();
let fwkit: typeof import('./footkit') | null = null;
const fwBadgeFor = (id: number) => (FW_ON && fwkit && fwv.get(id) ? `<span class="fwslot">${fwkit.walletBadge(id, fwv.get(id))}</span>` : '');
async function fwFill() {
  if (!FW_ON) return; fwkit ??= await import('./footkit');
  const ids = [...document.querySelectorAll<HTMLElement>('.grid .card[data-id]')].map(e => +e.dataset.id!).filter(i => !fwv.has(i) && !fwPending.has(i));
  for (let i = 0; i < ids.length; i += 200) {
    const part = ids.slice(i, i + 200); part.forEach(x => fwPending.add(x));
    const r = await fwkit.walletUsd(part).catch(() => new Map<number, number | null>()); part.forEach(x => { fwPending.delete(x); fwv.set(x, r.get(x) ?? null); });
    part.forEach(x => { const v = fwv.get(x); if (!v) return; const ci = document.querySelector(`.grid .card[data-id="${x}"] .ci`); if (ci && !ci.querySelector('.fwslot')) ci.insertAdjacentHTML('beforeend', fwBadgeFor(x)); });
  }
}
// Island's: bottom-left "Wallet: $X" = coins + tokens in the Island's 5 token wallets; bottom-right "🖼 N" = NFTs inside them.
// Both from the Worker /islands/wallet-nfts (KV 10 min there, 5 min in this tab), loaded after the grid renders. Not links,
// so tapping the card works as before.
let iwn: { counts: Record<string, number>; usd: Record<string, number> } | null = null; let iwP: Promise<void> | null = null;
const iwBadgeFor = (id: number) => {
  if (!IW_ON || !iwn) return ''; const u = iwn.usd?.[id], n = iwn.counts?.[id];
  return (u ? `<span class="fwslot iwbal"><span class="iwnb" title="Coins and tokens inside this Island's wallets (all 5 chains)">Wallet: $${u >= 100_000 ? Math.round(u / 1000).toLocaleString() + 'K' : u.toLocaleString(undefined, u >= 1000 ? { maximumFractionDigits: 0 } : { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span></span>` : '')
    + (n ? `<span class="iwslotr"><span class="iwnb" title="NFTs inside this Island's wallets (all 5 chains)">🖼 ${n}</span></span>` : '');
};
function iwFill() {
  if (!IW_ON) return;
  const paint = () => document.querySelectorAll<HTMLElement>('.grid .card[data-id]').forEach(e => { const ci = e.querySelector('.ci'); if (ci && !ci.querySelector('.iwnb')) { const h = iwBadgeFor(+e.dataset.id!); if (h) ci.insertAdjacentHTML('beforeend', h); } });
  if (iwn) { paint(); return; }
  try { const c = JSON.parse(sessionStorage.getItem('multisea-iwn2') || 'null'); if (c && Date.now() - c.t < 300_000) { iwn = c.v; paint(); return; } } catch {}
  iwP ??= fetch(`${API}/islands/wallet-nfts`).then(r => (r.ok ? r.json() : null)).then(j => { if (!j?.counts) { iwP = null; return; } iwn = { counts: j.counts, usd: j.usd || {} }; try { sessionStorage.setItem('multisea-iwn2', JSON.stringify({ t: Date.now(), v: iwn })); } catch {} }).catch(() => { iwP = null; });
  iwP.then(() => { if (iwn) paint(); });
}
function card(it: Item, idx = 99) {
  if (isOrd(it.id)) return ordCard(it);
  const loc = owners[it.id]; const l = listMap.get(it.id); const ob = onBtc.get(it.id);
  return `<div class="card" data-id="${it.id}"><div class="ci" style="background:${it.color || '#1a1a1a'}">${thumb(it, idx < 10)}${ob && !loc ? `<span class="badge btcb" title="On Bitcoin: locked in the Abstract vault, inscribed as ${esc(ob.iid)}">${logo('bitcoin')}</span>` : loc ? `<span class="badge">${logo(loc.chain)}</span>` : `<span class="badge none" title="Not located on any chain (unminted or in vault)">?</span>`}${ob ? '<span class="onbtc">On Bitcoin</span>' : ''}${DYN ? '' : `<span class="rank" title="Rarity rank (statistical, out of 4404)">Rank ${it.rank}</span>`}${fwBadgeFor(it.id)}${iwBadgeFor(it.id)}</div>
   <div class="cb"><div class="cn">${nftNameHtml(it.name, it.id)}</div><div class="cp">${l ? `<b>${fmt(l.price)} ${esc(l.currency)}</b>${usd(l)}${srcBadge(l)}` : sold.has(it.id) ? '<span class="ok">Sold to you</span>' : pricePending()}</div>${buyBtn(it.id)}</div></div>`;
}

function ordCard(it: Item) {
  const o = ordById.get(it.id)!; const l = listMap.get(it.id); const sats = o.priceSats;
  if (o.tokenId) return `<div class="card ordc bridged" data-ord="${it.id}"><a class="ci" href="${ordHref(it.id)}">${ordKit!.ordFrame(o.iid, thumbUrl(+o.tokenId), esc(nftTitle(it.name, it.id)))}<span class="badge btcb" title="Bitcoin Ordinal">${logo('bitcoin')}</span><span class="rank">Ordinal</span></a>
   <div class="cb"><div class="cn">${nftNameHtml(it.name, it.id)}</div><div class="own mut small" title="${esc(o.owner)}">Owner <a class="mono" href="https://ordinals.com/address/${esc(o.owner)}" target="_blank" rel="noopener">${esc(short(o.owner))}</a></div><div class="cp">${l && sats ? `<b>${ordKit!.D.fmtBtc(sats)}</b>${usd(l)}${srcBadge(l)}` : pricePending()}</div><a class="buy ghost" href="https://ordinals.com/inscription/${esc(o.iid)}" target="_blank" rel="noopener">ordinals.com ↗</a></div></div>`;
  return `<a class="card ordc" data-ord="${it.id}" href="${ordHref(it.id)}"><div class="ci">${ordKit!.ordThumb(o.iid, esc(nftTitle(it.name, it.id)))}<span class="badge btcb" title="Bitcoin Ordinals${ORD?.demo ? ' (DEMO)' : ''}">${logo('bitcoin')}</span>${ORD?.demo ? '<span class="rank demo">DEMO</span>' : o.num ? `<span class="rank">#${o.num.toLocaleString()}</span>` : ''}</div>
   <div class="cb"><div class="cn">${nftNameHtml(it.name, it.id)}</div><div class="cp">${l && sats ? `<b>${ordKit!.D.fmtBtc(sats)}</b>${usd(l)}${srcBadge(l)}` : pricePending()}</div><span class="buy ${l ? '' : 'ghost'}">${l ? 'Buy with BTC' : 'View / List'}</span></div></a>`;
}
function itemsView() {
  const arr = filtered();
  const activeTraits = [...st.traits].flatMap(([t, vs]) => [...vs].map(v => `<button class="pill" data-rm-trait="${esc(t)}" data-v="${esc(v)}">${esc(t)}: ${esc(v)} ✕</button>`)).join('');
  const mob = isMob();
  return `<div class="bar"><button class="fbtn" data-act="toggle-side"><span class="fi" aria-hidden="true">☰</span> <span>Filters</span></button><input class="search" enterkeyhint="search" placeholder="${mob && Object.keys(traits.traits).length ? 'Search by ID or trait' : 'Search by name or ID'}" value="${esc(st.q)}"><select class="sort" aria-label="Sort">
    ${[['price-asc', 'Price: low to high', 'Price ↑'], ['price-desc', 'Price: high to low', 'Price ↓'], ...(DYN ? [] : [['rarity', 'Rarity: rarest first', 'Rarest'], ['rarity-desc', 'Rarity: common first', 'Common']])].map(([v, n, sh]) => `<option value="${v}" ${st.sort === v ? 'selected' : ''}>${mob ? sh : n}</option>`).join('')}</select><button class="sweepbtn" data-act="sweep" title="Buy the cheapest N listings">🧹 Sweep</button></div>
   <div class="layout">${sidebar()}<section class="main">${ORD?.demo && (!st.chains.size || st.chains.has('bitcoin')) ? `<div class="btcdemo"><b>DEMO DATA</b> The Bitcoin chain here is a signet preview: ${ORD.items.length} mocked Ordinals (real mainnet ${esc(ORD.collection)} artwork) shown to demo the unified view. ${esc(COL.name)} has no real inscriptions. <a href="?demo=0">Hide demo</a></div>` : ''}<div class="count">${dynTotal(!!activeTraits) ?? arr.length.toLocaleString() + (dynHasMore() ? '+' : '')} items ${activeTraits ? `<span class="pills">${activeTraits}<button class="pill clr" data-act="clear">Clear all</button></span>` : ''}</div>
   ${cancelAllBar()}${myOffersBar()}
   <div class="grid">${arr.slice(0, st.limit).map((it, k) => card(it, k)).join('')}</div>${arr.length > st.limit || dynHasMore() ? '<div class="more"><button data-act="more">Load more</button></div>' : ''}</section></div>`;
}

function holdersView() {
  const rows = mergeHolders(Object.values(owners), holderMap, st.chains); const tot = rows.reduce((s, r) => s + r[1].n, 0) || 1;
  return `<div class="act hold"><div class="mut small" style="margin:0 0 8px">${rows.length.toLocaleString()} holders · ${ownersLiveAt ? 'live on-chain ownership' : 'snapshot'} · names via ENS / Basenames</div><div class="acth"><span>#</span><span>Holder</span><span>Owned</span><span>Share</span><span>Chains</span></div>
   ${rows.slice(0, 200).map(([a, h], i) => `<div class="actr"><span>${i + 1}</span><span>${addrLink(a)}${h.wallets.size > 1 ? ` <span class="mut small" title="${h.wallets.size} linked wallets">· ${h.wallets.size} wallets</span>` : ''}</span><span><b>${h.n}</b></span><span>${((h.n / tot) * 100).toFixed(2)}%</span><span>${[...h.chains].map(c => logo(c)).join('')}</span></div>`).join('') || '<div class="empty">No holders found</div>'}</div>`;
}
function activityView() {
  const rows = activity.filter(a => !st.chains.size || st.chains.has(a.chain) || (a.chain2 && st.chains.has(a.chain2))).sort((a, b) => (b.ts || 0) - (a.ts || 0));
  const byId = new Map(items.map(i => [i.id, i]));
  const cn = (k: string) => (k === 'solana' ? 'Solana' : esc(chains[k]?.name || k));
  const txUrl = (k: string, h: string) => (k === 'solana' ? `https://solscan.io/tx/${h}` : chains[k]?.explorer ? `${chains[k].explorer}/tx/${h}` : '');
  const label = (a: Row) => a.type === 'sale' ? 'Sale' : a.type === 'mint' ? 'Mint' : a.type === 'bridge' ? 'Bridged' : a.type === 'xbuy' ? '404 Buy' : a.type === 'xsell' ? '404 Sell' : 'Sent';
  const route = (a: Row) => a.type !== 'bridge' ? '' : `<small class="mut">${a.dir === 'out' ? `from ${cn(a.chain)}` : a.dir === 'in' ? `to ${cn(a.chain2!)}` : `${cn(a.chain)} → ${cn(a.chain2!)}`}</small>`;
  return `<div class="act"><div class="acth"><span>Event</span><span>Item</span><span>Price</span><span>From</span><span>To</span><span>Time</span></div>
   ${activityMore ? '<div class="actmore">Loading more chains…</div>' : ''}
   ${rows.slice(0, 200).map(a => { const it = byId.get(a.id); const u = txUrl(a.chain, a.tx), u2 = a.tx2 && a.chain2 ? txUrl(a.chain2, a.tx2) : ''; return `<div class="actr${a.type === 'xbuy' ? ' xsw xbuy' : a.type === 'xsell' ? ' xsw xsell' : ''}"><span class="ev">${logo(a.chain)}<b class="t-${a.type}">${label(a)}</b>${route(a)}</span>
     <span class="ai" data-id="${a.id}">${it ? (isOrd(it.id) ? ordKit!.ordThumb(ordById.get(it.id)!.iid, '').replace('<img', '<img width="40" height="40"') : thumb(it, false, 40)) : ''}<span>${nftNameHtml(it?.name, a.id)}</span></span>
     <span>${a.type === 'sale' && a.price != null ? `${fmt(a.price)} ${esc(String(a.currency || '').startsWith('0x') ? short(a.currency) : a.currency)}` : '-'}</span><span>${addrLink(a.from)}</span><span>${addrLink(a.to)}</span>
     <span>${u ? `<a href="${u}" target="_blank" rel="noopener" title="${cn(a.chain)} transaction">${ago(a.ts)} ↗</a>` : ago(a.ts)}${u2 ? ` <a class="small mut" href="${u2}" target="_blank" rel="noopener" title="${cn(a.chain2!)} transaction">${cn(a.chain2!)} ↗</a>` : ''}</span></div>`; }).join('') || `<div class="empty">${activityState === 'loading' ? 'Loading on-chain activity…' : activityState === 'error' ? "Couldn't load activity. Try again in a minute." : 'No activity found'}</div>`}</div>`;
}

function chainsView() {
  const pc = summary?.perChain || {};
  return `<div class="ctab">${COL.deployments.map(d => { const p = pc[d.chain]; const c = chains[d.chain]; return `<div class="cc">${logo(d.chain, 'cl lg')}<div><h3>${c.name} ${(d as any).original ? '<i class="tag">original</i>' : ''} ${c.note ? `<i class="need">${esc(c.note)}</i>` : ''}</h3>
    <a class="mono" href="${c.explorer}/address/${d.address}" target="_blank" rel="noopener">${d.address}</a>
    ${p?.ok ? `<div class="kv"><span>Held (ownerOf)</span><b>${p.minted}</b><span>In vault/escrow</span><b>${p.inEscrow}</b><span>Live on chain</span><b>${p.live}</b><span>Holders</span><b>${p.holders}</b><span>Transfers indexed</span><b>${p.transfers ?? '-'}${p.historyComplete ? '' : ' (partial)'}</b><span>Seaport sales</span><b>${p.sales}</b></div>` : `<div class="mut">${esc(p?.error || 'no data')}</div>`}
    ${osLinkSlug(d.chain) ? `<a class="os" target="_blank" rel="noopener" href="https://opensea.io/assets/${osLinkSlug(d.chain)}/${d.address}">View on OpenSea ↗</a>` : ''}</div></div>`; }).join('')}
    ${solState ? `<div class="cc">${logo('solana', 'cl lg')}<div><h3>Solana <i class="tag">Metaplex Core</i></h3>
    <a class="mono" href="https://solscan.io/account/${esc(solState.collection)}" target="_blank" rel="noopener">${esc(solState.collection)}</a>
    <div class="kv"><span>Copies created</span><b>${solState.created}</b><span>In Solana escrow</span><b>${solState.locked}</b><span>Live on chain</span><b>${solState.active.size}</b><span>Holders</span><b>${new Set(solState.active.values()).size}</b></div>
    <div class="mut small">Every id has a copy on Solana, locked in the MultiSea escrow until it is bridged there.</div>
    <a class="os" target="_blank" rel="noopener" href="https://magiceden.us/marketplace/${esc(solState.collection)}">View on Magic Eden ↗</a></div></div>` : ''}
    ${ordSoon() ? `<div class="cc">${logo('bitcoin', 'cl lg')}<div><h3>Bitcoin (Ordinals) <i class="soon">Coming soon</i></h3><div class="mut">Not live yet. No inscriptions are linked to ${esc(COL.name)}.</div></div></div>` : ''}
    ${ORD ? `<div class="cc">${logo('bitcoin', 'cl lg')}<div><h3>Bitcoin (Ordinals) ${ORD.demo ? '<i class="need">DEMO · signet mock</i>' : ''}</h3><div class="mut">${ORD.collection ? 'Ordinals collection ' + esc(ORD.collection) : bridgedN ? 'Bridged from Abstract (each foot stays locked in the Abstract vault)' : 'Linked inscriptions'} · ${D_net()}</div><div class="kv"><span>Inscriptions</span><b>${ORD.items.length}</b><span>Holders</span><b>${pc.bitcoin?.holders ?? '-'}</b><span>Listed on MultiSea</span><b>${ORD.items.filter(o => o.priceSats != null).length}</b><span>Floor</span><b>${pc.bitcoin?.floorSats ? ordKit!.D.fmtBtc(pc.bitcoin.floorSats) + ' · ' + ordKit!.D.fmtSats(pc.bitcoin.floorSats) : '-'}</b></div><a class="os" href="/btc${ORD.collection ? '/c/' + esc(ORD.collection) : ''}">Open Bitcoin marketplace ↗</a></div></div>` : ''}
    <p class="mut small">Data generated ${summary ? new Date(summary.generatedAt).toLocaleString() : '-'}${ownersLiveAt ? `; ownership and live counts read from chain (ownerOf) at ${new Date(ownersLiveAt).toLocaleTimeString()}` : ''}. Vault/escrow addresses excluded: ${COL.escrow.map(e => `${esc(e.label)} ${short(e.address)}`).join(', ')}.</p></div>`;
}

const D_net = () => (ORD ? ordKit!.D.netLabel(ORD.net) : '');
function mrowHtml(id: number) {
  const it = itemById(id)!; const loc = owners[id];
  if (DYN) return `<div class="mrow" data-mrow="${id}"><span>Owned by <b>${loc ? addrLink(loc.owner) : ownersLiveAt ? '-' : '…'}</b></span>${loc ? `<span>${logo(loc.chain)} ${chains[loc.chain]?.name || loc.chain}</span>` : ownersLiveAt ? '<span class="mut">Not live on any chain</span>' : ''}</div>${loc?.also ? `<div class="mut small">Also held on: ${loc.also.map(a => (chains[a.chain]?.name || a.chain) + ' ' + addrLink(a.owner)).join(', ')}</div>` : ''}`;
  return `<div class="mrow" data-mrow="${id}"><span>Owned by <b>${addrLink(loc?.owner)}</b></span>${loc ? `<span>${logo(loc.chain)} ${chains[loc.chain].name}</span>` : '<span class="mut">Not live on any chain</span>'}<span>Rarity rank ${it.rank} / ${items.length}</span><a href="${gw[0]}${it.image}" target="_blank" rel="noopener">Original ↗</a></div>${loc?.also ? `<div class="mut small">Also held on: ${loc.also.map(a => chains[a.chain].name + ' ' + addrLink(a.owner)).join(', ')}</div>` : ''}`;
}
// Community item card: traits come per token (GET /os/<slug>/nft), and a bridged copy shows the original's ERC-8004 agent.
const nftTraits = new Map<number, { type: string; value: string }[]>();
const nftAgents = new Map<number, AgentInfo>();
const dynTraitsHtml = (tr?: { type: string; value: string }[]) => !tr ? '<div class="mut small">Loading traits…</div>' : tr.length ? tr.map(x => `<div class="trait"><span>${esc(x.type)}</span><b>${esc(x.value)}</b></div>`).join('') : '<div class="mut small">No traits</div>';
function dynModalLoad(m: HTMLElement, id: number) {
  const loc = owners[id]; const ch = loc?.chain || (itemIdx.get(id) as any)?.chain || COL.deployments[0].chain;
  const agentHtml = () => agentBadgeHtml(nftAgents.get(id) || null, !!COL.deployments.find(d => d.chain === ch && (d as any).mirror), k => chains[k]?.name || k);
  const paint = () => { const g = m.querySelector('[data-agent]'); if (g) g.innerHTML = agentHtml(); };
  if ((COL.deployments as any[]).some(d => d.mirror)) { if (nftAgents.has(id)) paint(); else fetch(`${API}/agent8004/${COL.slug}/${id}`).then(r => (r.ok ? r.json() : null)).then(j => { if (j) { nftAgents.set(id, j); paint(); } }).catch(() => {}); }
  if (SHARKS) { SHK.sharkMeta(id).then(mm => { nftTraits.set(id, mm?.traits || []); const g = m.querySelector('[data-traits]'); if (g) g.innerHTML = dynTraitsHtml(nftTraits.get(id)); }); return; }
  if (!nftTraits.has(id)) fetch(`${API}/os/${COL.slug}/nft?chain=${encodeURIComponent(ch)}&id=${id}`).then(r => (r.ok ? r.json() : null)).then(j => {
    const tr = Array.isArray(j?.traits) ? j.traits : []; nftTraits.set(id, tr); const g = m.querySelector('[data-traits]'); if (g) g.innerHTML = dynTraitsHtml(tr);
  }).catch(() => { const g = m.querySelector('[data-traits]'); if (g) g.innerHTML = '<div class="mut small">Traits unavailable</div>'; });
}
function modal(id: number) {
  if (isOrd(id)) { location.href = ordHref(id); return; }
  const it = itemById(id); if (!it) return;
  const loc = owners[id]; const l = listMap.get(id);
  const T = traits.traits as Record<string, { value: string; count: number; pct: number }[]>;
  const osLinks = deployedChains.filter(c => osLinkSlug(c)).map(c => `<a class="osl ${loc?.chain === c ? 'cur' : ''}" href="${osUrl(c, id)}" target="_blank" rel="noopener">${logo(c)} ${chains[c].name}</a>`).join('');
  const m = document.createElement('div'); m.className = 'modal';
  m.innerHTML = `<div class="mbox"><button class="x mx">✕</button>${DYN ? `<div class="mimg">${dynImg(it, true, 768)}</div>` : `<div class="mimg" style="background:${it.color}"><img src="${thumbUrl(id)}" width="768" height="768" alt="" class="lo"><img src="${thumbUrl(id, 'm')}" width="768" height="768" alt="${esc(nftTitle(it.name, it.id))}" class="hi" onload="this.classList.add('in')" onerror="this.onerror=null;this.src='${gw[0]}${it.image}'"></div>`}<div class="minfo">
    <div class="mcol">${esc(COL.name)}</div><h2>${nftNameHtml(it.name, id)}</h2>${shareBtns(COL.slug, nftTitle(it.name, id), id)}
    ${mrowHtml(id)}${DYN ? '<div data-agent></div>' : ''}
    ${FW_ON ? `<div class="fwmrow"><a class="obtn sm fwwbtn" href="/w/${id}"><svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="6" width="18" height="14" rx="3"/><path d="M3 10h18M16 15h2"/></svg> Wallet</a><span class="fwmval" data-fwm="${id}"><span class="fwbadge">Wallet: …</span></span><span class="mut small">Tokens and NFTs inside this foot, on 5 chains</span></div>` : ''}
    ${IW_ON ? (() => { const k = (loc && (ISLAND_CHAINS as readonly string[]).includes(loc.chain) ? loc.chain : 'base') as FwChain; return `<div class="fwmrow"><a class="obtn sm fwwbtn" href="${islandWalletUrl(id, k)}"><svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="6" width="18" height="14" rx="3"/><path d="M3 10h18M16 15h2"/></svg> Wallet</a><span class="fwmval"><span class="fwbadge mono">${iwLiveCached() ? short(islandWallet2(id)) : `${logo(k)} ${short(islandTba(k, id))}`}</span></span><span class="mut small">${iwLiveCached() ? 'Token wallet. One address on Base, Ethereum, ApeChain, BNB and Robinhood.' : 'Token wallet (ERC-6551). Each chain has its own address.'}</span></div>`; })() : ''}
    ${tbaOn(COL.slug, ovr) ? tbaModalRow(COL.slug, id, loc?.chain) : ''}
    <div class="pricebox"><div class="mut">Current price</div><div class="big">${l ? `${logo(l.chain)} ${fmt(l.price)} ${esc(l.currency)}${usd(l)}${srcBadge(l)}` : listsReady ? '-' : '…'}</div>${l ? `<div>${eq(l)}</div>` : ''}${!summary?.listingsAvailable ? '<div class="need">Listings need an OpenSea API key</div>' : ''}${buyBtn(id, 'big')}${l && !sellBtn(id, '') ? `<button class="obtn sm addcart" data-cart="${id}">+ Add to cart</button>` : ''}<div class="osls">${osLinks}</div></div>
    <div class="gh">Traits</div><div class="tgrid" ${DYN ? 'data-traits' : ''}>${DYN ? dynTraitsHtml(nftTraits.get(id)) : ''}${it.attrs.map(([t, v]) => { const x = T[t]?.find(e => e.value === v); return `<div class="trait"><span>${esc(t)}</span><b>${esc(v)}</b><em>${x ? x.pct + '% have this' : ''}</em></div>`; }).join('')}</div>
  </div></div>`;
  m.addEventListener('click', e => { if ((e.target as HTMLElement).closest('a.ulink')) { e.stopPropagation(); return; } const ac = (e.target as HTMLElement).closest('[data-cart]') as HTMLElement; if (ac) { const ci = cartItems().find(x => x.id === +ac.dataset.cart!); if (ci) import('./gx').then(g => { g.addToCart([ci]); ac.textContent = '✓ In cart'; }); return; } const bb = (e.target as HTMLElement).closest('[data-buy]') as HTMLElement; if (bb) { m.remove(); doBuy(+bb.dataset.buy!); return; } const ab = (e.target as HTMLElement).closest('[data-accept]') as HTMLElement; if (ab) { m.remove(); doAccept(+ab.dataset.accept!); return; } const sb = (e.target as HTMLElement).closest('[data-sell],[data-cancel]') as HTMLElement; if (sb) { m.remove(); sb.dataset.sell ? doSell(+sb.dataset.sell) : doCancel(+sb.dataset.cancel!); return; } if (e.target === m || (e.target as HTMLElement).classList.contains('mx')) m.remove(); });
  document.body.appendChild(m);
  if (DYN) dynModalLoad(m, id);
  if (SHARKS) { SHK.sharksMountMedia(m, id).catch(() => {}); SHK.sharksMountActions(m, id, () => { m.remove(); modal(id); }).catch(() => {}); }
  if (FW_ON) import('./footkit').then(async k => { fwkit = k; const r = await k.walletUsd([id]).catch(() => null); const v = r ? r.get(id) ?? null : null; fwv.set(id, v); const el = m.querySelector(`[data-fwm="${id}"]`); if (el) el.innerHTML = k.walletBadge(id, v, true).replace('Wallet: -', 'Wallet: unavailable'); });
}

function syncDescToggle() {
  const wrap = document.querySelector('.descmore');
  if (!wrap) return;
  const p = wrap.querySelector('.desc') as HTMLElement | null;
  const btn = wrap.querySelector('.desctog') as HTMLButtonElement | null;
  if (!p || !btn) return;
  if (descOpen) { wrap.classList.add('open'); btn.hidden = false; btn.textContent = 'Read less'; return; }
  wrap.classList.remove('open');
  btn.textContent = 'Read more';
  btn.hidden = p.scrollHeight <= p.clientHeight + 1;
}

function render() {
  if (PERPS_ON && st.tab === 'perps' && perps.s === 'open' && perpsEl?.isConnected) return; // re-attaching the app frame would reload it
  const y = window.scrollY;
  app.innerHTML = `${navHtml()}
  ${header()}<div class="content">${st.tab === 'items' ? (soonOn ? btcSoonView() : itemsView()) : st.tab === 'activity' ? activityView() : st.tab === 'holders' ? holdersView() : st.tab === 'bridge' ? '<div id="bridgebox"></div>' : st.tab === 'token' && (swapRefs.length || xRefs.length) ? '<div id="tokenbox"></div>' : st.tab === 'perps' && PERPS_ON ? '<div id="perpsbox"></div>' : chainsView()}</div>`;
  window.scrollTo(0, y);
  applyBridgeFlag(); syncDescToggle(); if (st.tab === 'items') { fwFill(); iwFill(); }
  const on = document.querySelector<HTMLElement>('.chips .chip.on'); if (on) { const r = on.parentElement!; r.scrollLeft = on.offsetLeft - r.offsetLeft - 12; }
  if (st.tab === 'token' && (swapRefs.length || xRefs.length)) { const box = document.getElementById('tokenbox'); if (!box) return;
    if (tokenEl) { box.replaceWith(tokenEl); return; } // keep an in-flight approve / swap across the page's async re-renders
    tokenEl = box; const el = document.createElement('div'), xel = document.createElement('div'); box.append(el, xel); if (xRefs.length) import('./xswap').then(s => s.mountXTokenPanel(xel, xRefs)).catch(() => {}); if (swapRefs.length) import('./swapescrow').then(s => s.mountTokenPanel(el, swapRefs, { name: COL.name, slug: COL.slug, logo: media(ovr.logo) || COL.logo || '', hint: swapOwnedHint, thumb: (id: number) => thumbUrl(id, 's'), candidates: () => { const n = Math.min(2000, Number(COL.supply) || 0); return [...Array.from({ length: n + 1 }, (_, j) => j), ...items.map((x: any) => Number(x?.id)).filter(Number.isFinite)]; } })).catch(() => {}); return; }
  if (st.tab === 'perps' && PERPS_ON) { const box = document.getElementById('perpsbox')!; perpsEl ??= document.createElement('div'); box.replaceWith(perpsEl); paintPerps(); return; }
  if (st.tab === 'bridge') { const box = document.getElementById('bridgebox')!;
    // Mounted once, then the same element is re-attached: the many async render() calls on this page must not wipe an
    // in-flight bridge / Deliver status or restart its polling.
    if (bridgeEl) { box.replaceWith(bridgeEl); return; }
    bridgeEl = box; const g = btcGw;
    bridgeEnabled().then(on => { if (!on && !g) { bridgeEl = null; st.tab = 'items'; render(); return; }
      const lz = document.createElement('div'), btc = document.createElement('div'); bridgeEl!.append(lz, btc);
      if (on) import('./bridgekit').then(b => b.mountBridge(lz, { slug: COL.slug }));
      if (g) import('./btcbridgeui').then(u => u.mountBtcPanel(btc, g, COL.name)); }); }
}
// Perps tab (Island's only): holders only. The wallet signs a plain message (no transaction), the worker checks the wallet holds an Island on
// any chain, and only then hands back a short-lived link to the app (served by the worker, not by this site). The iframe element is kept
// and re-attached so the many async render() calls never reload the app.
type PerpsSt = { s: 'wallet' | 'checking' | 'err' | 'holders' | 'open'; url?: string; msg?: string; addr?: string; kind?: 'sol' };
let perps: PerpsSt = { s: 'wallet' }; let perpsEl: HTMLElement | null = null; let perpsRun = 0;
function perpsHtml() {
  const card = (h: string, p: string, btn = '') => `<div class="pcard"><h3>${h}</h3><p>${p}</p>${btn}</div>`;
  if (perps.s === 'checking') return card('Perps', '<span class="spin"></span>Checking your wallet for an Island. Sign the message in your wallet if asked. It is not a transaction and costs no gas.');
  if (perps.s === 'holders') return card('Holders only', 'Perps is for Island holders. This wallet does not hold an Island on any chain.', '<button class="obtn big" data-act="perpsbuy">Buy an Island</button>');
  if (perps.s === 'err') return card('Perps', esc(perps.msg || 'Could not unlock Perps.'), '<button class="obtn" data-act="perpsgo">Try again</button>');
  return card('Perps · holders only', 'Connect your wallet to check for an Island. Islands on Solana count too.', `<div class="pbtns"><button class="obtn big" data-act="perpsconnect">Connect wallet</button><button class="obtn big" data-act="perpssol">${sol.address ? `Sign in with ${esc(shortSol(sol.address))}` : 'Use a Solana wallet'}</button></div>`);
}
function paintPerps() {
  if (!perpsEl) return;
  if (perps.s === 'open') { if (!perpsEl.querySelector('iframe')) perpsEl.innerHTML = `<iframe class="perpsframe" title="Perps Alchemy" src="${esc(perps.url)}" sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads allow-modals" allow="clipboard-write" referrerpolicy="no-referrer"></iframe>`; return; }
  perpsEl.innerHTML = perpsHtml();
}
const perpsSolLive = () => perps.kind === 'sol' && !!sol.address && perps.addr === sol.address && (perps.s === 'open' || perps.s === 'checking');
let perpsSolWant = 0; // when the user asked for the Solana option and the connect window is open
// Solana wallet: the worker issues a message (domain + one-time nonce), the wallet signs it (no transaction), the worker checks the wallet owns an Island on Solana.
async function perpsStartSol() {
  if (!PERPS_ON) return;
  const me = sol.address;
  if (!me) { perpsSolWant = Date.now(); openSolConnect(); return; }
  if (perpsSolLive()) return;
  const run = ++perpsRun; perpsEl?.querySelector('iframe')?.remove();
  perps = { s: 'checking', addr: me, kind: 'sol' }; paintPerps();
  try {
    const post = async (path: string, body: any) => {
      const r = await fetch(API + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`); return j;
    };
    const n = await post('/perps/sol/nonce', { address: me });
    const sig = await signSolMessage(n.message);
    const j = await post('/perps/sol/token', { address: me, nonce: n.nonce, signature: btoa(String.fromCharCode(...sig)) });
    if (run !== perpsRun) return; perps = { s: 'open', url: j.url, addr: me, kind: 'sol' };
  } catch (e: any) {
    if (run !== perpsRun) return; const m = String(e?.shortMessage || e?.message || e || '');
    perps = /^holders only/i.test(m) ? { s: 'holders', addr: me, kind: 'sol' } : { s: 'err', msg: /reject|denied|cancel/i.test(m) || e?.code === 4001 ? 'Signature cancelled. Sign the message to unlock Perps.' : m, addr: me, kind: 'sol' };
  }
  if (st.tab === 'perps') paintPerps();
}
async function perpsStart() {
  if (!PERPS_ON) return;
  const me = wallet.address?.toLowerCase();
  if (perpsSolLive()) return; // a Solana sign-in is open or in progress: an EVM wallet event does not replace it
  if ((perps.s === 'open' || perps.s === 'checking') && perps.addr === me) return;
  const run = ++perpsRun; perpsEl?.querySelector('iframe')?.remove();
  if (!me) { perps = { s: 'wallet' }; paintPerps(); return; }
  perps = { s: 'checking', addr: me }; paintPerps();
  try {
    const { api } = await import('./auth');
    const j = await api('/perps/token', { method: 'POST', body: {}, auth: true, statement: 'Unlock Perps for Island holders. This is a signature only: no transaction, no gas.' });
    if (run !== perpsRun) return; perps = { s: 'open', url: j.url, addr: me };
  } catch (e: any) {
    if (run !== perpsRun) return; const m = String(e?.shortMessage || e?.message || e || '');
    perps = /^holders only/i.test(m) ? { s: 'holders', addr: me } : { s: 'err', msg: unauthorized(e) ? SIGN_DENIED : /reject|denied|cancel/i.test(m) || e?.code === 4001 ? 'Signature cancelled. Sign the message to unlock Perps.' : m, addr: me };
  }
  if (st.tab === 'perps') paintPerps();
}
if (PERPS_ON) onWallet(() => { if (perpsSolLive()) return; if (st.tab === 'perps') perpsStart(); else if (perps.addr !== wallet.address?.toLowerCase()) { perpsRun++; perps = { s: 'wallet' }; perpsEl?.replaceChildren(); } });
if (PERPS_ON) onSol(() => {
  if (perps.kind === 'sol' && perps.addr !== sol.address) { perpsRun++; perps = { s: 'wallet' }; perpsEl?.replaceChildren(); if (st.tab === 'perps') paintPerps(); return; } // Solana wallet switched or disconnected
  if (perpsSolWant && Date.now() - perpsSolWant < 5 * 60e3 && sol.address && st.tab === 'perps') { perpsSolWant = 0; perpsStartSol(); }
});
let bridgeEl: HTMLElement | null = null;

app.addEventListener('click', e => {
  const t = e.target as HTMLElement;
  if (t.closest('a.ulink')) { e.stopPropagation(); return; } // profile link: plain navigation
  const tab = t.closest('[data-tab]') as HTMLElement; if (tab) { st.tab = tab.dataset.tab!; if (st.tab === 'activity') loadActivity(); render(); if (st.tab === 'perps') perpsStart(); return; }
  if (t.closest('[data-btcsoon]')) { soonOn = !soonOn; if (soonOn) st.chains.clear(); render(); return; }
  const chip = t.closest('[data-chain]') as HTMLElement; if (chip) { soonOn = false; const c = chip.dataset.chain!;
    // Chips are single-select (one chain, or All); multi-chain picks stay in the sidebar checkboxes. A union of BNB + Bitcoin read as a leak on mobile.
    const only = st.chains.size === 1 && st.chains.has(c); st.chains.clear(); if (c && !only) st.chains.add(c); render(); dynFill(); return; }
  const bb = t.closest('[data-buy]') as HTMLElement; if (bb) { e.stopPropagation(); doBuy(+bb.dataset.buy!); return; }
  const ab = t.closest('[data-accept]') as HTMLElement; if (ab) { e.stopPropagation(); doAccept(+ab.dataset.accept!); return; }
  const co = t.closest('[data-canceloffer]') as HTMLElement; if (co) { e.stopPropagation(); const [ck, oid] = (co.dataset.canceloffer || '').split(':'); const off = offerData.offers.find(o => o.chain === ck && o.id === oid); if (off) openCancel(off, () => { loadOfferData().then(() => render()); }); return; }
  const sb = t.closest('[data-sell],[data-cancel]') as HTMLElement; if (sb) { e.stopPropagation(); sb.dataset.sell ? doSell(+sb.dataset.sell) : doCancel(+sb.dataset.cancel!); return; }
  if (t.closest('.nosell')) { e.stopPropagation(); return; }
  const act = t.closest('[data-act]') as HTMLElement;
  const ca = (e.target as HTMLElement).closest('[data-cancelall]') as HTMLElement | null;
  if (ca) { const k = ca.dataset.cancelall!; import('./sell').then(m => m.cancelAllNative(k, myNative()[k] || 0, () => { const me = wallet.address?.toLowerCase(); [...listMap].forEach(([id, l]) => { if (l.source === 'multisea' && l.chain === k && l.seller?.toLowerCase() === me) listMap.delete(id); }); render(); })); return; }
  if (act?.dataset.act === 'descmore') {
    descOpen = !descOpen;
    const wrap = act.closest('.descmore');
    if (wrap) { wrap.classList.toggle('open', descOpen); act.textContent = descOpen ? 'Read less' : 'Read more'; }
    return;
  }
  if (act?.dataset.act === 'perpsconnect') { openConnect(); return; }
  if (act?.dataset.act === 'perpssol') { perpsStartSol(); return; }
  if (act?.dataset.act === 'perpsgo') { const k = perps.kind; perps = { s: 'wallet' }; k === 'sol' ? perpsStartSol() : perpsStart(); return; }
  if (act?.dataset.act === 'perpsbuy') { st.tab = 'items'; render(); window.scrollTo(0, 0); return; }
  if (act?.dataset.act === 'edit') { openEdit({ slug: COL.slug, name: COL.name, description: ovr.description || COL.description, ...ovr }, c => { ovr = DYN ? { ...ovr, ...c } : c; render(); }); return; }
  if (act?.dataset.act === 'makeoffer') { openMakeOffer({ slug: COL.slug, name: COL.name, deployments: COL.deployments }, () => { loadOfferData().then(() => render()); }); return; }
  if (act?.dataset.act === 'rsvtoggle') { rsOpen = !rsOpen; render(); return; }
  if (act?.dataset.act === 'vclaim') { if (vview) runVaultClaim(vview, act.dataset.chain!, render); return; }
  if (act?.dataset.act === 'founder') { openFounder({ name: COL.name, slug: COL.slug, deployments: COL.deployments, creator: ovr.creator, supply: COL.supply, erc6551: !!ovr.erc6551?.enabled, standard: ovr.standard, onErc6551: rec => { ovr = { ...ovr, erc6551: rec }; dynPersist(); render(); } }); return; }
  if (act?.dataset.act === 'sweep') { import('./cart').then(c => c.openSweep(cartItems(), COL.name)); return; }
  if (act) { const a = act.dataset.act; if (a === 'more') { st.limit += 60; dynFill(); } if (a === 'toggle-side') st.sidebar = !st.sidebar; if (a === 'close-side') st.sidebar = false; if (a === 'clear') st.traits.clear(); render(); return; }
  const rm = t.closest('[data-rm-trait]') as HTMLElement; if (rm) { st.traits.get(rm.dataset.rmTrait!)?.delete(rm.dataset.v!); render(); return; }
  if (t.closest('.fwbadge')) return;
  if (t.closest('.ordc')) return; // Ordinals cards are links to the inscription detail (BTC wallet Buy/List)
  const c = t.closest('.card,.ai') as HTMLElement; if (c) modal(+c.dataset.id!);
});
app.addEventListener('change', e => {
  const t = e.target as HTMLInputElement;
  if (t.classList.contains('sort')) st.sort = t.value;
  else if (t.name === 'status') st.status = t.value;
  else if (t.dataset.chainCb) { const c = t.dataset.chainCb; t.checked ? st.chains.add(c) : st.chains.delete(c); }
  else if (t.dataset.trait) { const k = t.dataset.trait; if (!st.traits.has(k)) st.traits.set(k, new Set()); t.checked ? st.traits.get(k)!.add(t.value) : st.traits.get(k)!.delete(t.value); }
  else return;
  st.limit = 60; render(); dynFill();
});
let qt: any; app.addEventListener('input', e => { const t = e.target as HTMLInputElement; if (!t.classList.contains('search')) return; clearTimeout(qt); qt = setTimeout(() => { st.q = t.value.trim().toLowerCase(); dynFindId(); render(); const s = $('.search') as HTMLInputElement; s.focus(); s.setSelectionRange(s.value.length, s.value.length); }, 250); });
addEventListener('resize', () => { if (!descOpen) syncDescToggle(); });
bindNav(() => { if (st.status === 'mine') st.status = 'all'; });
async function refreshEditable() {
  editable = false; founder = false;
  const addr = wallet.address;
  const jobs: Promise<void>[] = [];
  if (apiReady && addr) jobs.push((async () => { try { editable = !!(await (await fetch(`${API}/collections/${COL.slug}/can-edit?address=${addr}`)).json()).ok; } catch {} })());
  if (addr) jobs.push(isFounder({ name: COL.name, slug: COL.slug, deployments: COL.deployments, creator: ovr.creator }).then(v => { founder = v; }));
  await Promise.all(jobs);
  render();
}
onWallet(() => { if (!wallet.address && st.status === 'mine') st.status = 'all'; dynSync(); refreshEditable(); });
// Listings already started above (not gated on /health). Other API data still loads after the health probe; retry when the API comes back.
const listingsReady = loadLiveListings();
const apiLoad = async () => { if (SHARKS) return; try { const j = await (await fetch(`${API}/collections/${COL.slug}`)).json(); ovr = j.collection || {}; render(); dynPersist(); if (ovr.ordinals) loadOrdinals(); } catch {} refreshEditable(); };
checkApi().then(apiLoad); onApiUp(() => { loadLiveListings().then(render); apiLoad(); });
await Promise.race([listingsReady, new Promise<void>(r => setTimeout(r, 200))]);
render();
listingsReady.then(() => render());
loadLiveOwners(); loadHolderMap(); loadSolana(); if (DYN) dynBoot();
async function loadOfferData() {
  if (SHARKS || !anyOffersLive(COL.deployments)) return;
  const [d, r] = await Promise.all([loadOffers(COL.slug), usdRates().catch(() => null)]);
  offerData = d; offerRates = r;
}
loadOfferData().then(() => render());
async function loadVaults() {
  if (!rsCfg?.vaults || !Object.keys(rsCfg.vaults).length) return;
  vview = { slug: COL.slug, rows: [], loading: true, wallet: wallet.address }; render();
  vview = await loadVaultView(COL.slug, rsCfg, COL.deployments, wallet.address).catch(() => null); render();
}
(SHARKS ? Promise.resolve(null) : loadRevshareConfig(API, COL.slug)).then(cfg => { rsCfg = cfg as any; if (cfg?.enabled) render(); loadVaults(); });
onWallet(() => { if (rsCfg?.vaults) loadVaults(); });

// Launchpad drops: primary mint volume read from chain (null for collections that are not drops).
import('./dropstats').then(D => D.primaryVolume(COL.deployments)).then(p => { if (p) { primVol = p; render(); } }).catch(() => {});
loadOrdinals();
if (params.get('item')) modal(+params.get('item')!);
if (params.get('tab')) { st.tab = params.get('tab')!; if (st.tab === 'perps' && !PERPS_ON) st.tab = 'items'; if (st.tab === 'activity') loadActivity(); render(); if (st.tab === 'perps') perpsStart(); }
