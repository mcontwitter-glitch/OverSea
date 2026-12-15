// Auto-approve: launchpad drops + marketplace submission checks, kill switches, blocklist, delist of plain col:.
// Throwaway keys only; network is mocked. Run: node --test test/autoapprove.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { makeLaunchpad } from '../src/launchpad.js';
import { makeAutoApprove, brandHit, SERVER_APPROVER } from '../src/autoapprove.js';
import { makePartner } from '../src/partner.js';

const CFG = JSON.parse(fs.readFileSync(new URL('../../config/collections.json', import.meta.url)));
const LP0 = JSON.parse(fs.readFileSync(new URL('../../config/launchpad.json', import.meta.url)));
const lc = s => String(s || '').toLowerCase();
class HttpError extends Error { constructor(s, m) { super(m); this.status = s; } }
const bad = (m, s = 400) => { throw new HttpError(s, m); };
const ADDR = /^0x[0-9a-fA-F]{40}$/;
const ADMIN = '0xca89ae48a5c61d13e78236daa4ac29ee588ea475';
function kv() { const m = new Map(); return { m, async get(k, t) { const v = m.get(k); return v == null ? null : t === 'json' ? JSON.parse(v) : v; }, async put(k, v) { m.set(k, String(v)); }, async delete(k) { m.delete(k); }, async list({ prefix = '' }) { return { keys: [...m.keys()].filter(k => k.startsWith(prefix)).sort().map(name => ({ name })), list_complete: true }; } }; }
const creator = privateKeyToAccount(generatePrivateKey());
const FACTORY = '0x' + '11'.repeat(20); const ESC = '0x' + '33'.repeat(20);

// mock network: metadata reachable unless the URI contains "missing"; Solana store approver configurable
let solApprover = '0xb19f00e095b1387061d73751c772bba848d196b1';
function storeB64(appr) { const b = new Uint8Array(156); b[0] = 1; for (let i = 0; i < 20; i++) b[72 + i] = parseInt(appr.slice(2 + 2 * i, 4 + 2 * i), 16); return Buffer.from(b).toString('base64'); }
const calls = [];
const fetchImpl = async (url, init = {}) => {
  calls.push(String(url));
  if (init.method === 'POST') return new Response(JSON.stringify({ result: { value: { data: [storeB64(solApprover), 'base64'] } } }), { status: 200 });
  if (String(url).includes('missing')) return new Response('no', { status: 404 });
  return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
};

function setup(over = {}) {
  const LP = { ...LP0, factories: { ...LP0.factories, base: FACTORY, bnb: FACTORY }, omniEscrows: { ...LP0.omniEscrows, base: ESC, bnb: ESC }, ...over.LP };
  const env = { COLLECTIONS: kv(), ADMIN_ADDRESSES: ADMIN };
  env.COLLECTIONS.m.set('lp:solana', JSON.stringify({ programId: 'ELFn27BHnJV5MxtpwsZSebgfjRqFwfHEf2Ar3gzGD2LH', store: '3QrDPzgECtVhH3Lh8BPhgUXceLoZUakbVLkAeJ8nEMUY' }));
  let who = lc(creator.address);
  const AA = makeAutoApprove({ lc, staticNames: ['LIL FOOTS', "Island's"], fetchImpl, now: () => 1_800_000_000_000 });
  const L = makeLaunchpad({ LP, chains: CFG.chains, lc, bad, ADDR, admins: () => [ADMIN], requireSession: async () => ({ address: who }), isDropOnChain: async () => true, autoApprove: over.noAA ? null : AA, now: () => 1_800_000_000_000 });
  const call = (M, path, b) => L.handle({ json: async () => b ?? {} }, env, null, path.split('/').filter(Boolean), M, async () => b);
  return { env, call, AA, as: a => { who = lc(a); } };
}
const drop = (o = {}) => ({ slug: 'cool-cats-club', name: 'Cool Cats Club', symbol: 'CCC', chains: ['base'], maxSupply: 100, royaltyBps: 500, reveal: 'instant', baseURI: 'ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi/',
  phases: [{ name: 'Public', kind: 'public', start: 1800000000, end: 0, price: '1000000000000000', maxPerWallet: 5 }], ...o });

test('brand blocklist catches well-known names and symbols', () => {
  for (const n of ['CryptoPunks V2', 'Bored Ape Yacht Club', 'BAYC', 'Mutant Ape', 'Azuki Elementals', 'Pudgy Penguins', 'Doodles 2', 'Moonbirds', 'Milady Maker', 'CloneX', 'Art Blocks', 'Nike Kicks', 'adidas originals', 'OpenSea Drops', 'MultiSea Official']) assert.ok(brandHit(n), n);
  assert.ok(brandHit('Something', 'BAYC'));
  assert.equal(brandHit('Cool Cats Club'), null);
});

