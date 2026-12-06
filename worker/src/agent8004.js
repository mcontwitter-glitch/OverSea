// ERC-8004 agent references for bridged (mirror) copies.
//
// An original NFT whose contract registers each token as an ERC-8004 agent (Ohmies on Robinhood: ERC721C + the
// unruggable-labs adapter) keeps that agent in ONE identity registry on ONE chain. Mirror contracts on other chains
// (MultiSeaMirror) cannot move it, so a mirror token points at the original's agent instead of registering a new one:
//   GET /agent8004/<slug>/<id>    { agent, original } resolver: agentId, agentRegistry (eip155:<chainId>:<registry>), links, lock state
//   GET /mirror-meta/<slug>/<id>  ERC-721 metadata of the token (the original's metadata) plus the canonical ERC-8004
//                                 reference ('registrations', ERC-8004 registration-v1 format) and a link back to the original.
// Generic: any collection whose native contract exposes agentOf(uint256) -> (bool registered, uint256 agentId, address adapter)
// and whose adapter exposes identityRegistry() is picked up; others answer { agent: null } (resolver) or the plain
// original metadata (mirror-meta). Only approved MultiSea collections are served (this is not an open proxy).
// Reads race the chain's public RPCs; if every RPC refuses (Robinhood's first RPC 403s Cloudflare) the agent is found from
// the AgentRegistered log on the chain's Blockscout explorer (public getLogs API, same-site Referer, no key). Metadata is
// only ever read from the live tokenURI (Blockscout's cached instance metadata can be a stale pre-reveal placeholder).
import { encodeFunctionData, decodeFunctionResult, parseAbi, getAddress, toEventSelector, pad, toHex } from 'viem';
import { rpcRace } from './rpcrace.js';
import { GATEWAYS, ipfsPath, publicImage } from './ipfsimg.js';

const ABI = parseAbi([
  'function agentOf(uint256) view returns (bool registered, uint256 agentId, address adapter)',
  'function identityRegistry() view returns (address)',
  'function ownerOf(uint256) view returns (address)',
  'function tokenURI(uint256) view returns (string)',
]);
export const ZERO = '0x0000000000000000000000000000000000000000';
const T_REGISTERED = toEventSelector('AgentRegistered(uint256,uint256,address)');
const T_TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const CC_OK = 'public, max-age=300, s-maxage=300, stale-while-revalidate=3600';
const out = (o, status = 200, cc = CC_OK) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': status === 200 ? cc : 'no-store', 'access-control-allow-origin': '*' } });
const nonZero = a => !!a && String(a).toLowerCase() !== ZERO;
const lcs = s => String(s || '').toLowerCase();
const word = n => pad(toHex(BigInt(n)), { size: 32 });
const addrWord = a => pad(lcs(a), { size: 32 });
export const caip10 = (chainId, address) => `eip155:${chainId}:${getAddress(address)}`;
export const caip19 = (chainId, address, id) => `eip155:${chainId}/erc721:${lcs(address)}/${id}`;

function blockscoutOrigin(c) {
  try { const u = new URL(String(c?.explorer || '')); return /\.blockscout\.com$/i.test(u.hostname) ? u.origin : null; } catch { return null; }
}

