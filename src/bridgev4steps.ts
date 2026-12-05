// Pure step builder for the V4 section of /deploy-bridge-v3-fix: MultiSeaFactoryV4 (wire() writes LayerZero Labs + Horizen as 2 REQUIRED
// DVNs, both sides) + its EscrowDeployer + MirrorDeployer. Same 7 steps as the V3 fix, signed by the admin wallet; no server key.
import { encodeAbiParameters, encodeFunctionData, parseAbi, type Hex, type Address } from 'viem';
import ART from '../config/bridgev4-artifact.json';
import type { Live, State, Step } from './bridgev3fixsteps';
export const A4 = ART as any;
export const ADMIN4 = A4.admin as Address;
const ROUTE = '(address sendLib, address receiveLib, address executor, address[] dvns, uint64 confirmations)';
export const FAC4 = parseAbi([
  'function owner() view returns (address)', 'function endpoint() view returns (address)', 'function escrowDeployer() view returns (address)', 'function mirrorDeployer() view returns (address)',
  'function gasWallet() view returns (address)', 'function operators(address) view returns (bool)', 'function priceFeed() view returns (address)', 'function maxPriceAge() view returns (uint256)',
  'function supportedChains() view returns (uint256)', 'function baseGasCost() view returns (uint256)', 'function chainGasCost(uint32) view returns (uint256)', 'function feeWallet() view returns (address)',
  `function lzRoute() view returns (${ROUTE})`, 'function remoteConfirmations(uint32) view returns (uint64)',
  'function setEscrowDeployer(address)', 'function setMirrorDeployer(address)',
  `function setLzRoute(${ROUTE} r, uint32[] eids, uint64[] confs)`,
  'function setGasCosts(uint32[] eids, uint256[] costs)']);
const DEP = parseAbi(['function factory() view returns (address)']);
const ctor = (types: string[], args: any[]) => encodeAbiParameters(types.map(type => ({ type })), args).slice(2);
const Z = '0x0000000000000000000000000000000000000000' as Address;
const lc = (a: any) => String(a).toLowerCase();

export function stepsFor4(k: string, live: Live, st: State): Step[] {
  const c = A4.chains[k]; const s: Step[] = []; const f = (st.factory ?? Z) as Address;
  s.push({ id: 1, kind: 'deploy', key: 'factory', label: 'Deploy MultiSeaFactoryV4 (Labs + Horizen wiring)', data: (A4.factory + ctor(['address', 'address', 'address', 'address', 'address', 'uint256', 'uint256'], [c.endpoint, ADMIN4, live.operator, A4.feeWallet, live.feed, live.age, BigInt(A4.supportedChains)])) as Hex });
  s.push({ id: 2, kind: 'deploy', key: 'escrowDeployer', label: 'Deploy EscrowDeployer (for V4)', data: (A4.escrowDeployer + ctor(['address'], [f])) as Hex });
  s.push({ id: 3, kind: 'deploy', key: 'mirrorDeployer', label: 'Deploy MirrorDeployer (for V4)', data: (A4.mirrorDeployer + ctor(['address'], [f])) as Hex });
  s.push({ id: 4, kind: 'call', to: f, label: 'Link the EscrowDeployer (one-time)', data: encodeFunctionData({ abi: FAC4, functionName: 'setEscrowDeployer', args: [st.escrowDeployer ?? Z] }) });
  s.push({ id: 5, kind: 'call', to: f, label: 'Link the MirrorDeployer (one-time)', data: encodeFunctionData({ abi: FAC4, functionName: 'setMirrorDeployer', args: [st.mirrorDeployer ?? Z] }) });
  s.push({ id: 6, kind: 'call', to: f, label: 'Set the LayerZero route (LayerZero Labs + Horizen required)', data: encodeFunctionData({ abi: FAC4, functionName: 'setLzRoute', args: [{ sendLib: c.route.sendLib, receiveLib: c.route.receiveLib, executor: c.route.executor, dvns: c.route.dvns, confirmations: BigInt(c.route.confirmations) }, c.remoteEids, c.remoteConfirmations.map(BigInt)] }) });
  s.push({ id: 7, kind: 'call', to: f, label: 'Set the listing gas costs (copied from today\'s factory)', data: encodeFunctionData({ abi: FAC4, functionName: 'setGasCosts', args: [[0, ...c.remoteEids], [live.base, ...live.costs]] }) });
  return s;
}
const routeOk = (r: any, c: any) => !!r && lc(r.sendLib ?? r[0]) === lc(c.route.sendLib) && lc(r.receiveLib ?? r[1]) === lc(c.route.receiveLib) && lc(r.executor ?? r[2]) === lc(c.route.executor)
  && JSON.stringify([...(r.dvns ?? r[3])].map(lc)) === JSON.stringify(c.route.dvns.map(lc)) && BigInt(r.confirmations ?? r[4]) === BigInt(c.route.confirmations);
