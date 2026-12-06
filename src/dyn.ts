// Community collection page: config from the Worker (KV), live items/listings/stats via the Worker's OpenSea proxy.
import { shareBtns } from './share';
import CFG from '../config/collections.json';
import { checkApi, onWallet, wallet, apiReady, API, startBuy, readClient } from './wallet';
import { mergeListingRows, cheapestByKey, holderOnChain, listSupport, sellBtnState, sellBtnHtml, buyable, type ListingRow } from './sellui';
import { navHtml, bindNav, esc, soon, media , usdRates, type UsdRates, mcapFromFloor, mcapStatHtml, bestFloor, priceInUsd, volumeText, usdTitle } from './shell';
import { nftNameHtml } from './nftname';
import { agentBadgeHtml, type AgentInfo } from './agentbadge';
import { openEdit, linksHtml } from './edit';
import { openFounder, isFounder, founderBtn } from './founder';
import { logo } from './gx';
import { parseAbi, type Hex } from 'viem';
import type { LiveStats } from './liveowners';
import { imageSrc, installNftImgFallback } from './datauri';
installNftImgFallback();
import { applyBridgeFlag, bridgeEnabled, bridgeOffFor } from './bridgeflag';
import { assemble, escrowSet, type Row } from './activitycore';
import { mergeHolders } from './holdersmerge';
import { resolveProfiles } from './walletlinks';
import { addrHtml } from './names';
import { short } from './gx';
import type { Loc } from './liveowners';
import { getColCache, putColCache } from './colcache';
const app = document.getElementById('app')!;
const chains = CFG.chains as Record<string, { name: string; openseaSlug: string | null; explorer?: string }>;
const slug = location.pathname.split('/')[2];
let col: any = null, stats: Record<string, any> = {}, listings: any[] = [], items: any[] = [], next: string | null = null, chain = '', editable = false, founder = false, state = 'loading';
let view: 'items' | 'activity' | 'holders' | 'chains' | 'bridge' = 'items';
let bridgeOff = false; bridgeOffFor(slug).then(o => { if (o) { bridgeOff = true; if (view === 'bridge') view = 'items'; render(); } });
// Activity / Holders, as on Island's page: GET /activity/<slug> (Worker snapshot) through activitycore, and live owners
// (GET /owners/<slug> snapshot or ownerOf from chain) merged per MultiSea profile.
let activity: Row[] = [], activityState: 'idle' | 'loading' | 'ok' | 'error' = 'idle';
let owners: Record<string, Loc> = {}, holderMap: Record<string, string> = {};
const addrLink = (a?: string | null) => (a && /^0x[0-9a-fA-F]{40}$/.test(a) && !/^0x0{40}$/.test(a) ? `<a class="ulink" href="/u/${a.toLowerCase()}">${addrHtml(a)}</a>` : addrHtml(a));
const ago = (ts: number | null) => { if (!ts) return '-'; const s = Date.now() / 1000 - ts; return s < 3600 ? `${Math.max(1, Math.floor(s / 60))}m ago` : s < 86400 ? `${Math.floor(s / 3600)}h ago` : `${Math.floor(s / 86400)}d ago`; };
let bridgeEl: HTMLElement | null = null;
let liveSupply = 0; // supply read from the contract (maxSupply / totalSupply) when the record has none, e.g. a plain listing like Ohmies
let chainStats: LiveStats | null = null, chainStatsAt: number | null = null, chainStatsFailed: string[] = [];
let nativeCfg: { seaport?: string; chains?: Record<string, { chainId: number; native: string }> } | null = null;
const fmt = (n: number) => (n >= 100 ? n.toLocaleString(undefined, { maximumFractionDigits: 0 }) : (+n.toFixed(4)).toString());
const lmap = () => cheapestByKey(listings as ListingRow[]);
let itemStatus: 'all' | 'listed' = 'all';
let itemSort: 'price-asc' | 'price-desc' = 'price-asc';
function itemOf(l: any) {
  const it = items.find(x => x.chain === l.chain && x.id === l.id);
  if (it) return { ...it, name: it.name || l.name || '#' + l.id, image: it.image || l.image || '', imageAlt: l.imageAlt || it.imageAlt || '' };
  return { id: l.id, name: l.name || '#' + l.id, image: l.image || '', imageAlt: l.imageAlt || '', chain: l.chain };
}
function nftImg(src: string | undefined, alt?: string, w = 384, h = 384, rec?: { chain?: string; contract?: string; id?: number | string }) {
  const s = imageSrc(src, API); if (!s) return '';
  const altSrc = alt && alt !== src ? (imageSrc(alt, API) || alt) : '';
  const dep = rec?.chain && col ? (col.deployments || []).find((d: any) => d.chain === rec.chain) : null;
  const contract = rec?.contract || dep?.address;
  const resolve = rec?.chain && contract && rec.id != null ? `${API}/img/nft/${rec.chain}/${contract}/${rec.id}` : '';
  return `<img src="${esc(s)}" width="${w}" height="${h}" alt="" loading="lazy" data-img="${esc(src || '')}" data-img-api="${esc(API)}"${altSrc ? ` data-img-alt="${esc(altSrc)}"` : ''}${resolve ? ` data-img-resolve="${esc(resolve)}"` : ''} onerror="window.__nftImgFb&&window.__nftImgFb(this)">`;
}
function gridItems() {
  const L = lmap();
  const listed = [...L.values()].filter(l => l.chain === chain).map(itemOf);
  const keys = new Set(listed.map(it => it.chain + ':' + it.id));
  const rest = items.filter(it => it.chain === chain && !keys.has(it.chain + ':' + it.id));
  const arr = itemStatus === 'listed' ? listed : [...listed, ...rest];
  const pr = (it: any) => L.get(it.chain + ':' + it.id)?.price ?? 0;
  const listedOf = (it: any) => L.has(it.chain + ':' + it.id);
  const cmp = itemSort === 'price-desc'
    ? (a: any, b: any) => Number(listedOf(b)) - Number(listedOf(a)) || (listedOf(a) ? pr(b) - pr(a) : 0) || a.id - b.id
    : (a: any, b: any) => Number(listedOf(b)) - Number(listedOf(a)) || (listedOf(a) ? pr(a) - pr(b) : 0) || a.id - b.id;
  return arr.sort(cmp);
}
let dynRates: UsdRates | null = null; usdRates().then(r => { if (r.ETH || r.APE) { dynRates = r; render(); } });
const usdHint = (l: { price: number; currency: string }) => { const v = priceInUsd(l.price, l.currency, dynRates); return v == null ? '' : ` <span class="usd"${usdTitle(dynRates) ? ` title="${usdTitle(dynRates)}"` : ''}>≈ $${v.toLocaleString(undefined, { minimumFractionDigits: v < 1000 ? 2 : 0, maximumFractionDigits: v < 1000 ? 2 : 0 })}</span>`; };
function canBridge() { return !!(col && (col.source === 'bridge-listing' || col.source === 'launchpad' || ((col.escrow || []).length && (col.deployments || []).length > 1))); }
function render() {
  if (state !== 'ok') { app.innerHTML = `${navHtml()}<section class="page">${state === 'offline' ? soon('This collection page') : state === 'missing' ? '<h2>Collection not found</h2><p><a href="/">Back to collections</a></p>' : '<div class="spin"></div> Loading…'}</section>`; return; }
  const v = Object.values(stats); const L = lmap();
  const vol = volumeText(v, dynRates), own = v.reduce((a, x) => a + (x.num_owners || 0), 0);
  const fl = bestFloor(listings, dynRates);
  const avatar = media(col.logo) || imageSrc(items[0]?.image, API) || '';
  const shown = gridItems();
  const itemsHtml = `<div class="chips dchips">${col.deployments.map((d: any) => `<button class="chip ${chain === d.chain ? 'on' : ''}" data-chain="${d.chain}"><img class="cl" src="/logos/${d.chain}.svg" alt="">${esc(chains[d.chain]?.name)}${chainStats?.[d.chain] != null ? ` <em>${chainStats[d.chain].live.toLocaleString()}</em>` : ''}</button>`).join('')}</div>
  <div class="content"><div class="bar"><button class="chip ${itemStatus === 'all' ? 'on' : ''}" data-status="all">All</button><button class="chip ${itemStatus === 'listed' ? 'on' : ''}" data-status="listed">Listed</button><select class="sort" aria-label="Sort">${([['price-asc', 'Price: low to high', 'Price ↑'], ['price-desc', 'Price: high to low', 'Price ↓']] as const).map(([v, n, sh]) => `<option value="${v}" ${itemSort === v ? 'selected' : ''}>${window.innerWidth <= 640 ? sh : n}</option>`).join('')}</select>${L.size ? '<button class="sweepbtn" data-act="sweep" title="Buy the cheapest N listings">🧹 Sweep</button>' : ''}</div>
  <div class="grid">${shown.map(it => { const l = L.get(it.chain + ':' + it.id); return `<div class="card" data-nft="${it.chain}:${it.id}"><div class="ci">${nftImg(it.image, it.imageAlt, 384, 384, it)}<span class="badge"><img class="cl" src="/logos/${it.chain}.svg" alt=""></span></div><div class="cb"><div class="cn">${nftNameHtml(it.name, it.id)}</div><div class="cp">${l ? `<b>${fmt(l.price)} ${esc(l.currency)}</b>${usdHint(l)}` : '<span class="mut">Not listed</span>'}</div>${itemActs(it.chain, it.id, l, '')}</div></div>`; }).join('')}</div>
  ${itemStatus !== 'listed' && next ? '<div class="more"><button data-act="more">Load more</button></div>' : ''}</div>`;
  app.innerHTML = `${navHtml()}
  <div class="banner ${col.banner ? 'has-img' : ''}" style="${col.banner ? `background-image:url(${esc(media(col.banner))})` : ''}">${col.banner ? '' : `<div class="banner-art">${items.slice(0, 12).map(i => nftImg(i.image, i.imageAlt, 384, 384, i) ? `<span>${nftImg(i.image, i.imageAlt, 384, 384, i)}</span>` : '').join('')}</div>`}<div class="banner-fade"></div>
   <div class="hero2"><img class="avatar" src="${esc(avatar)}" alt=""><div class="hero-txt"><h1>${esc(col.name)}</h1><div class="by">${col.deployments.map((d: any) => `<img class="cl" src="/logos/${d.chain}.svg" title="${esc(chains[d.chain]?.name)}" alt="">`).join('')}<span>${col.deployments.length} chain${col.deployments.length > 1 ? 's' : ''}</span></div>${shareBtns(col.slug || slug, col.name)}</div></div>
   <div class="stats"><div class="stat"><b>${v.length ? vol.text : '-'}</b><span>Total volume</span></div><div class="stat"><b>${fl ? `<img class="cl" src="/logos/${fl.chain}.svg" alt=""> ${fmt(fl.price)} ${esc(fl.currency)}${!/^W?ETH$/i.test(fl.currency) && fl.priceEth ? ` <span class="mut">(≈ ${fmt(fl.priceEth)} ETH)</span>` : ''}` : '-'}</b><span>Floor price</span></div><div class="stat"><b>${v.length ? own.toLocaleString() : '-'}</b><span>Owners</span></div><div class="stat"><b>${L.size}</b><span>Listings</span></div>${(() => { const sup = Number(col.supply || (col.idEnd ? col.idEnd - (Number(col.idStart) || 1) + 1 : 0)) || liveSupply || Math.max(0, ...v.map((x: any) => x.total_supply || 0)); return mcapStatHtml(mcapFromFloor(fl?.price ?? null, fl?.currency ?? null, sup, dynRates)); })()}</div></div>
  <div class="descrow"><p class="desc">${esc(col.description)}</p><div class="links">${linksHtml(col)}${canBridge() ? `<a class="obtn sm" href="/holders/${esc(col.slug || slug)}">💬 Holders chat</a>` : ''}${editable ? '<button class="editbtn" data-act="edit">✎ Edit collection</button>' : ''}${founderBtn(founder)}</div></div>
  <div class="tabs"><button data-tab="items" class="${view === 'items' ? 'on' : ''}">Items</button><button data-tab="activity" class="${view === 'activity' ? 'on' : ''}">Activity</button><button data-tab="holders" class="${view === 'holders' ? 'on' : ''}">Holders</button><button data-tab="chains" class="${view === 'chains' ? 'on' : ''}">Chains</button>${canBridge() && !bridgeOff ? `<button data-tab="bridge" data-bridge-flag hidden class="${view === 'bridge' ? 'on' : ''}">Bridge</button>` : ''}</div>
  ${view === 'items' ? itemsHtml : view === 'activity' ? `<div class="content">${activityView()}</div>` : view === 'holders' ? `<div class="content">${holdersView()}</div>` : view === 'chains' ? `<div class="content">${chainsBlock()}</div>` : '<div class="content"><div id="bridgebox"></div></div>'}`;
  applyBridgeFlag();
  if (view === 'bridge' && bridgeOff) { view = 'items'; return render(); }
  if (view === 'bridge') {
    const box = document.getElementById('bridgebox')!;
    if (bridgeEl) { box.replaceWith(bridgeEl); return; }
    bridgeEl = box; bridgeEnabled().then(on => { if (!on) { bridgeEl = null; view = 'items'; render(); return; } import('./bridgekit').then(b => b.mountBridge(bridgeEl!, { slug: col.slug || slug })); });
  }
}
// Every collection with a contract gets live owners (Holders tab, Chains counts), including a plain one-chain listing like Ohmies.
function isLiveCountsCol() { return !!col?.deployments?.length; }
function chainsBlock() {
  if (!col?.deployments?.length) return '';
  const at = chainStatsAt ? `; ownership and live counts read from chain (ownerOf) at ${new Date(chainStatsAt).toLocaleTimeString()}` : '';
  return `<div class="ctab">${col.deployments.map((d: any) => {
    const st = chainStats?.[d.chain]; const failed = chainStatsFailed.includes(d.chain);
    const c = chains[d.chain];
    return `<div class="cc">${logo(d.chain, 'cl lg')}<div><h3>${esc(c?.name || d.chain)}</h3>
      ${c?.explorer ? `<a class="mono" href="${c.explorer}/address/${d.address}" target="_blank" rel="noopener">${esc(d.address)}</a>` : `<span class="mono">${esc(d.address)}</span>`}
      ${st ? `<div class="kv"><span>Held (ownerOf)</span><b>${st.held}</b><span>In vault/escrow</span><b>${st.inEscrow}</b><span>Live on chain</span><b>${st.live}</b><span>Holders</span><b>${st.holders}</b></div>` : `<div class="mut">${failed ? 'Could not read this chain' : isLiveCountsCol() ? 'Reading live counts…' : ''}</div>`}
    ${c?.openseaSlug ? `<a class="os" target="_blank" rel="noopener" href="https://opensea.io/assets/${c.openseaSlug}/${d.address}">View on OpenSea ↗</a>` : ''}</div></div>`;
  }).join('')}<p class="mut small">Vault/escrow addresses excluded from holders${at}.</p></div>`;
}
function activityView() {
  const rows = [...activity].sort((a, b) => (b.ts || 0) - (a.ts || 0));
  const byKey = new Map(items.map(i => [i.chain + ':' + i.id, i]));
  const cn = (k: string) => esc(chains[k]?.name || k);
  const txUrl = (k: string, h: string) => (chains[k]?.explorer ? `${chains[k].explorer}/tx/${h}` : '');
  const label = (a: Row) => a.type === 'sale' ? 'Sale' : a.type === 'mint' ? 'Mint' : a.type === 'bridge' ? 'Bridged' : 'Sent';
  const route = (a: Row) => a.type !== 'bridge' ? '' : `<small class="mut">${a.dir === 'out' ? `from ${cn(a.chain)}` : a.dir === 'in' ? `to ${cn(a.chain2!)}` : `${cn(a.chain)} → ${cn(a.chain2!)}`}</small>`;
  return `<div class="act"><div class="acth"><span>Event</span><span>Item</span><span>Price</span><span>From</span><span>To</span><span>Time</span></div>
   ${rows.slice(0, 200).map(a => { const it = byKey.get(a.chain + ':' + a.id); const u = txUrl(a.chain, a.tx), u2 = a.tx2 && a.chain2 ? txUrl(a.chain2, a.tx2) : ''; return `<div class="actr"><span class="ev">${logo(a.chain)}<b class="t-${a.type}">${label(a)}</b>${route(a)}</span>
     <span class="ai">${nftImg(it?.image, it?.imageAlt, 40, 40, it)}<span>${nftNameHtml(it?.name, a.id)}</span></span>
     <span>${a.type === 'sale' && a.price != null ? `${fmt(a.price)} ${esc(String(a.currency || '').startsWith('0x') ? short(a.currency) : a.currency)}` : '-'}</span><span>${addrLink(a.from)}</span><span>${addrLink(a.to)}</span>
     <span>${u ? `<a href="${u}" target="_blank" rel="noopener" title="${cn(a.chain)} transaction">${ago(a.ts)} ↗</a>` : ago(a.ts)}${u2 ? ` <a class="small mut" href="${u2}" target="_blank" rel="noopener" title="${cn(a.chain2!)} transaction">${cn(a.chain2!)} ↗</a>` : ''}</span></div>`; }).join('') || `<div class="empty">${activityState === 'loading' || activityState === 'idle' ? 'Loading on-chain activity…' : activityState === 'error' ? "Couldn't load activity. Try again in a minute." : 'No activity found'}</div>`}</div>`;
}
function holdersView() {
  const rows = mergeHolders(Object.values(owners), holderMap); const tot = rows.reduce((s, r) => s + r[1].n, 0) || 1;
  return `<div class="act hold"><div class="mut small" style="margin:0 0 8px">${rows.length.toLocaleString()} holders · ${chainStatsAt ? 'live on-chain ownership' : 'loading'} · names via ENS / Basenames</div><div class="acth"><span>#</span><span>Holder</span><span>Owned</span><span>Share</span><span>Chains</span></div>
   ${rows.slice(0, 200).map(([a, h], i) => `<div class="actr"><span>${i + 1}</span><span>${addrLink(a)}${h.wallets.size > 1 ? ` <span class="mut small" title="${h.wallets.size} linked wallets">· ${h.wallets.size} wallets</span>` : ''}</span><span><b>${h.n}</b></span><span>${((h.n / tot) * 100).toFixed(2)}%</span><span>${[...h.chains].map(c => logo(c)).join('')}</span></div>`).join('') || `<div class="empty">${chainStatsAt ? 'No holders found' : 'Reading holders from chain…'}</div>`}</div>`;
}
async function loadActivity() {
  if (activityState !== 'idle' || !col) return; activityState = 'loading';
  try { const r = await fetch(`${API}/activity/${col.slug || slug}`, { signal: AbortSignal.timeout(30_000) }); if (!r.ok) throw new Error('HTTP ' + r.status);
    activity = assemble((await r.json()).raw || [], escrowSet(col)); activityState = 'ok'; }
  catch { activityState = 'error'; }
  if (view === 'activity') render();
}
function persistCol() { if (!col) return; putColCache(slug, { at: Date.now(), collection: col, stats, listings, items: items.slice(0, 200), chain, next }).catch(() => {}); }
async function loadItems(reset = false) {
  const prev = items, prevNext = next;
  try {
    const q = (!reset && next) ? '&next=' + encodeURIComponent(next) : '';
    const r = await fetch(`${API}/os/${slug}/items?chain=${chain}${q}`);
    if (!r.ok) return;
    const j = await r.json();
    items = reset ? (j.nfts || []) : [...items, ...(j.nfts || [])];
    next = j.next || null;
    render(); persistCol();
  } catch { if (reset) { items = prev; next = prevNext; } }
}
async function refreshEditable() {
  editable = false; founder = false;
  const addr = wallet.address;
  const jobs: Promise<void>[] = [];
  if (addr) jobs.push((async () => { try { editable = !!(await (await fetch(`${API}/collections/${slug}/can-edit?address=${addr}`)).json()).ok; } catch {} })());
  if (addr && col) jobs.push(isFounder({ name: col.name, deployments: col.deployments, creator: col.creator }).then(v => { founder = v; }));
  await Promise.all(jobs);
  render();
}
app.addEventListener('change', e => {
  const t = e.target as HTMLElement;
  if (t.classList.contains('sort')) { itemSort = (t as HTMLSelectElement).value as typeof itemSort; render(); }
});
app.addEventListener('click', e => {
  const t = e.target as HTMLElement;
  const tab = t.closest('[data-tab]') as HTMLElement; if (tab) { view = tab.dataset.tab as typeof view; if (view === 'activity') loadActivity(); render(); return; }
  const st = t.closest('[data-status]') as HTMLElement; if (st) { itemStatus = st.dataset.status as typeof itemStatus; render(); return; }
  const c = t.closest('[data-chain]') as HTMLElement; if (c) { chain = c.dataset.chain!; view = 'items'; loadItems(true); return; }
  const a = t.closest('[data-act]') as HTMLElement;
  if (a?.dataset.act === 'more') loadItems();
  if (a?.dataset.act === 'sweep') { const L = lmap(); const me = wallet.address?.toLowerCase(); const ci = [...L.values()].filter(l => buyable(l, chains[l.chain]?.openseaSlug) && (!l.seller || l.seller.toLowerCase() !== me)).map(l => { const dep = col.deployments.find((x: any) => x.chain === l.chain); const it = itemOf(l); return dep ? { key: `${l.chain}:${dep.address.toLowerCase()}:${l.id}`, chain: l.chain, contract: dep.address, id: l.id, name: it?.name || `${col.name} #${l.id}`, img: it?.image || '', price: l.price, currency: l.currency, source: l.source || 'opensea', orderHash: l.orderHash, protocolAddress: l.protocolAddress, slug } : null; }).filter(Boolean); import('./cart').then(c => c.openSweep(ci as any, col.name)); return; }
  if (a?.dataset.act === 'edit') openEdit(col, x => { col = { ...col, ...x }; render(); });
  if (a?.dataset.act === 'founder') openFounder({ name: col.name, slug: col.slug, deployments: col.deployments, creator: col.creator, supply: Number(col.supply || col.maxSupply || 0) || undefined });
  const sb = t.closest('[data-sell],[data-cancel]') as HTMLElement;
  if (sb) { e.stopPropagation(); sb.dataset.sell ? doSell(sb.dataset.sell) : doCancel(sb.dataset.cancel!); return; }
  const b = t.closest('[data-buy]') as HTMLElement;
  if (b) { doBuy(b.dataset.buy!); return; }
  if (t.closest('a.ulink')) return;
  const card = t.closest('[data-nft]') as HTMLElement; if (card) { const [ch, id] = card.dataset.nft!.split(':'); openNft(ch, +id); }
});
function depOf(ch: string) { return col?.deployments?.find((x: any) => x.chain === ch); }
function sellItemOf(ch: string, id: number) {
  const d = depOf(ch); const it = items.find(x => x.chain === ch && x.id === id); const l = lmap().get(ch + ':' + id);
  return { id, name: it?.name || l?.name || '#' + id, img: it?.image || l?.image || '', chain: ch, contract: d.address, slug: col.slug || slug };
}
function itemActs(ch: string, id: number, l: ListingRow | undefined, cls: string) {
  const me = wallet.address;
  const st = sellBtnState({
    me, ownsOnChain: holderOnChain(owners[id], ch, me), listing: l, support: listSupport(ch, nativeCfg?.chains), osSlug: chains[ch]?.openseaSlug,
  });
  return sellBtnHtml(st, ch + ':' + id, cls, fmt);
}
async function refreshListings() {
  const s = col?.slug || slug;
  const [osr, nr] = await Promise.all([
    fetch(`${API}/os/${s}/listings`).then(r => r.ok ? r.json() : null).catch(() => null),
    fetch(`${API}/native/${s}/listings`).then(r => r.ok ? r.json() : null).catch(() => null),
  ]);
  listings = mergeListingRows(osr?.listings || [], nr?.listings || []);
  render(); persistCol();
}
function doSell(key: string) {
  const [ch, id] = key.split(':'); const d = depOf(ch); if (!d) return;
  import('./sell').then(s => s.openSell(sellItemOf(ch, +id), () => { refreshListings(); }));
}
function doCancel(key: string) {
  const [ch, id] = key.split(':'); const l = lmap().get(ch + ':' + id); const d = depOf(ch); if (!l || !d) return;
  import('./sell').then(s => s.cancelListing(sellItemOf(ch, +id), l.orderHash!, () => { refreshListings(); }, l.source === 'multisea' ? 'multisea' : 'opensea'));
}
function doBuy(key: string) {
  const [ch, id] = key.split(':'); const l = lmap().get(ch + ':' + id); const d = depOf(ch); const it = items.find(x => x.chain === ch && x.id === +id);
  if (!l || !d) return;
  const gone = () => { listings = listings.filter(x => !(x.chain === ch && x.id === +id)); render(); };
  if (l.source === 'multisea') { import('./sell').then(s => s.buyNative(sellItemOf(ch, +id), l.orderHash!, gone, gone)); return; }
  if (!l.orderHash || !l.protocolAddress) return;
  startBuy({ id: +id, name: it?.name || l.name || '#' + id, img: it?.image || l.image || '', chain: ch, contract: d.address, listing: { orderHash: l.orderHash, protocolAddress: l.protocolAddress } }, gone, gone);
}
// NFT card (same layout as Island's item modal): image, owner on this chain, price / Buy, OpenSea links, traits.
const nftTraits = new Map<string, { type: string; value: string }[]>();
// ERC-8004: a bridged copy shows the original token's agent (Worker GET /agent8004/<slug>/<id>); only asked for collections that have a mirror.
const nftAgents = new Map<string, AgentInfo>();
function openNft(ch: string, id: number) {
  const k = ch + ':' + id; const l = lmap().get(k);
  const it = items.find(x => x.chain === ch && x.id === id) || (l ? itemOf(l) : { id, chain: ch, name: '#' + id, image: '' });
  const ownHtml = () => { const loc = owners[id]; const here = loc ? [loc, ...(loc.also || [])] : [];
    const own = here.find(x => x.chain === ch) || null; const elsewhere = here.filter(x => x.chain !== ch);
    return `<div class="mrow"><span>Owned by <b>${own ? addrLink(own.owner) : chainStatsAt ? '-' : '…'}</b></span><span><img class="cl" src="/logos/${ch}.svg" alt=""> ${esc(chains[ch]?.name || ch)}</span></div>${elsewhere.length ? `<div class="mut small">Also held on: ${elsewhere.map(a => esc(chains[a.chain]?.name || a.chain) + ' ' + addrLink(a.owner)).join(', ')}</div>` : ''}`; };
  const hasMirror = (col.deployments || []).some((d: any) => d.mirror); const isMirror = !!depOf(ch)?.mirror;
  const agentHtml = () => agentBadgeHtml(nftAgents.get(id + '') || null, isMirror, k => chains[k]?.name || k);
  const osLinks = col.deployments.filter((d: any) => chains[d.chain]?.openseaSlug).map((d: any) => `<a class="osl ${d.chain === ch ? 'cur' : ''}" href="https://opensea.io/item/${chains[d.chain].openseaSlug}/${d.address.toLowerCase()}/${id}" target="_blank" rel="noopener"><img class="cl" src="/logos/${d.chain}.svg" alt=""> ${esc(chains[d.chain]?.name)}</a>`).join('');
  const traitsHtml = (tr?: { type: string; value: string }[]) => !tr ? '<div class="mut small">Loading traits…</div>' : tr.length ? tr.map(x => `<div class="trait"><span>${esc(x.type)}</span><b>${esc(x.value)}</b></div>`).join('') : '<div class="mut small">No traits</div>';
  const m = document.createElement('div'); m.className = 'modal';
  m.innerHTML = `<div class="mbox"><button class="x mx">✕</button><div class="mimg">${nftImg(it.image, it.imageAlt, 768, 768, it)}</div><div class="minfo">
    <div class="mcol">${esc(col.name)}</div><h2>${nftNameHtml(it.name, id)}</h2>${shareBtns(col.slug || slug, col.name)}
    <div data-own>${ownHtml()}</div>
    <div data-agent>${agentHtml()}</div>
    <div class="pricebox"><div class="mut">Current price</div><div class="big">${l ? `<img class="cl" src="/logos/${l.chain}.svg" alt=""> ${fmt(l.price)} ${esc(l.currency)}${usdHint(l)}` : '-'}</div>${itemActs(ch, id, l, 'big')}<div class="osls">${osLinks}</div></div>
    <div class="gh">Traits</div><div class="tgrid" data-traits>${traitsHtml(nftTraits.get(k))}</div>
  </div></div>`;
  m.addEventListener('click', e => { const el = e.target as HTMLElement; if (el.closest('a.ulink')) return; const sb = el.closest('[data-sell],[data-cancel]') as HTMLElement; if (sb) { m.remove(); sb.dataset.sell ? doSell(sb.dataset.sell) : doCancel(sb.dataset.cancel!); return; } const bb = el.closest('[data-buy]') as HTMLElement; if (bb) { m.remove(); doBuy(bb.dataset.buy!); return; } if (el === m || el.classList.contains('mx')) m.remove(); });
  document.body.appendChild(m);
  if (!chainStatsAt) { const t0 = Date.now(); const iv = setInterval(() => { if (!m.isConnected || Date.now() - t0 > 60_000) return clearInterval(iv); if (chainStatsAt) { clearInterval(iv); const o = m.querySelector('[data-own]'); if (o) o.innerHTML = ownHtml(); } }, 500); }
  if (hasMirror) {
    const paint = () => { const g = m.querySelector('[data-agent]'); if (g) g.innerHTML = agentHtml(); };
    if (nftAgents.has(id + '')) paint(); else fetch(`${API}/agent8004/${col.slug || slug}/${id}`).then(r => (r.ok ? r.json() : null)).then(j => { if (j) { nftAgents.set(id + '', j); paint(); } }).catch(() => {});
  }
  if (!nftTraits.has(k)) fetch(`${API}/os/${col.slug || slug}/nft?chain=${encodeURIComponent(ch)}&id=${id}`).then(r => (r.ok ? r.json() : null)).then(j => {
    const tr = Array.isArray(j?.traits) ? j.traits : []; nftTraits.set(k, tr); const g = m.querySelector('[data-traits]'); if (g) g.innerHTML = traitsHtml(tr);
  }).catch(() => { const g = m.querySelector('[data-traits]'); if (g) g.innerHTML = '<div class="mut small">Traits unavailable</div>'; });
}
bindNav(); onWallet(refreshEditable);
const cached = await getColCache(slug);
if (cached?.collection) {
  col = cached.collection; stats = cached.stats || {}; listings = cached.listings || []; items = cached.items || [];
  next = cached.next ?? null; chain = cached.chain || col.deployments?.[0]?.chain || '';
  document.title = `${col.name} · MultiSea`; state = 'ok';
}
render();
checkApi(); // retried with backoff; even if /health is blocked, try the real route
async function loadCol() {
  let last: Response | null = null;
  for (let i = 0; i < 2; i++) {
    last = await fetch(`${API}/collections/${slug}`).catch(() => null);
    if (last?.ok) {
      col = (await last.json()).collection; document.title = `${col.name} · MultiSea`; chain = chain && col.deployments.some((d: any) => d.chain === chain) ? chain : col.deployments[0].chain; state = 'ok'; render(); persistCol();
      await Promise.all([
        loadItems(true),
        fetch(`${API}/os/${slug}/stats`).then(r => r.ok ? r.json() : null).then(j => { if (j) stats = j.stats || {}; }).catch(() => {}),
        Promise.all([
          fetch(`${API}/os/${slug}/listings`).then(r => r.ok ? r.json() : null).catch(() => null),
          fetch(`${API}/native/${slug}/listings`).then(r => r.ok ? r.json() : null).catch(() => null),
          fetch(`${API}/native/config/${slug}`).then(r => r.ok ? r.json() : null).catch(() => null),
        ]).then(([osr, nr, cfg]) => { listings = mergeListingRows(osr?.listings || listings, nr?.listings || []); if (cfg) nativeCfg = cfg; }).catch(() => {}),
      ]);
      render(); persistCol(); refreshEditable(); loadLiveCounts(); return;
    }
    if (i === 0) await new Promise(r => setTimeout(r, 500));
  }
  if (col) return; // keep the cached page silently on 429, 5xx, or a network miss
  state = !last ? 'offline' : last.status === 404 ? 'missing' : 'offline';
  render();
}
await loadCol();
async function loadLiveCounts() {
  if (!col || !isLiveCountsCol()) return;
  try {
    let idEnd = Number(col.supply || col.maxSupply || 0);
    const dep = col.deployments?.[0];
    if (!idEnd && dep) {
      const pc = readClient(dep.chain);
      try { idEnd = Number(await pc.readContract({ address: dep.address as Hex, abi: parseAbi(['function maxSupply() view returns (uint32)']), functionName: 'maxSupply' })); }
      catch { try { idEnd = Number(await pc.readContract({ address: dep.address as Hex, abi: parseAbi(['function totalSupply() view returns (uint256)']), functionName: 'totalSupply' })); } catch { return; } }
    }
    if (!idEnd) return;
    const { liveOwners } = await import('./liveowners');
    const idStart = Number.isInteger(col.idStart) ? col.idStart : 1; if (col.idEnd) idEnd = col.idEnd;
    if (!liveSupply) { liveSupply = idEnd - idStart + 1; render(); }
    const r = await liveOwners({ slug: col.slug || slug, idStart, idEnd, deployments: col.deployments, escrow: col.escrow || [] }, {});
    if (r) { chainStats = r.stats; chainStatsAt = r.at; chainStatsFailed = r.failed; owners = r.owners; render();
      const addrs = [...new Set(Object.values(owners).flatMap(l => [l, ...(l.also || [])]).map(x => x.owner).filter(a => /^0x[0-9a-fA-F]{40}$/.test(a)))];
      if (addrs.length) resolveProfiles(addrs).then(m => { holderMap = m; if (view === 'holders') render(); }).catch(() => {}); }
  } catch {}
}
