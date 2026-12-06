// ERC-8004 reference for bridged copies: agentOf/identityRegistry resolution, Blockscout fallback, mirror metadata, routing.
// Run: node --test test/agent8004.test.mjs   (from worker/)
import test from 'node:test';
import assert from 'node:assert/strict';
import { encodeFunctionResult, parseAbi, decodeFunctionData, getAddress, toEventSelector } from 'viem';
import { makeAgent8004, caip10, caip19 } from '../src/agent8004.js';

const ABI = parseAbi(['function agentOf(uint256) view returns (bool registered, uint256 agentId, address adapter)', 'function identityRegistry() view returns (address)', 'function ownerOf(uint256) view returns (address)', 'function tokenURI(uint256) view returns (string)']);
const NFT = '0x1170ecbfdcec893c6f8d2c9f11c491d387582f9a', ADAPTER = '0x000000009d62675362a58911e3f32fecf46f5e18', REG = '0x8004a169fb4a3325136eb29fa0ceb6d2e539a432';
const ESCROW = '0xe3ebcb08697d6d8570f437d411aae4f66693dbbd', OTHER = '0x4f8011310837ada13f1acd9d7daad23208fa0d6a';
const chains = { robinhood: { name: 'Robinhood', chainId: 4663, rpc: 'https://rpc', rpcs: ['https://rpc'], explorer: 'https://robinhoodchain.blockscout.com' }, base: { name: 'Base', chainId: 8453, rpc: 'https://b', explorer: 'https://basescan.org' } };
const col = { slug: 'ohmies', status: 'approved', idStart: 1, idEnd: 528, deployments: [{ chain: 'robinhood', address: NFT }, { chain: 'base', address: '0x37d72c52a05ddbd6e19a2f69066aa31cd2df94af', mirror: true }], escrow: [{ chain: 'robinhood', address: ESCROW }] };
const json = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json' } });
const AGENT_ID = id => 21452 + id;

// A fake chain: agentOf(id) = 21452 + id for ids 1..528 (mints > 528 unregistered), ownerOf by `owners`.
function chain({ owners = {}, fail = false } = {}) {
  const calls = [];
  const race = async (urls, payload) => {
    if (fail) throw new Error('HTTP 403');
    const { to, data } = payload.params[0]; const f = decodeFunctionData({ abi: ABI, data }); calls.push([to, f.functionName]);
    const ok = r => ({ result: r });
    if (f.functionName === 'agentOf') { const id = Number(f.args[0]); return ok(encodeFunctionResult({ abi: ABI, functionName: 'agentOf', result: id >= 1 && id <= 528 ? [true, BigInt(AGENT_ID(id)), getAddress(ADAPTER)] : [false, 0n, '0x0000000000000000000000000000000000000000'] })); }
    if (f.functionName === 'identityRegistry') return ok(encodeFunctionResult({ abi: ABI, functionName: 'identityRegistry', result: getAddress(REG) }));
    if (f.functionName === 'ownerOf') return ok(encodeFunctionResult({ abi: ABI, functionName: 'ownerOf', result: getAddress(owners[Number(f.args[0])] || OTHER) }));
    if (f.functionName === 'tokenURI') return to.toLowerCase() === REG ? ok(encodeFunctionResult({ abi: ABI, functionName: 'tokenURI', result: `https://ohmies.example/agent/${Number(f.args[0]) - 21452}.json` })) : ok(encodeFunctionResult({ abi: ABI, functionName: 'tokenURI', result: `https://art.example/${Number(f.args[0])}` }));
    return { error: { code: 3, message: 'execution reverted' } };
  };
  return { race, calls };
}
const fetchMeta = async u => { u = String(u); const m = u.match(/^https:\/\/art\.example\/(\d+)$/); return m ? json({ name: `Ohmie #${m[1]}`, image: `https://art.example/img/${m[1]}.png`, attributes: [{ trait_type: 'Element', value: 'Water' }] }) : json({}, 404); };
const mk = (o = {}) => makeAgent8004({ chains, getCollection: async (env, slug) => { if (slug !== 'ohmies') throw new Error('404'); return col; }, fetchImpl: fetchMeta, ...o });

