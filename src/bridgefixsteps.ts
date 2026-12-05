// GB-34 bridge fix — pure logic (no DOM, no wallet) for the extra /dvn-setup sections:
//  • Rescues on the Ohmies escrow cards, run after "take ownership / delegate" and before "convert":
//      deliver  (Base): the real stuck RH → Base packet (#152) is verified by YOUR wallet as a temporary only-verifier, committed and
//                       delivered, then the receive config is restored and read back (hard gate).
//      return   (Robinhood): #505 and #48 are released from the RH escrow with two messages on a lane nobody else uses
//                       (source = ApeChain's id, sender = your wallet): temporary peer + temporary only-verifier, verify, commit, deliver,
//                       then config AND peer are restored and read back (hard gates). Real ApeChain traffic uses another sender lane.
//  • ApeChain gate: Ohmies RH → Ape nonces 1 and 2 are cancelled (endpoint.skip) before any ApeChain conversion unlocks.
//  • Refuel: cancel the two stuck RH → Ethereum messages first, then send + receive config → LayerZero Labs + Horizen.
// Every step is derived from chain state, so a step that is already done is skipped. Used by the page and by the fork simulation.
import { encodeAbiParameters, encodeFunctionData, encodePacked, getAddress, keccak256, pad, parseAbi, sliceHex, toHex, type Address, type Hex } from 'viem';
import { encodeUln, isTarget, targetUln, type Cfg, type ChainCfg, type EscrowLive, type Uln } from './dvnsetupsteps';

export type AppUln = { confirmations: number | bigint; requiredDVNCount: number; optionalDVNCount: number; optionalDVNThreshold: number; requiredDVNs: string[]; optionalDVNs: string[] };
export type Deliver = { kind: 'deliver'; title: string; escrow: Address; srcEid: number; sender: Hex; receiveLib: Address; original: AppUln; packets: { nonce: number; tokenId: number; to: Address; packet: Hex }[] };
export type Return = { kind: 'return'; title: string; escrow: Address; srcEid: number; receiveLib: Address; original: AppUln; originalPeer: Hex; items: { nonce: number; tokenId: number; to: Address }[] };
export type Rescue = Deliver | Return;
export type SkipLane = { chain: string; escrow?: Address; srcEid: number; sender: Hex; nonces: number[]; why: string };
export type FixCfg = { admin: Address; rescues: Record<string, Rescue>; apeGate: SkipLane & { slug: string; escrow: Address }; refuel: { contracts: Record<string, Address>; skip: SkipLane } };

export const FIX_ABI = parseAbi([
  'function getAppUlnConfig(address,uint32) view returns ((uint64 confirmations,uint8 requiredDVNCount,uint8 optionalDVNCount,uint8 optionalDVNThreshold,address[] requiredDVNs,address[] optionalDVNs))',
  'function getUlnConfig(address,uint32) view returns ((uint64 confirmations,uint8 requiredDVNCount,uint8 optionalDVNCount,uint8 optionalDVNThreshold,address[] requiredDVNs,address[] optionalDVNs))',
  'function getReceiveLibrary(address,uint32) view returns (address,bool)',
  'function hashLookup(bytes32,bytes32,address) view returns (bool submitted,uint64 confirmations)',
  'function verify(bytes,bytes32,uint64)', 'function commitVerification(bytes,bytes32)',
  'function lazyInboundNonce(address,uint32,bytes32) view returns (uint64)', 'function inboundNonce(address,uint32,bytes32) view returns (uint64)',
  'function inboundPayloadHash(address,uint32,bytes32,uint64) view returns (bytes32)',
  'function lzReceive((uint32 srcEid,bytes32 sender,uint64 nonce) origin,address receiver,bytes32 guid,bytes message,bytes extraData) payable',
  'function skip(address oapp,uint32 srcEid,bytes32 sender,uint64 nonce)',
  'function setConfig(address oapp,address lib,(uint32 eid,uint32 configType,bytes config)[] params)',
  'function peers(uint32) view returns (bytes32)', 'function setPeer(uint32,bytes32)',
  'function nft() view returns (address)', 'function ownerOf(uint256) view returns (address)', 'function releaseBlocked(address,uint256) view returns (bool)',
]);
const ZERO32 = ('0x' + '0'.repeat(64)) as Hex;
const low = (a: string) => String(a).toLowerCase();
export const b32 = (a: string) => pad(getAddress(a), { size: 32 }).toLowerCase() as Hex;
type Pub = { readContract: (a: any) => Promise<any> };

