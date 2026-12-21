// Wallet connect (EIP-6963 discovery + window.ethereum fallback) and OpenSea buy flow via the multisea Worker.
import { createWalletClient, createPublicClient, custom, http, fallback, defineChain, parseAbiItem, encodeFunctionData, concat, formatUnits, type Hex, type Chain as VChain } from 'viem';
import CFG from '../config/collections.json';
import APP from '../config/app.json';
import { embeddedConfigured } from './embedded';
import { unauthorized, authHint, unlockAccount, switchOrAddChain, POPUP_BLOCKED } from './walletauth';
export { unauthorized, authHint };
import { sol, connectSolWallet } from './solconnect';
import { solConnectSection, bindSolConnectSection, solMenuBlock, openSolMenu, initSol } from './solmenu';
import { nftNameHtml, nftTitle } from './nftname';
import { PHANTOM_RDNS, PHANTOM_NAME, PHANTOM_ICON, PHANTOM_DOWNLOAD, phantomEvmProvider, isPhantomEntry, isMobileDevice, inPhantomBrowser, inAppWebView, phantomBrowseLink, guardPhantomProvider, isPhantomChainError } from './phantom';
import { CBW_NAME, CBS_NAME, type CbKind, offerCoinbaseSdk, preloadCoinbase, prepareCoinbaseConnect, rdnsForKind, nameForKind, kindFromRdns, restoreKind } from './coinbase';

type P6963 = { info: { uuid: string; name: string; icon: string; rdns: string }; provider: any };
type ChainCfg = { rpcs?: string[]; name: string; chainId: number; rpc: string; native: string; openseaSlug: string | null; explorer: string };
const chains = CFG.chains as Record<string, ChainCfg>;
export const API: string = (import.meta.env.VITE_API_BASE as string) || APP.apiBase || '';
export const wallet = { address: null as string | null, provider: null as any, name: '' };
export let apiReady = false;
export let apiFeatures: string[] = [];
const listeners: (() => void)[] = [];
export const onWallet = (f: () => void) => listeners.push(f);
const emit = () => listeners.forEach(f => f());
const short = (a: string) => a.slice(0, 6) + '…' + a.slice(-4);
export const esc = (s: any) => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));

// ---- API health. Optimistic: features that are live render enabled; a real error only shows if the action itself fails.
// /health is retried with backoff (3 tries over ~15s), then re-checked on window focus / back online.
export let apiReachable: boolean | null = null;
const LIVE_FEATURES = ['buy', 'siwe', 'submit', 'admin', 'edit', 'sell', 'native', 'media', 'launchpad'];
apiReady = !!API; apiFeatures = API ? [...LIVE_FEATURES] : [];
const upListeners: (() => void)[] = [];
export const onApiUp = (f: () => void) => { upListeners.push(f); };
let inflight: Promise<boolean> | null = null; let rechecking = false;
async function probe(timeout: number) {
  const ac = new AbortController(); const t = setTimeout(() => ac.abort(), timeout);
  try { const r = await fetch(API + '/health', { signal: ac.signal, cache: 'no-store' }); if (!r.ok) return false; const j = await r.json().catch(() => ({})); if (Array.isArray(j.features) && j.features.length) apiFeatures = j.features; return true; }
  catch { return false; } finally { clearTimeout(t); }
}
export function checkApi(): Promise<boolean> {
  if (!API) return Promise.resolve(false);
  if (inflight) return inflight;
  inflight = (async () => {
    const was = apiReachable;
    for (const [i, t] of [5000, 5000, 6000].entries()) { if (i) await new Promise(r => setTimeout(r, i * 1500)); if (await probe(t)) { apiReachable = true; break; } apiReachable = false; }
    if (!apiReachable) { console.warn('[MultiSea] API /health unreachable (ad-blocker or network?). Actions stay enabled; will re-check on focus.'); armRecheck(); }
    emit(); if (apiReachable && was === false) upListeners.forEach(f => { try { f(); } catch {} });
    inflight = null; return !!apiReachable;
  })();
  return inflight;
}
function armRecheck() {
  if (rechecking) return; rechecking = true;
  const go = () => { if (apiReachable) return; checkApi(); };
  window.addEventListener('focus', go); window.addEventListener('online', go); document.addEventListener('visibilitychange', () => { if (!document.hidden) go(); });
}
export const API_DOWN_MSG = "Couldn't reach MultiSea. Check ad-blockers or privacy extensions (allow api.multisea.io) and your connection, then try again.";

