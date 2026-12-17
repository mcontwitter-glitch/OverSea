// Solana flag: live admin recompute + RPC fallback. Network mocked.
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeAutoApprove, SERVER_APPROVER } from '../src/autoapprove.js';
const lc = s => String(s || '').toLowerCase();
function storeB64(a) { const b = new Uint8Array(156); for (let i = 0; i < 20; i++) b[72 + i] = parseInt(a.slice(2 + 2 * i, 4 + 2 * i), 16); return Buffer.from(b).toString('base64'); }
function kv(m = new Map()) { return { m, async get(k, t) { const v = m.get(k); return v == null ? null : t === 'json' ? JSON.parse(v) : v; }, async put(k, v) { m.set(k, String(v)); }, async list() { return { keys: [], list_complete: true }; } }; }
const SWITCHED = JSON.stringify({ programId: 'P', store: 'S' });
const mk = (fetchImpl, sw = true) => { const K = kv(); if (sw) K.m.set('lp:solana', SWITCHED); return { env: { COLLECTIONS: K }, AA: makeAutoApprove({ lc, fetchImpl }) }; };
const ok = a => async () => new Response(JSON.stringify({ result: { value: { data: [storeB64(a), 'base64'] } } }), { status: 200 });
const held = { slug: 'omni-prime', name: 'Omni Primes', chains: ['base', 'ethereum'], solana: { creator: 'x' }, flagReason: 'solana approver not switched' };

test('admin: stale Solana flag hidden when store approver is the server approver now', async () => {
  const { env, AA } = mk(ok(SERVER_APPROVER));
  assert.equal(await AA.liveFlagReason(env, held), '');
  assert.equal(env.COLLECTIONS.m.has('lpending:omni-prime'), false);
});
test('admin: flag kept when approver really is not switched; other reasons kept', async () => {
  const { env, AA } = mk(ok('0x' + 'b1'.repeat(20)));
  assert.equal(await AA.liveFlagReason(env, held), 'solana approver not switched');
  const { env: e2, AA: a2 } = mk(ok(SERVER_APPROVER));
  assert.equal(await a2.liveFlagReason(e2, { ...held, flagReason: 'metadata not reachable; solana approver not switched' }), 'metadata not reachable');
});
test('admin: flag hidden for a drop without Solana', async () => {
  const { env, AA } = mk(ok('0x' + 'b1'.repeat(20)));
  assert.equal(await AA.liveFlagReason(env, { ...held, solana: undefined }), '');
});
test('first RPC 429 -> fallback RPC answers; all RPCs fail -> KV switch record decides', async () => {
  let n = 0; const f = async () => (++n === 1 ? new Response('rate', { status: 429 }) : ok(SERVER_APPROVER)());
  let { env, AA } = mk(f);
  assert.equal((await AA.checkDrop(env, { ...held, flagReason: undefined }, '0x1')).reasons.includes('solana approver not switched'), false);
  assert.equal(n, 2);
  ({ env, AA } = mk(async () => new Response('rate', { status: 429 })));
  assert.equal((await AA.checkDrop(env, held, '0x1')).reasons.includes('solana approver not switched'), false);
  ({ env, AA } = mk(async () => new Response('rate', { status: 429 }), false));
  assert.equal((await AA.checkDrop(env, held, '0x1')).reasons.includes('solana approver not switched'), true);
});
test('drop without Solana never gets the Solana check', async () => {
  const { env, AA } = mk(ok('0x' + 'b1'.repeat(20)));
  assert.equal((await AA.checkDrop(env, { ...held, solana: undefined }, '0x1')).reasons.includes('solana approver not switched'), false);
});
