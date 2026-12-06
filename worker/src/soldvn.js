// 2-of-2 DVN check for Solana bridge-mirror routes (EVM MultiSeaSolanaGateway <-> the MultiSea Solana program's Store).
// A route is usable only when BOTH ends require at least 2 DVNs that include LayerZero Labs and Horizen:
//   EVM side: the gateway's effective send + receive ULN config for the Solana eid (endpoint library + getUlnConfig).
//   Solana side: the Store's send + receive ULN302 config for the EVM chain's eid (the OApp's own config, or LayerZero's default
//   when the OApp has none / count 0), and the endpoint library the Store uses for that eid must be ULN302.
// Pure reads; used by bridgeauto before a listing with Solana is published, and by GET /bridge/solana-routes.
import { findPda, b58 } from './solswitch.js';
import { solKey } from './solanadrop.js';
import { DVN_ABI, ulnProblem } from './dvncheck.js';

export const SOL_DEFAULTS = { eid: 30168, endpoint: '76y77prsiCMvXMjuoZ5VRrhG5qYBrUMYTE5WgHqgjEn6', uln: '7a4WjyR8VZ7yZz5XJAKm39BUGn5iT9CKcv2pmG9tdXVH',
  dvns: { labs: '4VDjp6XQaxoZf5RGwiPU9NR1EXSZn2TP4ATMmiSzLfhb', horizen: 'HR9NQKK1ynW9NzgdM37dU5CBtqRHTukmbMKS7qkwSkHX' } };
const S = s => new TextEncoder().encode(s);
const be32 = n => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n, false); return b; };
const ZERO = '11111111111111111111111111111111';

/** ULN302 SendConfig / ReceiveConfig account: disc 8 | bump 1 | confirmations u64 | required u8 | optional u8 | threshold u8 | required Vec<Pubkey> | optional Vec<Pubkey> */
export function decodeSolUln(d) {
  if (!d || d.length < 8 + 1 + 8 + 3 + 8) return null;
  const dv = new DataView(d.buffer, d.byteOffset, d.byteLength); let o = 9;
  const confirmations = dv.getBigUint64(o, true); o += 8;
  const requiredDVNCount = d[o], optionalDVNCount = d[o + 1], optionalDVNThreshold = d[o + 2]; o += 3;
  const vec = () => { const n = dv.getUint32(o, true); o += 4; const out = []; for (let i = 0; i < n && o + 32 <= d.length; i++, o += 32) out.push(b58(d.subarray(o, o + 32))); return out; };
  const requiredDVNs = vec(), optionalDVNs = vec();
  return { confirmations, requiredDVNCount, optionalDVNCount, optionalDVNThreshold, requiredDVNs, optionalDVNs };
}
/** ULN merge rule (same as LayerZero): count 0 = use the default's DVNs, 255 = none. */
export function effectiveSolUln(oapp, def) {
  const req = !oapp || oapp.requiredDVNCount === 0 ? def : oapp;
  if (!req) return null;
  return { requiredDVNCount: req.requiredDVNCount === 255 ? 0 : req.requiredDVNCount, requiredDVNs: req.requiredDVNCount === 255 ? [] : req.requiredDVNs };
}
// ulnProblem compares lower-cased strings; base58 keys are compared exactly, so wrap them.
const solProblem = (u, dvns) => ulnProblem(u && { requiredDVNCount: u.requiredDVNCount, requiredDVNs: u.requiredDVNs.map(x => 'sol:' + x) }, { labs: 'sol:' + dvns.labs, horizen: 'sol:' + dvns.horizen });

