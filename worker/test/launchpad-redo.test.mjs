// Creator redo of their own pending launchpad drop (same slug). Throwaway keys only; network mocked.
// Run: node --test test/launchpad-redo.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { makeLaunchpad } from '../src/launchpad.js';
import { makeAutoApprove } from '../src/autoapprove.js';

const CFG = JSON.parse(fs.readFileSync(new URL('../../config/collections.json', import.meta.url)));
const LP0 = JSON.parse(fs.readFileSync(new URL('../../config/launchpad.json', import.meta.url)));
const lc = s => String(s || '').toLowerCase();
class HttpError extends Error { constructor(s, m) { super(m); this.status = s; } }
const bad = (m, s = 400) => { throw new HttpError(s, m); };
const ADDR = /^0x[0-9a-fA-F]{40}$/;
const ADMIN = '0xca89ae48a5c61d13e78236daa4ac29ee588ea475';
function kv() { const m = new Map(); return { m, async get(k, t) { const v = m.get(k); return v == null ? null : t === 'json' ? JSON.parse(v) : v; }, async put(k, v) { m.set(k, String(v)); }, async delete(k) { m.delete(k); }, async list({ prefix = '' }) { return { keys: [...m.keys()].filter(k => k.startsWith(prefix)).sort().map(name => ({ name })), list_complete: true }; } }; }
const creator = privateKeyToAccount(generatePrivateKey());
const other = privateKeyToAccount(generatePrivateKey());
const FACTORY = '0x' + '11'.repeat(20); const ESC = '0x' + '33'.repeat(20);
const fetchImpl = async (url) => String(url).includes('missing') ? new Response('no', { status: 404 }) : new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });

function setup(over = {}) {
  const LP = { ...LP0, factories: { ...LP0.factories, base: FACTORY, bnb: FACTORY }, omniEscrows: { ...LP0.omniEscrows, base: ESC, bnb: ESC } };
  const env = { COLLECTIONS: kv(), ADMIN_ADDRESSES: ADMIN };
  let who = lc(creator.address);
  const AA = makeAutoApprove({ lc, staticNames: ['LIL FOOTS', "Island's"], fetchImpl, now: () => 1_800_000_000_000 });
  const L = makeLaunchpad({ LP, chains: CFG.chains, lc, bad, ADDR, admins: () => [ADMIN], requireSession: async () => ({ address: who }), isDropOnChain: async () => true, autoApprove: over.noAA ? null : AA, now: () => 1_800_000_000_000 });
  const call = (M, path, b) => L.handle({ json: async () => b ?? {} }, env, null, path.split('/').filter(Boolean), M, async () => b);
  return { env, call, as: a => { who = lc(a); } };
}
const drop = (o = {}) => ({ slug: 'omni-prime', name: 'Omni Prime', symbol: 'PRIME', chains: ['base'], maxSupply: 13, royaltyBps: 0, reveal: 'instant', baseURI: 'ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi/',
  phases: [{ name: 'Public', kind: 'public', start: 1800000000, end: 0, price: '0', maxPerWallet: 13 }], ...o });
// an old pending record from before auto-approve (no flagReason), like lpending:omni-prime
const oldPending = (env, slug, submitter, o = {}) => env.COLLECTIONS.put('lpending:' + slug, JSON.stringify({ ...drop({ slug }), ...o, submitter: submitter, status: 'pending', submittedAt: '2026-12-12T00:52:54.355Z' }));

test('redo: creator resubmits own pending slug, checks pass -> ldrop:, lpending: deleted', async () => {
  const { env, call } = setup();
  await oldPending(env, 'omni-prime', lc(creator.address).toUpperCase().replace('0X', '0x')); // case-insensitive submitter match
  const r = await call('POST', '/launchpad/submit', drop({ description: 'redone' }));
  assert.equal(r.status, 'approved'); assert.equal(r.autoApproved, true);
  const d = await env.COLLECTIONS.get('ldrop:omni-prime', 'json');
  assert.equal(d.description, 'redone'); assert.equal(d.submitter, lc(creator.address));
  assert.equal(await env.COLLECTIONS.get('lpending:omni-prime'), null);
});

