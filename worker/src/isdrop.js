// Launchpad deploy check: is `drop` registered on `factory` (isDrop(), or isPacks() for pack factories)?
// Tri-state so a transient RPC failure is never reported as "not a MultiSea launchpad drop":
//   true    -> a configured RPC returned a 32-byte ABI bool 1
//   false   -> an RPC answered definitively (bool 0, empty 0x from a non-contract, or a revert) and none said true
//   'error' -> every configured RPC failed / timed out / returned 403 / a non-revert JSON-RPC error (twice)
// Calls go straight to each chain's RPC list (chains[k].rpcs) with the MultiSea UA, since several public RPCs
// (Robinhood's official endpoint among them) answer 403 to an empty or Cloudflare-Workers User-Agent.
import { RPC_UA } from './rpcrace.js';

export const ISDROP_TIMEOUT_MS = 3500;
const SEL = { isDrop: '0xd7cff6ed', isPacks: '0x5b3d7ed0' };

// keccak256 selectors: isDrop(address) = 0xd7cff6ed, isPacks(address) = 0x5b3d7ed0
const word = a => String(a).toLowerCase().replace(/^0x/, '').padStart(64, '0');

async function callOne(url, to, data, timeoutMs, fetchImpl) {
  const ac = new AbortController(); const to_ = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const r = await fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json', 'user-agent': RPC_UA }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to, data }, 'latest'] }), signal: ac.signal });
    if (!r.ok) return 'fail';
    const j = await r.json().catch(() => null);
    if (!j || typeof j !== 'object') return 'fail';
    if (j.error) {
      const m = String(j.error.message || '');
      // A revert is the contract answering (e.g. a factory without this view); anything else is an RPC problem.
      if (j.error.code === 3 || /execution reverted|invalid opcode/i.test(m)) return 'no';
      return 'fail';
    }
    const v = j.result;
    if (typeof v !== 'string' || !/^0x[0-9a-fA-F]*$/.test(v)) return 'fail';
    if (v === '0x') return 'no'; // no code at the factory address on this chain -> not a drop there
    if (v.length !== 66) return 'fail';
    const n = BigInt(v);
    return n === 1n ? 'yes' : n === 0n ? 'no' : 'fail';
  } catch { return 'fail'; }
  finally { clearTimeout(to_); }
}

// Ask every RPC in parallel; 'yes' wins, else 'no' if any answered definitively, else 'fail'.
async function askAll(urls, to, data, timeoutMs, fetchImpl) {
  const rs = await Promise.all(urls.map(u => callOne(u, to, data, timeoutMs, fetchImpl)));
  return rs.includes('yes') ? 'yes' : rs.includes('no') ? 'no' : 'fail';
}

export async function checkDropOnChain(chainCfg, factory, drop, { timeoutMs = ISDROP_TIMEOUT_MS, rounds = 2, fetchImpl = fetch } = {}) {
  if (!chainCfg || !factory) return false;
  const urls = [...new Set([...(chainCfg.rpcs || []), chainCfg.rpc, chainCfg.rpcFallback].flat().filter(Boolean))];
  if (!urls.length) return 'error';
  const arg = word(drop);
  for (const name of ['isDrop', 'isPacks']) {
    const data = SEL[name] + arg;
    let r = 'fail';
    for (let i = 0; i < rounds && r === 'fail'; i++) r = await askAll(urls, factory, data, timeoutMs, fetchImpl);
    if (r === 'yes') return true;
    if (r === 'fail') return 'error'; // could not check this view anywhere -> don't claim "not a drop"
  }
  return false;
}
