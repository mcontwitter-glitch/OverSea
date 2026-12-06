// Metadata for bridge mirrors on Solana (MultiSeaFactoryV5 listings with Solana). The Solana drop's base URI is
// https://api.multisea.io/sol/mirror/<chain>/<nft>/ (no ".json"), so each Core asset's uri is .../<id>:
//   GET /sol/mirror/<chain>/<nft>/<id>               the native token's JSON (tokenURI read live; ipfs/data/https), images via /img/ipfs
//   GET /sol/mirror/<chain>/<nft>/collection.json    name + image of the collection
// Only for collections MultiSea has a bridge job for (bnft:<chain>:<nft>), so this is not an open proxy.
import { createPublicClient, http, fallback, parseAbi } from 'viem';
import { GATEWAYS, ipfsPath, publicImage } from './ipfsimg.js';

const NFT = parseAbi(['function tokenURI(uint256) view returns (string)', 'function name() view returns (string)']);
const CC = 'public, max-age=3600';

export function makeSolMirrorMeta({ chains, fetchImpl = fetch, clientFor } = {}) {
  const pc = k => clientFor ? clientFor(k) : createPublicClient({ transport: fallback([...new Set([...(chains[k]?.rpcs || []), chains[k]?.rpc].filter(Boolean))].map(u => http(u, { timeout: 8000, retryCount: 0 }))) });
  async function json(uri) {
    const s = String(uri || '');
    if (s.startsWith('data:application/json')) { const i = s.indexOf(','); const body = s.slice(i + 1); return JSON.parse(/;base64,/.test(s.slice(0, i + 8)) ? atob(body) : decodeURIComponent(body)); }
    const path = ipfsPath(s);
    const urls = path ? GATEWAYS.map(g => g + path) : /^https:\/\//i.test(s) ? [s] : [];
    let last = 'bad uri';
    for (const u of urls) { try { const r = await fetchImpl(u, { signal: AbortSignal.timeout(10000), cf: { cacheTtl: 3600, cacheEverything: true } }); if (r.ok) return await r.json(); last = 'HTTP ' + r.status; } catch (e) { last = String(e?.message || e); } }
    throw new Error('metadata unreachable: ' + last);
  }
  const out = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json', 'cache-control': status === 200 ? CC : 'no-store', 'access-control-allow-origin': '*' } });
  return async function handle(req, env, url) {
    const m = url.pathname.match(/^\/sol\/mirror\/([a-z0-9-]+)\/(0x[0-9a-fA-F]{40})\/(collection\.json|\d{1,10})$/);
    if (!m || req.method !== 'GET') return null;
    const [, k, nft, what] = m;
    if (!chains[k]) return out({ error: 'unknown chain' }, 404);
    if (!(await env.COLLECTIONS.get('bnft:' + k + ':' + nft.toLowerCase()))) return out({ error: 'not a MultiSea bridge collection' }, 404);
    try {
      const c = pc(k);
      if (what === 'collection.json') {
        const name = await c.readContract({ address: nft, abi: NFT, functionName: 'name' }).catch(() => 'Collection');
        let image = '';
        for (const id of [1n, 0n]) { try { const j = await json(await c.readContract({ address: nft, abi: NFT, functionName: 'tokenURI', args: [id] })); image = publicImage(j.image || j.image_url || ''); break; } catch {} }
        return out({ name, symbol: '', description: `${name}, bridged with MultiSea.`, image, external_url: 'https://multisea.io' });
      }
      const j = await json(await c.readContract({ address: nft, abi: NFT, functionName: 'tokenURI', args: [BigInt(what)] }));
      if (j.image) j.image = publicImage(j.image) || j.image;
      return out(j);
    } catch (e) { return out({ error: String(e?.shortMessage || e?.message || e).slice(0, 160) }, 502); }
  };
}
