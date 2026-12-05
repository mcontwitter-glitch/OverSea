// 2-of-2 DVN check (GB-34): a MultiSea route is only usable when BOTH ends require at least 2 DVNs that include LayerZero Labs and
// Horizen. LayerZero Labs refuses to sign 1-of-1 setups since Apr 19, 2026, so a 1/1 route strands every message sent on it.
// Reads the EFFECTIVE config (endpoint library + ULN getUlnConfig, defaults resolved), so an unset route that falls back to a dead
// default DVN fails too. Pure reads; used after wire (bridgeauto) and before any Refuel send.
import { parseAbi } from 'viem';

const ULN = '(uint64 confirmations,uint8 requiredDVNCount,uint8 optionalDVNCount,uint8 optionalDVNThreshold,address[] requiredDVNs,address[] optionalDVNs)';
export const DVN_ABI = parseAbi([
  'function getSendLibrary(address,uint32) view returns (address)',
  'function getReceiveLibrary(address,uint32) view returns (address,bool)',
  `function getUlnConfig(address,uint32) view returns (${ULN})`,
]);
const lc = s => String(s || '').toLowerCase();

// Why one side's effective ULN config is not acceptable ('' = fine). want = { labs, horizen } for that chain.
export function ulnProblem(u, want) {
  const req = (u?.requiredDVNs || []).map(lc);
  if (Number(u?.requiredDVNCount) < 2 || req.length < 2) return `${req.length || Number(u?.requiredDVNCount) || 0} required DVN${req.length === 1 ? '' : 's'} (needs 2+)`;
  const miss = ['labs', 'horizen'].filter(n => !want?.[n] || !req.includes(lc(want[n])));
  if (miss.length) return `required DVNs do not include ${miss.map(n => (n === 'labs' ? 'LayerZero Labs' : 'Horizen')).join(' + ')}`;
  return '';
}

// One direction src -> dst: the sender's send config and the receiver's receive config. `read(chain, req)` = viem readContract on that chain.
// oapps = { [chain]: address }. Returns problems (strings); [] = OK.
export async function checkRoute(cfg, read, src, dst, oapps) {
  const S = cfg.chains[src], D = cfg.chains[dst], out = [];
  if (!S?.endpoint || !D?.endpoint || !S?.dvns || !D?.dvns) return [`${src}→${dst}: no endpoint/DVN data in bridge.json, so the 2-of-2 check cannot run`];
  try {
    const sl = await read(src, { address: S.endpoint, abi: DVN_ABI, functionName: 'getSendLibrary', args: [oapps[src], D.eid] });
    const p = ulnProblem(await read(src, { address: sl, abi: DVN_ABI, functionName: 'getUlnConfig', args: [oapps[src], D.eid] }), S.dvns);
    if (p) out.push(`${S.name || src}→${D.name || dst} send: ${p}`);
  } catch (e) { out.push(`${S.name || src}→${D.name || dst} send: could not read (${String(e?.shortMessage || e?.message || e).slice(0, 80)})`); }
  try {
    const [rl] = await read(dst, { address: D.endpoint, abi: DVN_ABI, functionName: 'getReceiveLibrary', args: [oapps[dst], S.eid] });
    const p = ulnProblem(await read(dst, { address: rl, abi: DVN_ABI, functionName: 'getUlnConfig', args: [oapps[dst], S.eid] }), D.dvns);
    if (p) out.push(`${S.name || src}→${D.name || dst} receive: ${p}`);
  } catch (e) { out.push(`${S.name || src}→${D.name || dst} receive: could not read (${String(e?.shortMessage || e?.message || e).slice(0, 80)})`); }
  return out;
}

// Every ordered pair of `chains` (both directions).
export async function checkMesh(cfg, read, chains, oapps) {
  const out = [];
  for (const a of chains) for (const b of chains) if (a !== b) out.push(...await checkRoute(cfg, read, a, b, oapps));
  return out;
}
