import { applyBridgeFlag } from './bridgeflag';
import AV from './assetv.json';
import APP from '../config/app.json';
// Shared MultiSea chrome: top bar, wallet button, helpers.
import { wallet, openConnect, openWalletMenu, walletLabel, API, apiReady, onWallet } from './wallet';
import { solNavHtml } from './solmenu';
export const esc = (s: any) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
export const media = (u?: string | null) => (!u ? '' : u.startsWith('/media/') ? API + u : u);
// Admin nav: shown only to the admin wallets / fee wallet (mirrors worker ADMIN_ADDRESSES + FEE_WALLET). UI hint only:
// /admin itself still requires a SIWE session checked by the Worker.
const ADMIN_NAV = new Set([...APP.adminAddresses, APP.feeWallet].map(a => a.toLowerCase()));
export const isAdminWallet = (a?: string | null) => !!a && ADMIN_NAV.has(a.toLowerCase());
const syncAdminNav = () => { const on = isAdminWallet(wallet.address); document.querySelectorAll<HTMLElement>('[data-admin-nav]').forEach(e => { e.hidden = !on; }); };
onWallet(syncAdminNav); // re-render-free: toggles every nav copy on connect / disconnect / account switch
const cartCount = () => { try { return JSON.parse(localStorage.getItem('multisea-cart') || '[]').length; } catch { return 0; } };
export function navHtml(active = '') {
  return `<nav class="top"><a class="brand" href="/"><img src="${AV['brand/icon-64.webp']}" srcset="${AV['brand/icon-64.webp']} 1x, ${AV['brand/icon-128.webp']} 2x" width="34" height="34" alt="MultiSea"><span>Multi<b>Sea</b></span></a>
  <div class="navl"><a href="/" class="${active === 'home' ? 'on' : ''}">Collections</a><a href="/launchpad" class="navlp ${active === 'launchpad' ? 'on' : ''}">Launchpad</a><a href="/btc" class="navbtc ${active === 'btc' ? 'on' : ''}"><img src="/logos/bitcoin.svg" width="15" height="15" alt="">Ordinals</a><a href="/bridge" data-bridge-flag hidden class="${active === 'bridge' ? 'on' : ''}">Bridge</a><a href="/list-collection" class="navlc ${active === 'list' ? 'on' : ''}">List your collection</a><a href="/submit" class="navsub ${active === 'submit' ? 'on' : ''}">Submit</a><a href="/admin" class="navadm ${active === 'admin' ? 'on' : ''}" data-admin-nav ${isAdminWallet(wallet.address) ? '' : 'hidden'}>Admin</a>
  <details class="navmore ${['quests', 'bundles', 'referrals', 'revshare', 'cart', 'admin'].includes(active) ? 'on' : ''}"><summary>More</summary><div class="navmenu">
   <a href="/list-collection" class="navm"><b>List your collection</b><span>For creators</span></a>
   <a href="/launchpad" class="${active === 'launchpad' ? 'on' : ''}"><b>🚀 Launchpad</b><span>Mint new drops · create your own</span></a>
   <a href="/btc" class="${active === 'btc' ? 'on' : ''}"><b>₿ Bitcoin Ordinals</b><span>Browse, buy &amp; sell with BTC</span></a>
   <a href="/btc/me"><b>My Ordinals</b><span>Your inscriptions &amp; BTC listings</span></a>
   <a href="/quests" class="${active === 'quests' ? 'on' : ''}"><b>Quests</b><span>Chain badges + rare free mint</span></a>
   <a href="/bundles" class="${active === 'bundles' ? 'on' : ''}"><b>Bundles</b><span>Sell many NFTs as one</span></a>
   <a href="/cart" class="${active === 'cart' ? 'on' : ''}"><b>Cart</b><span>Multi-chain checkout</span></a>
   <a href="/referrals" class="${active === 'referrals' ? 'on' : ''}"><b>Referrals</b><span>Earn from friends' buys</span></a>
   <a href="/revenue-share" class="${active === 'revshare' ? 'on' : ''}"><b>Revenue share</b><span>Holder rewards</span></a>
   <a href="/admin" class="${active === 'admin' ? 'on' : ''}" data-admin-nav ${isAdminWallet(wallet.address) ? '' : 'hidden'}><b>Admin</b><span>Review submissions &amp; fees</span></a></div></details></div>
  <div class="navr"><a class="cartbtn" href="/cart" title="Cart" aria-label="Cart"><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 4h2l2.4 11.2a2 2 0 0 0 2 1.6h7.7a2 2 0 0 0 2-1.5L21 8H6.2"/><circle cx="10" cy="20" r="1.4"/><circle cx="17" cy="20" r="1.4"/></svg><span data-cartn ${cartCount() ? '' : 'hidden'}>${cartCount()}</span></a>${solNavHtml()}<button class="wbtn ${wallet.address ? 'on' : ''}" data-act="wallet">${wallet.address ? '<span class="wdot on"></span>' : ''}${walletLabel()}</button></div></nav>`;
}
let bound = false;
// First-touch referral: after /r/<code>, ask the connected wallet to link (one free SIWE signature). Permanent server-side.
async function refPrompt() {
  const raw = localStorage.getItem('multisea-ref'); if (!raw || !wallet.address) return;
  if (localStorage.getItem('multisea-ref:done:' + wallet.address.toLowerCase()) || document.querySelector('.reftoast')) return;
  let code = ''; try { code = JSON.parse(raw).code; } catch { return; }
  const t = document.createElement('div'); t.className = 'reftoast';
  t.innerHTML = `<span>You were invited to MultiSea <span class="mono">/r/${esc(code)}</span>. Link your wallet to your inviter (free signature).</span><button class="bbtn sm" data-ref="go">Link</button><button class="x sm" data-ref="no">✕</button>`;
  document.body.appendChild(t);
  t.addEventListener('click', async e => {
    const a = (e.target as HTMLElement).dataset.ref; const addr = wallet.address!.toLowerCase();
    if (a === 'no') { t.remove(); return; }
    if (a === 'go') { try { const { api } = await import('./auth'); const r = await api('/ref/bind', { auth: true, body: { code } }); localStorage.setItem('multisea-ref:done:' + addr, '1'); t.innerHTML = `<span class="ok">✓ ${r.bound ? 'Linked to your inviter.' : esc(r.note || 'Already linked.')}</span>`; setTimeout(() => t.remove(), 3000); }
      catch (err: any) { if (/yourself|already|unknown/i.test(err.message)) localStorage.setItem('multisea-ref:done:' + addr, '1'); t.innerHTML = `<span class="err">${esc(err.message)}</span>`; setTimeout(() => t.remove(), 4000); } }
  });
}
export function bindNav(onDisconnect?: () => void) {
  applyBridgeFlag(); syncAdminNav(); import('./names').then(n => n.autoNames());
  if (bound) return; bound = true;
  onWallet(() => { refPrompt(); }); setTimeout(refPrompt, 800);
  document.addEventListener('click', e => { const d = document.querySelector('details.navmore[open]'); if (d && !d.contains(e.target as Node)) d.removeAttribute('open'); });
  document.addEventListener('click', e => {
    const b = (e.target as HTMLElement).closest('[data-act="wallet"]'); if (!b) return;
    e.preventDefault(); e.stopPropagation();
    if (wallet.address) openWalletMenu(onDisconnect); else openConnect();
  }, true);
}
export const soon = (what = 'This') => `<div class="soon">${esc(what)} couldn't reach the MultiSea API. Check ad-blockers or privacy extensions (allow api.multisea.io) and your connection. <a href="" onclick="location.reload();return false">Retry</a></div>`;
export { apiReady };

