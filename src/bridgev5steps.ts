// Pure step builder for the V5 section of /deploy-bridge-v3-fix: Solana bridge mirrors. Per chain, 10 transactions signed by the
// admin wallet (no server key): the 7 V4 steps for MultiSeaFactoryV5 (+ EscrowDeployerV3 + MultiSeaMirrorDeployer, Labs + Horizen
// wiring), then deploy MultiSeaSolanaGateway, wire it to the Solana Store with Labs + Horizen as 2 required DVNs on send and receive,
// and record it on the factory (setSolanaGateway, one-time). Nothing here changes bridge.json.
import { encodeAbiParameters, encodeFunctionData, parseAbi, type Hex, type Address } from 'viem';
import ART from '../config/bridgev5-artifact.json';
import type { Live, Step } from './bridgev3fixsteps';
import { FAC4 } from './bridgev4steps';
export const A5 = ART as any;
export const ADMIN5 = A5.admin as Address;
export type State5 = { factory?: Address; escrowDeployer?: Address; mirrorDeployer?: Address; gateway?: Address };
export const FAC5 = [...FAC4, ...parseAbi(['function solanaGateway() view returns (address)', 'function setSolanaGateway(address)'])] as const;
export const GW5 = parseAbi(['function owner() view returns (address)', 'function factory() view returns (address)', 'function solanaEid() view returns (uint32)', 'function peers(uint32) view returns (bytes32)',
  'function routeDvns(bool) view returns (uint256)', 'function pinnedDvns() view returns (address[])', 'function endpoint() view returns (address)',
  'function wire(bytes32 peer, address sendLib, address receiveLib, address executor, address[] dvns, uint64 sendConfirmations, uint64 receiveConfirmations)']);
const DEP = parseAbi(['function factory() view returns (address)']);
const ctor = (types: string[], args: any[]) => encodeAbiParameters(types.map(type => ({ type })), args).slice(2);
const Z = '0x0000000000000000000000000000000000000000' as Address;
const lc = (a: any) => String(a).toLowerCase();
export const STEPS5 = 10;

export function stepsFor5(k: string, live: Live, st: State5): Step[] {
  const c = A5.chains[k]; const s: Step[] = []; const f = (st.factory ?? Z) as Address; const g = (st.gateway ?? Z) as Address;
  s.push({ id: 1, kind: 'deploy', key: 'factory', label: 'Deploy MultiSeaFactoryV5 (Solana mirrors, Labs + Horizen wiring)', data: (A5.factory + ctor(['address', 'address', 'address', 'address', 'address', 'uint256', 'uint256'], [c.endpoint, ADMIN5, live.operator, A5.feeWallet, live.feed, live.age, BigInt(A5.supportedChains)])) as Hex });
  s.push({ id: 2, kind: 'deploy', key: 'escrowDeployer', label: 'Deploy EscrowDeployerV3 (for V5)', data: (A5.escrowDeployer + ctor(['address'], [f])) as Hex });
  s.push({ id: 3, kind: 'deploy', key: 'mirrorDeployer', label: 'Deploy MirrorDeployer (for V5)', data: (A5.mirrorDeployer + ctor(['address'], [f])) as Hex });
  s.push({ id: 4, kind: 'call', to: f, label: 'Link the EscrowDeployer (one-time)', data: encodeFunctionData({ abi: FAC4, functionName: 'setEscrowDeployer', args: [st.escrowDeployer ?? Z] }) });
  s.push({ id: 5, kind: 'call', to: f, label: 'Link the MirrorDeployer (one-time)', data: encodeFunctionData({ abi: FAC4, functionName: 'setMirrorDeployer', args: [st.mirrorDeployer ?? Z] }) });
  s.push({ id: 6, kind: 'call', to: f, label: 'Set the LayerZero route (LayerZero Labs + Horizen required)', data: encodeFunctionData({ abi: FAC4, functionName: 'setLzRoute', args: [{ sendLib: c.route.sendLib, receiveLib: c.route.receiveLib, executor: c.route.executor, dvns: c.route.dvns, confirmations: BigInt(c.route.confirmations) }, c.remoteEids, c.remoteConfirmations.map(BigInt)] }) });
  s.push({ id: 7, kind: 'call', to: f, label: 'Set the listing gas costs (copied from today\'s factory)', data: encodeFunctionData({ abi: FAC4, functionName: 'setGasCosts', args: [[0, ...c.remoteEids], [live.base, ...live.costs]] }) });
  s.push({ id: 8, kind: 'deploy', key: 'gateway' as any, label: 'Deploy MultiSeaSolanaGateway', data: (A5.gateway + ctor(['address', 'address', 'uint32', 'address'], [c.endpoint, ADMIN5, A5.solana.eid, f])) as Hex });
  s.push({ id: 9, kind: 'call', to: g, label: `Wire the gateway to Solana (LayerZero Labs + Horizen required, ${c.gateway.sendConfirmations}/${c.gateway.receiveConfirmations} confirmations)`,
    data: encodeFunctionData({ abi: GW5, functionName: 'wire', args: [A5.solana.store32, c.route.sendLib, c.route.receiveLib, c.route.executor, c.route.dvns, BigInt(c.gateway.sendConfirmations), BigInt(c.gateway.receiveConfirmations)] }) });
  s.push({ id: 10, kind: 'call', to: f, label: 'Record the gateway on the factory (one-time; turns Solana on for V5 listings here)', data: encodeFunctionData({ abi: FAC5, functionName: 'setSolanaGateway', args: [g] }) });
  return s;
}
const routeOk = (r: any, c: any) => !!r && lc(r.sendLib ?? r[0]) === lc(c.route.sendLib) && lc(r.receiveLib ?? r[1]) === lc(c.route.receiveLib) && lc(r.executor ?? r[2]) === lc(c.route.executor)
  && JSON.stringify([...(r.dvns ?? r[3])].map(lc)) === JSON.stringify(c.route.dvns.map(lc)) && BigInt(r.confirmations ?? r[4]) === BigInt(c.route.confirmations);
