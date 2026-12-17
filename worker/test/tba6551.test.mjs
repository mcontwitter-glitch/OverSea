// ERC-6551 NFT wallets: Launchpad submit -> approve -> deployed propagation into col:<slug>, and the Founder toggle
// (POST /collections/<slug>/erc6551) auth + persistence. In-memory KV, throwaway keys only. Run: node --test test/tba6551.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { makeLaunchpad } from '../src/launchpad.js';
import { makeTba6551, tbaProblem, TBA6551, TBA_CHAINS } from '../src/tba6551.js';
const CFG = JSON.parse(fs.readFileSync(new URL('../../config/collections.json', import.meta.url)));
const LP0 = JSON.parse(fs.readFileSync(new URL('../../config/launchpad.json', import.meta.url)));
const lc = s => String(s || '').toLowerCase();
class HttpError extends Error { constructor(s, m) { super(m); this.status = s; } }
const bad = (m, s = 400) => { throw new HttpError(s, m); };
const ADDR = /^0x[0-9a-fA-F]{40}$/;
const ADMIN = '0xca89ae48a5c61d13e78236daa4ac29ee588ea475';
const STRANGER = '0x00000000000000000000000000000000000000a1';
const OWNER = '0x00000000000000000000000000000000000000b2'; // owner() of the drop contract (not the submitter)
function kv() { const m = new Map(); return { m, async get(k, t) { const v = m.get(k); return v == null ? null : t === 'json' ? JSON.parse(v) : v; }, async put(k, v) { m.set(k, String(v)); }, async delete(k) { m.delete(k); }, async list({ prefix = '' }) { return { keys: [...m.keys()].filter(k => k.startsWith(prefix)).sort().map(name => ({ name })) }; } }; }
const creator = privateKeyToAccount(generatePrivateKey());
const FACTORY = '0x' + '11'.repeat(20); const ESC = '0x' + '33'.repeat(20);
const DROP_BASE = '0x' + '22'.repeat(20), DROP_BNB = '0x' + '44'.repeat(20);
const STATIC = Object.fromEntries(CFG.collections.map(c => [c.slug, c]));

function setup() {
  const LP = { ...LP0, factories: { ...LP0.factories, base: FACTORY, bnb: FACTORY }, omniEscrows: { ...LP0.omniEscrows, base: ESC, bnb: ESC } };
  const env = { COLLECTIONS: kv(), ADMIN_ADDRESSES: ADMIN };
  let who = lc(creator.address); let t = 1_800_000_000_000;
  const now = () => t;
  const requireSession = async () => ({ address: who });
  const L = makeLaunchpad({ LP, chains: CFG.chains, lc, bad, ADDR, admins: () => [ADMIN], requireSession, isDropOnChain: async () => true, now });
  // Same rules as worker/src/index.js getCollection / canEdit / saveCollectionPatch.
  const getCollection = async (e, slug) => STATIC[slug] ? { slug, name: STATIC[slug].name, deployments: STATIC[slug].deployments, status: 'approved', static: true, ...((await e.COLLECTIONS.get('ovr:' + slug, 'json')) || {}) } : e.COLLECTIONS.get('col:' + slug, 'json');
  const canEdit = async (e, slug, a) => {
    a = lc(a); if ([ADMIN].includes(a)) return { ok: true, why: 'admin' };
    const col = await getCollection(e, slug); if (!col) return { ok: false };
    if (!col.static && col.status === 'approved' && lc(col.submitter) === a) return { ok: true, why: 'approved submitter' };
    if (a === OWNER && !col.static) return { ok: true, why: 'owner() on base' };
    return { ok: false };
  };
  const saveCollectionPatch = async (e, slug, patch) => {
    const stamp = { ...patch, updatedAt: new Date(t).toISOString() };
    if (STATIC[slug]) { const v = { ...((await e.COLLECTIONS.get('ovr:' + slug, 'json')) || {}), ...stamp }; await e.COLLECTIONS.put('ovr:' + slug, JSON.stringify(v)); return v; }
    const cur = await e.COLLECTIONS.get('col:' + slug, 'json'); if (!cur) bad('not found', 404);
    const v = { ...cur, ...stamp }; await e.COLLECTIONS.put('col:' + slug, JSON.stringify(v)); return v;
  };
  const T = makeTba6551({ bad, requireSession, canEdit, getCollection, saveCollectionPatch, now });
  const split = path => path.split('/').filter(Boolean);
  const call = (M, path, b) => L.handle({ json: async () => b ?? {} }, env, null, split(path), M, async () => b);
  const tcall = (M, path, b) => T.handle({}, env, split(path), M, async () => { if (!b || typeof b !== 'object') bad('invalid JSON'); return b; });
  return { env, call, tcall, as: a => { who = lc(a); }, tick: ms => { t += ms; } };
}
const drop = (o = {}) => ({ slug: 'wallet-drop', name: 'Wallet Drop', symbol: 'WDROP', chains: ['base', 'bnb'], allocations: { base: 50, bnb: 50 }, maxSupply: 100, royaltyBps: 500, reveal: 'instant', baseURI: 'ipfs://bafyart/',
  phases: [{ name: 'Public', kind: 'public', start: 1800000000, end: 0, price: '1000000000000000', maxPerWallet: 5 }], ...o });