/** Which steps are already done on-chain (for resume). */
export async function doneSteps4(k: string, live: Live, st: State, pub: any): Promise<Record<number, boolean>> {
  const c = A4.chains[k]; const d: Record<number, boolean> = {};
  const code = async (a?: Address) => { if (!a) return false; const b = await pub.getCode({ address: a }).catch(() => null); return !!b && b !== '0x'; };
  d[1] = await code(st.factory); d[2] = await code(st.escrowDeployer); d[3] = await code(st.mirrorDeployer);
  if (d[1]) {
    const rd = (functionName: string, args: any[] = []) => pub.readContract({ address: st.factory, abi: FAC4, functionName, args }).catch(() => null);
    d[4] = !!st.escrowDeployer && lc(await rd('escrowDeployer')) === lc(st.escrowDeployer);
    d[5] = !!st.mirrorDeployer && lc(await rd('mirrorDeployer')) === lc(st.mirrorDeployer);
    d[6] = routeOk(await rd('lzRoute'), c) && (await Promise.all(c.remoteEids.map((e: number) => rd('remoteConfirmations', [e])))).every((v: any, i: number) => v === BigInt(c.remoteConfirmations[i]));
    d[7] = ((await rd('baseGasCost')) as bigint) === live.base && (await Promise.all(c.remoteEids.map((e: number) => rd('chainGasCost', [e])))).every((v: any, i: number) => v === live.costs[i]);
  } else d[4] = d[5] = d[6] = d[7] = false;
  return d;
}
/** Final read-back that the finished chain is correct. Returns problems ([] = verified). */
export async function verifyChain4(k: string, live: Live, st: State, pub: any): Promise<string[]> {
  const c = A4.chains[k]; const bad: string[] = []; const f = st.factory!;
  const rd = (a: Address, abi: any, functionName: string, args: any[] = []) => pub.readContract({ address: a, abi, functionName, args }).catch(() => null);
  const eq = (x: any, y: any) => lc(x) === lc(y);
  if (!eq(await rd(f, FAC4, 'owner'), ADMIN4)) bad.push('factory owner is not the admin');
  if (!eq(await rd(f, FAC4, 'endpoint'), c.endpoint)) bad.push('factory endpoint differs');
  if (!eq(await rd(f, FAC4, 'feeWallet'), A4.feeWallet)) bad.push('fee wallet differs');
  if (!eq(await rd(f, FAC4, 'priceFeed'), live.feed)) bad.push('price feed differs');
  if (!eq(await rd(f, FAC4, 'gasWallet'), live.operator)) bad.push('gas wallet differs');
  if (await rd(f, FAC4, 'operators', [live.operator]) !== true) bad.push('server operator is not an operator');
  if (!eq(await rd(f, FAC4, 'escrowDeployer'), st.escrowDeployer)) bad.push('escrow deployer not linked');
  if (!eq(await rd(f, FAC4, 'mirrorDeployer'), st.mirrorDeployer)) bad.push('mirror deployer not linked');
  if (!eq(await rd(st.escrowDeployer!, DEP, 'factory'), f)) bad.push('escrow deployer points at another factory');
  if (!eq(await rd(st.mirrorDeployer!, DEP, 'factory'), f)) bad.push('mirror deployer points at another factory');
  if (!routeOk(await rd(f, FAC4, 'lzRoute'), c)) bad.push('LayerZero route differs (libraries, executor, Labs + Horizen DVNs or confirmations)');
  for (let i = 0; i < c.remoteEids.length; i++) { if (await rd(f, FAC4, 'remoteConfirmations', [c.remoteEids[i]]) !== BigInt(c.remoteConfirmations[i])) bad.push('confirmations differ for eid ' + c.remoteEids[i]); if (await rd(f, FAC4, 'chainGasCost', [c.remoteEids[i]]) !== live.costs[i]) bad.push('gas cost differs for eid ' + c.remoteEids[i]); }
  if (await rd(f, FAC4, 'baseGasCost') !== live.base) bad.push('base gas cost differs');
  return bad;
}