/** The Solana accounts one eid's check reads, in order. */
export function solRouteAccounts(sol, store, eid) {
  const e = be32(eid), st = solKey(store);
  return [
    findPda([S('SendConfig'), e, st], sol.uln), findPda([S('ReceiveConfig'), e, st], sol.uln), findPda([S('SendConfig'), e], sol.uln), findPda([S('ReceiveConfig'), e], sol.uln),
    findPda([S('SendLibraryConfig'), st, e], sol.endpoint), findPda([S('ReceiveLibraryConfig'), st, e], sol.endpoint), findPda([S('SendLibraryConfig'), e], sol.endpoint), findPda([S('ReceiveLibraryConfig'), e], sol.endpoint),
  ];
}
/** Problems on the Solana side for `eid` given the 8 accounts' data (Uint8Array | null) from solRouteAccounts. */
export function solSideProblems(sol, eid, name, datas) {
  const [so, ro, sd, rd, sl, rl, dsl, drl] = datas, out = [];
  const ulnLib = findPda([S('MessageLib')], sol.uln);
  const lib = (own, def) => { const m = own && own.length >= 40 ? b58(own.subarray(8, 40)) : ZERO; return m !== ZERO ? m : def && def.length >= 40 ? b58(def.subarray(8, 40)) : ZERO; };
  if (lib(sl, dsl) !== ulnLib) out.push(`Solana→${name} send: the Store does not use ULN302 for this chain`);
  if (lib(rl, drl) !== ulnLib) out.push(`${name}→Solana receive: the Store does not use ULN302 for this chain`);
  const ps = solProblem(effectiveSolUln(decodeSolUln(so), decodeSolUln(sd)), sol.dvns); if (ps) out.push(`Solana→${name} send: ${ps}`);
  const pr = solProblem(effectiveSolUln(decodeSolUln(ro), decodeSolUln(rd)), sol.dvns); if (pr) out.push(`${name}→Solana receive: ${pr}`);
  return out;
}

/** Full check for `chains` (bridge.json keys). gateways = { [chain]: address }. read(chain, req) = viem readContract;
 *  solAccounts(keys[]) -> [{ owner, data: Uint8Array } | null] (getMultipleAccounts). Returns problems ([] = OK). */
export async function checkSolanaRoutes(cfg, read, solAccounts, chains, gateways) {
  const sol = { ...SOL_DEFAULTS, ...(cfg.solanaMirrors || {}), dvns: { ...SOL_DEFAULTS.dvns, ...(cfg.solanaMirrors?.dvns || {}) } };
  const out = [];
  if (!sol.store) return ['Solana: no Store address in bridge.json (solanaMirrors.store)'];
  for (const k of chains) {
    const C = cfg.chains[k], gw = gateways[k], name = C?.name || k;
    if (!gw) { out.push(`${name}↔Solana: no Solana gateway recorded for this chain`); continue; }
    if (!C?.endpoint || !C?.dvns) { out.push(`${name}↔Solana: no endpoint/DVN data in bridge.json`); continue; }
    try {
      const sl = await read(k, { address: C.endpoint, abi: DVN_ABI, functionName: 'getSendLibrary', args: [gw, sol.eid] });
      const p = ulnProblem(await read(k, { address: sl, abi: DVN_ABI, functionName: 'getUlnConfig', args: [gw, sol.eid] }), C.dvns); if (p) out.push(`${name}→Solana send: ${p}`);
      const [rl] = await read(k, { address: C.endpoint, abi: DVN_ABI, functionName: 'getReceiveLibrary', args: [gw, sol.eid] });
      const q = ulnProblem(await read(k, { address: rl, abi: DVN_ABI, functionName: 'getUlnConfig', args: [gw, sol.eid] }), C.dvns); if (q) out.push(`Solana→${name} receive: ${q}`);
    } catch (e) { out.push(`${name}↔Solana gateway: could not read (${String(e?.shortMessage || e?.message || e).slice(0, 80)})`); }
    try {
      const accs = await solAccounts(solRouteAccounts(sol, sol.store, C.eid));
      out.push(...solSideProblems(sol, C.eid, name, accs.map(a => a?.data || null)));
    } catch (e) { out.push(`Solana↔${name}: could not read Solana (${String(e?.message || e).slice(0, 80)})`); }
  }
  return out;
}

/** getMultipleAccounts over a list of RPC URLs (first that answers). */
export const solAccountsVia = (urls, fetchFn = fetch) => async keys => {
  let last = '';
  for (const u of urls) {
    try {
      const r = await fetchFn(u, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getMultipleAccounts', params: [keys, { encoding: 'base64', commitment: 'confirmed' }] }), signal: AbortSignal.timeout(8000) });
      const j = await r.json(); if (!Array.isArray(j?.result?.value)) throw new Error(j?.error?.message || 'HTTP ' + r.status);
      return j.result.value.map(v => (v ? { owner: v.owner, data: Uint8Array.from(atob(v.data[0]), c => c.charCodeAt(0)) } : null));
    } catch (e) { last = String(e?.message || e); }
  }
  throw new Error('Solana RPC did not answer: ' + last.slice(0, 80));
};
