// Coinbase Wallet through the Coinbase Wallet SDK (preference 'all'), for browsers that do NOT already have Coinbase Wallet injected.
// The SDK opens the Coinbase keys popup (Smart Wallet, or "Coinbase Wallet" app on mobile through go.cb-w.com/walletlink with
// redirect_url = this page), and the wallet sends the user BACK to this browser. This replaces the old "Coinbase Wallet app" link
// (go.cb-w.com/dapp?cb_url=...) that re-opened the whole site inside Coinbase's in-app browser, where users then stayed.
// Inside Coinbase Wallet's own browser (or with its extension) the wallet is injected and announces itself (EIP-6963): that path is
// unchanged and this module is not used.
export const CBW_RDNS = 'coinbase-sdk'; // value kept in localStorage 'multisea-wallet' for silent restore
export const CBW_NAME = 'Coinbase Wallet';
let prov: Promise<any> | null = null;
/** One SDK provider per page. Loaded lazily (the SDK is a separate chunk); preload on opening the connect window so the click can open the wallet at once. */
export function coinbaseProvider(): Promise<any> {
  return (prov ??= import('@coinbase/wallet-sdk').then(m => m.createCoinbaseWalletSDK({ appName: 'MultiSea', appLogoUrl: location.origin + '/icon-192.png', preference: { options: 'all' } }).getProvider()));
}
export function preloadCoinbase() { coinbaseProvider().catch(() => { prov = null; }); }
type Found = { info?: { name?: string; rdns?: string }; provider?: any };
/** A Coinbase Wallet provider that is already injected (in-app browser or extension). */
export const isCoinbaseInjected = (p: Found) => /^com\.coinbase\./i.test(p.info?.rdns || '') || /coinbase/i.test(p.info?.name || '') || !!(p.provider?.isCoinbaseWallet || p.provider?.isCoinbaseBrowser);
/** Show the SDK connect button when no Coinbase Wallet is injected, in the same situations the old app link was shown (mobile, or no wallet at all). */
export const offerCoinbaseSdk = (list: Found[], mobile: boolean) => !list.some(isCoinbaseInjected) && (mobile || !list.length);