// Exact comparison of two stored (app) ULN configs.
export function sameUln(a: AppUln, b: AppUln): boolean {
  return BigInt(a.confirmations) === BigInt(b.confirmations) && Number(a.requiredDVNCount) === Number(b.requiredDVNCount) && Number(a.optionalDVNCount) === Number(b.optionalDVNCount)
    && Number(a.optionalDVNThreshold) === Number(b.optionalDVNThreshold) && a.requiredDVNs.map(low).join() === b.requiredDVNs.map(low).join() && a.optionalDVNs.map(low).join() === b.optionalDVNs.map(low).join();
}
const toUln = (u: AppUln): Uln => ({ confirmations: BigInt(u.confirmations), requiredDVNCount: Number(u.requiredDVNCount), optionalDVNCount: Number(u.optionalDVNCount), optionalDVNThreshold: Number(u.optionalDVNThreshold), requiredDVNs: u.requiredDVNs.map(a => getAddress(a)), optionalDVNs: u.optionalDVNs.map(a => getAddress(a)) });
export const tempUln = (conf: number | bigint, admin: Address): Uln => ({ confirmations: BigInt(conf), requiredDVNCount: 1, optionalDVNCount: 255, optionalDVNThreshold: 0, requiredDVNs: [getAddress(admin)], optionalDVNs: [] });
const isTemp = (u: AppUln, admin: Address) => Number(u.requiredDVNCount) === 1 && u.requiredDVNs.length === 1 && low(u.requiredDVNs[0]) === low(admin);

// One message the rescue verifies + delivers (real packet, or a forged release on the return lane).
export type Msg = { nonce: number; tokenId: number; to: Address; header: Hex; guid: Hex; message: Hex; payloadHash: Hex; headerHash: Hex };
export function messagesOf(r: Rescue, cfg: Cfg, chain: string, admin: Address): Msg[] {
  if (r.kind === 'deliver') return r.packets.map(p => {
    const header = sliceHex(p.packet, 0, 81), body = sliceHex(p.packet, 81), message = sliceHex(p.packet, 113);
    return { nonce: p.nonce, tokenId: p.tokenId, to: getAddress(p.to), header, guid: sliceHex(p.packet, 81, 113), message, payloadHash: keccak256(body), headerHash: keccak256(header) };
  });
  const dst = cfg.chains[chain].eid;
  return r.items.map(it => {
    const guid = keccak256(toHex(`multisea-return-${chain}-${r.srcEid}-${it.tokenId}`));
    const message = encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [getAddress(it.to), BigInt(it.tokenId)]);
    const header = encodePacked(['uint8', 'uint64', 'uint32', 'bytes32', 'uint32', 'bytes32'], [1, BigInt(it.nonce), r.srcEid, b32(admin), dst, b32(r.escrow)]);
    return { nonce: it.nonce, tokenId: it.tokenId, to: getAddress(it.to), header, guid, message, payloadHash: keccak256(encodePacked(['bytes32', 'bytes'], [guid, message])), headerHash: keccak256(header) };
  });
}
// Sanity of a real packet: it must be addressed to this escrow, from the expected lane.
function packetProblem(r: Deliver, cfg: Cfg, chain: string): string {
  for (const p of r.packets) {
    const nonce = Number(BigInt(sliceHex(p.packet, 1, 9))), src = Number(BigInt(sliceHex(p.packet, 9, 13))), sender = sliceHex(p.packet, 13, 45), dst = Number(BigInt(sliceHex(p.packet, 45, 49))), recv = sliceHex(p.packet, 49, 81);
    if (nonce !== p.nonce || src !== r.srcEid || low(sender) !== low(r.sender) || dst !== cfg.chains[chain].eid || low(recv) !== low(b32(r.escrow))) return `packet for #${p.tokenId} does not match this escrow / lane`;
    const m = sliceHex(p.packet, 113);
    if (low(getAddress(sliceHex(m, 12, 32))) !== low(p.to) || BigInt(sliceHex(m, 32, 64)) !== BigInt(p.tokenId)) return `packet for #${p.tokenId} carries another token or recipient`;
  }
  return '';
}

