// Sign-In With Ethereum (EIP-4361) against the MultiSea Worker. Session token kept in sessionStorage.
import { createSiweMessage } from 'viem/siwe';
import { getAddress } from 'viem';
import { wallet, API, openConnect, ensureAccount, unauthorized } from './wallet';
import { SIGN_DENIED, POPUP_BLOCKED, isPopupBlocked } from './walletauth';
export { SIGN_DENIED };
const KEY = 'multisea-session';
type Sess = { token: string; address: string; isAdmin: boolean; isFee?: boolean; exp: number };
const short = (a: string) => a.slice(0, 6) + '…' + a.slice(-4);
const isReject = (e: any) => e?.code === 4001 || e?.cause?.code === 4001 || /user rejected|user denied|rejected the request/i.test(String(e?.shortMessage || e?.message || ''));
export const errMsg = (e: any, fallback = 'Request failed') => e?.shortMessage || e?.message || (typeof e === 'string' && e) || fallback;
export function getSession(): Sess | null {
  try { const s = JSON.parse(sessionStorage.getItem(KEY) || 'null'); if (s && s.exp > Date.now() + 5000 && s.address === wallet.address?.toLowerCase()) return s; } catch {}
  return null;
}
/** The saved sign-in even if the connected EVM wallet changed or disconnected (OmniDrop deploy: another EVM wallet may pay the gas
 *  while the creator's sign-in fetches the deploy approval). Tab-scoped like the session itself. */
export function savedSession(): Sess | null {
  try { const s = JSON.parse(sessionStorage.getItem(KEY) || 'null'); if (s && s.exp > Date.now() + 5000 && s.token) return s; } catch {}
  return null;
}
export async function signIn(statement = 'Sign in to MultiSea', resources?: string[]): Promise<Sess> {
  if (!wallet.address) { openConnect(); throw new Error('Connect a wallet first'); }
  const cur = getSession(); if (cur) return cur;
  const nr = await fetch(API + '/auth/nonce');
  const nj = await nr.json().catch(() => ({}));
  if (!nr.ok || !nj.nonce) throw new Error(nj.error || `Could not start sign-in (HTTP ${nr.status})`);
  // Ask the wallet which account is authorized for this site NOW (eth_requestAccounts; 4100 -> wallet_requestPermissions) and sign with
  // that one. The cached wallet.address can be stale (silent restore, account switched in the wallet, wallet locked): a wallet answers
  // personal_sign for an account it has not authorized with 4100 "The requested account and/or method has not been authorized by the user".
  const was = wallet.address.toLowerCase();
  let acct: string;
  try { acct = await ensureAccount(); } catch (e: any) { throw unauthorized(e) ? Object.assign(new Error(SIGN_DENIED), { code: 4100 }) : isPopupBlocked(e) ? new Error(POPUP_BLOCKED) : e; }
  if (acct.toLowerCase() !== was) throw new Error(`Your wallet is now on ${short(acct)}, not ${short(was)}. Try again to sign in with the account you have selected.`);
  const rawCid = await wallet.provider.request({ method: 'eth_chainId' }).catch(() => 1);
  const chainId = Number(rawCid) || 1;
  const message = createSiweMessage({ domain: location.host, address: getAddress(acct), statement, uri: location.origin, version: '1', chainId, nonce: nj.nonce, resources, issuedAt: new Date(), expirationTime: new Date(Date.now() + 8 * 3600_000) });
  const sign = () => wallet.provider.request({ method: 'personal_sign', params: [toHex(message), acct] });
  let signature: string;
  try { signature = await sign(); }
  catch (e: any) {
    if (isPopupBlocked(e)) throw new Error(POPUP_BLOCKED);
    if (!unauthorized(e)) throw e;
    // The account is known but the method/account was not granted yet: ask for permission once, then retry the same signature.
    try { await wallet.provider.request({ method: 'wallet_requestPermissions', params: [{ eth_accounts: {} }] }); } catch (e2: any) { if (isReject(e2)) throw e2; }
    try { signature = await sign(); } catch (e3: any) { throw unauthorized(e3) ? Object.assign(new Error(SIGN_DENIED), { code: 4100 }) : e3; }
  }
  const r = await fetch(API + '/auth/verify', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message, signature }) });
  const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.error || 'Sign-in failed');
  const s = { token: j.token, address: j.address, isAdmin: j.isAdmin, isFee: !!j.isFee, exp: Date.now() + j.expiresIn * 1000 };
  sessionStorage.setItem(KEY, JSON.stringify(s)); return s;
}
const toHex = (s: string) => '0x' + [...new TextEncoder().encode(s)].map(b => b.toString(16).padStart(2, '0')).join('');
export async function api(path: string, opts: { method?: string; body?: any; raw?: Blob; auth?: boolean; statement?: string; savedSession?: boolean } = {}) {
  const send = async (fresh = false) => {
    // savedSession: use the creator's saved sign-in even if another EVM wallet is connected now (never prompts that wallet to sign in).
    const saved = opts.auth && opts.savedSession && !getSession() ? savedSession() : null;
    const hadCached = !fresh && !!(getSession() || saved);
    const h: Record<string, string> = {};
    if (opts.auth) { const s = saved || await signIn(opts.statement); h.authorization = 'Bearer ' + s.token; }
    if (opts.body) h['content-type'] = 'application/json';
    if (opts.raw) h['content-type'] = opts.raw.type;
    const r = await fetch(API + path, { method: opts.method || (opts.body || opts.raw ? 'POST' : 'GET'), headers: h, body: opts.raw || (opts.body ? JSON.stringify(opts.body) : undefined) });
    const j = await r.json().catch(() => ({}));
    if (r.status === 401 && opts.auth) {
      sessionStorage.removeItem(KEY);
      if (saved) throw new Error('Your creator sign-in expired. Switch back to the creator wallet and sign in again.');
      if (hadCached) return send(true);
    }
    if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
    return j;
  };
  return send(false);
}
// Re-encode any picked image to WebP (max dimension) in the browser before upload (Worker re-validates type/size/dims).
export async function uploadImage(file: File, max: number): Promise<string> {
  if (!/^image\//.test(file.type)) throw new Error('Images only');
  if (file.size > 15 * 1024 * 1024) throw new Error('Image too large');
  const bmp = await createImageBitmap(file);
  const k = Math.min(1, max / Math.max(bmp.width, bmp.height));
  const c = document.createElement('canvas'); c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k);
  c.getContext('2d')!.drawImage(bmp, 0, 0, c.width, c.height);
  let q = 0.86, blob: Blob | null = null;
  for (; q > 0.4; q -= 0.12) { blob = await new Promise(r => c.toBlob(r, 'image/webp', q)); if (blob && blob.size <= 1.9 * 1024 * 1024) break; }
  if (!blob || blob.size > 2 * 1024 * 1024) throw new Error('Could not compress under 2MB');
  const j = await api('/media', { raw: blob, auth: true }); return j.url;
}
