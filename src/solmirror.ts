// Solana for bridge-listed collections (MultiSeaFactoryV5 "bridge mirrors"). Same model as every other mirror chain:
//   EVM -> Solana: the chain's MultiSeaEscrowV3.bridgeToSolana locks the NFT; the chain's MultiSeaSolanaGateway sends MOVE and
//   the Solana program mints the Core asset (first time; the bridger's LayerZero fee carries its rent) or releases the same asset
//   from the program's vault (the Store) if it bridged back before. Nothing is ever burned.
//   Solana -> EVM: the program's move_out locks the asset in the vault and sends MOVE through that chain's gateway, whose escrow
//   releases the token.
// Config-gated: off unless bridge.json has solanaMirrors.enabled + programId + store, and the collection was published with
// `solana` (worker solcheck). Every route must be 2-of-2 (LayerZero Labs + Horizen) on both ends or the bridge is blocked.
import './btc/polyfill';
import { PublicKey } from '@solana/web3.js';
import { parseAbi, type Address } from 'viem';
import { solConn, solWallet, sendSol } from './solwallet';
import * as O from './solanaomni';

export type SolMirrorCfg = { enabled?: boolean; eid?: number; programId?: string; store?: string; endpoint?: string; uln?: string; dvns?: { labs: string; horizen: string }; gateways?: Record<string, string | null>; maxLzFeeLamports?: number; registerSol?: number };
export type ColSolana = { cid: `0x${string}`; chains: string[]; gateways: Record<string, Address>; firstId: number; supply: number };
const DEF = { eid: 30168, endpoint: '76y77prsiCMvXMjuoZ5VRrhG5qYBrUMYTE5WgHqgjEn6', uln: '7a4WjyR8VZ7yZz5XJAKm39BUGn5iT9CKcv2pmG9tdXVH',
  dvns: { labs: '4VDjp6XQaxoZf5RGwiPU9NR1EXSZn2TP4ATMmiSzLfhb', horizen: 'HR9NQKK1ynW9NzgdM37dU5CBtqRHTukmbMKS7qkwSkHX' } };
export const mirrorsCfg = (cfg: any): (SolMirrorCfg & typeof DEF) | null => {
  const m = cfg?.solanaMirrors as SolMirrorCfg | undefined;
  if (!m?.enabled || !m.programId || !m.store) return null;
  return { ...DEF, ...m, dvns: { ...DEF.dvns, ...(m.dvns || {}) } } as any;
};
export const ESCROW3 = parseAbi(['function quoteSolana(uint256,bytes32) view returns (uint256,uint256)', 'function bridgeToSolana(uint256,bytes32) payable returns (bytes32)', 'function gateway() view returns (address)', 'function cid() view returns (bytes32)',
  'error NoGateway()', 'error IdTooLarge()', 'error ReleaseBlocked(uint256 tokenId)', 'error InsufficientFee(uint256 required, uint256 sent)', 'error BadRecipient()', 'error DvnRoute()', 'error UnknownCollection(bytes32 cid)']);
export const GATEWAY = parseAbi(['function routeDvns(bool) view returns (uint256)']);
export const MOVE_FEE_FALLBACK = 0.001;
const pidOf = (m: SolMirrorCfg) => new PublicKey(m.programId!);
export const isSolAddr = (s: string) => { try { return /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s) && new PublicKey(s).toBytes().length === 32; } catch { return false; } };
export const sol32 = (s: string) => O.hexOf(new PublicKey(s).toBytes());

/** The Solana side exists (the creator registered it): a mirror drop for this cid. */
export async function isRegistered(m: SolMirrorCfg, cid: string) {
  try { const a = await solConn.getAccountInfo(O.dropPda(cid, pidOf(m))); return !!a && a.owner.equals(pidOf(m)) && O.decodeDrop(a.data).mirror; } catch { return false; }
}
/** Owner of each id's Solana asset: 'locked' = in the program vault (bridged back), base58 = active, null = never on Solana. */
export async function solOwners(m: SolMirrorCfg, cid: string, ids: number[]): Promise<Map<number, string | null>> {
  const pid = pidOf(m), store = O.storePda(pid); const infos = await solConn.getMultipleAccountsInfo(ids.map(id => O.assetPda(cid, id, pid)));
  const out = new Map<number, string | null>();
  ids.forEach((id, i) => { const a = infos[i]; const o = a ? O.coreAssetOwner(a.data) : null; out.set(id, o ? (o.equals(store) ? 'locked' : o.toBase58()) : null); });
  return out;
}

