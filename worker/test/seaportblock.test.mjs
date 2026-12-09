// Hide MultiSea listings whose collection's transfer validator rejects Seaport as caller. Stubbed RPC (fetch), no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { makeNative } from '../src/native.js';
const CFG = JSON.parse(fs.readFileSync(new URL('../../config/collections.json', import.meta.url)));
const chains = CFG.chains; const lc = s => String(s || '').toLowerCase();
const bad = m => { throw new Error(m); };
globalThis.caches = { default: { delete: async () => true } };
const COL = { slug: 'x', name: 'X', deployments: [{ chain: 'robinhood', address: '0x1111111111111111111111111111111111111111' }, { chain: 'base', address: '0x2222222222222222222222222222222222222222' }] };
const rows = [{ chain: 'robinhood', id: 1, endTime: 9e9 }, { chain: 'base', id: 2, endTime: 9e9 }];
const VAL = '0x721c008fdff27bf06e7e123956e2fe03b63342e3';
function setup(rpc) {
  const calls = [];
  globalThis.fetch = async (u, init) => { const b = JSON.parse(init.body); calls.push(b.params[0]); const r = await rpc(u, b.params[0]); return { ok: r.http == null, status: r.http || 200, json: async () => r.json }; };
  const env = { COLLECTIONS: { async get(k) { return k === 'nl:x' ? { at: Date.now(), listings: rows } : null; } } };
  const cache = new Map();
  const native = makeNative({ CFG, chains, lc, bad, ADDR: /^0x[0-9a-fA-F]{40}$/, HASH: /^0x[0-9a-fA-F]{64}$/, getCollection: async () => COL, feeWallet: () => '', cached: async (k, t, f) => { if (!cache.has(k)) cache.set(k, await f()); return cache.get(k); } });
  return { env, native, calls };
}
const validatorFor = k => k === '0x1111111111111111111111111111111111111111';
const rpcOk = (u, tx) => {
  if (tx.data.startsWith('0x' + '098144d4') || tx.data.length === 10) return { json: { result: validatorFor(tx.to) ? '0x' + '0'.repeat(24) + VAL.slice(2) : '0x' + '0'.repeat(64) } };
  return { json: { error: { code: 3, message: 'execution reverted', data: '0xe1f1d02e' } } };
};
test('blocked collection is hidden, others stay', async () => {
  const { env, native } = setup(rpcOk);
  const out = await native.listings(env, 'x');
  assert.deepEqual(out.map(r => r.chain), ['base']);
});
test('fails open when every RPC errors', async () => {
  const { env, native } = setup(() => ({ http: 503, json: {} }));
  assert.equal((await native.listings(env, 'x')).length, 2);
});
test('no validator (revert on getTransferValidator) keeps listings', async () => {
  const { env, native } = setup(() => ({ json: { error: { code: 3, message: 'execution reverted', data: '0x' } } }));
  assert.equal((await native.listings(env, 'x')).length, 2);
});
test('validator that allows Seaport keeps listings', async () => {
  const { env, native } = setup((u, tx) => tx.data.length === 10 ? { json: { result: '0x' + '0'.repeat(24) + VAL.slice(2) } } : { json: { result: '0x' } });
  assert.equal((await native.listings(env, 'x')).length, 2);
});