export type RescueState = { app: AppUln; eff: Uln; recvLibOk: boolean; lazy: number; peer?: Hex; nft: Address;
  msgs: { nonce: number; tokenId: number; to: Address; delivered: boolean; committed: boolean; verified: boolean; owner: Address | null; releaseBlocked?: boolean }[] };

export async function readRescue(pub: Pub, cfg: Cfg, chain: string, r: Rescue, admin: Address): Promise<RescueState> {
  const c = cfg.chains[chain]; const rd = (address: Address, functionName: string, args: any[] = []) => pub.readContract({ address, abi: FIX_ABI, functionName, args } as any);
  const lane = r.kind === 'deliver' ? r.sender : b32(admin);
  const [[lib, isDef], app, eff, lazy, nft, peer] = await Promise.all([rd(c.endpoint, 'getReceiveLibrary', [r.escrow, r.srcEid]), rd(r.receiveLib, 'getAppUlnConfig', [r.escrow, r.srcEid]),
    rd(r.receiveLib, 'getUlnConfig', [r.escrow, r.srcEid]), rd(c.endpoint, 'lazyInboundNonce', [r.escrow, r.srcEid, lane]), rd(r.escrow, 'nft'), r.kind === 'return' ? rd(r.escrow, 'peers', [r.srcEid]) : Promise.resolve(undefined)]);
  const msgs = await Promise.all(messagesOf(r, cfg, chain, admin).map(async m => {
    const [ph, look, owner, blocked] = await Promise.all([rd(c.endpoint, 'inboundPayloadHash', [r.escrow, r.srcEid, lane, BigInt(m.nonce)]), rd(r.receiveLib, 'hashLookup', [m.headerHash, m.payloadHash, admin]),
      rd(nft, 'ownerOf', [BigInt(m.tokenId)]).catch(() => null), r.kind === 'return' ? rd(r.escrow, 'releaseBlocked', [m.to, BigInt(m.tokenId)]).catch(() => true) : Promise.resolve(undefined)]);
    const delivered = Number(lazy) >= m.nonce && low(ph) === low(ZERO32);
    return { nonce: m.nonce, tokenId: m.tokenId, to: m.to, delivered, committed: !delivered && low(ph) === low(m.payloadHash), verified: !!(look?.submitted ?? look?.[0]), owner: owner ? getAddress(owner) : null, releaseBlocked: blocked };
  }));
  const n = (u: any): AppUln => ({ confirmations: BigInt(u.confirmations), requiredDVNCount: Number(u.requiredDVNCount), optionalDVNCount: Number(u.optionalDVNCount), optionalDVNThreshold: Number(u.optionalDVNThreshold), requiredDVNs: [...u.requiredDVNs], optionalDVNs: [...u.optionalDVNs] });
  return { app: n(app), eff: n(eff) as any, recvLibOk: low(lib) === low(r.receiveLib) && !!isDef, lazy: Number(lazy), peer, nft: getAddress(nft), msgs };
}

export type FixStep = { id: string; label: string; detail: string; to: Address; data: Hex; needed: boolean; ready: boolean; gate?: 'config' | 'peer'; done: (s: RescueState) => boolean };
export type RescuePlan = { pending: boolean; blocked?: string; steps: FixStep[]; summary: string[] };

