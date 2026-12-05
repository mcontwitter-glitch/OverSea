// /dvn-setup — pure logic (no DOM, no wallet): read an escrow's LayerZero ULN config, decide which of the 5 admin transactions
// are still needed, and build their calldata. Target config per route and side (send + receive):
//   confirmations (unchanged), requiredDVNCount 2 = {LayerZero Labs, Horizen}, optional none (the "Islands" setup).
// Order rule per route: the sending side is switched before the receiving side (a receiver that needs both DVNs must never
// get a message that was only assigned to one).
// Used by the page (src/dvnsetup.ts) and by the fork simulation. It never signs or sends anything.
import { encodeAbiParameters, encodeFunctionData, getAddress, parseAbi, type Address, type Hex } from 'viem';

export type ChainCfg = { eid: number; endpoint: Address; sendLib: Address; receiveLib: Address; dvns: { labs: Address; horizen: Address }; factories: Address[] };
export type Cfg = { admin: Address; chains: Record<string, ChainCfg>; collections: { slug: string; name: string; escrows: Record<string, Address>; owners?: Record<string, Address>; note?: string }[] };
export type Uln = { confirmations: bigint; requiredDVNCount: number; optionalDVNCount: number; optionalDVNThreshold: number; requiredDVNs: Address[]; optionalDVNs: Address[] };

export const DVN_NAMES = ['labs', 'horizen'] as const;
export const NIL = 255; // LayerZero: 255 = "none" (0 would mean "inherit LayerZero's default"), so optional DVNs can never leak in from a default
const ULN_TUPLE = '(uint64 confirmations,uint8 requiredDVNCount,uint8 optionalDVNCount,uint8 optionalDVNThreshold,address[] requiredDVNs,address[] optionalDVNs)';
export const ABI = parseAbi([
  'function owner() view returns (address)',
  'function peers(uint32) view returns (bytes32)',
  'function setDelegate(address)',
  'function transferOwnership(address)',
  'function transferEscrowOwnership(address escrow,address to)',
  'function delegates(address) view returns (address)',
  'function getSendLibrary(address,uint32) view returns (address)',
  'function getReceiveLibrary(address,uint32) view returns (address,bool)',
  'function setConfig(address oapp,address lib,(uint32 eid,uint32 configType,bytes config)[] params)',
  `function getUlnConfig(address,uint32) view returns (${ULN_TUPLE})`,
  'function getFee(uint32 dstEid,uint64 confirmations,address sender,bytes options) view returns (uint256)',
]);

const low = (a: string) => a.toLowerCase();
export const sortedDvns = (c: ChainCfg): Address[] => DVN_NAMES.map(n => getAddress(c.dvns[n])).sort((a, b) => (low(a) < low(b) ? -1 : 1));
export const targetUln = (confirmations: bigint, c: ChainCfg): Uln => ({ confirmations, requiredDVNCount: 2, optionalDVNCount: NIL, optionalDVNThreshold: 0, requiredDVNs: sortedDvns(c), optionalDVNs: [] });
export const encodeUln = (u: Uln): Hex => encodeAbiParameters(
  [{ type: 'tuple', components: [{ name: 'confirmations', type: 'uint64' }, { name: 'requiredDVNCount', type: 'uint8' }, { name: 'optionalDVNCount', type: 'uint8' }, { name: 'optionalDVNThreshold', type: 'uint8' }, { name: 'requiredDVNs', type: 'address[]' }, { name: 'optionalDVNs', type: 'address[]' }] }],
  [u as any]);

// What getUlnConfig returns (the effective config) once our custom config is stored: "255" optional reads back as 0 optional.
export function isTarget(eff: Uln, c: ChainCfg): boolean {
  const want = sortedDvns(c).map(low);
  return eff.requiredDVNCount === 2 && eff.requiredDVNs.length === 2 && eff.requiredDVNs.map(low).sort().join() === want.slice().sort().join()
    && eff.optionalDVNCount === 0 && eff.optionalDVNs.length === 0 && eff.optionalDVNThreshold === 0;
}
export function describe(eff: Uln, c: ChainCfg): string {
  const nm = (a: Address) => (DVN_NAMES.find(n => low(c.dvns[n]) === low(a)) ? ({ labs: 'LayerZero Labs', horizen: 'Horizen' } as any)[DVN_NAMES.find(n => low(c.dvns[n]) === low(a))!] : a.slice(0, 8) + '…');
  const parts: string[] = [];
  if (eff.requiredDVNs.length) parts.push(`required: ${eff.requiredDVNs.map(nm).join(' + ')}`);
  if (eff.optionalDVNs.length) parts.push(`${eff.optionalDVNThreshold}-of-${eff.optionalDVNCount} optional: ${eff.optionalDVNs.map(nm).join(', ')}`);
  return `${parts.join('; ') || 'none'} · ${eff.confirmations} confirmations`;
}

