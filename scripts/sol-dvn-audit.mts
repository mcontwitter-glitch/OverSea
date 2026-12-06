// Read-only audit: required DVNs on every Solana route of the live MultiSea Solana program and its EVM counterparts.
// Solana side: the Store OApp's send/receive ULN config per EVM eid (OApp-specific, else LayerZero default).
// EVM side: launchpad OmniEscrowV2 (send + receive with Solana), SolanaMovers (send), the V1 escrows the Store peers with.
// No keys, no transactions.  Run: npx tsx scripts/sol-dvn-audit.mts
import { Connection, PublicKey } from '@solana/web3.js';
import { EndpointProgram, UlnProgram } from '@layerzerolabs/lz-solana-sdk-v2';
import { createPublicClient, http, getAddress } from 'viem';
import fs from 'node:fs';
const LP = JSON.parse(fs.readFileSync('config/launchpad.json', 'utf8'));
const BR = JSON.parse(fs.readFileSync('public/bridge.json', 'utf8'));
const DS = JSON.parse(fs.readFileSync('config/dvnsetup.json', 'utf8'));
const PID = new PublicKey(process.env.PID || 'ELFn27BHnJV5MxtpwsZSebgfjRqFwfHEf2Ar3gzGD2LH');
const EP = new PublicKey('76y77prsiCMvXMjuoZ5VRrhG5qYBrUMYTE5WgHqgjEn6');
const ULN = new PublicKey('7a4WjyR8VZ7yZz5XJAKm39BUGn5iT9CKcv2pmG9tdXVH');
const SOL_NAMES: Record<string, string> = { '4VDjp6XQaxoZf5RGwiPU9NR1EXSZn2TP4ATMmiSzLfhb': 'LayerZero Labs', 'HR9NQKK1ynW9NzgdM37dU5CBtqRHTukmbMKS7qkwSkHX': 'Horizen' };
const conn = new Connection(process.env.RPC || 'https://api.mainnet-beta.solana.com', 'confirmed');
const [store] = PublicKey.findProgramAddressSync([Buffer.from('Store')], PID);
const ep = new EndpointProgram.Endpoint(EP); const uln = new UlnProgram.Uln(ULN);
const out: any = { program: PID.toBase58(), store: store.toBase58(), solana: {}, evm: {} };
const prog = await conn.getAccountInfo(PID); out.programDeployed = !!prog; const st = await conn.getAccountInfo(store); out.storeExists = !!st;
if (st) { const reg = await ep.getOAppRegistry?.(conn, store).catch(() => null); out.delegate = reg?.delegate?.toBase58?.() || null; }
const names = (ks: PublicKey[]) => ks.map(k => SOL_NAMES[k.toBase58()] || k.toBase58());
const eff = (o: any, d: any) => { // ULN merge: count 0 = default, 255 = none (NIL)
  const ou = o?.uln, du = d?.uln; if (!ou && !du) return null;
  const req = !ou || ou.requiredDvnCount === 0 ? du : ou; const opt = !ou || ou.optionalDvnCount === 0 ? du : ou;
  const r = req?.requiredDvnCount === 255 ? [] : (req?.requiredDvns || []); const op = opt?.optionalDvnCount === 255 ? [] : (opt?.optionalDvns || []);
  return { source: ou && ou.requiredDvnCount ? 'oapp' : 'default', confirmations: Number(ou && Number(ou.confirmations) ? ou.confirmations : du?.confirmations), required: names(r), optional: names(op), optionalThreshold: opt?.optionalDvnThreshold ?? 0 };
};
const peerOf = (eid: number) => PublicKey.findProgramAddressSync([Buffer.from('Peer'), store.toBuffer(), Buffer.from(new Uint8Array(new DataView(new ArrayBuffer(4)).buffer).map((_, i, a) => a[i]))], PID);
const be = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
const hx = (b: Uint8Array) => '0x' + Buffer.from(b).toString('hex');
const evmOf = (b: Uint8Array) => b.slice(0, 12).every(x => x === 0) && b.some(x => x) ? getAddress('0x' + Buffer.from(b.slice(12)).toString('hex')) : null;
for (const k of Object.keys(DS.chains)) {
  const c = DS.chains[k]; const eid = c.eid;
  const [pk] = PublicKey.findProgramAddressSync([Buffer.from('Peer'), store.toBuffer(), be(eid)], PID);
  const p = await conn.getAccountInfo(pk);
  const peer = p ? { escrow: evmOf(p.data.subarray(8, 40)), mover: evmOf(p.data.subarray(40, 72)), v1Escrow: evmOf(p.data.subarray(72, 104)) } : null;
  const [sl, rl, so, ro, sd, rd] = await Promise.all([ep.getSendLibrary(conn, store, eid).catch((e: any) => ({ err: String(e?.message || e).slice(0, 80) })), ep.getReceiveLibrary(conn, store, eid).catch((e: any) => ({ err: String(e?.message || e).slice(0, 80) })),
    uln.getSendConfigState(conn, store, eid).catch(() => null), uln.getReceiveConfigState(conn, store, eid).catch(() => null), uln.getDefaultSendConfigState(conn, eid).catch(() => null), uln.getDefaultReceiveConfigState(conn, eid).catch(() => null)]);
  out.solana[k] = { eid, peer, sendLib: (sl as any)?.programId?.toBase58?.() || (sl as any)?.msgLib?.toBase58?.() || sl, receiveLib: (rl as any)?.programId?.toBase58?.() || (rl as any)?.msgLib?.toBase58?.() || rl,
    send: eff(so, sd), receive: eff(ro, rd) };
}
// EVM side
const EPABI = [{ name: 'getSendLibrary', type: 'function', stateMutability: 'view', inputs: [{ type: 'address' }, { type: 'uint32' }], outputs: [{ type: 'address' }] },
  { name: 'getReceiveLibrary', type: 'function', stateMutability: 'view', inputs: [{ type: 'address' }, { type: 'uint32' }], outputs: [{ type: 'address' }, { type: 'bool' }] },
  { name: 'getConfig', type: 'function', stateMutability: 'view', inputs: [{ type: 'address' }, { type: 'address' }, { type: 'uint32' }, { type: 'uint32' }], outputs: [{ type: 'bytes' }] }] as const;