// cfgOk: the receive config is back to exactly the original, or already converted to the Labs + Horizen target by /dvn-setup step 4.
export const cfgOk = (r: Rescue, s: RescueState, c: ChainCfg) => sameUln(s.app, r.original) || isTarget(s.eff, c);
export function planRescue(cfg: Cfg, chain: string, r: Rescue, s: RescueState, live: EscrowLive, admin: Address): RescuePlan {
  const c = cfg.chains[chain]; const msgs = messagesOf(r, cfg, chain, admin);
  const allDelivered = s.msgs.every(m => m.delivered); const temp = isTemp(s.app, admin);
  const peerTemp = r.kind === 'return' && low(s.peer || '') === low(b32(admin)); const peerOk = r.kind !== 'return' || low(s.peer || '') === low(r.originalPeer);
  const summary = s.msgs.map(m => `#${m.tokenId} → ${m.to.slice(0, 8)}…: ${m.delivered ? 'done' : m.committed ? 'committed, ready to deliver' : m.verified ? 'verified, ready to commit' : 'stuck'}${m.owner ? ` · holder now ${m.owner.slice(0, 8)}…` : ''}`);
  const done = allDelivered && cfgOk(r, s, c) && peerOk;
  const ctl = low(live.owner) === low(admin) && low(live.delegate) === low(admin);
  let blocked: string | undefined;
  if (!s.recvLibOk) blocked = 'receive library is not the standard ReceiveUln302';
  else if (r.kind === 'deliver') blocked = packetProblem(r, cfg, chain) || undefined;
  if (!blocked && !done && !allDelivered && !temp && !sameUln(s.app, r.original)) blocked = 'the receive config is neither the recorded original nor the temporary one; not touching it';
  if (!blocked && r.kind === 'return' && !allDelivered && !peerTemp && !peerOk) blocked = 'the ApeChain peer is neither the recorded original nor the temporary one; not touching it';
  if (!blocked) for (const m of s.msgs) if (!m.delivered) {
    if (s.lazy >= m.nonce) { blocked = `nonce ${m.nonce} on this lane is already used`; break; }
    if (r.kind === 'return' && m.owner && low(m.owner) !== low(r.escrow)) { blocked = `#${m.tokenId} is no longer locked in this escrow (holder ${m.owner})`; break; }
    if (r.kind === 'return' && m.releaseBlocked) { blocked = `the collection would block releasing #${m.tokenId} to ${m.to}`; break; }
  }
  const setCfg = (u: Uln) => encodeFunctionData({ abi: FIX_ABI, functionName: 'setConfig', args: [r.escrow, r.receiveLib, [{ eid: r.srcEid, configType: 2, config: encodeUln(u) }]] });
  const steps: FixStep[] = [];
  const lane = r.kind === 'deliver' ? r.sender : b32(admin);
  if (r.kind === 'return') steps.push({ id: 'peer-temp', label: 'Temporary: point the unused ApeChain-id lane at your wallet', detail: `Escrow.setPeer(${r.srcEid}, your wallet). ApeChain is halted, so nothing else uses this peer meanwhile; restored right after.`, to: r.escrow,
    data: encodeFunctionData({ abi: FIX_ABI, functionName: 'setPeer', args: [r.srcEid, b32(admin)] }), needed: !allDelivered && !peerTemp, ready: ctl, done: x => x.msgs.every(m => m.delivered) || low(x.peer || '') === low(b32(admin)) });
  steps.push({ id: 'cfg-temp', label: 'Temporary: your wallet is the only verifier on this lane', detail: `Endpoint.setConfig(escrow, ReceiveUln302, eid ${r.srcEid}): required DVN = your wallet, ${r.original.confirmations} confirmations. Restored right after.`, to: c.endpoint,
    data: setCfg(tempUln(r.original.confirmations, admin)), needed: !allDelivered && !temp, ready: ctl && (r.kind !== 'return' || peerTemp), done: x => x.msgs.every(m => m.delivered) || isTemp(x.app, admin) });
  msgs.forEach((m, i) => {
    const st = s.msgs[i]; const tag = `#${m.tokenId} → ${m.to.slice(0, 8)}…`;
    steps.push({ id: `verify-${m.nonce}`, label: `Verify ${tag} (you sign as the verifier)`, detail: `ReceiveUln302.verify(header, payloadHash, ${r.original.confirmations}) from your wallet.`, to: r.receiveLib,
      data: encodeFunctionData({ abi: FIX_ABI, functionName: 'verify', args: [m.header, m.payloadHash, BigInt(r.original.confirmations)] }), needed: !st.delivered && !st.committed && !st.verified, ready: ctl && temp, done: x => x.msgs[i].delivered || x.msgs[i].committed || x.msgs[i].verified });
    steps.push({ id: `commit-${m.nonce}`, label: `Commit ${tag}`, detail: 'ReceiveUln302.commitVerification(header, payloadHash).', to: r.receiveLib,
      data: encodeFunctionData({ abi: FIX_ABI, functionName: 'commitVerification', args: [m.header, m.payloadHash] }), needed: !st.delivered && !st.committed, ready: ctl && temp && st.verified, done: x => x.msgs[i].delivered || x.msgs[i].committed });
    steps.push({ id: `deliver-${m.nonce}`, label: r.kind === 'deliver' ? `Deliver ${tag} (mints it on this chain)` : `Release ${tag} from the escrow`, detail: `Endpoint.lzReceive(nonce ${m.nonce}) → escrow sends #${m.tokenId} to ${m.to}.`, to: c.endpoint,
      data: encodeFunctionData({ abi: FIX_ABI, functionName: 'lzReceive', args: [{ srcEid: r.srcEid, sender: lane, nonce: BigInt(m.nonce) }, r.escrow, m.guid, m.message, '0x'] }), needed: !st.delivered, ready: ctl && st.committed && (r.kind !== 'return' || peerTemp) && (i === 0 || s.msgs[i - 1].delivered), done: x => x.msgs[i].delivered });
  });
  steps.push({ id: 'cfg-restore', label: 'Restore the original receive config (read back, must match exactly)', detail: `Endpoint.setConfig(escrow, ReceiveUln302, eid ${r.srcEid}) back to the recorded original. The page stops if the read-back differs.`, to: c.endpoint,
    data: setCfg(toUln(r.original)), needed: allDelivered && !cfgOk(r, s, c), ready: ctl && allDelivered, gate: 'config', done: x => sameUln(x.app, r.original) });
  if (r.kind === 'return') steps.push({ id: 'peer-restore', label: 'Restore the original ApeChain peer (read back, must match exactly)', detail: `Escrow.setPeer(${r.srcEid}, ApeChain escrow). The page stops if the read-back differs.`, to: r.escrow,
    data: encodeFunctionData({ abi: FIX_ABI, functionName: 'setPeer', args: [r.srcEid, r.originalPeer] }), needed: allDelivered && !peerOk, ready: ctl && allDelivered && cfgOk(r, s, c), gate: 'peer', done: x => low(x.peer || '') === low(r.originalPeer) });
  return { pending: !done, blocked, steps, summary };
}