export type RouteLive = { remote: string; eid: number; peerSet: boolean; sendLib: Address; recvLib: Address; recvDefault: boolean; send: Uln; recv: Uln };
export type EscrowLive = { chain: string; escrow: Address; owner: Address; delegate: Address; routes: RouteLive[] };
type Pub = { readContract: (a: any) => Promise<any> };

export async function readEscrow(pub: Pub, cfg: Cfg, chain: string, escrow: Address): Promise<EscrowLive> {
  const c = cfg.chains[chain]; const rd = (address: Address, functionName: string, args?: any[]) => pub.readContract({ address, abi: ABI, functionName, args } as any);
  const [owner, delegate] = await Promise.all([rd(escrow, 'owner'), rd(c.endpoint, 'delegates', [escrow])]);
  const routes = await Promise.all(Object.keys(cfg.chains).filter(k => k !== chain).map(async (remote) => {
    const eid = cfg.chains[remote].eid;
    const [peer, sendLib, rcv] = await Promise.all([rd(escrow, 'peers', [eid]), rd(c.endpoint, 'getSendLibrary', [escrow, eid]), rd(c.endpoint, 'getReceiveLibrary', [escrow, eid])]);
    const [send, recv] = await Promise.all([rd(sendLib, 'getUlnConfig', [escrow, eid]), rd(rcv[0], 'getUlnConfig', [escrow, eid])]);
    const norm = (u: any): Uln => ({ confirmations: BigInt(u.confirmations), requiredDVNCount: Number(u.requiredDVNCount), optionalDVNCount: Number(u.optionalDVNCount), optionalDVNThreshold: Number(u.optionalDVNThreshold), requiredDVNs: [...u.requiredDVNs], optionalDVNs: [...u.optionalDVNs] });
    return { remote, eid, peerSet: BigInt(peer) !== 0n, sendLib: getAddress(sendLib), recvLib: getAddress(rcv[0]), recvDefault: !!rcv[1], send: norm(send), recv: norm(recv) } as RouteLive;
  }));
  return { chain, escrow: getAddress(escrow), owner: getAddress(owner), delegate: getAddress(delegate), routes };
}

export type RouteState = { remote: string; eid: number; sendOk: boolean; recvOk: boolean; skip?: string; send: Uln; recv: Uln };
export type Step = { id: 1 | 2 | 3 | 4 | 5 | string; label: string; detail: string; to: Address; data: Hex; needed: boolean; ready: boolean; gate?: 'config' | 'peer' };
// Extra steps (GB-34 rescue / ApeChain gate) that run on this escrow after steps 1–2 and before the conversion (3–4) and give-back (5).
export type Extra = { pending: boolean; blocked?: string; steps: Step[]; label: string };
export type Plan = { blocked?: string; routes: RouteState[]; steps: Step[]; pending: boolean; priorOwner?: Address; nextStep?: Step; txLeft: number; waiting?: string; readyNow: number };