export function makeAgent8004({ chains, lc = lcs, getCollection, cached, race = rpcRace, fetchImpl = fetch, rpcOpts = { timeoutMs: 8000, hedgeMs: 1000 } }) {
  const memo = (key, ttl, fn, swr, ctx) => (cached ? cached(key, ttl, fn, swr, ctx) : fn());

  // eth_call over the chain's RPC list. Returns the hex result, or null when the call reverted (no such function / no such token).
  async function ethCall(chain, to, abiName, args = []) {
    const c = chains[chain]; const urls = c?.rpcs?.length ? c.rpcs : [c?.rpc].filter(Boolean);
    if (!urls.length) throw new Error('no rpc for ' + chain);
    const data = encodeFunctionData({ abi: ABI, functionName: abiName, args });
    const res = await race(urls, { jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to, data }, 'latest'] }, rpcOpts);
    if (res?.error) return null;
    if (typeof res?.result !== 'string' || res.result === '0x') return null;
    try { return decodeFunctionResult({ abi: ABI, functionName: abiName, data: res.result }); } catch { return null; }
  }

  // Blockscout getLogs (etherscan-compatible module). Needs the explorer's own origin as Referer or Cloudflare serves a challenge.
  async function scoutLogs(chain, params) {
    const origin = blockscoutOrigin(chains[chain]); if (!origin) throw new Error('no blockscout for ' + chain);
    const u = new URL(origin + '/api'); u.searchParams.set('module', 'logs'); u.searchParams.set('action', 'getLogs');
    for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
    const r = await fetchImpl(u, { headers: { accept: 'application/json', referer: origin + '/', origin }, signal: AbortSignal.timeout(12000) });
    if (!r.ok) throw new Error('blockscout ' + chain + ' ' + r.status);
    const j = await r.json(); return Array.isArray(j?.result) ? j.result : [];
  }

  // Fallback when no RPC answers: AgentRegistered(tokenId, agentId, adapter) on the NFT, then the registry that minted that agentId
  // to the adapter (its Transfer(0 -> adapter, agentId) in the same transaction).
  async function viaExplorer(chain, nft, id) {
    const [ev] = await scoutLogs(chain, { fromBlock: '0', toBlock: 'latest', address: nft, topic0: T_REGISTERED, topic0_1_opr: 'and', topic1: word(id) });
    if (!ev) return { registered: false };
    const agentId = BigInt(ev.topics[2]); const adapter = getAddress('0x' + String(ev.data).slice(-40));
    const blk = String(BigInt(ev.blockNumber)); // getLogs wants a decimal block
    // Blockscout needs every pairwise *_opr when several topics are set, so filter on topic0 + topic3 and match the rest here.
    const tr = await scoutLogs(chain, { fromBlock: blk, toBlock: blk, topic0: T_TRANSFER, topic0_3_opr: 'and', topic3: word(agentId) });
    const registry = tr.find(l => lc(l.transactionHash) === lc(ev.transactionHash) && lc(l.address) !== lc(nft) && /^0x0*$/.test(String(l.topics?.[1] || '')) && lc(l.topics?.[2]) === lc(addrWord(adapter)))?.address;
    if (!registry) throw new Error('registry not found in explorer logs');
    return { registered: true, agentId, adapter, registry: getAddress(registry) };
  }

  /** { registered: false } | { registered: true, agentId (bigint), adapter, registry, agentURI|null }. Throws when the chain cannot be read at all. */
  async function lookup(chain, nft, id) {
    let reg;
    try { reg = await ethCall(chain, nft, 'agentOf', [BigInt(id)]); }
    catch (e) { return viaExplorer(chain, nft, id).catch(() => { throw e; }); }
    if (!reg) return { registered: false };
    const [registered, agentId, adapter] = reg;
    if (!registered || !nonZero(adapter)) return { registered: false };
    let registry = null, agentURI = null;
    try { registry = await ethCall(chain, adapter, 'identityRegistry'); } catch {}
    if (!registry) { const x = await viaExplorer(chain, nft, id).catch(() => null); registry = x?.registry || null; }
    if (!registry) throw new Error('identity registry unresolved');
    try { agentURI = (await ethCall(chain, registry, 'tokenURI', [agentId])) || null; } catch {}
    return { registered: true, agentId, adapter: getAddress(adapter), registry: getAddress(registry), agentURI };
  }

  const nativeDep = col => (col?.deployments || []).find(d => !d.mirror && chains[d.chain]);
  const escrowOn = (col, chain) => (col?.escrow || []).find(e => e.chain === chain)?.address || null;
  const inRange = (col, id) => id >= 1 && (!col?.idEnd || (id >= (Number.isInteger(col.idStart) ? col.idStart : 1) && id <= col.idEnd));

  /** Immutable-ish agent record for one token (cached 1h, stale up to a day). Null when the original has no agent for it. */
  async function agentOfToken(col, id, ctx) {
    const dep = nativeDep(col); if (!dep || !inRange(col, id)) return null;
    const key = `a8004:${col.slug}:${id}`;
    const v = await memo(key, 3600, async () => {
      const r = await lookup(dep.chain, dep.address, id);
      if (!r.registered) return { none: true };
      const chainId = chains[dep.chain].chainId;
      return { agentId: Number(r.agentId), agentRegistry: caip10(chainId, r.registry), registry: r.registry, adapter: r.adapter, agentURI: r.agentURI, chain: dep.chain, chainId, nft: dep.address };
    }, 86400, ctx);
    return v?.none ? null : v;
  }

  const explorerTok = (chain, addr, id) => { const o = blockscoutOrigin(chains[chain]) || chains[chain]?.explorer; return o ? `${String(o).replace(/\/$/, '')}/token/${lc(addr)}/instance/${id}` : null; };
  const originalBlock = (a, id) => ({ chain: a.chain, chainId: a.chainId, contract: lc(a.nft), tokenId: id, asset: caip19(a.chainId, a.nft, id), explorer: explorerTok(a.chain, a.nft, id) });
  const agentBlock = a => ({ agentId: a.agentId, agentRegistry: a.agentRegistry, agentURI: a.agentURI || null, adapter: a.adapter, chain: a.chain, chainId: a.chainId, explorer: explorerTok(a.chain, a.registry, a.agentId) });

  /** Resolver: the agent plus whether the original is currently locked in a MultiSea escrow (short cache). */
  async function resolve(col, id, ctx) {
    const a = await agentOfToken(col, id, ctx); if (!a) return { slug: col.slug, tokenId: id, agent: null };
    const owner = await memo(`a8004own:${col.slug}:${id}`, 60, async () => { try { return (await ethCall(a.chain, a.nft, 'ownerOf', [BigInt(id)])) || ''; } catch { return null; } }, 300, ctx);
    const escrow = escrowOn(col, a.chain);
    return {
      slug: col.slug, tokenId: id, agent: agentBlock(a), original: { ...originalBlock(a, id), owner: owner ? lc(owner) : null, escrow: escrow ? lc(escrow) : null, locked: !!(owner && escrow && lc(owner) === lc(escrow)) },
      control: 'ERC-8004 control follows the original token: while the original is locked in the escrow, the registry/adapter sees the escrow as its holder.',
    };
  }

  async function json(uri) {
    const s = String(uri || '').trim();
    if (s.startsWith('data:application/json')) { const i = s.indexOf(','); const body = s.slice(i + 1); return JSON.parse(/;base64,/.test(s.slice(0, i + 8)) ? atob(body) : decodeURIComponent(body)); }
    const path = ipfsPath(s); const urls = path ? GATEWAYS.map(g => g + path) : /^https:\/\//i.test(s) ? [s] : [];
    let last = 'unsupported uri';
    for (const u of urls) { try { const r = await fetchImpl(u, { signal: AbortSignal.timeout(10000), cf: { cacheTtl: 3600, cacheEverything: true } }); if (r.ok) return await r.json(); last = 'HTTP ' + r.status; } catch (e) { last = String(e?.message || e); } }
    throw new Error('metadata unreachable: ' + last);
  }

  // The original's NFT metadata, read from its live tokenURI. No explorer fallback on purpose: Blockscout's cached instance
  // metadata for Ohmies is still the pre-reveal placeholder, so a failed read is a 502 (retried) rather than wrong art.
  async function originalMetadata(chain, nft, id) {
    const uri = await ethCall(chain, nft, 'tokenURI', [BigInt(id)]);
    if (!uri) throw new Error('original tokenURI not readable');
    return json(uri);
  }

  /** ERC-721 metadata for the mirror token: the original's metadata + ERC-8004 reference + link back (cached 10 min, stale up to 6 h). */
  async function mirrorMetadata(col, id, ctx) {
    const dep = nativeDep(col); if (!dep || !inRange(col, id)) return null;
    return memo(`a8004meta:${col.slug}:${id}`, 600, async () => {
      const [meta, a] = await Promise.all([originalMetadata(dep.chain, dep.address, id), agentOfToken(col, id, ctx)]);
      const m = { ...meta };
      if (m.image) m.image = publicImage(m.image) || m.image;
      if (m.animation_url) m.animation_url = publicImage(m.animation_url) || m.animation_url;
      const chainId = chains[dep.chain].chainId;
      m.original = a ? originalBlock(a, id) : { chain: dep.chain, chainId, contract: lc(dep.address), tokenId: id, asset: caip19(chainId, dep.address, id), explorer: explorerTok(dep.chain, dep.address, id) };
      if (a) {
        // ERC-8004 registration-v1 'registrations' entry, exactly as the spec writes it: { agentId, agentRegistry: "{namespace}:{chainId}:{identityRegistry}" }.
        m.registrations = [{ agentId: a.agentId, agentRegistry: a.agentRegistry }];
        m.erc8004 = agentBlock(a);
      }
      return m;
    }, 21600, ctx);
  }

  async function handle(req, env, url, ctx) {
    const m = url.pathname.match(/^\/(agent8004|mirror-meta)\/([a-z0-9-]+)\/(\d{1,9})(?:\.json)?$/);
    if (!m || (req.method !== 'GET' && req.method !== 'HEAD')) return null;
    const [, kind, slug, ids] = m; const id = Number(ids);
    let col; try { col = await getCollection(env, slug); } catch { col = null; }
    if (!col || (col.status && col.status !== 'approved' && !col.static)) return out({ error: 'unknown collection' }, 404);
    try {
      if (kind === 'agent8004') return out(await resolve(col, id, ctx), 200, 'public, max-age=60, s-maxage=60, stale-while-revalidate=600');
      const meta = await mirrorMetadata(col, id, ctx);
      return meta ? out(meta) : out({ error: 'token out of range or collection has no native deployment' }, 404);
    } catch (e) { return out({ error: String(e?.shortMessage || e?.message || e).slice(0, 160) }, 502); }
  }

  return { handle, lookup, resolve, mirrorMetadata, agentOfToken, viaExplorer };
}