// ---- endpoint.skip lanes (ApeChain Ohmies gate, Refuel ETH) ----
export type SkipState = { lazy: number; inbound: number };
export async function readSkip(pub: Pub, cfg: Cfg, l: SkipLane, oapp: Address): Promise<SkipState> {
  const ep = cfg.chains[l.chain].endpoint; const rd = (functionName: string) => pub.readContract({ address: ep, abi: FIX_ABI, functionName, args: [oapp, l.srcEid, l.sender] } as any);
  const [lazy, inbound] = await Promise.all([rd('lazyInboundNonce'), rd('inboundNonce')]); return { lazy: Number(lazy), inbound: Number(inbound) };
}
export const skipDone = (l: SkipLane, s: SkipState) => s.lazy >= Math.max(...l.nonces);
export function skipSteps(cfg: Cfg, l: SkipLane, oapp: Address, s: SkipState, ready: boolean, what: string): FixStep[] {
  return l.nonces.map((n, i) => ({ id: `skip-${n}`, label: `Cancel ${what} nonce ${n}`, detail: `Endpoint.skip(${oapp.slice(0, 8)}…, eid ${l.srcEid}, nonce ${n}): this message can never be delivered afterwards.`, to: cfg.chains[l.chain].endpoint,
    data: encodeFunctionData({ abi: FIX_ABI, functionName: 'skip', args: [oapp, l.srcEid, l.sender, BigInt(n)] }), needed: s.lazy < n, ready: ready && s.lazy === n - 1 && s.inbound <= n - 1 && (i === 0 || s.lazy >= l.nonces[i - 1]),
    done: (x: any) => x.lazy >= n }));
}