test('redo: checks fail -> lpending: overwritten with new data + flagReason', async () => {
  const { env, call } = setup();
  await oldPending(env, 'omni-prime', lc(creator.address));
  const r = await call('POST', '/launchpad/submit', drop({ description: 'redone', baseURI: 'ipfs://bafymissing/' }));
  assert.equal(r.status, 'pending'); assert.match(r.flagReason, /metadata not reachable/);
  const p = await env.COLLECTIONS.get('lpending:omni-prime', 'json');
  assert.equal(p.description, 'redone'); assert.match(p.flagReason, /metadata not reachable/);
  assert.equal(await env.COLLECTIONS.get('ldrop:omni-prime'), null);
});

test('redo: pending slug owned by another wallet is still rejected', async () => {
  const { env, call } = setup();
  await oldPending(env, 'omni-prime', lc(other.address));
  await assert.rejects(call('POST', '/launchpad/submit', drop()), /slug already used/);
  assert.equal((await env.COLLECTIONS.get('lpending:omni-prime', 'json')).submitter, lc(other.address));
});

test('redo: ldrop: and col: collisions are still rejected, even for the same wallet', async () => {
  const { env, call } = setup();
  await env.COLLECTIONS.put('ldrop:omni-prime', JSON.stringify({ slug: 'omni-prime', name: 'Omni Prime', submitter: lc(creator.address), status: 'approved' }));
  await assert.rejects(call('POST', '/launchpad/submit', drop()), /slug already used/);
  await env.COLLECTIONS.put('col:omni-primes', JSON.stringify({ slug: 'omni-primes', name: 'Something', submitter: lc(creator.address) }));
  await assert.rejects(call('POST', '/launchpad/submit', drop({ slug: 'omni-primes', name: 'Omni Primes' })), /slug already used/);
  // ldrop: present together with an own pending record -> still rejected
  await oldPending(env, 'omni-prime', lc(creator.address));
  await assert.rejects(call('POST', '/launchpad/submit', drop()), /slug already used/);
});

test('redo: own other pending drop is not a name match ("Omni Primes" vs own pending "Omni Prime")', async () => {
  const { env, call } = setup();
  await oldPending(env, 'omni-prime', lc(creator.address));
  await oldPending(env, 'omni-primes', lc(creator.address), { name: 'Omni Primes', symbol: 'PRIMES' });
  const r = await call('POST', '/launchpad/submit', drop({ slug: 'omni-primes', name: 'Omni Primes', symbol: 'PRIMES' }));
  assert.equal(r.status, 'approved');
  assert.equal(await env.COLLECTIONS.get('lpending:omni-primes'), null);
  assert.ok(await env.COLLECTIONS.get('lpending:omni-prime'), 'the other pending drop is untouched');
});

test("name match against another wallet's pending drop still flags", async () => {
  const { env, call } = setup();
  await oldPending(env, 'omni-prime', lc(other.address));
  const r = await call('POST', '/launchpad/submit', drop({ slug: 'omni-primes', name: 'Omni Primes', symbol: 'PRIMES' }));
  assert.equal(r.status, 'pending'); assert.match(r.flagReason, /Omni Prime/);
});

test('redo counts toward the 3/day automatic-approval limit', async () => {
  const { env, call } = setup();
  for (let i = 0; i < 3; i++) assert.equal((await call('POST', '/launchpad/submit', drop({ slug: 'cap-' + i, name: 'Cap Drop ' + i }))).status, 'approved');
  await oldPending(env, 'omni-prime', lc(creator.address));
  const r = await call('POST', '/launchpad/submit', drop());
  assert.equal(r.status, 'pending'); assert.match(r.flagReason, /daily limit/);
  assert.match((await env.COLLECTIONS.get('lpending:omni-prime', 'json')).flagReason, /daily limit/);
});

test('redo without auto-approve (manual review mode) replaces the own pending record', async () => {
  const { env, call } = setup({ noAA: true });
  await oldPending(env, 'omni-prime', lc(creator.address));
  const r = await call('POST', '/launchpad/submit', drop({ description: 'manual redo' }));
  assert.equal(r.status, 'pending');
  assert.equal((await env.COLLECTIONS.get('lpending:omni-prime', 'json')).description, 'manual redo');
});
