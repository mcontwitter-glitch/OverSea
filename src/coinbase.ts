// Coinbase Wallet through the Coinbase Wallet SDK, for browsers that do NOT already have Coinbase Wallet injected.
// Two separate options in the connect window, each with its own SDK provider:
//  1. "Coinbase Wallet"        preference 'eoaOnly'         -> the Coinbase Wallet app (QR on desktop, app link on mobile).
//  2. "Coinbase Smart Wallet"  preference 'smartWalletOnly' -> Coinbase Smart Wallet (keys.coinbase.com).
// The SDK keeps ONE stored signer type ('-CBWSDK:SignerConfigurator:SignerType': 'walletlink' = app, 'scw' = Smart Wallet) and its
// constructor reuses it whatever the preference says. So each option's provider is only created with a matching (or empty) stored
// signer; before connecting with the other option the other option's stored SDK session is cleared. The option the user picked is
// stored in localStorage 'multisea-wallet' ('coinbase-sdk' = app, kept for sessions from before the split; 'coinbase-smart'), so a
// reload restores the same option and address.
// Inside Coinbase Wallet's own browser (or with its extension) the wallet is injected and announces itself (EIP-6963): that path is
// unchanged and this module is not used.
export type CbKind = 'eoa' | 'smart';
export const CBW_RDNS = 'coinbase-sdk'; // "Coinbase Wallet" (app); value kept in localStorage 'multisea-wallet' for silent restore
export const CBS_RDNS = 'coinbase-smart'; // "Coinbase Smart Wallet"
export const CBW_NAME = 'Coinbase Wallet';
export const CBS_NAME = 'Coinbase Smart Wallet';
const PREF: Record<CbKind, 'eoaOnly' | 'smartWalletOnly'> = { eoa: 'eoaOnly', smart: 'smartWalletOnly' };
const SIGNER: Record<CbKind, 'walletlink' | 'scw'> = { eoa: 'walletlink', smart: 'scw' };
const SIGNER_KEY = '-CBWSDK:SignerConfigurator:SignerType';
const provs: Partial<Record<CbKind, Promise<any>>> = {};
function create(kind: CbKind): Promise<any> {
  return import('@coinbase/wallet-sdk').then(m => m.createCoinbaseWalletSDK({ appName: 'MultiSea', appLogoUrl: location.origin + '/icon-192.png', preference: { options: PREF[kind] } }).getProvider());
}
/** Stored Coinbase SDK signer type: 'walletlink' (app), 'scw' (Smart Wallet) or null (none). */
export function storedSigner(): string | null { try { return localStorage.getItem(SIGNER_KEY); } catch { return null; } }
const conflicts = (kind: CbKind) => { const s = storedSigner(); return !!s && s !== SIGNER[kind]; };
/** Remove the SDK's stored session (same keys the SDK's own disconnect clears). */
function clearSdkStorage() {
  try {
    const rm: string[] = [];
    for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); if (k && (k.startsWith('-CBWSDK') || k.startsWith('-walletlink'))) rm.push(k); }
    rm.forEach(k => localStorage.removeItem(k));
  } catch {}
}
/** One SDK provider per option per page, loaded lazily (the SDK is a separate chunk). A cached provider is dropped when its stored signer is the other type. */
export function coinbaseProvider(kind: CbKind = 'eoa'): Promise<any> {
  if (provs[kind] && conflicts(kind)) delete provs[kind];
  return (provs[kind] ??= create(kind));
}
export function preloadCoinbase() { (['eoa', 'smart'] as CbKind[]).forEach(k => coinbaseProvider(k).catch(() => { delete provs[k]; })); }
/** Before the user connects with `kind`: if the SDK still holds the other option's session, clear it and use a fresh provider. */
export function prepareCoinbaseConnect(kind: CbKind) {
  if (!conflicts(kind)) return;
  clearSdkStorage(); provs.eoa = undefined; provs.smart = undefined;
}
/** localStorage 'multisea-wallet' value for an option. */
export const rdnsForKind = (kind: CbKind) => (kind === 'smart' ? CBS_RDNS : CBW_RDNS);
export const nameForKind = (kind: CbKind) => (kind === 'smart' ? CBS_NAME : CBW_NAME);
/** Which Coinbase SDK option a stored 'multisea-wallet' value means (null if it is not a Coinbase SDK one). */
export function kindFromRdns(rdns: string | null): CbKind | null { return rdns === CBS_RDNS ? 'smart' : rdns === CBW_RDNS ? 'eoa' : null; }
/** On reload: the option to restore for stored value `rdns`. Legacy 'coinbase-sdk' sessions made with preference 'all' may be a Smart Wallet; follow the SDK's stored signer. */
export function restoreKind(rdns: string | null): CbKind | null {
  const k = kindFromRdns(rdns);
  return k === 'eoa' && storedSigner() === 'scw' ? 'smart' : k;
}
type Found = { info?: { name?: string; rdns?: string }; provider?: any };
/** A Coinbase Wallet provider that is already injected (in-app browser or extension). */
export const isCoinbaseInjected = (p: Found) => /^com\.coinbase\./i.test(p.info?.rdns || '') || /coinbase/i.test(p.info?.name || '') || !!(p.provider?.isCoinbaseWallet || p.provider?.isCoinbaseBrowser);
/** Show the SDK connect buttons when no Coinbase Wallet is injected, in the same situations the old app link was shown (mobile, or no wallet at all). */
export const offerCoinbaseSdk = (list: Found[], mobile: boolean) => !list.some(isCoinbaseInjected) && (mobile || !list.length);
