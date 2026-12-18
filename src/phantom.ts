// Phantom helpers: legacy (non EIP-6963) discovery, mobile / in-app browser detection, browse links,
// and a clear message when Phantom is asked to switch to a chain it does not support.
import { isSolMobile, walletBrowseLink } from './soldetect';

export const PHANTOM_RDNS = 'app.phantom';
export const PHANTOM_NAME = 'Phantom';
export const PHANTOM_DOWNLOAD = 'https://phantom.com/download';
export const PHANTOM_ICON = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 28 28"><rect width="28" height="28" rx="7" fill="#ab9ff2"/><text x="14" y="19.5" font-family="Arial" font-weight="900" font-size="15" fill="#fff" text-anchor="middle">P</text></svg>');

const W = () => window as any;
const ua = () => navigator.userAgent || '';

/** Phantom's injected EVM provider when EIP-6963 did not announce it: window.phantom.ethereum, window.ethereum.isPhantom, or window.ethereum.providers[].isPhantom. */
export function phantomEvmProvider(): any {
  const w = W();
  if (w.phantom?.ethereum?.request) return w.phantom.ethereum;
  const eth = w.ethereum;
  if (eth?.isPhantom && eth.request) return eth;
  const list = Array.isArray(eth?.providers) ? eth.providers : [];
  return list.find((p: any) => p?.isPhantom && p.request) || null;
}
export const isPhantomEntry = (p: { info?: { rdns?: string; name?: string }; provider?: any }) =>
  p.info?.rdns === PHANTOM_RDNS || /phantom/i.test(p.info?.name || '') || !!p.provider?.isPhantom || (!!p.provider && p.provider === W().phantom?.ethereum);

export const isMobileDevice = () => isSolMobile(ua(), navigator.maxTouchPoints || 0);
/** Inside Phantom's own mobile in-app browser (provider injected there). */
export function inPhantomBrowser(): boolean {
  if (!isMobileDevice()) return false;
  return /Phantom/i.test(ua()) || !!phantomEvmProvider() || !!W().phantom?.solana;
}
/** Social / chat apps' embedded browsers (X, Facebook, Instagram, TikTok, LINE, Telegram, Android WebView). */
export const INAPP_UA = /Twitter|TwitterAndroid|\bX\/|FBAN|FBAV|FB_IAB|Instagram|TikTok|musical_ly|BytedanceWebview|Line\/|Telegram|; ?wv\)/i;
export const inAppWebView = () => isMobileDevice() && !inPhantomBrowser() && INAPP_UA.test(ua());

/** Standard Phantom browse universal link (https, never a bare phantom:// scheme). */
export const phantomBrowseLink = () => walletBrowseLink('phantom', location.href, location.origin, '');

// ---- Chains Phantom does not support (Phantom help centre: Ethereum, Base, Polygon, BNB Chain, Robinhood Chain, HyperEVM, Arc, Solana, Bitcoin) ----
export const PHANTOM_UNSUPPORTED: Record<number, string> = { 33139: 'ApeChain', 2741: 'Abstract' };
export const PHANTOM_SUPPORTED_MULTISEA = 'Ethereum, Base, BNB Chain or Robinhood';
export function phantomChainMessage(chainId: number): string {
  const n = PHANTOM_UNSUPPORTED[chainId] || 'this network';
  return `Phantom doesn't support ${n} yet. Use MetaMask, Rabby or Coinbase Wallet for ${n}, or use Phantom on a chain it supports (${PHANTOM_SUPPORTED_MULTISEA}).`;
}
export const isPhantomChainError = (e: any) => e?.kind === 'phantom-unsupported-chain';

export function activeWalletIsPhantom(provider?: any, name?: string): boolean {
  if (/phantom/i.test(name || '')) return true;
  return !!provider && (!!provider.isPhantom || provider === W().phantom?.ethereum);
}
const idOf = (v: any) => { const s = String(v ?? ''); return /^0x/i.test(s) ? parseInt(s, 16) : parseInt(s, 10); };

/** Wrap a connected Phantom provider: chain switches/adds to ApeChain or Abstract fail fast with a friendly message; wallet errors that mention an unsupported chain get the same message. */
export function guardPhantomProvider(provider: any, name?: string): any {
  const phantom = activeWalletIsPhantom(provider, name);
  if (!phantom || !provider?.request || provider.__msPhantom) return provider;
  return new Proxy(provider, {
    get(t, prop) {
      if (prop === '__msPhantom') return true;
      if (prop === 'request') return async (args: any) => {
        const m = args?.method;
        if (m === 'wallet_switchEthereumChain' || m === 'wallet_addEthereumChain') {
          const id = idOf(args?.params?.[0]?.chainId);
          if (PHANTOM_UNSUPPORTED[id]) throw Object.assign(new Error(phantomChainMessage(id)), { kind: 'phantom-unsupported-chain', chainId: id });
        }
        try { return await t.request(args); }
        catch (e: any) {
          const txt = String(e?.message || '') + ' ' + String(e?.data?.message || '');
          if (e?.code !== 4001 && /unsupported (chain|network)|chain (is )?not supported|not supported.*chain/i.test(txt)) {
            let id = NaN; try { id = idOf(await t.request({ method: 'eth_chainId' })); } catch {}
            const want = idOf(args?.params?.[0]?.chainId);
            const bad = PHANTOM_UNSUPPORTED[want] ? want : PHANTOM_UNSUPPORTED[id] ? id : 0;
            if (bad || m === 'wallet_switchEthereumChain' || m === 'wallet_addEthereumChain') throw Object.assign(new Error(phantomChainMessage(bad)), { kind: 'phantom-unsupported-chain', cause: e });
          }
          throw e;
        }
      };
      const v = Reflect.get(t, prop, t);
      return typeof v === 'function' ? v.bind(t) : v;
    },
  });
}