// remoteBlocked: remote chain key -> reason (e.g. ApeChain halted). pairMismatch: remote key -> reason (confirmations differ between the two ends).
// remoteSendDone: remote chain key -> true once the SAME collection's escrow on that chain already sends to this chain with the new setup.
// The receive step (4) waits for that, so a message is never sent to one DVN while the receiver already requires two.
export function plan(cfg: Cfg, live: EscrowLive, opts: { remoteBlocked?: Record<string, string>; pairMismatch?: Record<string, string>; chainBlocked?: string; priorOwnerHint?: Address; remoteSendDone?: Record<string, boolean>; extra?: Extra; convertBlocked?: string } = {}): Plan {
  const c = cfg.chains[live.chain]; const admin = getAddress(cfg.admin);
  const knownFactory = c.factories.map(low).includes(low(live.owner));
  const priorOwner = knownFactory ? live.owner : (live.owner === admin ? opts.priorOwnerHint : undefined);
  const routes: RouteState[] = live.routes.map(r => {
    let skip: string | undefined;
    if (opts.remoteBlocked?.[r.remote]) skip = opts.remoteBlocked[r.remote];
    else if (!r.peerSet) skip = 'route is not wired (no peer set)';
    else if (low(r.sendLib) !== low(c.sendLib)) skip = 'send library is not the standard SendUln302 (' + r.sendLib + ')';
    else if (low(r.recvLib) !== low(c.receiveLib) || !r.recvDefault) skip = 'receive library is not the standard ReceiveUln302';
    else if (opts.pairMismatch?.[r.remote]) skip = opts.pairMismatch[r.remote];
    const rc = cfg.chains[r.remote];
    return { remote: r.remote, eid: r.eid, skip, send: r.send, recv: r.recv, sendOk: isTarget(r.send, c), recvOk: isTarget(r.recv, c), _rc: rc } as any;
  });
  const active = routes.filter(r => !r.skip);
  const sendTodo = active.filter(r => !r.sendOk); const recvTodo = active.filter(r => !r.recvOk);
  const pending = sendTodo.length + recvTodo.length > 0;
  const ex = opts.extra; const exPending = !!ex?.pending;
  let blocked = opts.chainBlocked || (exPending ? ex?.blocked : undefined);
  if (!blocked && !knownFactory && live.owner !== admin) blocked = `unexpected owner ${live.owner}: not one of the known MultiSea factories, so this page will not touch it`;
  if (!blocked && live.owner === admin && !priorOwner && (pending || exPending)) blocked = 'your wallet already owns this escrow but the previous owner (factory) is unknown here; return it by hand first';
  const factory = priorOwner;
  const notYet = recvTodo.filter(r => !opts.remoteSendDone?.[r.remote]).map(r => r.remote);
  const waiting = exPending ? `${ex!.label} first` : opts.convertBlocked ? opts.convertBlocked : notYet.length && recvTodo.length ? `waiting for the send step on ${notYet.join(', ')} first (send before receive)` : undefined;
  const work = pending || exPending; const convOk = !exPending && !opts.convertBlocked;
  // Converted earlier (owner = factory, delegate = your wallet): endpoint.setConfig only needs the delegate, so no ownership round-trip.
  const viaDelegate = !exPending && low(live.delegate) === low(admin) && live.owner !== admin;
  const param = (r: RouteState, side: 'send' | 'recv') => ({ eid: r.eid, configType: 2, config: encodeUln(targetUln((side === 'send' ? r.send : r.recv).confirmations, c)) });
  const mk = (id: Step['id'], label: string, detail: string, to: Address, data: Hex, needed: boolean, ready: boolean): Step => ({ id, label, detail, to, data, needed, ready });
  const steps: Step[] = [
    mk(1, 'Take ownership of the escrow', 'Factory.transferEscrowOwnership(escrow → your wallet). Only you (factory owner) can do this.', (factory || live.owner) as Address,
      encodeFunctionData({ abi: ABI, functionName: 'transferEscrowOwnership', args: [live.escrow, admin] }), work && live.owner !== admin && !viaDelegate, true),
    mk(2, 'Make your wallet the LayerZero delegate', 'Escrow.setDelegate(your wallet). Lets you call endpoint.setConfig for this escrow.', live.escrow,
      encodeFunctionData({ abi: ABI, functionName: 'setDelegate', args: [admin] }), work && low(live.delegate) !== low(admin), live.owner === admin),
    ...(ex ? ex.steps : []),
    mk(3, `Send config → ${sendTodo.length} route${sendTodo.length === 1 ? '' : 's'}`, `Endpoint.setConfig(escrow, SendUln302, ${sendTodo.map(r => r.remote).join(', ') || 'nothing left'}): required DVNs LayerZero Labs + Horizen, confirmations unchanged.`, c.endpoint,
      encodeFunctionData({ abi: ABI, functionName: 'setConfig', args: [live.escrow, c.sendLib, sendTodo.map(r => param(r, 'send'))] }), sendTodo.length > 0, convOk && (live.owner === admin || viaDelegate) && low(live.delegate) === low(admin)),
    mk(4, `Receive config ← ${recvTodo.length} route${recvTodo.length === 1 ? '' : 's'}`, `Endpoint.setConfig(escrow, ReceiveUln302, ${recvTodo.map(r => r.remote).join(', ') || 'nothing left'}): same two required DVNs, same confirmations as the sending side. Only after the other chains' send step.`, c.endpoint,
      encodeFunctionData({ abi: ABI, functionName: 'setConfig', args: [live.escrow, c.receiveLib, recvTodo.map(r => param(r, 'recv'))] }), recvTodo.length > 0, convOk && (live.owner === admin || viaDelegate) && low(live.delegate) === low(admin) && !waiting),
    mk(5, 'Give the escrow back to the factory', 'Escrow.transferOwnership(factory). The delegate stays on your wallet, so a later factory.wire() on this escrow reverts instead of overwriting the setup.', live.escrow,
      encodeFunctionData({ abi: ABI, functionName: 'transferOwnership', args: [(factory || admin) as Address] }), (work && !viaDelegate) || live.owner === admin, live.owner === admin && !pending && !exPending && !!factory),
  ];
  // Step 5 is part of the job whenever anything is pending or your wallet still owns the escrow; it is offered only once nothing else is pending.
  const needed = steps.filter(s => s.needed);
  const nextStep = blocked ? undefined : steps.find(s => s.needed && s.ready);
  return { blocked, routes, steps, pending: work, priorOwner, nextStep, txLeft: blocked ? 0 : needed.length, waiting: blocked ? undefined : (nextStep ? undefined : waiting), readyNow: blocked ? 0 : steps.filter(x => x.needed && x.ready).length };
}

