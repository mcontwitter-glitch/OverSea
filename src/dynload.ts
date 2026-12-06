// Network loaders for community collection pages (see src/dyncore.ts for the pure parts).
import { API, readClient } from './wallet';
import { getColCache, type ColSnap } from './colcache';
import { parseAbi, type Hex } from 'viem';

export type RecState = { state: 'ok'; rec: any; cached: ColSnap | null } | { state: 'missing' | 'offline' };
async function fetchRecord(slug: string): Promise<{ state: 'ok'; rec: any } | { state: 'missing' | 'offline' }> {
  let last: Response | null = null;
  for (let i = 0; i < 2; i++) {
    last = await fetch(`${API}/collections/${slug}`).catch(() => null);
    if (last?.ok) { const rec = (await last.json()).collection; return rec?.deployments?.length ? { state: 'ok', rec } : { state: 'missing' }; }
    if (last && last.status === 404) return { state: 'missing' };
    if (i === 0) await new Promise(r => setTimeout(r, 500));
  }
  return { state: 'offline' };
}
/** Collection record from the Worker. With a cached copy, the Worker gets 1.5 s to answer before the cached copy paints. */
export async function loadRecord(slug: string): Promise<RecState> {
  const cached = await getColCache(slug).catch(() => null);
  const net = fetchRecord(slug);
  if (cached?.collection?.deployments?.length) {
    const r = await Promise.race([net, new Promise<null>(res => setTimeout(() => res(null), 1500))]);
    return r?.state === 'ok' ? { state: 'ok', rec: r.rec, cached } : { state: 'ok', rec: cached.collection, cached };
  }
  const r = await net;
  return r.state === 'ok' ? { state: 'ok', rec: r.rec, cached: null } : r;
}
/** Supply read from the contract when the record has none (a plain listing). 0 if it can't be read. */
export async function chainSupply(rec: any): Promise<number> {
  const dep = rec.deployments?.[0]; if (!dep) return 0;
  const pc = readClient(dep.chain); const address = dep.address as Hex;
  const t = <T,>(p: Promise<T>) => Promise.race([p, new Promise<never>((_, rj) => setTimeout(() => rj(new Error('timeout')), 6000))]);
  try { return Number(await t(pc.readContract({ address, abi: parseAbi(['function maxSupply() view returns (uint32)']), functionName: 'maxSupply' }))); }
  catch { try { return Number(await t(pc.readContract({ address, abi: parseAbi(['function totalSupply() view returns (uint256)']), functionName: 'totalSupply' }))); } catch { return 0; } }
}