// Live USD rates: Worker /rates (CoinGecko, Coinbase fallback), then the same sources from the browser.
// Cached 5 min in sessionStorage. A last-good cached copy is reused if every fetch fails (marked stale).
export { type UsdPx, type UsdRates, USD_CACHE_MS, unitRate, priceInUsd, priceInEth, bestFloor, mcapUsd, mcapFromFloor, volumeText, usdTitle } from './usd';
import { type UsdRates, USD_CACHE_MS } from './usd';
const CACHE_KEY = 'multisea-usd3';
let _ur: { t: number; p: Promise<UsdRates> } | null = null;

function readUsdCache(maxAge: number): { t: number; r: UsdRates } | null {
  try {
    const c = JSON.parse(sessionStorage.getItem(CACHE_KEY) || 'null');
    if (c?.r && typeof c.t === 'number' && Date.now() - c.t < maxAge) return c;
  } catch {}
  return null;
}

async function pullUsdRates(): Promise<UsdRates | null> {
  try {
    const j = await fetch(`${API}/rates`).then(r => r.ok ? r.json() : null);
    if (j?.ETH > 0 && j?.APE > 0) return { ETH: j.ETH, APE: j.APE, BNB: j.BNB || null, SOL: j.SOL || null, at: j.at, source: j.source, stale: !!j.stale };
  } catch {}
  try {
    const j = await fetch('https://api.coingecko.com/api/v3/simple/price?ids=ethereum,apecoin,binancecoin,solana&vs_currencies=usd').then(r => r.json());
    const r: UsdRates = { ETH: j?.ethereum?.usd || null, APE: j?.apecoin?.usd || null, BNB: j?.binancecoin?.usd || null, SOL: j?.solana?.usd || null, source: 'coingecko' };
    if (r.ETH && r.APE) return r;
  } catch {}
  try {
    const cb = async (s: string) => +(await fetch(`https://api.coinbase.com/v2/prices/${s}-USD/spot`).then(r => r.json()))?.data?.amount || null;
    const [ETH, APE, BNB, SOL] = await Promise.all(['ETH', 'APE', 'BNB', 'SOL'].map(s => cb(s).catch(() => null)));
    if (ETH && APE) return { ETH, APE, BNB, SOL, source: 'coinbase' };
  } catch {}
  return null;
}

export function usdRates(): Promise<UsdRates> {
  if (_ur && Date.now() - _ur.t < USD_CACHE_MS) return _ur.p;
  const p = (async () => {
    const fresh = readUsdCache(USD_CACHE_MS);
    if (fresh) return { ...fresh.r, stale: !!fresh.r.stale };
    const r = await pullUsdRates();
    if (r && r.ETH && r.APE) {
      try { sessionStorage.setItem(CACHE_KEY, JSON.stringify({ t: Date.now(), r })); } catch {}
      return r;
    }
    const old = readUsdCache(Number.POSITIVE_INFINITY);
    if (old) return { ...old.r, stale: true };
    return { ETH: null, APE: null, BNB: null, SOL: null, stale: true };
  })();
  _ur = { t: Date.now(), p };
  return p;
}
export function ethUsdRate(): Promise<number | null> { return usdRates().then(r => r.ETH); }
export const mcapStatHtml = (v: string) => `<div class="stat tip mcap"><b>${v}</b><span>Market cap ⓘ</span><div class="tipbox"><div class="tipnote">Floor price × total supply</div></div></div>`;