export async function doneSteps5(k: string, live: Live, st: State5, pub: any): Promise<Record<number, boolean>> {
  const c = A5.chains[k]; const d: Record<number, boolean> = {};
  const code = async (a?: Address) => { if (!a) return false; const b = await pub.getCode({ address: a }).catch(() => null); return !!b && b !== '0x'; };
  d[1] = await code(st.factory); d[2] = await code(st.escrowDeployer); d[3] = await code(st.mirrorDeployer); d[8] = await code(st.gateway);
  const rd = (a: Address, abi: any, functionName: string, args: any[] = []) => pub.readContract({ address: a, abi, functionName, args }).catch(() => null);
  if (d[1]) {
    const f = st.factory!;
    d[4] = !!st.escrowDeployer && lc(await rd(f, FAC4, 'escrowDeployer')) === lc(st.escrowDeployer);
    d[5] = !!st.mirrorDeployer && lc(await rd(f, FAC4, 'mirrorDeployer')) === lc(st.mirrorDeployer);
    d[6] = routeOk(await rd(f, FAC4, 'lzRoute'), c) && (await Promise.all(c.remoteEids.map((e: number) => rd(f, FAC4, 'remoteConfirmations', [e])))).every((v: any, i: number) => v === BigInt(c.remoteConfirmations[i]));
    d[7] = ((await rd(f, FAC4, 'baseGasCost')) as bigint) === live.base && (await Promise.all(c.remoteEids.map((e: number) => rd(f, FAC4, 'chainGasCost', [e])))).every((v: any, i: number) => v === live.costs[i]);
    d[10] = !!st.gateway && lc(await rd(f, FAC5, 'solanaGateway')) === lc(st.gateway);
  } else d[4] = d[5] = d[6] = d[7] = d[10] = false;
  d[9] = d[8] ? lc(await rd(st.gateway!, GW5, 'peers', [A5.solana.eid])) === lc(A5.solana.store32) && Number(await rd(st.gateway!, GW5, 'routeDvns', [true]) ?? 0) >= 2 && Number(await rd(st.gateway!, GW5, 'routeDvns', [false]) ?? 0) >= 2 : false;
  return d;
}
export async function verifyChain5(k: string, live: Live, st: State5, pub: any): Promise<string[]> {
  const c = A5.chains[k]; const bad: string[] = []; const f = st.factory!, g = st.gateway!;
  const rd = (a: Address, abi: any, functionName: string, args: any[] = []) => pub.readContract({ address: a, abi, functionName, args }).catch(() => null);
  const eq = (x: any, y: any) => lc(x) === lc(y);
  if (!eq(await rd(f, FAC4, 'owner'), ADMIN5)) bad.push('factory owner is not the admin');
  if (!eq(await rd(f, FAC4, 'endpoint'), c.endpoint)) bad.push('factory endpoint differs');
  if (!eq(await rd(f, FAC4, 'feeWallet'), A5.feeWallet)) bad.push('fee wallet differs');
  if (!eq(await rd(f, FAC4, 'priceFeed'), live.feed)) bad.push('price feed differs');
  if (!eq(await rd(f, FAC4, 'gasWallet'), live.operator)) bad.push('gas wallet differs');
  if (await rd(f, FAC4, 'operators', [live.operator]) !== true) bad.push('server operator is not an operator');
  if (!eq(await rd(st.escrowDeployer!, DEP, 'factory'), f)) bad.push('escrow deployer points at another factory');
  if (!eq(await rd(st.mirrorDeployer!, DEP, 'factory'), f)) bad.push('mirror deployer points at another factory');
  if (!routeOk(await rd(f, FAC4, 'lzRoute'), c)) bad.push('LayerZero route differs');
  if (!eq(await rd(f, FAC5, 'solanaGateway'), g)) bad.push('gateway not recorded on the factory');
  if (!eq(await rd(g, GW5, 'owner'), ADMIN5)) bad.push('gateway owner is not the admin');
  if (!eq(await rd(g, GW5, 'factory'), f)) bad.push('gateway points at another factory');
  if (!eq(await rd(g, GW5, 'endpoint'), c.endpoint)) bad.push('gateway endpoint differs');
  if (Number(await rd(g, GW5, 'solanaEid')) !== A5.solana.eid) bad.push('gateway Solana id differs');
  if (!eq(await rd(g, GW5, 'peers', [A5.solana.eid]), A5.solana.store32)) bad.push('gateway peer is not the Solana Store');
  for (const send of [true, false]) if (Number(await rd(g, GW5, 'routeDvns', [send]) ?? 0) < 2) bad.push(`gateway ${send ? 'send' : 'receive'} route is not Labs + Horizen 2-of-2`);
  return bad;
}
