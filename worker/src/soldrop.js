// Launchpad Solana deploy check: is `acct` this drop's Drop PDA on the MultiSea Solana program?
// Tri-state, like isdrop.js, so an RPC failure is never reported as "not this drop":
//   'ok'       -> owned by the program and bytes 40..72 carry this drop's collectionId
//   'missing'  -> an RPC answered and the account does not exist (not deployed / not confirmed yet)
//   'mismatch' -> the account exists but is not owned by the program, or its collectionId differs
//   'error'    -> every configured Solana RPC failed / timed out / 429 / 403 / JSON-RPC error
// Drop layout (src/solanaomni.ts decodeDrop): kind(1) | ?(2) | flags(1) | feeBps(2) | royaltyBps(2) | hubEid(4) |
//   maxSupply(4) | mintedHere(4) | pendingQty(4) | held(8) | nextRid(8) | collectionId(32) -> cid at bytes 40..72.
// The old check read bytes 8..40 (hubEid..nextRid), so every real Solana drop was rejected.
// Several public Solana RPCs rate-limit or refuse Cloudflare Worker IPs (publicnode 429, mainnet-beta 403), so all
// configured RPCs (solRpcList) are asked in parallel, in up to 2 rounds.
import { solRpcList } from './solswitch.js';

export const SOL_DROP_CID_OFF = 40;
export const SOL_DROP_TIMEOUT_MS = 5000;

async function one(url, acct, timeoutMs, fetchImpl) {
  const ac = new AbortController(); const t = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const r = await fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json', 'user-agent': 'Mozilla/5.0 (compatible; MultiSea/1.0; +https://multisea.io)' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getAccountInfo', params: [acct, { encoding: 'base64', commitment: 'confirmed' }] }), signal: ac.signal });
    if (!r.ok) return { s: 'fail' };
    const j = await r.json().catch(() => null);
    if (!j || typeof j !== 'object' || j.error || !j.result || !('value' in j.result)) return { s: 'fail' };
    const v = j.result.value;
    if (v === null) return { s: 'missing' };
    const d = Array.isArray(v.data) ? v.data[0] : null;
    if (typeof v.owner !== 'string' || typeof d !== 'string') return { s: 'fail' };
    return { s: 'acct', owner: v.owner, data: d, enc: v.data[1] };
  } catch { return { s: 'fail' }; }
  finally { clearTimeout(t); }
}

const hex = b => [...b].map(x => x.toString(16).padStart(2, '0')).join('');

/** -> 'ok' | 'missing' | 'mismatch' | 'error'. missingWaitMs: pause before re-asking when the account is not there yet. */
export async function checkSolDrop(LP, acct, programId, cidHex, { timeoutMs = SOL_DROP_TIMEOUT_MS, rounds = 2, missingWaitMs = 1500, fetchImpl = fetch, urls = null, sleep = ms => new Promise(r => setTimeout(r, ms)) } = {}) {
  const list = urls || solRpcList(LP);
  if (!list.length || !programId) return 'error';
  const want = String(cidHex).replace(/^0x/, '').toLowerCase();
  let sawMissing = false;
  for (let i = 0; i < rounds; i++) {
    const rs = await Promise.all(list.map(u => one(u, acct, timeoutMs, fetchImpl)));
    const a = rs.find(x => x.s === 'acct');
    if (a) {
      if (a.owner !== programId) return 'mismatch';
      let raw; try { raw = Uint8Array.from(atob(a.data), c => c.charCodeAt(0)); } catch { return 'error'; }
      if (raw.length < SOL_DROP_CID_OFF + 32) return 'mismatch';
      return hex(raw.slice(SOL_DROP_CID_OFF, SOL_DROP_CID_OFF + 32)) === want ? 'ok' : 'mismatch';
    }
    if (rs.some(x => x.s === 'missing')) { sawMissing = true; if (i + 1 < rounds && missingWaitMs) await sleep(missingWaitMs); continue; }
    // every RPC failed this round -> retry
  }
  return sawMissing ? 'missing' : 'error';
}