test('launchpad: clean drop is auto-approved into ldrop: and creator can fetch the worker signature', async () => {
  const { call, env, as } = setup();
  const r = await call('POST', '/launchpad/submit', drop());
  assert.equal(r.status, 'approved'); assert.equal(r.autoApproved, true);
  const d = await env.COLLECTIONS.get('ldrop:cool-cats-club', 'json');
  assert.equal(d.status, 'approved'); assert.equal(d.approvedBy, 'auto'); assert.equal(d.submitter, lc(creator.address));
  assert.equal(await env.COLLECTIONS.get('lpending:cool-cats-club'), null);
  assert.equal((await call('GET', '/launchpad/drops')).drops.length, 1);
  env.LAUNCHPAD_APPROVER_KEY = generatePrivateKey();
  const a = await call('POST', '/launchpad/approval/cool-cats-club', { chain: 'base' });
  assert.ok(a.signature && a.signature.length === 132);
  as(ADMIN); assert.equal((await call('GET', '/admin/launchpad/pending')).pending.length, 0);
});

test('launchpad: auto-approved allowlist drop stores allowlists for proofs', async () => {
  const { call, env } = setup();
  const AL = ['0x00000000000000000000000000000000000000a1'];
  const r = await call('POST', '/launchpad/submit', drop({ phases: [{ kind: 'allowlist', start: 1800000000, price: '1', allowlist: AL }] }));
  assert.equal(r.status, 'approved');
  assert.deepEqual(await env.COLLECTIONS.get('lallow:cool-cats-club:0', 'json'), AL);
  assert.equal((await env.COLLECTIONS.get('ldrop:cool-cats-club', 'json')).allowlists, undefined);
});

test('launchpad: brand name -> review queue with flagReason (not rejected)', async () => {
  const { call, env, as } = setup();
  const r = await call('POST', '/launchpad/submit', drop({ slug: 'bored-apes', name: 'Bored Ape Yacht Club' }));
  assert.equal(r.status, 'pending'); assert.match(r.flagReason, /known brand/);
  const p = await env.COLLECTIONS.get('lpending:bored-apes', 'json'); assert.match(p.flagReason, /boredape/);
  as(ADMIN); assert.equal((await call('GET', '/admin/launchpad/pending')).pending.length, 1);
});

test('launchpad: duplicate name of an existing collection -> review', async () => {
  const { call, env } = setup();
  await env.COLLECTIONS.put('col:other', JSON.stringify({ slug: 'other', name: 'Cool Cats Club', status: 'approved' }));
  const r = await call('POST', '/launchpad/submit', drop());
  assert.equal(r.status, 'pending'); assert.match(r.flagReason, /duplicate name|known brand|existing collection/);
});

test('launchpad: unreachable metadata -> review', async () => {
  const { call } = setup();
  const r = await call('POST', '/launchpad/submit', drop({ baseURI: 'ipfs://bafymissing/' }));
  assert.equal(r.status, 'pending'); assert.match(r.flagReason, /metadata not reachable/);
  assert.ok(calls.some(u => u.startsWith('https://gateway.pinata.cloud/ipfs/')), 'uses the Pinata gateway');
});

test('launchpad: daily cap per wallet -> 4th submission goes to review', async () => {
  const { call } = setup();
  for (let i = 0; i < 3; i++) assert.equal((await call('POST', '/launchpad/submit', drop({ slug: 'cap-' + i, name: 'Cap Drop ' + i }))).status, 'approved');
  const r = await call('POST', '/launchpad/submit', drop({ slug: 'cap-3', name: 'Cap Drop 3' }));
  assert.equal(r.status, 'pending'); assert.match(r.flagReason, /daily limit/);
});

test('launchpad: kill switch lp:autoApprove=off -> manual review', async () => {
  const { call, env } = setup();
  await env.COLLECTIONS.put('lp:autoApprove', 'off');
  const r = await call('POST', '/launchpad/submit', drop());
  assert.equal(r.status, 'pending'); assert.match(r.flagReason, /auto-approve is off/);
});

test('launchpad: blocked wallet is refused', async () => {
  const { call, env } = setup();
  await env.COLLECTIONS.put('aa:blocklist', JSON.stringify([lc(creator.address)]));
  await assert.rejects(call('POST', '/launchpad/submit', drop()), /cannot submit/);
  assert.equal(await env.COLLECTIONS.get('lpending:cool-cats-club'), null);
});

const SOLC = '85W3XVZqLs15MUEKZE3wRHE3gL1tEiwzkBYLQgrbbZSS';
const solDrop = (o = {}) => drop({ slug: 'sol-drop', name: 'Sol Drop', mode: 'multichain', chains: ['base', 'bnb'], solana: true, solanaCreator: SOLC,
  phases: [{ name: 'Public', kind: 'public', start: 1800000000, end: 0, price: '1000000000000000', prices: { bnb: '1', solana: '50000000' }, maxPerWallet: 5 }], ...o });

