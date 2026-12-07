// ERC-1271 / ERC-6492 message verification for smart-contract wallets (Coinbase Smart Wallet, Safe, ...), including counterfactual
// (not yet deployed) ones. Used by SIWE (/auth/verify) and the wallet-link flows.
// - RPC calls go through each chain's whole public RPC list (viem fallback) and send the MultiSea User-Agent: several public
//   endpoints (official Robinhood, drpc, nodeflare, rpc.apechain.com) answer 403 to an empty or Workers UA.
// - The chain named in the message is tried first, then every other MultiSea chain: a smart wallet's contract (or its factory) may
//   exist only on some chains, and a wallet signing "for" Base may be deployed elsewhere. First success wins.
import { createPublicClient, http, fallback } from 'viem';
import { RPC_UA } from './rpcrace.js';

export const SMART_CHAINS = ['base', 'ethereum', 'apechain', 'bnb', 'robinhood'];
export const rpcUrls = c => (c?.rpcs?.length ? c.rpcs : [c?.rpc]).filter(Boolean);
export function rpcClient(c) {
  return createPublicClient({ transport: fallback(rpcUrls(c).map(u => http(u, { timeout: 8000, retryCount: 0, fetchOptions: { headers: { 'user-agent': RPC_UA } } })), { retryCount: 0 }) });
}
export async function verifySmartMessage({ chains, address, message, signature, chainId, clientFor = rpcClient, keys = SMART_CHAINS }) {
  const ks = keys.filter(k => chains[k]);
  const first = ks.find(k => chains[k].chainId === chainId);
  const check = async k => !!(await clientFor(chains[k]).verifyMessage({ address, message, signature }).catch(() => false));
  if (first && await check(first)) return true;
  const rest = ks.filter(k => k !== first);
  if (!rest.length) return false;
  return new Promise(resolve => {
    let left = rest.length;
    for (const k of rest) check(k).then(ok => { if (ok) resolve(true); else if (--left === 0) resolve(false); }, () => { if (--left === 0) resolve(false); });
  });
}