// ---- EIP-6963 discovery ----
const found = new Map<string, P6963>();
// Silent reconnect across page loads (MultiSea uses full-page navigation): remember the wallet's rdns, use eth_accounts (no prompt).
const LAST = 'multisea-wallet';
async function tryRestore(p: P6963) {
  if (wallet.address || localStorage.getItem(LAST) !== p.info.rdns) return;
  try { const a: string[] = await p.provider.request({ method: 'eth_accounts' }); if (a?.[0]) { wallet.address = a[0]; wallet.provider = guardPhantomProvider(p.provider, p.info.name); wallet.name = p.info.name; p.provider.on?.('accountsChanged', (x: string[]) => { wallet.address = x[0] || null; emit(); }); emit(); } } catch {}
}
window.addEventListener('eip6963:announceProvider', (e: any) => { found.set(e.detail.info.uuid, e.detail); tryRestore(e.detail); });
// Embedded (social) wallet: restore silently if that's what the user signed in with last time.
export function setWallet(address: string, provider: any, name: string, rdns: string) {
  wallet.address = address; wallet.provider = guardPhantomProvider(provider, name); wallet.name = name; localStorage.setItem(LAST, rdns);
  provider.on?.('accountsChanged', (a: string[]) => { wallet.address = a[0] || null; emit(); }); emit();
}
// Embedded (social) wallet: restore if that's what the user signed in with last time, or if thirdweb
// just redirected back with a login result (mobile). Failures after a redirect are shown, not swallowed.
if (embeddedConfigured && (localStorage.getItem(LAST) === 'embedded' || /[?&#]authResult=|[?&]authCookie=/.test(location.search + location.hash))) {
  const back = /[?&#]authResult=|[?&]authCookie=/.test(location.search + location.hash);
  import('./embedded').then(m => m.restoreSocial())
    .then(r => { if (r) { if (!wallet.address) setWallet(r.address, r.provider, r.name, 'embedded'); } else if (back) throw new Error('Sign-in did not complete. Please try again.'); })
    .catch(e => { console.error('[social sign-in]', e); if (back) { localStorage.removeItem(LAST); overlay(`<h3>Sign-in failed</h3><p class="err">${esc(e?.message || String(e))}</p><button class="bbtn mx">Close</button>`); } });
}
window.dispatchEvent(new Event('eip6963:requestProvider'));
function providers(): P6963[] {
  const list = [...found.values()];
  const eth = (window as any).ethereum;
  // Legacy fallback (no EIP-6963 announcements): window.ethereum, labeled by what it is.
  if (!list.length && eth) {
    const isPh = !!eth.isPhantom || eth === (window as any).phantom?.ethereum;
    list.push({ info: { uuid: 'injected', name: isPh ? PHANTOM_NAME : eth.isMetaMask ? 'MetaMask' : eth.isCoinbaseWallet ? 'Coinbase Wallet' : 'Browser wallet', icon: isPh ? PHANTOM_ICON : '', rdns: isPh ? PHANTOM_RDNS : 'injected' }, provider: eth });
  }
  // Phantom fallback: window.phantom.ethereum / window.ethereum(.providers) isPhantom, even when MetaMask owns window.ethereum. Never duplicated.
  const ph = phantomEvmProvider();
  if (ph && !list.some(p => isPhantomEntry(p) || p.provider === ph)) list.push({ info: { uuid: 'phantom-injected', name: PHANTOM_NAME, icon: PHANTOM_ICON, rdns: PHANTOM_RDNS }, provider: ph });
  // Inside Phantom's mobile browser Phantom goes first.
  if (inPhantomBrowser()) list.sort((a, b) => +isPhantomEntry(b) - +isPhantomEntry(a));
  return list;
}
// Legacy Phantom (no EIP-6963 announce) silent restore across page loads.
setTimeout(() => {
  if (wallet.address || localStorage.getItem(LAST) !== PHANTOM_RDNS || [...found.values()].some(isPhantomEntry)) return;
  const ph = phantomEvmProvider(); if (ph) tryRestore({ info: { uuid: 'phantom-injected', name: PHANTOM_NAME, icon: PHANTOM_ICON, rdns: PHANTOM_RDNS }, provider: ph });
}, 400);
const isMobile = () => isMobileDevice(); // phones + iPadOS (desktop UA with touch)

export function overlay(html: string) {
  document.querySelector('.wov')?.remove();
  const m = document.createElement('div'); m.className = 'modal wov';
  m.innerHTML = `<div class="wbox"><button class="x mx">✕</button>${html}</div>`;
  m.addEventListener('click', e => { if (e.target === m || (e.target as HTMLElement).classList.contains('mx')) m.remove(); });
  document.body.appendChild(m); return m;
}

function useCoinbase(p: any, address: string, kind: CbKind, remember = true) {
  wallet.address = address; wallet.provider = p; wallet.name = nameForKind(kind); if (remember) localStorage.setItem(LAST, rdnsForKind(kind)); // restore keeps the stored option value
  p.on?.('accountsChanged', (a: string[]) => { wallet.address = a?.[0] || null; emit(); });
  p.on?.('disconnect', () => { if (wallet.provider === p) { wallet.address = null; wallet.provider = null; localStorage.removeItem(LAST); emit(); } });
}
// Coinbase Wallet (SDK) restore: the page may reload while the wallet app is open (mobile), so reconnect silently from the SDK's stored session.
if (kindFromRdns(localStorage.getItem(LAST))) {
  const kind = restoreKind(localStorage.getItem(LAST))!; // same Coinbase option the user picked (legacy sessions follow the SDK's stored signer)
  import('./coinbase').then(async m => {
    const p = await m.coinbaseProvider(kind);
    const a: string[] = await p.request({ method: 'eth_accounts' });
    if (a?.[0] && !wallet.address) { useCoinbase(p, a[0], kind, false); emit(); } else if (!a?.[0] && kindFromRdns(localStorage.getItem(LAST))) localStorage.removeItem(LAST);
  }).catch(() => { if (kindFromRdns(localStorage.getItem(LAST))) localStorage.removeItem(LAST); });
}
export function openConnect() {
  window.dispatchEvent(new Event('eip6963:requestProvider'));
  setTimeout(() => {
    const list = providers();
    const here = location.href.replace(/^https?:\/\//, '');
    const phBrowser = inPhantomBrowser(); // Phantom's own mobile browser: only Phantom (no Coinbase / MetaMask app clutter)
    const cbSdk = !phBrowser && offerCoinbaseSdk(list, isMobile());
    const phImg = `<img src="${PHANTOM_ICON}" alt="">`;
    const hasPhantom = list.some(isPhantomEntry);
    const inApp = inAppWebView();
    // Mobile, Phantom not injected: Phantom directly in the EVM list via its https browse universal link (a real <a>, no target=_blank).
    const phMobile = isMobile() && !phBrowser && !hasPhantom ? `<a class="wopt" data-ph="open" href="${esc(phantomBrowseLink())}" rel="noopener noreferrer">${phImg}Phantom<span class="r m" style="margin-left:auto;font-size:11px">Open app</span></a>
      <div class="phhelp small" data-ph="help"${inApp ? '' : ' hidden'}><span class="mut">${inApp ? "This app's built-in browser may not open wallet apps (you may see &quot;No apps can perform this action&quot;). " : "Phantom didn't open? "}Copy this page's link, then open Phantom, go to its Browser tab and paste it.</span>
        <button type="button" class="bbtn ghost sm" data-ph="copy">Copy link for Phantom</button><span class="phcopied ok small" data-ph="copied" hidden></span></div>` : '';
    // Desktop, Phantom not installed: install link.
    const phDesktop = !isMobile() && !hasPhantom ? `<a class="wopt" href="${PHANTOM_DOWNLOAD}" target="_blank" rel="noopener noreferrer">${phImg}Phantom<span class="r m" style="margin-left:auto;font-size:11px">Install</span></a>` : '';
    const deep = phBrowser ? '' : `<div class="gh">Open in a wallet app</div>
      <a class="wopt" href="https://metamask.app.link/dapp/${here}"><img src="/logos/metamask.svg" alt="">MetaMask app</a>`;
    const m = overlay(`<h3>Connect wallet</h3>
      <div class="gh">New to crypto? Sign in</div>
      <div class="socials"><button class="wopt soc" data-social="x"><span class="sico">𝕏</span>Sign in with X</button><button class="wopt soc" data-social="google"><span class="sico g">G</span>Sign in with Google</button></div>
      ${embeddedConfigured ? '<p class="mut small">Creates a free embedded wallet for you. No seed phrase, works on every MultiSea chain.</p>' : '<p class="setup small"><b>Setup needed (admin):</b> add a thirdweb Client ID as <code>VITE_THIRDWEB_CLIENT_ID</code> to enable social sign-in.</p>'}
      <div class="gh">Or connect a wallet</div>
      ${list.length ? list.map(p => `<button class="wopt" data-uuid="${esc(p.info.uuid)}">${p.info.icon ? `<img src="${esc(p.info.icon)}" alt="">` : '<span class="wdot"></span>'}${esc(p.info.name)}</button>`).join('') : phBrowser ? '' : `<p class="mut">No browser wallet detected${isMobile() ? '. Open this page in your wallet app (Phantom or MetaMask), or use Coinbase Wallet below:' : '. Install Phantom, MetaMask, Rabby, Coinbase Wallet or OKX.'}</p>`}
      ${phMobile}${phDesktop}
      ${cbSdk ? `<button class="wopt" data-cbw="eoa"><img src="/logos/coinbase.svg" alt="">${CBW_NAME}</button><button class="wopt" data-cbw="smart"><img src="/logos/coinbase.svg" alt="">${CBS_NAME}</button>` : ''}
      ${isMobile() || !list.length ? deep : ''}
      ${solConnectSection()}`);
    bindSolConnectSection(m);
    if (embeddedConfigured) import('./embedded').then(x => x.preloadSocial());
    m.querySelectorAll('[data-social]').forEach(b => b.addEventListener('click', async () => {
      const s = (b as HTMLElement).dataset.social as 'x' | 'google'; m.querySelector('.err')?.remove();
      if (!embeddedConfigured) { (m.querySelector('.socials') as HTMLElement).insertAdjacentHTML('afterend', `<p class="err">Social sign-in isn't enabled yet. Admin: create a thirdweb project, enable X + Google auth and set VITE_THIRDWEB_CLIENT_ID.</p>`); return; }
      (b as HTMLElement).innerHTML = '<span class="spin"></span> Opening ' + (s === 'x' ? 'X' : 'Google') + '…';
      localStorage.setItem(LAST, 'embedded'); // so a mobile redirect round-trip restores the session
      try { const r = await (await import('./embedded')).connectSocial(s); m.remove(); setWallet(r.address, r.provider, r.name, 'embedded'); }
      catch (e: any) { localStorage.removeItem(LAST); (m.querySelector('.socials') as HTMLElement).insertAdjacentHTML('afterend', `<p class="err">${esc(e?.message || e)}</p>`); (b as HTMLElement).textContent = s === 'x' ? 'Sign in with X' : 'Sign in with Google'; }
    }));
    const copyBtn = m.querySelector<HTMLElement>('[data-ph=copy]');
    copyBtn?.addEventListener('click', async () => {
      const url = location.href; let ok = false;
      try { await navigator.clipboard.writeText(url); ok = true; } catch {
        try { const t = document.createElement('textarea'); t.value = url; t.setAttribute('readonly', ''); t.style.position = 'fixed'; t.style.opacity = '0'; document.body.appendChild(t); t.select(); ok = document.execCommand('copy'); t.remove(); } catch {}
      }
      const out = m.querySelector<HTMLElement>('[data-ph=copied]'); if (out) { out.hidden = false; out.textContent = ok ? "Copied! Paste in Phantom's browser tab" : 'Copy failed. Long-press the address bar to copy the link.'; }
    });
    // Outside restricted in-app browsers, still reveal the copy helper if the Phantom app did not take over (page stays visible).
    m.querySelector<HTMLElement>('[data-ph=open]')?.addEventListener('click', () => { setTimeout(() => { const h = m.querySelector<HTMLElement>('[data-ph=help]'); if (h && !document.hidden) h.hidden = false; }, 2500); });
    m.querySelectorAll('[data-uuid]').forEach(b => b.addEventListener('click', async () => {
      const p = list.find(x => x.info.uuid === (b as HTMLElement).dataset.uuid)!;
      try {
        const accts: string[] = await p.provider.request({ method: 'eth_requestAccounts' });
        wallet.address = accts[0]; wallet.provider = guardPhantomProvider(p.provider, p.info.name); wallet.name = p.info.name; localStorage.setItem(LAST, p.info.rdns);
        p.provider.on?.('accountsChanged', (a: string[]) => { wallet.address = a[0] || null; emit(); });
        m.remove(); emit();
        // One Phantom connect for both sides: also connect Phantom's Solana account when available. Never blocks or fails the EVM connect.
        if (isPhantomEntry(p) && !sol.address && (window as any).phantom?.solana) connectSolWallet('phantom').catch(() => {});
      } catch (e: any) { (m.querySelector('h3') as HTMLElement).insertAdjacentHTML('afterend', `<p class="err">${esc(e?.code === 4001 ? 'Connection rejected in wallet.' : e?.message || e)}</p>`); }
    }));
    // Coinbase Wallet through its SDK: the wallet returns the user to THIS browser (no in-app browser hop). The provider is preloaded so the click opens it immediately.
    if (cbSdk) preloadCoinbase();
    m.querySelectorAll<HTMLElement>('[data-cbw]').forEach(btn => btn.addEventListener('click', async () => {
      const kind = btn.dataset.cbw as CbKind; // 'eoa' = Coinbase Wallet app, 'smart' = Coinbase Smart Wallet
      m.querySelector('.err')?.remove();
      try {
        const cb = await import('./coinbase');
        cb.prepareCoinbaseConnect(kind); // drop the other Coinbase option's stored SDK session, so this option gets its own address
        const p = await cb.coinbaseProvider(kind);
        const accts: string[] = await p.request({ method: 'eth_requestAccounts' });
        if (!accts?.[0]) throw new Error('Coinbase Wallet did not share an address.');
        useCoinbase(p, accts[0], kind); m.remove(); emit();
      } catch (e: any) { (m.querySelector('h3') as HTMLElement).insertAdjacentHTML('afterend', `<p class="err">${esc(e?.code === 4001 || /reject|denied|closed/i.test(e?.message || '') ? 'Connection cancelled in Coinbase Wallet.' : /pop.?up window failed to open/i.test(e?.message || '') ? POPUP_BLOCKED : e?.message || e)}</p>`); }
    }));
  }, 150);
}
/** Compact connected-wallet menu; wallet actions live on the owner profile. */
export function openWalletMenu(onDisconnect?: () => void) {
  if (!wallet.address) return sol.address ? openSolMenu() : openConnect();
  const m = overlay(`<h3>${esc(wallet.name || 'Wallet')}</h3><p class="mut" style="word-break:break-all"><span data-addr="${esc(wallet.address)}">${esc(wallet.address)}</span></p>
    <div data-wm="bal" class="wbalbox"><span class="mut small"><span class="spin"></span> Loading balance…</span></div>
    <div style="display:grid;gap:10px;margin-top:14px">
      <a class="bbtn ghost" href="/u/${esc(wallet.address.toLowerCase())}">My profile</a><a class="bbtn ghost" href="/me/profile">Edit profile</a><a class="bbtn ghost" href="/my-packs">My packs</a><a class="bbtn ghost" href="/holders">Holder area</a>
      <button class="bbtn ghost" data-wm="switch">Switch EVM wallet</button><button class="bbtn ghost" data-wm="out">Disconnect</button></div>`);
  m.querySelector('[data-wm=out]')!.addEventListener('click', () => { m.remove(); disconnect(); onDisconnect?.(); });
  // Switch EVM wallet: open the connect window (EVM wallets + Coinbase + social sign-in) without disconnecting first. The Solana wallet stays connected.
  m.querySelector('[data-wm=switch]')!.addEventListener('click', () => { m.remove(); openConnect(); });
  const addr = wallet.address, box = m.querySelector('[data-wm=bal]') as HTMLElement;
  import('./walletbal').then(b => b.balancesHtml(addr)).then(h => { if (wallet.address === addr) box.innerHTML = h; })
    .catch(() => { box.innerHTML = '<p class="err small">Couldn’t read balances right now. Close and reopen to retry.</p>'; });
  solMenuBlock(m);
}
initSol(); // Solana (add-only): restore the last Solana wallet, nav button, Google/X Solana return
export function openKeyExport() {
  if (!wallet.provider?.isMultiSeaEmbedded) return;
  const m = overlay(`<h3>Export private key</h3>
    <div class="err" style="background:#2a0f0f;border:1px solid #6b1d1d;border-radius:12px;padding:12px;line-height:1.45">
      <b>⚠️ Warning: anyone with this key fully controls your wallet and everything in it.</b><br>
      Never share it, paste it into a website, or send it to anyone, including MultiSea support. MultiSea will never ask for it.
      The key is shown only inside thirdweb's secure window below; MultiSea never sees or stores it.</div>
    <label style="display:flex;gap:8px;align-items:flex-start;margin:14px 0"><input type="checkbox" data-wm="ok"> <span>I understand. I'm in a private place and will store the key safely.</span></label>
    <button class="bbtn" data-wm="reveal" disabled>Continue to reveal</button><div data-wm="host" style="margin-top:12px"></div>`);
  const ok = m.querySelector('[data-wm=ok]') as HTMLInputElement, btn = m.querySelector('[data-wm=reveal]') as HTMLButtonElement, host = m.querySelector('[data-wm=host]') as HTMLElement;
  ok.addEventListener('change', () => { btn.disabled = !ok.checked; });
  btn.addEventListener('click', () => {
    btn.remove(); ok.disabled = true; host.innerHTML = '<div class="mut"><span class="spin"></span> Opening thirdweb export…</div>';
    import('./embedded').then(e => { host.innerHTML = ''; const off = e.mountKeyExport(host, msg => { host.innerHTML = `<p class="err">${esc(msg)}</p>`; });
      new MutationObserver((_, o) => { if (!m.isConnected) { off(); o.disconnect(); } }).observe(document.body, { childList: true }); })
      .catch(err => { host.innerHTML = `<p class="err">Could not open export: ${esc(err?.message || String(err))}</p>`; });
  });
}
export function disconnect() { if (localStorage.getItem(LAST) === 'embedded') import('./embedded').then(m => m.logoutSocial()); const cbKind = restoreKind(localStorage.getItem(LAST)); if (cbKind) import('./coinbase').then(m => m.coinbaseProvider(cbKind)).then(p => p.disconnect?.()).catch(() => {}); localStorage.removeItem(LAST); wallet.address = null; wallet.provider = null; emit(); }
export const walletLabel = () => (wallet.address ? `<span data-addr="${wallet.address}">${short(wallet.address)}</span>` : 'Connect wallet');

// ---- chains ----
const byOs: Record<string, string> = {}; Object.entries(chains).forEach(([k, c]) => { if (c.openseaSlug) byOs[c.openseaSlug] = k; });
export function vchain(k: string): VChain {
  const c = chains[k];
  return defineChain({ id: c.chainId, name: c.name, nativeCurrency: { name: c.native, symbol: c.native, decimals: 18 }, rpcUrls: { default: { http: [c.rpc] } }, blockExplorers: { default: { name: 'Explorer', url: c.explorer } } });
}
// Browser chain reads: MultiSea Worker RPC proxy (server-side fallback across public RPCs) first, then the public RPCs
// directly, then the connected wallet's own provider when it is on that chain. Retries on each.
const readCache: Record<string, any> = {};
export function readClient(k: string) {
  if (readCache[k]) return readCache[k];
  const c = chains[k]; const direct: string[] = c.rpcs?.length ? c.rpcs : [c.rpc];
  const viaWallet = custom({ async request(a: any) {
    if (!wallet.provider) throw new Error('no wallet');
    if (parseInt(await wallet.provider.request({ method: 'eth_chainId' }), 16) !== c.chainId) throw new Error('wallet on another chain');
    try { return await wallet.provider.request(a); } catch (e: any) { if (e?.code === 3 || /revert/i.test(e?.message || '')) throw e; throw new Error('RPC Request failed (wallet provider): ' + (e?.message || e)); }
  } }, { retryCount: 0 });
  return (readCache[k] = createPublicClient({ chain: vchain(k), transport: fallback([http(`${API}/rpc/${k}`, { timeout: 15_000, retryCount: 2, retryDelay: 400 }), ...direct.slice(0, 3).map(u => http(u, { timeout: 10_000, retryCount: 1 })), viaWallet]) }));
}
// Bulk reads (big multicalls, e.g. ownerOf sweeps): public RPCs only. They exceed the Worker proxy's 64 KB body cap and
// would count toward the visitor's per-IP Worker rate limit, which listings / buy checks share.
const bulkCache: Record<string, any> = {};
export function bulkClient(k: string) {
  if (bulkCache[k]) return bulkCache[k];
  const c = chains[k]; const direct: string[] = c.rpcs?.length ? c.rpcs : [c.rpc];
  return (bulkCache[k] = createPublicClient({ chain: vchain(k), transport: fallback(direct.slice(0, 3).map(u => http(u, { timeout: 15_000, retryCount: 1 }))) }));
}
/** Authorized account from the injected wallet (eth_requestAccounts / permissions). Never a guessed or token-bound address. */
export async function ensureAccount(): Promise<`0x${string}`> {
  if (!wallet.provider) throw new Error('Connect your wallet first.');
  const addr = await unlockAccount(wallet.provider);
  if (wallet.address?.toLowerCase() !== addr.toLowerCase()) { wallet.address = addr; emit(); }
  return addr as `0x${string}`;
}
export async function ensureChain(k: string) {
  if (!wallet.provider) throw new Error('Connect your wallet first.');
  const c = chains[k];
  await switchOrAddChain(wallet.provider, { chainId: c.chainId, name: c.name, native: c.native, rpc: c.rpc, explorer: c.explorer });
}

// ---- buy ----
export type BuyItem = { id: number; name: string; img: string; chain: string; contract: string; listing: { orderHash: string; protocolAddress: string; osChain?: string } };
const toArr = (v: any): any => (Array.isArray(v) ? v.map(toArr) : v && typeof v === 'object' ? Object.values(v).map(toArr) : v);
const RPC_FAIL = /RPC Request failed|HTTP request failed|Failed to fetch|fetch failed|NetworkError|Load failed|timed? ?out|TimeoutError|all RPCs failed|rate limit|status (429|50[234])\b|\b(429|50[234]) (Too Many|Bad Gateway|Service Unavailable|Gateway Timeout)|Network request failed/i;
function chainOfErr(e: any, m: string): string | undefined {
  const all = [m, e?.message, e?.details, e?.cause?.message, e?.url].filter(Boolean).join(' ');
  const viaProxy = all.match(/\/rpc\/([a-z]+)/)?.[1]; if (viaProxy && chains[viaProxy]) return chains[viaProxy].name;
  for (const k of Object.keys(chains)) for (const u of (chains[k].rpcs || [chains[k].rpc])) { try { if (all.includes(new URL(u).host)) return chains[k].name; } catch {} }
}
// Custom-error reverts that wallets and viem show as "Execution reverted for an unknown reason": the 4-byte selector of the
// revert data -> what actually blocked it (mostly NFT collections using Limit Break's Creator Token transfer rules).
const REVERTS: Record<string, string> = {
  '0x369c2f4c': "This collection's contract blocks direct transfers from smart-account wallets (EIP-7702), and your wallet has smart-account mode turned on. Nothing is wrong with the NFT or the recipient. Turn off smart-account mode in your wallet's settings, then try again.",
  '0x30211a0f': "This collection's contract blocks direct transfers from smart-contract wallets.",
  '0xef28f901': "This collection's contract only allows transfers through approved marketplaces, not direct sends.",
  '0x7f954ba1': "This collection's contract doesn't allow this NFT to be transferred right now.",
  '0x409e6e1e': "This collection's contract blocks this transfer route (operator not allowed).",
  '0xede71dcc': "This collection's contract blocks this transfer route (operator not allowed).",
  '0xaca58aa0': "This collection's contract only allows sending to regular wallets, not to contracts.",
  '0xce32f2aa': "This collection's contract requires the recipient to verify their wallet first.",
  '0x2a5cb1c3': "This collection's contract has frozen the recipient's wallet.",
  '0x2b635c88': "This collection's contract has frozen your wallet for transfers.",
  '0xd73e63af': "This NFT is soulbound: its contract doesn't allow transfers.",
  '0xf284641b': "This NFT is locked by its contract and can't be transferred right now.",
  '0xd93c0665': "This contract is paused, so transfers are blocked right now.",
  '0x64a0ae92': "The recipient is a contract that can't receive NFTs.",
  '0xd1a57ed6': "The recipient is a contract that can't receive NFTs.",
  '0x59c896be': "This wallet doesn't own (or isn't approved for) this NFT anymore.",
  '0x177e802f': 'NFT approval is missing — click Approve NFTs first.', // ERC721InsufficientApproval
  '0x64283d7b': 'One of the selected NFTs is no longer in your wallet — refresh and try again.', // ERC721IncorrectOwner
  '0x7e273289': 'One of the selected NFT IDs does not exist on this chain.', // ERC721NonexistentToken
  '0xae70c0b4': 'One of the selected NFTs is already in the 404 swap pool (already sold or deposited) — refresh and pick again.', // AlreadyInVault(uint256)
  '0x4f3ec0d3': 'LayerZero fee changed — try again to refresh the quote.', // LZ_InsufficientFee
  // Polynium DLMM (Liquidity Book v2.2 router/pair) — Buy <token> with ETH on Robinhood Chain.
  '0x4feac00c': 'The Polynium price moved beyond the 1% slippage limit before the swap went through. Nothing was bought — try again for a fresh quote.', // LBRouter__InsufficientAmountOut
  '0x873bf0ba': 'The Polynium price moved beyond the 1% slippage limit before the swap went through. Nothing was bought — try again for a fresh quote.', // LBPair__InsufficientAmountOut
  '0xdae7ca7d': 'The Polynium swap expired before it was confirmed. Nothing was bought — try again.', // LBRouter__DeadlineExceeded
  '0xd36bfd88': "The Polynium pool doesn't have enough liquidity for this amount. Try a smaller amount.", // LBPair__OutOfLiquidity
  '0xd648e3a2': 'No Polynium pool exists for this token pair.', // LBRouter__PairNotCreated
  '0x6b988fba': 'The Polynium pool version is not supported by its router.', // LBRouter__InvalidVersion
  '0xcfec0e01': 'The Polynium swap path is invalid for this token.', // LBRouter__InvalidTokenPath
  '0xb91b4d4d': 'The Polynium swap path is invalid for this token.', // LBRouter__LengthsMismatch
};
// 4-byte selector of a custom-error revert, from the revert data or from viem's "reverted with the following signature:\n0x…" text.
function revertSelector(e: any): string | null {
  for (let c = e, i = 0; c && i < 8; c = c.cause ?? c.error, i++) {
    const d = typeof c.data === 'string' ? c.data : typeof c.data?.data === 'string' ? c.data.data : null;
    if (d && /^0x[0-9a-f]{8}/i.test(d)) return d.slice(0, 10).toLowerCase();
    if (typeof c.signature === 'string' && /^0x[0-9a-f]{8}$/i.test(c.signature)) return c.signature.toLowerCase();
  }
  for (let c = e, i = 0; c && i < 8; c = c.cause ?? c.error, i++) {
    const m = /reverted with the following signature:\s*(0x[0-9a-f]{8})/i.exec(String(c.shortMessage || '') + '\n' + String(c.message || ''));
    if (m) return m[1].toLowerCase();
  }
  return null;
}
function revertReason(e: any): string | null {
  const sel = revertSelector(e);
  return sel ? REVERTS[sel] || null : null;
}
export function friendly(e: any, chainKey?: string): string {
  try { console.error('[MultiSea]', e); } catch {}
  for (let c = e, i = 0; c && i < 8; c = c.cause ?? c.error, i++) if (isPhantomChainError(c)) return String(c.message);
  if (e instanceof TypeError && /Failed to fetch|NetworkError|Load failed|fetch/i.test(e.message)) return API_DOWN_MSG;
  if (e?.name === 'AbortError') return API_DOWN_MSG;
  const m = String(e?.shortMessage || e?.details || e?.message || e);
  const full = m + ' ' + String(e?.message || '') + ' ' + String(e?.details || '');
  if (/insufficient funds|exceeds (the )?balance|not enough balance/i.test(full)) return 'Insufficient funds for price + gas on this chain.';
  if (!(e?.code === 4001) && !/user rejected|denied/i.test(full) && (RPC_FAIL.test(full) || e?.name === 'HttpRequestError' || e?.name === 'TimeoutError' || /ContractFunctionExecutionError/.test(String(e?.name)) && RPC_FAIL.test(String(e?.cause?.message || e?.cause?.shortMessage || '')))) {
    const n = (chainKey && chains[chainKey]?.name) || chainOfErr(e, full); return `Couldn't reach the ${n || 'blockchain'} network. Please try again in a moment.`;
  }
  if (unauthorized(e) || /not been authorized by the user/i.test(full)) return authHint((chainKey && chains[chainKey]?.name) || chainOfErr(e, full));
  if (e?.code === 4001 || /user rejected|denied|rejected the request/i.test(m)) return 'You rejected the request in your wallet.';
  { const r = revertReason(e); if (r) return r; }
  if (/insufficient funds|exceeds balance/i.test(m)) return 'Insufficient funds for price + gas on this chain.';
  if (e?.kind === 'wrong-chain' || /chain mismatch|does not match the target chain/i.test(m)) return 'Your wallet is on a different network' + (chainKey && chains[chainKey]?.name ? ' than ' + chains[chainKey].name : '') + '. Switch your wallet to the right network and try again.';
  if (e?.kind === 'stale') return m;
  // Unknown custom error: keep the 4-byte selector (viem puts it on the next line) so it can be looked up.
  { const sel = revertSelector(e); if (sel && /reverted with the following signature:/i.test(m)) return m.split('\n')[0].trim() + ' ' + sel; }
  return m.split('\n')[0].replace(/\s*(Request body|URL|Raw Call Arguments|Contract Call|Docs|Version):.*$/s, '').slice(0, 200);
}

export async function startBuy(it: BuyItem, onSold: (id: number) => void, onGone: (id: number) => void) {
  if (!wallet.address) { openConnect(); return; }
  const c = chains[it.chain]; const os = c.openseaSlug!;
  const m = overlay(`<div class="bhead"><img src="${esc(it.img)}" alt=""><div><div class="mut">${esc(c.name)}</div><h3>${nftNameHtml(it.name, it.id)}</h3></div></div><div class="bbody"><div class="spin"></div> Checking listing on OpenSea…</div>`);
  const body = m.querySelector('.bbody') as HTMLElement;
  const fail = (msg: string) => { body.innerHTML = `<p class="err">${esc(msg)}</p><button class="bbtn ghost mx2">Close</button>`; body.querySelector('.mx2')!.addEventListener('click', () => m.remove()); };
  try {
    // 1) refresh live listing
    const lres = await fetch(`${API}/listings/${os}/${it.contract}/${it.id}`);
    if (!lres.ok) throw Object.assign(new Error(lres.status === 429 ? 'MultiSea is busy right now (rate limited). Wait a few seconds and try again.' : `Could not check the listing (MultiSea API ${lres.status}). Try again.`), { kind: 'api' });
    const lr = await lres.json();
    const L = lr.listing;
    if (!L) { onGone(it.id); throw Object.assign(new Error('This listing is no longer valid (sold, cancelled or expired).'), { kind: 'stale' }); }
    // 2) chain
    body.innerHTML = `<div class="spin"></div> Switching wallet to ${esc(c.name)}…`;
    await ensureChain(it.chain);
    // 3) fulfillment data
    body.innerHTML = `<div class="spin"></div> Preparing order…`;
    const fr = await fetch(`${API}/fulfill`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ hash: L.orderHash, chain: os, protocolAddress: L.protocolAddress, fulfiller: wallet.address }) });
    const fj = await fr.json();
    if (!fr.ok) { if (fr.status === 409) onGone(it.id); throw Object.assign(new Error(fr.status === 409 ? 'This listing is no longer valid on OpenSea.' : `OpenSea: ${fj.message || fj.error || 'could not prepare order'}`), { kind: 'stale' }); }
    const tx = fj.transaction;
    const abi = parseAbiItem('function ' + tx.function) as any;
    let data = encodeFunctionData({ abi: [abi], functionName: abi.name, args: Object.values(tx.input_data).map(toArr) });
    if (tx.calldata_suffix) data = concat([data, tx.calldata_suffix as Hex]);
    const value = BigInt(tx.value || 0);
    const pub = readClient(it.chain);
    const bal = await pub.getBalance({ address: wallet.address as Hex });
    const dec = L.price?.decimals ?? 18, cur = L.price?.currency || c.native;
    const price = BigInt(L.price?.value || value);
    const fees = (L.fees || []).reduce((s: bigint, f: any) => s + BigInt(f.amount), 0n);
    const f = (x: bigint) => (+formatUnits(x, dec)).toLocaleString(undefined, { maximumFractionDigits: 6 });
    const fn = (x: bigint) => (+formatUnits(x, 18)).toLocaleString(undefined, { maximumFractionDigits: 6 });
    // Simulate the exact purchase on this chain (price + real gas) before the wallet ever sees it.
    const { preflight, assertSendable } = await import('./txgas');
    const pre = await preflight(it.chain, { to: tx.to, data, value }, bal);
    // ERC-20 priced listings (USDG etc.): check the token balance + allowance to the OpenSea conduit instead of treating the
    // allowance revert as a dead listing.
    const ep = await import('./erc20pay');
    const pays = await ep.payStatus(it.chain, ep.erc20Pays(it.chain, tx, fj.orders));
    const erc = pays.length > 0;
    const tokShort = pays.find(ep.shortPay);
    const tokTxt = pays.map(p => ep.fmtPay(p, p.amount) + ' ' + esc(p.symbol)).join(' + ');
    if (pre.reverted && !(erc && pays.some(ep.needsApproval))) { assertSendable(it.chain, pre, value); }
    let enough = pre.enough && !tokShort;
    // Short on the ERC-20 (USDG): offer "Pay with <native>" = Uniswap V3 exact-output swap for the missing amount, then approve + buy.
    const es = await import('./ethswap');
    let sq: import('./ethswap').SwapQuote | null = null; let swapNeed = 0n; let swapWhy = '';
    const nat = c.native;
    if (tokShort && pays.length === 1) {
      sq = await es.quoteSwap(it.chain, tokShort);
      if (!sq) swapWhy = 'Paying with ' + esc(nat) + ' is not available right now (no ' + esc(nat) + ' → ' + esc(tokShort.symbol) + ' route found). Pay with ' + esc(tokShort.symbol) + ' instead.';
      else {
        const g = await es.swapGasNeed(it.chain, sq, 1 + (ep.needsApproval(tokShort) ? 1 : 0));
        swapNeed = sq.maxIn + g.gasWei + pre.costWei;
        if (bal < swapNeed) { swapWhy = 'Not enough ' + esc(nat) + ' to pay with ' + esc(nat) + ': you need about ' + es.fmtEth(swapNeed) + ' ' + esc(nat) + ' (swap up to ' + es.fmtEth(sq.maxIn) + ' + gas) and have ' + fn(bal) + '.'; sq = null; }
      }
    }
    // 4) confirm screen
    body.innerHTML = `<div class="kv bkv"><span>Price</span><b>${f(price)} ${esc(cur)}</b>
      <span>Includes fees</span><b>${f(fees)} ${esc(cur)}</b><span>Seller receives</span><b>${f(price - fees)} ${esc(cur)}</b>
      <span>Chain</span><b><img class="cl" src="/logos/${it.chain}.svg" alt=""> ${esc(c.name)}</b>
      <span>You pay now</span><b>${erc ? tokTxt + ' + gas' : fn(value) + ' ' + esc(c.native) + ' + gas'}</b>
      <span>Network gas (est.)</span><b>~${fn(pre.costWei)} ${esc(c.native)}</b>
      <span>Your balance</span><b class="${pre.enough ? '' : 'errc'}">${fn(bal)} ${esc(c.native)}</b>${pays.map(p => '<span>Your ' + esc(p.symbol) + '</span><b class="' + (ep.shortPay(p) ? 'errc' : '') + '">' + ep.fmtPay(p, p.balance) + ' ' + esc(p.symbol) + '</b>').join('')}</div>
      ${tokShort ? '<p class="err">Not enough ' + esc(tokShort.symbol) + ' on ' + esc(c.name) + ': this listing costs ' + ep.fmtPay(tokShort, tokShort.amount) + ' ' + esc(tokShort.symbol) + ' and you have ' + ep.fmtPay(tokShort, tokShort.balance) + '.</p>' : ''}
      ${pre.enough ? '' : `<p class="err">Not enough ${esc(c.native)} on ${esc(c.name)}: you need about ${fn(value + pre.costWei)} ${esc(c.native)} (price + gas), short ${fn(pre.short)}.</p>${erc ? '' : `<button class="bbtn ghost xpay">Pay with ${esc(c.native)} from another chain</button>`}${(await import('./cardpay')).cardButton()}`}
      <p class="mut small">Fulfilled through OpenSea's Seaport 1.6 contract. You'll confirm in ${esc(wallet.name || 'your wallet')}.</p>
      ${erc && !tokShort && pays.some(ep.needsApproval) ? '<p class="mut small">This listing is priced in ' + esc(pays.map(p => p.symbol).join(' + ')) + '. You approve it for OpenSea once, then confirm the purchase.</p>' : ''}
      <button class="bbtn go" ${enough ? '' : 'disabled'}>Confirm purchase</button>
      ${tokShort && pays.length === 1 ? (sq ? '<button class="bbtn ethswap">Pay with ' + esc(nat) + '</button><p class="mut small">Swap up to ' + es.fmtEth(sq.maxIn) + ' ' + esc(nat) + ' for ' + ep.fmtPay(tokShort, sq.amountOut) + ' ' + esc(tokShort.symbol) + ' on Uniswap (fee ' + sq.fee / 10000 + '%, includes a 1% buffer and 1% slippage; unused ' + esc(nat) + ' is refunded). Leftover ' + esc(tokShort.symbol) + ' stays in your wallet.</p>' + es.stepsHtml(['Swap ' + nat + ' → ' + tokShort.symbol, ...(ep.needsApproval(tokShort) ? ['Approve ' + tokShort.symbol] : []), 'Buy']) : '<p class="mut small">' + swapWhy + '</p>') : ''}`;
    let payEth = false;
    await new Promise<void>((res, rej) => {
      body.querySelector('.go')!.addEventListener('click', () => res());
      body.querySelector('.ethswap')?.addEventListener('click', () => { payEth = true; res(); });
      body.querySelector('.cardpay')?.addEventListener('click', () => { m.remove(); import('./cardpay').then(x => x.openCardPay({ chain: it.chain, receiver: wallet.address as string, shortWei: pre.short, title: nftTitle(it.name, it.id), img: it.img, restart: () => startBuy(it, onSold, onGone) })); rej(Object.assign(new Error('closed'), { kind: 'closed' })); });
      body.querySelector('.xpay')?.addEventListener('click', () => { m.remove(); import('./xpay').then(x => x.openXPay({ it, price, currency: cur, tx, orders: fj.orders, onSold, restart: () => startBuy(it, onSold, onGone) })); rej(Object.assign(new Error('closed'), { kind: 'closed' })); });
      m.addEventListener('click', e => { if (e.target === m || (e.target as HTMLElement).classList.contains('mx')) rej(Object.assign(new Error('closed'), { kind: 'closed' })); });
    });
    // 5) send
    body.innerHTML = `<div class="spin"></div> Confirm in your wallet…`;
    await ensureChain(it.chain);
    if (payEth && sq && tokShort) {
      body.innerHTML = '<div class="spin"></div> ' + es.stepsHtml(['Swap ' + nat + ' → ' + tokShort.symbol, ...(ep.needsApproval(tokShort) ? ['Approve ' + tokShort.symbol] : []), 'Buy'], 0);
      const fresh = await es.quoteSwap(it.chain, tokShort); if (!fresh) throw new Error('The ' + nat + ' → ' + tokShort.symbol + ' quote is no longer available. Please try again.');
      if ((await pub.getBalance({ address: wallet.address as Hex })) < fresh.maxIn + pre.costWei) throw new Error('Not enough ' + nat + ' for the swap + gas.');
      await es.runSwap(fresh, tokShort.amount, s => { body.innerHTML = '<div class="spin"></div> ' + s; });
      const again = await ep.payStatus(it.chain, pays); pays.forEach((p, i) => { p.balance = again[i].balance; p.allowance = again[i].allowance; });
      if (ep.shortPay(tokShort)) throw new Error('After the swap you still have less ' + tokShort.symbol + ' than the price. Please try again.');
    }
    for (const p of pays) if (ep.needsApproval(p)) { body.innerHTML = '<div class="spin"></div> Approve ' + esc(p.symbol) + ' in your wallet (one-time)…'; await ep.approvePay(it.chain, p); }
    body.innerHTML = `<div class="spin"></div> Confirm in your wallet…`;
    const wc = createWalletClient({ chain: vchain(it.chain), transport: custom(wallet.provider) });
    const gas = assertSendable(it.chain, await preflight(it.chain, { to: tx.to, data, value }), value);
    const hash = await wc.sendTransaction({ account: wallet.address as Hex, to: tx.to as Hex, value, data, ...(gas ? { gas } : {}) });
    const link = `${c.explorer}/tx/${hash}`;
    body.innerHTML = `<div class="spin"></div> Pending… <a href="${link}" target="_blank" rel="noopener">View on explorer ↗</a>`;
    const rc = await pub.waitForTransactionReceipt({ hash, timeout: 180_000 });
    if (rc.status !== 'success') throw new Error('Transaction reverted. The listing may have been filled by someone else.');
    onSold(it.id); reportFill(it.chain, hash);
    body.innerHTML = `<p class="ok">✓ Purchased! ${esc(nftTitle(it.name, it.id))} is yours.</p><a class="bbtn" href="${link}" target="_blank" rel="noopener">View transaction ↗</a>`;
  } catch (e: any) { if (e?.kind !== 'closed') fail(friendly(e)); }
}

// Buyer-reported fill so the Worker can credit referrals, revenue share and quests (verified from the receipt).
export function reportFill(chain: string, txHash: string) { fetch(`${API}/native/filled`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chain, txHash }) }).catch(() => {}); }
