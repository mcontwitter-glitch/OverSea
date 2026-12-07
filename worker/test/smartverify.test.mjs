// ERC-1271 / 6492 fallback for smart wallets. Run: node --test test/smartverify.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { verifySmartMessage, rpcClient, SMART_CHAINS } from '../src/smartverify.js';
import { RPC_UA } from '../src/rpcrace.js';
const CFG = JSON.parse(fs.readFileSync(new URL('../../config/collections.json', import.meta.url)));
const chains = CFG.chains;
const A = '0x5d72bc99d5c04b7598c7d3abc982fa2648010d76', M = 'hello', S = '0x1234';
const fakeClients = ({ ok = [], throwOn = [] } = {}) => {
  const seen = [];
  const clientFor = c => { const k = Object.keys(chains).find(x => chains[x] === c);
    return { async verifyMessage(a) { seen.push(k); assert.equal(a.address, A); assert.equal(a.message, M); assert.equal(a.signature, S); if (throwOn.includes(k)) throw new Error('rpc down'); return ok.includes(k); } }; };
  return { clientFor, seen };
};

test('smart wallet: the message chain is tried first and a hit there stops the search', async () => {
  const f = fakeClients({ ok: ['base'] });
  assert.equal(await verifySmartMessage({ chains, address: A, message: M, signature: S, chainId: chains.base.chainId, clientFor: f.clientFor }), true);
  assert.deepEqual(f.seen, ['base']);
});
test('smart wallet: when the message chain fails, the other four chains are tried (wallet deployed elsewhere)', async () => {
  for (const hit of SMART_CHAINS) {
    const f = fakeClients({ ok: [hit] });
    assert.equal(await verifySmartMessage({ chains, address: A, message: M, signature: S, chainId: chains.base.chainId, clientFor: f.clientFor }), true, hit);
    assert.equal(f.seen[0], 'base'); assert.ok(f.seen.includes(hit));
  }
  const none = fakeClients(); assert.equal(await verifySmartMessage({ chains, address: A, message: M, signature: S, chainId: chains.base.chainId, clientFor: none.clientFor }), false);
  assert.deepEqual([...none.seen].sort(), [...SMART_CHAINS].sort()); // all 5 consulted exactly once
});
test('smart wallet: unknown message chainId, throwing RPCs and a single healthy chain still succeed', async () => {
  const f = fakeClients({ ok: ['robinhood'], throwOn: ['base', 'ethereum', 'bnb'] });
  assert.equal(await verifySmartMessage({ chains, address: A, message: M, signature: S, chainId: 999999, clientFor: f.clientFor }), true);
  const allDown = fakeClients({ throwOn: SMART_CHAINS });
  assert.equal(await verifySmartMessage({ chains, address: A, message: M, signature: S, chainId: 1, clientFor: allDown.clientFor }), false);
});
test('smart wallet: RPC calls carry the MultiSea User-Agent and walk the whole RPC list of the chain', async () => {
  const real = globalThis.fetch; const hits = [];
  globalThis.fetch = async (url, init) => { hits.push({ url: String(url), ua: new Headers(init.headers).get('user-agent') }); if (hits.length === 1) return new Response('{}', { status: 403 }); return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x1' }), { status: 200, headers: { 'content-type': 'application/json' } }); };
  try {
    const r = await rpcClient(chains.robinhood).request({ method: 'eth_chainId' });
    assert.equal(r, '0x1');
  } finally { globalThis.fetch = real; }
  assert.ok(hits.length >= 2, 'first endpoint 403 -> next one used');
  assert.deepEqual(new Set(hits.map(h => h.ua)), new Set([RPC_UA]));
  assert.notEqual(hits[0].url, hits[1].url);
});
