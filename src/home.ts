import AV from './assetv.json';
import CFG from '../config/collections.json';
import { checkApi, onApiUp, onWallet, API, apiReady } from './wallet';
import { navHtml, bindNav, esc, media , usdRates, mcapFromFloor, bestFloor, volumeText } from './shell';
import { SOLANA_ON, SOL_SOON, onSolanaFlag } from './solflag';
import { getHomeCache, putHomeCache } from './colcache';
import * as SHK from './sharks';
const app = document.getElementById('app')!;
const chains = CFG.chains as Record<string, { name: string }>;
type Card = { slug: string; name: string; description?: string; logo?: string; banner?: string; chains: string[]; supply?: number; floor?: string; volume?: string; owners?: string; mcap?: string; featured?: boolean; thumb?: string };
const fmt = (n: number) => (n >= 100 ? n.toLocaleString(undefined, { maximumFractionDigits: 0 }) : (+n.toFixed(4)).toString());
let cards: Card[] = []; let is404 = false; const sums: Record<string, any> = {};
export function notFound() { is404 = true; render(); }
async function staticCards() {
  return Promise.all(CFG.collections.map(async c => {
    const s = sums[c.slug] = await fetch(`/data/${c.slug}/summary.json`).then(r => r.json()).catch(() => null);
    const vol = s?.volume && Object.keys(s.volume).length ? Object.entries(s.volume).map(([k, v]) => `${fmt(v as number)} ${k}`).join(' + ') : '-';
    return { slug: c.slug, name: c.name, description: c.description, logo: c.logo || `/img/${c.slug}/s/1.webp`, banner: c.banner || undefined, thumb: `/img/${c.slug}/s/${Math.min(2396, c.idEnd)}.webp`, chains: c.deployments.map(d => d.chain), floor: s?.floor ? `${fmt(s.floor.price)} ${s.floor.currency || 'ETH'}` : '-', mcap: mcapFromFloor(s?.floor?.price ?? null, s?.floor?.currency || 'ETH', c.supply, await usdRates()), volume: vol, owners: s ? s.owners.toLocaleString() : '-', featured: c.slug === CFG.default } as Card;
  }));
}
// After first paint: live floor (OpenSea + MultiSea native listings, as on the collection page), and for launchpad drops
// primary mint volume and unique holders read from chain. The summary.json snapshot stays if a read fails.
async function liveStatic() {
  const DS = await import('./dropstats');
  await Promise.all(CFG.collections.map(async c => {
    const card = cards.find(x => x.slug === c.slug), s = sums[c.slug]; if (!card || !s) return;
    // Listings start right away, alongside the chain reads (they used to wait for primaryVolume, ~4s on a slow RPC).
    const osP = fetch(`${API}/os/${c.slug}/listings`).then(r => r.ok ? r.json() : null).catch(() => null);
    const nrP = fetch(`${API}/native/${c.slug}/listings`).then(r => r.ok ? r.json() : null).catch(() => null);
    const prim = await DS.primaryVolume(c.deployments);
    const [osr, nr, holders] = await Promise.all([osP, nrP, prim ? DS.uniqueHolders(c as any) : null]);
    if (prim) card.volume = DS.volText(DS.addVol(prim, s.volume || {}));
    if (holders) card.owners = holders.toLocaleString();
    if (osr || nr) {
      const rates = await usdRates();
      const os = osr?.listings || [];
      const all = [...os, ...(nr?.listings || [])];
      if (!os.length && s.floor) all.push(s.floor);
      const fl = bestFloor(all, rates);
      card.floor = fl ? `${fmt(fl.price)} ${fl.currency}` : (card.floor || '-');
      card.mcap = mcapFromFloor(fl?.price ?? null, fl?.currency ?? null, c.supply, rates);
    }
  }));
  render();
}
const tnum = (x?: string) => { const m = (x || '').replace(/[$,]/g, '').match(/[\d.]+/); return m ? +m[0] : -1; };
const SORTS = [['featured', 'Featured'], ['volume', 'Volume'], ['floor', 'Floor'], ['newest', 'Newest']];
let q = '', sort = 'featured', showAll = false, chain = new URLSearchParams(location.search).get('chain') || ''; const LIMIT = 10;
// Chain filter. Bitcoin is not an EVM deployment chain in collections.json: its chip shows Ordinals collections (src/btcpage.ts).
let btcCards: string | null = null;
const chainChips = () => `<div class="chips hchips" role="group" aria-label="Filter by chain"><button class="chip ${chain ? '' : 'on'}" data-chain="">All chains</button>${Object.entries(chains).map(([k, c]) => `<button class="chip ${chain === k ? 'on' : ''}" data-chain="${k}"><img class="cl" src="/logos/${k}.svg" alt="">${esc(c.name)}</button>`).join('')}<button class="chip btcchip ${chain === 'bitcoin' ? 'on' : ''}" data-chain="bitcoin"><img class="cl" src="/logos/bitcoin.svg" alt="">Bitcoin<em>Ordinals</em></button>${SOLANA_ON ? '' : `<button class="chip solsoon" disabled title="${SOL_SOON}"><img class="cl" src="/logos/solana.svg" alt="">Solana<em>after program deploy</em></button>`}</div>`;
async function loadBtc() {
  const D = await import('./btc/data'); const [l, usd] = await Promise.all([D.featured(), D.btcUsd()]);
  btcCards = l.map(c => `<a class="ccard2 btcc" href="/btc/c/${esc(c.slug)}"><div class="cc2img">${c.icon ? `<img class="pix" src="${esc(c.icon)}" alt="" loading="lazy" onerror="this.onerror=null;this.outerHTML='&lt;iframe class=&quot;pix&quot; sandbox=&quot;allow-scripts&quot; scrolling=&quot;no&quot; src=&quot;'+this.src.replace('/content/','/preview/')+'&quot;&gt;&lt;/iframe&gt;'">` : ''}<span class="ftag btctag">Ordinals</span></div><div class="cc2body"><div class="ccname">${esc(c.name)}</div><div class="ccchains"><img class="cl" src="/logos/bitcoin.svg" title="Bitcoin" alt=""></div><div class="cc2stats"><div><span>Floor</span><b>${c.floor ? D.fmtBtc(c.floor) : '-'}</b></div><div><span>Floor USD</span><b>${c.floor && usd ? D.fmtUsd(c.floor, usd) : '-'}</b></div><div><span>Supply</span><b>${c.supply.toLocaleString()}</b></div><div><span>Listed</span><b>${c.listed}</b></div></div></div></a>`).join('');
  regrid();
}
function card(c: Card) {
  const img = c.banner ? esc(media(c.banner)) : (c.thumb || esc(media(c.logo)));
  // Sharks: bundled 3D poster is always the base image (never an empty src); the live 3D iframe is layered over it.
  if (c.slug === SHK.SHARKS_SLUG) return `<a class="ccard2 shkcard" href="/c/${esc(c.slug)}"><div class="cc2img" data-shk-card><img src="${SHK_POSTER}" alt="Sharks" width="384" height="384"></div>
   <div class="cc2body"><div class="ccname">${esc(c.name)}</div>
   <div class="ccchains">${c.chains.map(k => `<img class="cl" src="/logos/${k}.svg" title="${esc(chains[k]?.name)}" alt="">`).join('')}</div>
   <div class="cc2stats"><div><span>Floor</span><b>${esc(c.floor ?? '-')}</b></div><div><span>Volume</span><b>${esc(c.volume ?? '-')}</b></div><div><span>Owners</span><b>${esc(c.owners ?? '-')}</b></div><div title="Floor price × total supply"><span>Market cap</span><b>${esc(c.mcap ?? '-')}</b></div></div></div></a>`;
  return `<a class="ccard2" href="/c/${esc(c.slug)}"><div class="cc2img"><img src="${img}" alt="" loading="lazy" width="384" height="384">${c.featured ? '<span class="ftag">Featured</span>' : ''}</div>
   <div class="cc2body"><div class="ccname">${esc(c.name)}</div>
   <div class="ccchains">${c.chains.map(k => `<img class="cl" src="/logos/${k}.svg" title="${esc(chains[k]?.name)}" alt="">`).join('')}</div>
   <div class="cc2stats"><div><span>Floor</span><b>${esc(c.floor ?? '-')}</b></div><div><span>Volume</span><b>${esc(c.volume ?? '-')}</b></div><div><span>Owners</span><b>${esc(c.owners ?? '-')}</b></div><div title="Floor price × total supply"><span>Market cap</span><b>${esc(c.mcap ?? '-')}</b></div></div></div></a>`;
}
function visible() {
  let l = cards.map((c, i) => ({ c, i })).filter(({ c }) => c.name.toLowerCase().includes(q.toLowerCase()));
  if (sort === 'volume') l.sort((a, b) => tnum(b.c.volume) - tnum(a.c.volume));
  else if (sort === 'floor') l.sort((a, b) => tnum(b.c.floor) - tnum(a.c.floor));
  else if (sort === 'newest') l.sort((a, b) => b.i - a.i);
  else l.sort((a, b) => (+!!b.c.featured - +!!a.c.featured) || a.i - b.i);
  return l.map(x => x.c);
}
function gridHtml() {
  if (chain === 'bitcoin') { if (btcCards == null) { loadBtc().catch(() => { btcCards = '<p class="mut">Could not reach the Ordinals indexer.</p>'; regrid(); }); return '<p class="mut">Loading Bitcoin Ordinals…</p>'; }
    return `<div class="cgrid2">${btcCards}</div><div class="vall"><a class="obtn" href="/btc">Open Bitcoin Ordinals →</a></div>`; }
  const l = visible().filter(c => !chain || c.chains.includes(chain)); const shown = showAll ? l : l.slice(0, LIMIT);
  return `<div class="cgrid2">${shown.length ? shown.map(card).join('') : '<p class="mut">No collections match your search.</p>'}</div>${l.length > shown.length ? '<div class="vall"><button class="obtn" data-act="all">View all collections →</button></div>' : ''}`;
}
function render() {
  app.innerHTML = `${navHtml('home')}
  <header class="mshero"><picture><source srcset="${AV['brand/banner-900.webp']} 900w, ${AV['brand/banner-1500.webp']} 1500w, ${AV['brand/banner-2048.webp']} 2048w" type="image/webp" sizes="100vw"><img src="${AV['brand/banner-1500.jpg']}" alt="MultiSea" width="1500" height="502" fetchpriority="high"></picture></header>
  <section class="hero3"><p class="h3k">ONE PLATFORM</p><h1 class="h3t"><span>OMNI CHAIN</span><span class="grad">COLLECTIONS</span></h1>
   <p class="h3s">Browse, discover and trade NFT collections across all major blockchains in one place.</p>
   <div class="h3b"><a class="bbtn big" href="#collections" data-act="explore">Explore collections</a><a class="obtn big" href="/launchpad?tab=live">Minting</a></div></section>
  <section class="home2" id="collections">${is404 ? '<p class="soon">Page not found. Here are our collections:</p>' : ''}
   <div class="h2row"><div><h2>Collections</h2><p class="mut">Discover omni chain NFT collections from across all supported networks.</p></div><a class="obtn pill" href="/submit">+ Submit a collection</a></div>
   <div class="ctools"><label class="csearch"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-4-4"/></svg><input id="cq" type="search" placeholder="Search collections..." value="${esc(q)}"></label>
    <div class="csort" id="csort"><button type="button" class="csbtn" aria-haspopup="listbox" aria-expanded="false" aria-label="Sort collections"><span>${SORTS.find(x => x[0] === sort)![1]}</span><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg></button><ul class="csmenu" role="listbox" tabindex="-1" hidden>${SORTS.map(([v, t]) => `<li role="option" data-v="${v}" aria-selected="${sort === v}">${t}<i aria-hidden="true">✓</i></li>`).join('')}</ul></div></div>
   ${chainChips()}<div id="cgridwrap">${gridHtml()}</div>
   ${apiReady ? '' : '<p class="mut small">Community collections will appear here once the MultiSea API is online.</p>'}
  </section>
  <section class="chains"><p class="sechk">SUPPORTED CHAINS</p><h2 class="sech2">ALL MAJOR NETWORKS</h2><div class="chrow"><div class="chb"><span class="chc"><img src="/logos/abstract.svg" alt="" width="34" height="34"></span><span>Abstract</span></div><div class="chb"><span class="chc"><img src="/logos/ethereum.svg" alt="" width="34" height="34"></span><span>Ethereum</span></div><div class="chb"><span class="chc"><img src="/logos/base.svg" alt="" width="34" height="34"></span><span>Base</span></div><div class="chb"><span class="chc"><img src="/logos/bnb.svg" alt="" width="34" height="34"></span><span>BNB Chain</span></div><div class="chb"><span class="chc"><img src="/logos/apechain.svg" alt="" width="34" height="34"></span><span>ApeChain</span></div><div class="chb"><span class="chc"><img src="/logos/robinhood.svg" alt="" width="34" height="34"></span><span>Robinhood</span></div><a class="chb" href="/btc"><span class="chc"><img src="/logos/bitcoin.svg" alt="" width="34" height="34"></span><span>Bitcoin</span></a><div class="chb"><span class="chc"><img src="/logos/solana.svg" alt="" width="34" height="34"></span><span>Solana</span></div><a class="chb" href="/submit"><span class="chc more">···</span><span>… and more</span></a></div></section>
  <section class="feats2"><div class="feat"><svg viewBox="0 0 48 48" aria-hidden="true"><circle cx="24" cy="24" r="17"/><ellipse cx="24" cy="24" rx="7.5" ry="17"/><path d="M7 24h34M9.5 15h29M9.5 33h29M24 7v34"/></svg><h3>Omni Chain</h3><p>Access collections across all major blockchains in one place.</p></div><div class="feat"><svg viewBox="0 0 48 48" aria-hidden="true"><path d="M24 8 41 17 24 26 7 17Z"/><path d="M7 24l17 9 17-9"/><path d="M7 31l17 9 17-9"/></svg><h3>All Collections</h3><p>Browse, search and trade from multiple collections without leaving the platform.</p></div><div class="feat"><svg viewBox="0 0 48 48" aria-hidden="true"><path d="M27 5 11 27h12l-3 16 17-23H25Z"/></svg><h3>Fast &amp; Simple</h3><p>A seamless cross chain trading experience designed for collectors and traders.</p></div><div class="feat"><svg viewBox="0 0 48 48" aria-hidden="true"><path d="M24 5 39 11v11c0 10-6.5 17-15 21C15.5 39 9 32 9 22V11Z"/></svg><h3>Secure</h3><p>Powered by trusted blockchain technology and smart contracts across all supported networks.</p></div></section>
  <footer class="foot2"><a class="fbrand" href="/"><img src="${AV['brand/icon-64.webp']}" width="40" height="40" alt=""><span><b>Multi<i>Sea</i></b><small>multichain NFT collections</small></span></a><nav class="flinks"><a href="/#collections">Collections</a><a href="/submit">Submit</a></nav></footer>`;
  bindHome();
  placeSharksFrame();
}
function regrid() { const w = document.getElementById('cgridwrap'); if (w) w.innerHTML = gridHtml(); placeSharksFrame(); }
function bindSort(so: HTMLElement) {
  const btn = so.querySelector<HTMLButtonElement>('.csbtn')!, menu = so.querySelector<HTMLElement>('.csmenu')!, opts = [...menu.querySelectorAll<HTMLElement>('li')];
  let i = 0; const hi = (n: number) => { i = (n + opts.length) % opts.length; opts.forEach((o, k) => o.classList.toggle('hi', k === i)); };
  const close = (focus = false) => { menu.hidden = true; btn.setAttribute('aria-expanded', 'false'); document.removeEventListener('pointerdown', outside, true); if (focus) btn.focus(); };
  const outside = (e: Event) => { if (!so.contains(e.target as Node)) close(); };
  const open = () => { menu.hidden = false; btn.setAttribute('aria-expanded', 'true'); hi(Math.max(0, opts.findIndex(o => o.dataset.v === sort))); menu.focus(); document.addEventListener('pointerdown', outside, true); };
  const pick = (o: HTMLElement) => { sort = o.dataset.v!; opts.forEach(x => x.setAttribute('aria-selected', String(x === o))); btn.querySelector('span')!.textContent = o.textContent!.replace('✓', ''); close(true); regrid(); };
  btn.addEventListener('click', () => menu.hidden ? open() : close());
  btn.addEventListener('keydown', e => { if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); open(); } });
  menu.addEventListener('click', e => { const o = (e.target as HTMLElement).closest<HTMLElement>('li'); if (o) pick(o); });
  menu.addEventListener('keydown', e => {
    if (e.key === 'ArrowDown') hi(i + 1); else if (e.key === 'ArrowUp') hi(i - 1); else if (e.key === 'Home') hi(0); else if (e.key === 'End') hi(opts.length - 1);
    else if (e.key === 'Enter' || e.key === ' ') pick(opts[i]); else if (e.key === 'Escape' || e.key === 'Tab') { close(e.key === 'Escape'); if (e.key === 'Tab') return; } else return;
    e.preventDefault();
  });
}
function bindHome() {
  const qi = document.getElementById('cq') as HTMLInputElement | null; qi?.addEventListener('input', () => { q = qi.value; regrid(); });
  const so = document.getElementById('csort'); if (so) bindSort(so);
  app.querySelectorAll('.hchips [data-chain]').forEach(b => b.addEventListener('click', () => { chain = (b as HTMLElement).dataset.chain!; app.querySelectorAll('.hchips .chip').forEach(x => x.classList.toggle('on', x === b)); const u = new URL(location.href); chain ? u.searchParams.set('chain', chain) : u.searchParams.delete('chain'); history.replaceState(null, '', u); regrid(); }));
  app.querySelector('.home2')?.addEventListener('click', e => { if ((e.target as HTMLElement).closest('[data-act="all"]')) { showAll = true; regrid(); } });
  app.querySelector('[data-act="explore"]')?.addEventListener('click', e => { e.preventDefault(); document.getElementById('collections')?.scrollIntoView({ behavior: 'smooth' }); });
}
function applyHomeSnap(snap: { cards: Card[] } | null) {
  if (!snap?.cards?.length) return false;
  const have = new Set(cards.map(c => c.slug));
  for (const c of snap.cards) {
    const cur = cards.find(x => x.slug === c.slug);
    if (cur) { if (c.floor) cur.floor = c.floor; if (c.volume) cur.volume = c.volume; if (c.owners) cur.owners = c.owners; if (c.mcap) cur.mcap = c.mcap; if (c.logo) cur.logo = c.logo; if (c.banner) cur.banner = c.banner; }
    else if (!have.has(c.slug)) { cards.push(c); have.add(c.slug); }
  }
  return true;
}
async function fillDynCard(c: Card, sj: any, lj: any) {
  const s = sj?.stats || {}; const v = Object.values(s) as any[];
  c.owners = v.length ? v.reduce((a, x) => a + (x.num_owners || 0), 0).toLocaleString() : (c.owners || '-');
  const rates = await usdRates();
  const vol = volumeText(v, rates); if (v.length) c.volume = vol.text;
  const fromList = bestFloor(lj?.listings || [], rates);
  const fromStats = v.map(x => ({ price: x.floor_price, currency: x.floor_price_symbol || '' })).filter(x => x.price > 0 && x.currency);
  const fl = fromList || bestFloor(fromStats, rates);
  if (fl) c.floor = `${fmt(fl.price)} ${fl.currency}`;
  else if (!c.floor) c.floor = '-';
  c.mcap = mcapFromFloor(fl?.price ?? null, fl?.currency ?? null, c.supply || 0, rates);
}
// Sharks (LNFT), Robinhood Chain: frontend-known on-chain collection. The card shows a bundled poster of the live 3D
// Shark #1 render straight away, then the live on-chain 3D viewer fades in over it. Owners are counted from ownerOf.
const SHK_POSTER = '/sharks-cover.png';
const sharksCard: Card = { slug: SHK.SHARKS_SLUG, name: 'Sharks', chains: [SHK.SHARKS_CHAIN], supply: 30 };
let sharksFrame: HTMLIFrameElement | null = null;
let sharksBlob = '';
function placeSharksFrame() {
  const slot = document.querySelector<HTMLElement>('.cc2img[data-shk-card]');
  if (!slot || !sharksBlob) return;
  if (!sharksFrame) {
    const f = sharksFrame = document.createElement('iframe');
    f.className = 'shkcard3d'; f.title = 'Sharks live 3D'; f.tabIndex = -1; f.setAttribute('sandbox', 'allow-scripts'); f.setAttribute('aria-hidden', 'true');
    f.addEventListener('load', () => setTimeout(() => f.classList.add('in'), 400));
    f.src = sharksBlob;
  }
  if (sharksFrame.parentElement !== slot) slot.appendChild(sharksFrame);
}
const sharksCardLive = async () => {
  try { const m = await SHK.sharkMeta(1); if (m?.animation && !sharksBlob) sharksBlob = SHK.htmlBlobUrl(m.animation, { card: true }); } catch {}
  placeSharksFrame();
  const n = await SHK.sharksOwnerCount().catch(() => 0);
  if (n) { for (const c of cards) if (c.slug === SHK.SHARKS_SLUG) c.owners = n.toLocaleString(); sharksCard.owners = n.toLocaleString(); const b = document.querySelector('.ccard2.shkcard .cc2stats > div:nth-child(3) b'); if (b) b.textContent = sharksCard.owners; }
};
bindNav();
cards = await staticCards();
applyHomeSnap(await getHomeCache());
if (!cards.some(c => c.slug === SHK.SHARKS_SLUG)) cards.push(sharksCard);
sharksCardLive();
render(); liveStatic().catch(() => {});
onWallet(render); onSolanaFlag(render);
let homeLoaded = false;
const homeLoad = async () => {
  if (homeLoaded) return;
  try {
    const r = await fetch(API + '/collections');
    if (!r.ok) return; // keep cached community cards silently on 429 / 5xx
    const j = await r.json();
    for (const [slug, o] of Object.entries(j.overrides || {})) { const c = cards.find(x => x.slug === slug); if (c && o) Object.assign(c, { logo: (o as any).logo || c.logo, banner: (o as any).banner || c.banner }); }
    const staticSlugs = new Set(CFG.collections.map(c => c.slug));
    const liveDyn = (j.collections || []) as any[];
    const have = new Set(cards.map(x => x.slug));
    const dyn: Card[] = liveDyn.filter((c: any) => !have.has(c.slug)).map((c: any) => ({ slug: c.slug, name: c.name, logo: c.logo, banner: c.banner, chains: c.deployments.map((d: any) => d.chain), supply: Number(c.supply || (c.idEnd ? c.idEnd - (Number(c.idStart) || 1) + 1 : 0)) || undefined }));
    for (const c of liveDyn) { const cur = cards.find(x => x.slug === c.slug); if (cur && !staticSlugs.has(c.slug)) Object.assign(cur, { name: c.name, logo: c.logo || cur.logo, banner: c.banner || cur.banner, chains: c.deployments.map((d: any) => d.chain), supply: Number(c.supply || cur.supply || 0) || cur.supply }); }
    cards.push(...dyn); if (!cards.some(c => c.slug === SHK.SHARKS_SLUG)) cards.push(sharksCard); render(); placeSharksFrame();
    const market = j.market || {};
    await Promise.all([...cards.filter(c => !staticSlugs.has(c.slug) && c.slug !== SHK.SHARKS_SLUG)].map(async c => { try {
      let sj = market[c.slug]?.stats != null ? { stats: market[c.slug].stats } : null;
      let lj = market[c.slug]?.listings != null ? { listings: market[c.slug].listings } : null;
      // Only hit per-collection routes when the list response didn't already include a snapshot.
      if (!sj || !lj) {
        const [s, l] = await Promise.all([
          sj ? null : fetch(`${API}/os/${c.slug}/stats`).then(r => r.ok ? r.json() : null).catch(() => null),
          lj ? null : fetch(`${API}/os/${c.slug}/listings`).then(r => r.ok ? r.json() : null).catch(() => null),
        ]);
        if (s) sj = s; if (l) lj = l;
      }
      if (sj || lj) await fillDynCard(c, sj, lj);
    } catch {} }));
    render(); putHomeCache(cards).catch(() => {}); homeLoaded = true;
  } catch {}
};
checkApi().then(homeLoad); onApiUp(homeLoad);