async function launch(s, o = {}) {
  const r = await s.call('POST', '/launchpad/submit', drop(o)); assert.equal(r.status, 'pending');
  s.as(ADMIN); await s.call('POST', '/admin/launchpad/approve/' + (o.slug || 'wallet-drop')); s.as(creator.address);
  return r;
}

test('submit: the ERC-6551 type (or erc6551: true) is stored on the drop and shown publicly', async () => {
  const s = setup();
  await launch(s, { nftType: 'erc6551' });
  const d = await s.env.COLLECTIONS.get('ldrop:wallet-drop', 'json');
  assert.equal(d.erc6551, true);
  assert.equal(d.nftType, undefined, 'still a plain ERC-721 drop for factories and approvals');
  assert.equal((await s.call('GET', '/launchpad/drops/wallet-drop')).drop.erc6551, true);
  await launch(s, { slug: 'flag-drop', erc6551: true });
  assert.equal((await s.env.COLLECTIONS.get('ldrop:flag-drop', 'json')).erc6551, true);
  await launch(s, { slug: 'plain-drop' });
  assert.equal((await s.env.COLLECTIONS.get('ldrop:plain-drop', 'json')).erc6551, undefined, 'off unless chosen');
  await launch(s, { slug: 'str-drop', erc6551: 'yes' });
  assert.equal((await s.env.COLLECTIONS.get('ldrop:str-drop', 'json')).erc6551, undefined, 'strict true only');
});

test('submit: ERC-6551 is refused for card packs', async () => {
  const s = setup();
  const packs = { rarities: [{ name: 'Common', weight: 1, cap: 10 }], cards: [{ rarityId: 1, weight: 0 }], tiers: [{ name: 'Std', cardsPerPack: 1, price: '1' }] };
  await assert.rejects(s.call('POST', '/launchpad/submit', drop({ slug: 'pack-6551', nftType: 'packs', packs, erc6551: true, chains: ['base'], allocations: { base: 10 }, maxSupply: 10 })), /not card packs/);
});

test('deployed: erc6551 is copied into col:<slug> on the first deploy and a founder change survives later deploys', async () => {
  const s = setup();
  await launch(s, { nftType: 'erc6551' });
  await s.call('POST', '/launchpad/deployed/wallet-drop', { chain: 'base', address: DROP_BASE });
  let col = await s.env.COLLECTIONS.get('col:wallet-drop', 'json');
  assert.equal(col.erc6551.enabled, true); assert.equal(col.erc6551.source, 'launch'); assert.equal(col.erc6551.standard, 'erc6551');
  assert.equal(col.erc6551.registry, TBA6551.registry); assert.equal(col.erc6551.implementation, TBA6551.proxy); assert.equal(col.erc6551.updatedBy, lc(creator.address));
  // founder turns it off, then deploys the second chain: still off
  const off = await s.tcall('POST', '/collections/wallet-drop/erc6551', { enabled: false }); assert.equal(off.erc6551.enabled, false);
  await s.call('POST', '/launchpad/deployed/wallet-drop', { chain: 'bnb', address: DROP_BNB });
  col = await s.env.COLLECTIONS.get('col:wallet-drop', 'json');
  assert.equal(col.erc6551.enabled, false); assert.equal(col.deployments.length, 2);
  // a drop launched without it has no erc6551 field on the collection
  await launch(s, { slug: 'plain-drop' });
  await s.call('POST', '/launchpad/deployed/plain-drop', { chain: 'base', address: '0x' + '55'.repeat(20) });
  assert.equal((await s.env.COLLECTIONS.get('col:plain-drop', 'json')).erc6551, undefined);
});