test('launchpad + Solana: store approver still 0xb19F -> review "solana approver not switched"; once 0xdd18 -> auto-approved', async () => {
  solApprover = '0xb19f00e095b1387061d73751c772bba848d196b1';
  let s = setup({ LP: { solana: { ...LP0.solana, programId: 'ELFn27BHnJV5MxtpwsZSebgfjRqFwfHEf2Ar3gzGD2LH', eid: 30168 } } });
  let r = await s.call('POST', '/launchpad/submit', solDrop());
  assert.equal(r.status, 'pending'); assert.match(r.flagReason, /solana approver not switched/);
  solApprover = SERVER_APPROVER;
  s = setup({ LP: { solana: { ...LP0.solana, programId: 'ELFn27BHnJV5MxtpwsZSebgfjRqFwfHEf2Ar3gzGD2LH', eid: 30168 } } });
  r = await s.call('POST', '/launchpad/submit', solDrop());
  assert.equal(r.status, 'approved');
});

test('submissions: checks pass / brand / no code / kill switch / blocklist / daily cap', async () => {
  const env = { COLLECTIONS: kv() };
  const AA = makeAutoApprove({ lc, staticNames: ['LIL FOOTS'], fetchImpl, now: () => 1_800_000_000_000 });
  const w = lc(creator.address); const code = async () => true;
  const rec = (o = {}) => ({ slug: 'plain-one', name: 'Plain One', deployments: [{ chain: 'base', address: '0x' + '44'.repeat(20) }], ...o });
  assert.equal((await AA.checkSubmission(env, rec(), w, code)).ok, true);
  assert.match((await AA.checkSubmission(env, rec({ name: 'Pudgy Penguins' }), w, code)).reasons.join(), /known brand/);
  assert.match((await AA.checkSubmission(env, rec(), w, async () => false)).reasons.join(), /no contract code/);
  await env.COLLECTIONS.put('sub:autoApprove', 'off');
  assert.match((await AA.checkSubmission(env, rec(), w, code)).reasons.join(), /auto-approve is off/);
  await env.COLLECTIONS.put('sub:autoApprove', 'on');
  await env.COLLECTIONS.put('aa:blocklist', JSON.stringify([w]));
  assert.equal(await AA.isBlocked(env.COLLECTIONS, w), true);
  await env.COLLECTIONS.delete('aa:blocklist');
  for (let i = 0; i < 3; i++) await AA.bumpCap(env.COLLECTIONS, 'sub', w);
  assert.match((await AA.checkSubmission(env, rec(), w, code)).reasons.join(), /daily limit/);
  await env.COLLECTIONS.put('col:x', JSON.stringify({ slug: 'x', name: 'Plain One' }));
  assert.match((await AA.checkSubmission({ COLLECTIONS: env.COLLECTIONS }, rec({ slug: 'plain-two' }), '0x' + '99'.repeat(20), code)).reasons.join(), /duplicate name|existing collection/);
});

test('delist works for a plain marketplace collection (col: only) and still for launchpad drops', async () => {
  const env = { COLLECTIONS: kv(), ADMIN_ADDRESSES: ADMIN };
  await env.COLLECTIONS.put('col:plain-one', JSON.stringify({ slug: 'plain-one', name: 'Plain One', status: 'approved' }));
  await env.COLLECTIONS.put('ldrop:drop-one', JSON.stringify({ slug: 'drop-one', name: 'Drop One', status: 'approved', chains: [] }));
  const L = makeLaunchpad({ LP: LP0, chains: CFG.chains, lc, bad, ADDR, admins: () => [ADMIN], requireSession: async () => ({ address: ADMIN }), isDropOnChain: async () => true });
  const P = makePartner({ LP: LP0, chains: CFG.chains, lc, bad, ADDR, HASH: /^0x[0-9a-fA-F]{64}$/, admins: () => [ADMIN], requireSession: async () => ({ address: ADMIN }), launchpad: L, growth: null, now: () => Date.now() });
  const call = (path) => P.handle({ json: async () => ({}) }, env, new URL('https://api.multisea.io' + path), path.split('/').filter(Boolean), 'POST', async () => ({}));
  const a = await call('/admin/partners/delist/plain-one'); assert.equal(a.status, 'delisted');
  assert.equal((await env.COLLECTIONS.get('col:plain-one', 'json')).status, 'delisted');
  const b = await call('/admin/partners/delist/drop-one'); assert.equal(b.status, 'delisted');
  assert.equal((await env.COLLECTIONS.get('ldrop:drop-one', 'json')).status, 'delisted');
  await assert.rejects(call('/admin/partners/delist/nope'), /no such/);
});