test('caip identifiers: agentRegistry is eip155:<chainId>:<checksummed registry> and the asset is CAIP-19', () => {
  assert.equal(caip10(4663, REG), 'eip155:4663:0x8004A169FB4a3325136EB29fA0ceB6D2e539a432');
  assert.equal(caip19(4663, NFT, 29), 'eip155:4663/erc721:' + NFT + '/29');
});

test('resolver reads agentOf + identityRegistry on the original and reports the lock state', async () => {
  const c = chain({ owners: { 29: OTHER, 152: ESCROW } });
  const a = mk({ race: c.race });
  const r29 = await a.resolve(col, 29);
  assert.equal(r29.agent.agentId, 21481); assert.equal(r29.agent.agentRegistry, 'eip155:4663:0x8004A169FB4a3325136EB29fA0ceB6D2e539a432');
  assert.equal(r29.agent.adapter, getAddress(ADAPTER)); assert.equal(r29.agent.agentURI, 'https://ohmies.example/agent/29.json');
  assert.equal(r29.original.locked, false); assert.equal(r29.original.contract, NFT);
  assert.match(r29.agent.explorer, /^https:\/\/robinhoodchain\.blockscout\.com\/token\/0x8004a169.*\/instance\/21481$/);
  const r152 = await a.resolve(col, 152); assert.equal(r152.original.locked, true); assert.equal(r152.original.owner, ESCROW);
});

test('a token without an agent, or outside the id range, resolves to agent: null / metadata null', async () => {
  const a = mk({ race: chain().race });
  assert.equal((await a.resolve({ ...col, idEnd: undefined }, 900)).agent, null);
  assert.equal((await a.resolve(col, 900)).agent, null);
  assert.equal(await a.mirrorMetadata(col, 900), null);
});

test('mirror metadata = original metadata + canonical registrations entry + link back to the original', async () => {
  const a = mk({ race: chain().race });
  const m = await a.mirrorMetadata(col, 29);
  assert.equal(m.name, 'Ohmie #29'); assert.deepEqual(m.attributes, [{ trait_type: 'Element', value: 'Water' }]);
  assert.deepEqual(m.registrations, [{ agentId: 21481, agentRegistry: 'eip155:4663:0x8004A169FB4a3325136EB29fA0ceB6D2e539a432' }]);
  assert.deepEqual(Object.keys(m.registrations[0]).sort(), ['agentId', 'agentRegistry']);
  assert.equal(m.original.asset, 'eip155:4663/erc721:' + NFT + '/29'); assert.equal(m.original.tokenId, 29); assert.equal(m.original.chain, 'robinhood');
  assert.equal(m.erc8004.agentId, 21481); assert.equal(m.attributes.some(x => /8004/.test(x.trait_type)), false, 'rarity traits are not polluted');
});

test('collections without an agent adapter still serve the plain original metadata (no registrations)', async () => {
  const race = async (u, p) => { const { data } = p.params[0]; const f = decodeFunctionData({ abi: ABI, data }); if (f.functionName === 'tokenURI') return { result: encodeFunctionResult({ abi: ABI, functionName: 'tokenURI', result: 'https://art.example/7' }) }; return { error: { code: 3, message: 'execution reverted' } }; };
  const a = mk({ race });
  const m = await a.mirrorMetadata(col, 7);
  assert.equal(m.name, 'Ohmie #7'); assert.equal(m.registrations, undefined); assert.equal(m.erc8004, undefined);
  assert.equal((await a.resolve(col, 7)).agent, null);
});