// ---------------- 2-of-2 route check (same rule as the worker's soldvn.js) ----------------
const S = (s: string) => new TextEncoder().encode(s);
const be32 = (n: number) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n, false); return b; };
const pda = (seeds: Uint8Array[], p: string) => PublicKey.findProgramAddressSync(seeds, new PublicKey(p))[0];
type Uln = { requiredDVNCount: number; requiredDVNs: string[] };
export function decodeSolUln(d: Uint8Array | null | undefined): Uln | null {
  if (!d || d.length < 8 + 1 + 8 + 3 + 8) return null;
  const dv = new DataView(d.buffer, d.byteOffset, d.byteLength); let o = 17;
  const requiredDVNCount = d[o]; o += 3;
  const n = dv.getUint32(o, true); o += 4; const requiredDVNs: string[] = [];
  for (let i = 0; i < n && o + 32 <= d.length; i++, o += 32) requiredDVNs.push(new PublicKey(d.subarray(o, o + 32)).toBase58());
  return { requiredDVNCount, requiredDVNs };
}
const eff = (own: Uln | null, def: Uln | null): Uln | null => { const r = !own || own.requiredDVNCount === 0 ? def : own; return r && (r.requiredDVNCount === 255 ? { requiredDVNCount: 0, requiredDVNs: [] } : r); };
const ok2 = (u: Uln | null, dv: { labs: string; horizen: string }) => !!u && u.requiredDVNCount >= 2 && u.requiredDVNs.length >= 2 && u.requiredDVNs.includes(dv.labs) && u.requiredDVNs.includes(dv.horizen);
const CACHE = new Map<string, { at: number; p: Promise<string> }>();
export const SOL_ROUTE_BLOCKED = 'This Solana route is paused: it is not yet secured by 2 verifiers (LayerZero Labs + Horizen) on both ends, so a bridge sent now could get stuck. Nothing was sent; please try again later.';
/** '' = the gateway on `evmEid`'s chain and the Solana Store both require Labs + Horizen (2+) in both directions. */
export function solRouteBlock(m: SolMirrorCfg & typeof DEF, evmEid: number, gateway: Address, pub: any): Promise<string> {
  const k = `${evmEid}:${gateway}`.toLowerCase(); const hit = CACHE.get(k);
  if (hit && Date.now() - hit.at < 120_000) return hit.p;
  const p = (async () => {
    try {
      const [s, r] = await Promise.all([true, false].map(b => pub.readContract({ address: gateway, abi: GATEWAY, functionName: 'routeDvns', args: [b] }) as Promise<bigint>));
      if (Number(s) < 2 || Number(r) < 2) return SOL_ROUTE_BLOCKED;
      const e = be32(evmEid), st = new PublicKey(m.store!).toBytes();
      const keys = [pda([S('SendConfig'), e, st], m.uln), pda([S('ReceiveConfig'), e, st], m.uln), pda([S('SendConfig'), e], m.uln), pda([S('ReceiveConfig'), e], m.uln),
        pda([S('SendLibraryConfig'), st, e], m.endpoint), pda([S('ReceiveLibraryConfig'), st, e], m.endpoint), pda([S('SendLibraryConfig'), e], m.endpoint), pda([S('ReceiveLibraryConfig'), e], m.endpoint)];
      const a = (await solConn.getMultipleAccountsInfo(keys)).map(x => (x ? new Uint8Array(x.data) : null));
      const lib = pda([S('MessageLib')], m.uln).toBase58(), Z = PublicKey.default.toBase58();
      const libOf = (own: Uint8Array | null, def: Uint8Array | null) => { const x = own && own.length >= 40 ? new PublicKey(own.subarray(8, 40)).toBase58() : Z; return x !== Z ? x : def && def.length >= 40 ? new PublicKey(def.subarray(8, 40)).toBase58() : Z; };
      if (libOf(a[4], a[6]) !== lib || libOf(a[5], a[7]) !== lib) return SOL_ROUTE_BLOCKED;
      return ok2(eff(decodeSolUln(a[0]), decodeSolUln(a[2])), m.dvns) && ok2(eff(decodeSolUln(a[1]), decodeSolUln(a[3])), m.dvns) ? '' : SOL_ROUTE_BLOCKED;
    } catch { CACHE.delete(k); return 'Could not confirm this Solana route is secured by 2 verifiers (network read failed). Nothing was sent; try again in a moment.'; }
  })();
  CACHE.set(k, { at: Date.now(), p }); return p;
}

/** Solana -> EVM: the connected Solana wallet locks `id` in the vault; the gateway on `dstEid`'s chain has the escrow release it to `evmTo`. */
export async function solToEvm(m: SolMirrorCfg & typeof DEF, cid: string, id: number, dstEid: number, gateway: string, evmTo: string): Promise<string> {
  if (!solWallet.pubkey) throw new Error('Connect Phantom or Solflare first.');
  const pid = pidOf(m); const st = await solConn.getAccountInfo(O.storePda(pid)); if (!st) throw new Error('Solana program not initialised.');
  const store = O.decodeStore(st.data);
  const { EndpointProgram, UlnProgram } = await import('@layerzerolabs/lz-solana-sdk-v2');
  const ep = new EndpointProgram.Endpoint(new PublicKey(m.endpoint)); const uln = new UlnProgram.Uln(new PublicKey(m.uln));
  const accts = await ep.getSendIXAccountMetaForCPI(solConn as any, solWallet.pubkey, { sender: O.storePda(pid).toBytes(), dstEid, receiver: gateway } as any, uln as any) as any;
  const fee = BigInt(m.maxLzFeeLamports || 50_000_000);
  return sendSol([O.moveOutIx({ holder: solWallet.pubkey, cid, tokenId: id, dstEid, to: O.evmTo32(evmTo), nativeFee: fee, feeRecipient: store.feeRecipient, sendAccounts: accts, mirror: true }, pid)], 400_000,
    { landed: async () => (await solOwners(m, cid, [id])).get(id) === 'locked' });
}
export async function moveFeeSol(m: SolMirrorCfg): Promise<number> {
  try { const st = await solConn.getAccountInfo(O.storePda(pidOf(m))); return st ? Number(O.decodeStore(st.data).moveFee) / 1e9 : MOVE_FEE_FALLBACK; } catch { return MOVE_FEE_FALLBACK; }
}