// Confirmations written on the sending side must equal those on the receiving side of the same route (same collection).
export function pairMismatches(cfg: Cfg, lives: Record<string, EscrowLive | undefined>): Record<string, Record<string, string>> {
  const out: Record<string, Record<string, string>> = {};
  for (const src of Object.keys(lives)) { const a = lives[src]; if (!a) continue;
    for (const r of a.routes) { const b = lives[r.remote]; if (!b) continue; const back = b.routes.find(x => x.remote === src); if (!back) continue;
      if (r.send.confirmations !== back.recv.confirmations) (out[src] ??= {})[r.remote] = `confirmations differ between the two ends (${src}→${r.remote}: send ${r.send.confirmations} vs receive ${back.recv.confirmations})`; } }
  return out;
}

// For one collection: which remote chains already send to `chain` with the new setup (feeds plan's remoteSendDone).
export function remoteSendDone(cfg: Cfg, lives: Record<string, EscrowLive | undefined>, chain: string): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  for (const r of Object.keys(lives)) { if (r === chain) continue; const l = lives[r]; const route = l?.routes.find(x => x.remote === chain); out[r] = !!route && isTarget(route.send, cfg.chains[r]); }
  return out;
}

// Safety probe, run before any config is written: every DVN we are about to assign must have code and quote a fee for each route,
// otherwise (e.g. a DVN that does not support a destination) a send on that lane would revert once it is assigned.
export async function probeDvns(pub: Pub & { getCode: (a: any) => Promise<Hex | undefined> }, cfg: Cfg, chain: string, escrow: Address, routes: { eid: number; confirmations: bigint }[]): Promise<string[]> {
  const c = cfg.chains[chain]; const bad: string[] = [];
  for (const n of DVN_NAMES) {
    const addr = c.dvns[n]; const code = await pub.getCode({ address: addr }).catch(() => undefined);
    if (!code || code === '0x') { bad.push(`${n} ${addr} has no code on ${chain}`); continue; }
    for (const r of routes) { try { await pub.readContract({ address: addr, abi: ABI, functionName: 'getFee', args: [r.eid, r.confirmations, escrow, '0x'] } as any); } catch { bad.push(`${n} cannot quote a fee for eid ${r.eid} on ${chain}`); } }
  }
  return bad;
}