test('when every RPC refuses, the agent is found from the AgentRegistered log and the registry from the Transfer log (Blockscout)', async () => {
  const seen = [];
  const fetchImpl = async (u, init) => {
    u = new URL(String(u)); seen.push(u.search); assert.equal(init.headers.referer, 'https://robinhoodchain.blockscout.com/');
    if (u.searchParams.get('topic0') === toEventSelector('AgentRegistered(uint256,uint256,address)')) return json({ message: 'OK', result: [{ address: NFT, blockNumber: '0x66bf43f', transactionHash: '0xaaa', topics: [u.searchParams.get('topic0'), u.searchParams.get('topic1'), '0x' + (21481).toString(16).padStart(64, '0')], data: '0x' + ADAPTER.slice(2).padStart(64, '0') }] });
    return json({ message: 'OK', result: [
      { address: '0xdeadbeef00000000000000000000000000000001', transactionHash: '0xbbb', topics: ['0xddf2', '0x' + '0'.repeat(64), '0x' + ADAPTER.slice(2).padStart(64, '0'), '0x' + (21481).toString(16).padStart(64, '0')] },
      { address: REG, blockNumber: '0x66bf43f', transactionHash: '0xaaa', topics: ['0xddf2', '0x' + '0'.repeat(64), '0x' + ADAPTER.slice(2).padStart(64, '0'), '0x' + (21481).toString(16).padStart(64, '0')] },
    ] });
  };
  const a = mk({ race: chain({ fail: true }).race, fetchImpl });
  const r = await a.lookup('robinhood', NFT, 29);
  assert.equal(r.agentId, 21481n); assert.equal(r.registry, getAddress(REG)); assert.equal(r.adapter, getAddress(ADAPTER));
  assert.ok(seen.some(s => s.includes('fromBlock=107738175&toBlock=107738175')), 'second query uses the decimal block of the registration');
});

test('fallback finds nothing registered -> { registered: false }; unreachable everything -> throws (502, not cached as "no agent")', async () => {
  const empty = async () => json({ message: 'No logs found', result: [] });
  assert.equal((await mk({ race: chain({ fail: true }).race, fetchImpl: empty }).lookup('robinhood', NFT, 29)).registered, false);
  const dead = async () => { throw new Error('network'); };
  await assert.rejects(mk({ race: chain({ fail: true }).race, fetchImpl: dead }).lookup('robinhood', NFT, 29), /403/);
});

test('metadata never falls back to explorer-cached metadata (stale pre-reveal placeholder risk)', async () => {
  const race = async () => { throw new Error('HTTP 403'); };
  let hits = 0; const fetchImpl = async u => { if (/\/instances\//.test(String(u))) hits++; return json({ message: 'OK', result: [] }); };
  await assert.rejects(mk({ race, fetchImpl }).mirrorMetadata(col, 29));
  assert.equal(hits, 0);
});

test('handler: public GET routes, unknown collection 404, CORS *, no secrets/ids outside the pattern', async () => {
  const a = mk({ race: chain({ owners: { 152: ESCROW } }).race });
  const req = p => a.handle(new Request('https://api.multisea.io' + p), {}, new URL('https://api.multisea.io' + p), undefined);
  const r1 = await req('/agent8004/ohmies/152'); assert.equal(r1.status, 200); assert.equal(r1.headers.get('access-control-allow-origin'), '*');
  assert.equal((await r1.json()).original.locked, true);
  const r2 = await req('/mirror-meta/ohmies/152.json'); assert.equal(r2.status, 200); assert.equal((await r2.json()).registrations[0].agentId, 21604);
  assert.equal((await req('/mirror-meta/nope/1')).status, 404);
  assert.equal((await req('/mirror-meta/ohmies/9999')).status, 404);
  assert.equal(await req('/mirror-meta/ohmies/abc'), null);
  assert.equal(await a.handle(new Request('https://x/mirror-meta/ohmies/1', { method: 'POST' }), {}, new URL('https://x/mirror-meta/ohmies/1')), null);
});