test('founder toggle: auth (submitter, owner(), admin; not strangers) and persistence to col + ldrop', async () => {
  const s = setup();
  await launch(s, { slug: 'plain-drop' });
  await s.call('POST', '/launchpad/deployed/plain-drop', { chain: 'base', address: DROP_BASE });
  assert.deepEqual((await s.tcall('GET', '/collections/plain-drop/erc6551')).erc6551, { enabled: false });
  s.as(STRANGER); await assert.rejects(s.tcall('POST', '/collections/plain-drop/erc6551', { enabled: true }), e => e.status === 403);
  assert.equal((await s.env.COLLECTIONS.get('col:plain-drop', 'json')).erc6551, undefined, 'stranger changed nothing');
  s.as(creator.address);
  await assert.rejects(s.tcall('POST', '/collections/plain-drop/erc6551', { enabled: 'true' }), /true or false/);
  await assert.rejects(s.tcall('POST', '/collections/plain-drop/erc6551', null), /invalid JSON/);
  s.tick(1000);
  const on = await s.tcall('POST', '/collections/plain-drop/erc6551', { enabled: true });
  assert.equal(on.ok, true); assert.equal(on.via, 'approved submitter'); assert.equal(on.erc6551.source, 'founder');
  const col = await s.env.COLLECTIONS.get('col:plain-drop', 'json');
  assert.equal(col.erc6551.enabled, true); assert.equal(col.erc6551.updatedBy, lc(creator.address)); assert.deepEqual(col.erc6551.chains, TBA_CHAINS);
  assert.equal(col.deployments[0].address, DROP_BASE, 'rest of the record untouched');
  assert.equal((await s.env.COLLECTIONS.get('ldrop:plain-drop', 'json')).erc6551, true, 'drop page mirrors it');
  assert.equal((await s.tcall('GET', '/collections/plain-drop/erc6551')).erc6551.enabled, true);
  s.as(OWNER); assert.equal((await s.tcall('POST', '/collections/plain-drop/erc6551', { enabled: false })).via, 'owner() on base');
  s.as(ADMIN); assert.equal((await s.tcall('POST', '/collections/plain-drop/erc6551', { enabled: true })).via, 'admin');
  assert.equal((await s.env.COLLECTIONS.get('col:plain-drop', 'json')).erc6551.updatedBy, ADMIN);
});

test('founder toggle: built-in collections use ovr:<slug>; LIL FOOTS / Islands, packs and unknown slugs are refused', async () => {
  const s = setup();
  const builtin = CFG.collections.find(c => !['lil-foots', 'multi-islands'].includes(c.slug) && c.deployments.some(d => TBA_CHAINS.includes(d.chain)));
  s.as(ADMIN);
  if (builtin) {
    const r = await s.tcall('POST', '/collections/' + builtin.slug + '/erc6551', { enabled: true }); assert.equal(r.ok, true);
    assert.equal((await s.env.COLLECTIONS.get('ovr:' + builtin.slug, 'json')).erc6551.enabled, true);
  }
  await assert.rejects(s.tcall('POST', '/collections/lil-foots/erc6551', { enabled: true }), /own token wallets/);
  await assert.rejects(s.tcall('POST', '/collections/multi-islands/erc6551', { enabled: true }), /own token wallets/);
  await assert.rejects(s.tcall('POST', '/collections/no-such-col/erc6551', { enabled: true }), e => e.status === 404);
  await assert.rejects(s.tcall('GET', '/collections/BAD_SLUG/erc6551'), /bad slug/);
  assert.match(tbaProblem({ slug: 'p', standard: 'erc1155', deployments: [{ chain: 'base' }] }), /ERC-721/);
  assert.match(tbaProblem({ slug: 'a', deployments: [{ chain: 'abstract' }, { chain: 'solana' }] }), /need a deployment/);
  assert.equal(tbaProblem({ slug: 'o', deployments: [{ chain: 'solana' }, { chain: 'robinhood' }] }), null, 'OmniDrops with Solana are fine (EVM chains only)');
  assert.equal(await s.tcall('POST', '/collections/x/update', {}), undefined, 'other routes fall through');
});