// ---- Refuel: MC owns each Refuel directly (owner + delegate), so only the two config writes per chain (send, then receive) ----
export type RefuelPlan = { blocked?: string; waiting?: string; steps: FixStep[]; routes: { remote: string; skip?: string; sendOk: boolean; recvOk: boolean }[] };
export function planRefuel(cfg: Cfg, live: EscrowLive, admin: Address, opts: { remoteBlocked?: Record<string, string>; chainBlocked?: string; remoteSendDone: Record<string, boolean>; skipFirst?: string }): RefuelPlan {
  const c = cfg.chains[live.chain];
  const routes = live.routes.map(r => ({ r, remote: r.remote, skip: opts.remoteBlocked?.[r.remote] || (!r.peerSet ? 'no peer set' : low(r.sendLib) !== low(c.sendLib) ? 'non-standard send library' : (low(r.recvLib) !== low(c.receiveLib) || !r.recvDefault) ? 'non-standard receive library' : undefined),
    sendOk: isTarget(r.send, c), recvOk: isTarget(r.recv, c) }));
  const act = routes.filter(x => !x.skip); const sendTodo = act.filter(x => !x.sendOk), recvTodo = act.filter(x => !x.recvOk);
  let blocked = opts.chainBlocked;
  if (!blocked && (low(live.owner) !== low(admin) || low(live.delegate) !== low(admin)) && (sendTodo.length || recvTodo.length)) blocked = `owner/delegate is not your wallet (${live.owner}); not touching it`;
  const notYet = recvTodo.filter(x => !opts.remoteSendDone[x.remote]).map(x => x.remote);
  const waiting = opts.skipFirst || (notYet.length ? `waiting for the send step on ${notYet.join(', ')} first (send before receive)` : undefined);
  const p = (x: typeof act[number], side: 'send' | 'recv') => ({ eid: x.r.eid, configType: 2, config: encodeUln(targetUln((side === 'send' ? x.r.send : x.r.recv).confirmations, c)) });
  const steps: FixStep[] = [
    { id: 'refuel-send', label: `Refuel send config → ${sendTodo.length} route${sendTodo.length === 1 ? '' : 's'} (Labs + Horizen)`, detail: `Endpoint.setConfig(Refuel, SendUln302, ${sendTodo.map(x => x.remote).join(', ') || 'nothing left'}).`, to: c.endpoint,
      data: encodeFunctionData({ abi: FIX_ABI, functionName: 'setConfig', args: [live.escrow, c.sendLib, sendTodo.map(x => p(x, 'send'))] }), needed: sendTodo.length > 0, ready: !opts.skipFirst, done: () => true },
    { id: 'refuel-recv', label: `Refuel receive config ← ${recvTodo.length} route${recvTodo.length === 1 ? '' : 's'} (Labs + Horizen)`, detail: `Endpoint.setConfig(Refuel, ReceiveUln302, ${recvTodo.map(x => x.remote).join(', ') || 'nothing left'}). Only after the other chains' send step.`, to: c.endpoint,
      data: encodeFunctionData({ abi: FIX_ABI, functionName: 'setConfig', args: [live.escrow, c.receiveLib, recvTodo.map(x => p(x, 'recv'))] }), needed: recvTodo.length > 0, ready: !opts.skipFirst && notYet.length === 0, done: () => true },
  ];
  return { blocked, waiting: blocked ? undefined : waiting, steps, routes: routes.map(({ r, ...x }) => x) };
}