const ULNT = [{ type: 'tuple', components: [{ name: 'confirmations', type: 'uint64' }, { name: 'requiredDVNCount', type: 'uint8' }, { name: 'optionalDVNCount', type: 'uint8' }, { name: 'optionalDVNThreshold', type: 'uint8' }, { name: 'requiredDVNs', type: 'address[]' }, { name: 'optionalDVNs', type: 'address[]' }] }] as const;
const { decodeAbiParameters } = await import('viem');
for (const k of Object.keys(DS.chains)) {
  const c = DS.chains[k]; const rpc = BR.chains[k]?.rpc; if (!rpc) continue;
  const pub = createPublicClient({ transport: http(rpc, { timeout: 15000 }) });
  const nm = (a: string) => { const l = a.toLowerCase(); return l === c.dvns.labs.toLowerCase() ? 'LayerZero Labs' : l === c.dvns.horizen.toLowerCase() ? 'Horizen' : a; };
  const cfg = async (oapp: string, dir: 'send' | 'receive') => {
    try {
      const code = await pub.getCode({ address: oapp as any }); if (!code || code === '0x') return { error: 'no contract' };
      const lib = dir === 'send' ? await pub.readContract({ address: c.endpoint, abi: EPABI, functionName: 'getSendLibrary', args: [oapp as any, 30168] }) : (await pub.readContract({ address: c.endpoint, abi: EPABI, functionName: 'getReceiveLibrary', args: [oapp as any, 30168] }))[0];
      const raw = await pub.readContract({ address: c.endpoint, abi: EPABI, functionName: 'getConfig', args: [oapp as any, lib as any, 30168, 2] });
      const [u] = decodeAbiParameters(ULNT, raw) as any;
      return { lib, confirmations: Number(u.confirmations), required: u.requiredDVNs.map(nm), optional: u.optionalDVNs.map(nm), optionalThreshold: u.optionalDVNThreshold };
    } catch (e: any) { return { error: String(e?.shortMessage || e?.message || e).slice(0, 120) }; }
  };
  const esc = LP.solana?.v2?.escrows?.[k]; const mv = LP.solana?.v2?.movers?.[k]; const v1 = out.solana[k]?.peer?.v1Escrow;
  out.evm[k] = { omniEscrowV2: esc ? { address: esc, send: await cfg(esc, 'send'), receive: await cfg(esc, 'receive') } : null,
    solanaMover: mv ? { address: mv, send: await cfg(mv, 'send') } : null,
    v1EscrowPeer: v1 ? { address: v1, receive: await cfg(v1, 'receive'), send: await cfg(v1, 'send') } : null };
}
console.log(JSON.stringify(out, null, 1));
