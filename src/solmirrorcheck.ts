// Solana-side half of the 2-of-2 route check (the Store's ULN302 config + endpoint libraries for one EVM eid), for pages that
// do not have a gateway yet (deploy page). The bridge page uses solmirror.solRouteBlock (both ends).
import { PublicKey } from '@solana/web3.js';
import { solConn } from './solwallet';
import { decodeSolUln } from './solmirror';
const ULN = '7a4WjyR8VZ7yZz5XJAKm39BUGn5iT9CKcv2pmG9tdXVH';
const DV = ['4VDjp6XQaxoZf5RGwiPU9NR1EXSZn2TP4ATMmiSzLfhb', 'HR9NQKK1ynW9NzgdM37dU5CBtqRHTukmbMKS7qkwSkHX'];
const S = (s: string) => new TextEncoder().encode(s);
const be32 = (n: number) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n, false); return b; };
const pda = (seeds: Uint8Array[], p: string) => PublicKey.findProgramAddressSync(seeds, new PublicKey(p))[0];
/** '' = OK, else the problem. */
export async function solRouteBlockSolOnly(store: string, eid: number): Promise<string> {
  const e = be32(eid), st = new PublicKey(store).toBytes();
  const a = (await solConn.getMultipleAccountsInfo([pda([S('SendConfig'), e, st], ULN), pda([S('ReceiveConfig'), e, st], ULN), pda([S('SendConfig'), e], ULN), pda([S('ReceiveConfig'), e], ULN)])).map(x => (x ? new Uint8Array(x.data) : null));
  const eff = (o: any, d: any) => (!o || o.requiredDVNCount === 0 ? d : o);
  const ok = (u: any) => !!u && u.requiredDVNCount >= 2 && u.requiredDVNCount !== 255 && DV.every(x => u.requiredDVNs.includes(x));
  const s = ok(eff(decodeSolUln(a[0]), decodeSolUln(a[2]))), r = ok(eff(decodeSolUln(a[1]), decodeSolUln(a[3])));
  return s && r ? '' : `${s ? '' : 'send'}${!s && !r ? ' + ' : ''}${r ? '' : 'receive'} not Labs + Horizen 2-of-2`;
}
