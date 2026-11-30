// Partner launch API: keys, auto-approve, CORS, mint-fee share, delist. Throwaway keys only.
// Run: node --test test/partner.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { keccak256, toBytes, encodeEventTopics, parseAbi, concat, numberToHex, pad } from 'viem';
import { makeLaunchpad, APPROVAL_TYPES } from '../src/launchpad.js';
import { makeGrowth } from '../src/growth.js';
import { makePartner, hashKey, safeEq, KEY_RE, partnerCorsHeaders } from '../src/partner.js';
import { corsHeaders } from '../src/cors.js';

const CFG = JSON.parse(fs.readFileSync(new URL('../../config/collections.json', import.meta.url)));
const LP0 = JSON.parse(fs.readFileSync(new URL('../../config/launchpad.json', import.meta.url)));
const lc = s => String(s || '').toLowerCase();
class HttpError extends Error { constructor(s, m) { super(m); this.status = s; } }
const bad = (m, s = 400) => { throw new HttpError(s, m); };
const ADDR = /^0x[0-9a-fA-F]{40}$/, HASH = /^0x[0-9a-fA-F]{64}$/;
const ADMIN = '0xca89ae48a5c61d13e78236daa4ac29ee588ea475';
function kv() {
  const m = new Map();
  return { m, async get(k, t) { const v = m.get(k); return v == null ? null : t === 'json' ? JSON.parse(v) : v; }, async put(k, v) { m.set(k, String(v)); }, async delete(k) { m.delete(k); },
    async list({ prefix = '' }) { return { keys: [...m.keys()].filter(k => k.startsWith(prefix)).sort().map(name => ({ name })), list_complete: true }; } };
}
const creator = privateKeyToAccount(generatePrivateKey());
const partnerWallet = privateKeyToAccount(generatePrivateKey());
const FACTORY = '0x' + '11'.repeat(20);
const MINT_ABI = parseAbi(['event Minted(address indexed to, uint256 indexed phaseId, uint256 qty, uint256 paid)']);

const BRIDGE = { chains: {
  ethereum: { factory: FACTORY, eid: 30101, chainId: 1, native: 'ETH', rpc: 'https://e.example' },
  base: { factory: FACTORY, eid: 30184, chainId: 8453, native: 'ETH', rpc: 'https://b.example' },
  apechain: { factory: FACTORY, eid: 30312, chainId: 33139, native: 'APE', rpc: 'https://a.example' },
  bnb: { factory: FACTORY, eid: 30102, chainId: 56, native: 'BNB', rpc: 'https://n.example' },
  robinhood: { factory: FACTORY, eid: 30416, chainId: 4663, native: 'ETH', rpc: 'https://r.example' },
} };

function setup(over = {}) {
  const LP = { ...LP0, factories: { ...LP0.factories, base: FACTORY, ethereum: FACTORY, apechain: FACTORY, bnb: FACTORY, robinhood: FACTORY }, ...over.LP };
  const env = { COLLECTIONS: kv(), NONCES: kv(), ADMIN_ADDRESSES: ADMIN, __bridgeCfg: BRIDGE, ...over.env };
  let who = ADMIN;
  const requireSession = async () => ({ address: lc(who) });
  const L = makeLaunchpad({ LP, chains: CFG.chains, lc, bad, ADDR, admins: () => [ADMIN], requireSession, isDropOnChain: async () => over.isDrop ?? true, now: () => 1_800_000_000_000 });
  const g = makeGrowth({ CFG, chains: CFG.chains, lc, bad, ADDR, HASH, getCollection: async () => null, feeWallet: () => '0x25411039f77529a543344603bd8acdd65faba4d0', admins: () => [ADMIN], requireSession, canEdit: async () => ({ ok: false }), relayFetch: async () => ({ ok: false }) });
  const fee = over.fee || '1000000000000000';
  const receipts = over.receipts || {};
  const P = makePartner({ LP, chains: CFG.chains, lc, bad, ADDR, HASH, admins: () => [ADMIN], requireSession, launchpad: L, growth: g, now: () => 1_800_000_000_000,
    fetchImpl: over.fetchImpl || (async () => ({ ok: true, json: async () => ({ chains: {} }) })),
    feeOf: async (native, eids) => ({ factory: FACTORY, fee, eids, chainId: CFG.chains[native].chainId, native: CFG.chains[native].native }),
    receiptOf: async (chain, tx) => receipts[tx] || null,
    site: 'https://multisea.io',
  });
  const call = async (M, path, b, { key, origin, as } = {}) => {
    if (as) who = lc(as);
    const url = new URL('https://api.multisea.io' + path);
    const pth = url.pathname.split('/').filter(Boolean);
    const headers = {};
    if (key) headers.authorization = 'Bearer ' + key;
    if (origin) headers.origin = origin;
    const req = new Request(url, { method: M, headers, body: b ? JSON.stringify(b) : undefined });
    try { return { s: 200, j: await P.handle(req, env, url, pth, M, async () => b) }; }
    catch (e) { return { s: e.status || 500, j: { error: e.message } }; }
  };
  return { env, call, L, g, as: a => { who = lc(a); }, fee };
}

const dropBody = (o = {}) => ({
  name: 'Partner Drop', symbol: 'PDRP', slug: 'partner-drop', creator: creator.address,
  chain: 'base', maxSupply: 100, price: '3000000000000000', start: 1800000000, baseURI: 'ipfs://bafybeiexamplecid/', ...o,
});

test('hashKey is stable and safeEq is length-safe', async () => {
  const a = await hashKey('ms_live_abc'); const b = await hashKey('ms_live_abc'); const c = await hashKey('ms_live_abd');
  assert.equal(a, b); assert.notEqual(a, c); assert.equal(a.length, 64);
  assert.equal(safeEq(a, b), true); assert.equal(safeEq(a, c), false); assert.equal(safeEq('aa', 'aaa'), false);
});

test('admin issues a key once, lists it, and a request without a key is 401', async () => {
  const { call } = setup();
  assert.equal((await call('GET', '/partner/v1')).s, 401);
  assert.equal((await call('POST', '/admin/partners', { name: 'Acme', wallet: partnerWallet.address, origins: ['https://acme.example'] }, { as: creator.address })).s, 403);
  const issued = await call('POST', '/admin/partners', { name: 'Acme', contact: 'hi@acme.example', wallet: partnerWallet.address, origins: ['https://acme.example'] }, { as: ADMIN });
  assert.equal(issued.s, 200);
  assert.ok(KEY_RE.test(issued.j.secret));
  assert.match(issued.j.secret, /^ms_live_/);
  assert.equal(issued.j.partner.status, 'active');
  assert.ok(!JSON.stringify(issued.j.partner).includes(issued.j.secret));
  const list = await call('GET', '/admin/partners', null, { as: ADMIN });
  assert.equal(list.j.partners.length, 1);
  assert.equal(list.j.partners[0].name, 'Acme');
  assert.equal(list.j.partners[0].wallet, lc(partnerWallet.address));
  const secret = issued.j.secret;
  const ok = await call('GET', '/partner/v1', null, { key: secret });
  assert.equal(ok.s, 200); assert.equal(ok.j.ok, true);
  assert.equal((await call('GET', '/partner/v1', null, { key: 'ms_live_notarealkeynotarealkeynotareal12' })).s, 401);
});

test('CORS rejects an unregistered origin and allows a registered one', async () => {
  const { env, call } = setup();
  const issued = await call('POST', '/admin/partners', { name: 'Acme', wallet: partnerWallet.address, origins: ['https://acme.example'] }, { as: ADMIN });
  const origins = await env.COLLECTIONS.get('partner:origins', 'json');
  assert.deepEqual(origins, ['https://acme.example']);
  const allowed = corsHeaders({ headers: { get: k => k === 'origin' ? 'https://acme.example' : null } }, { ALLOWED_ORIGINS: 'https://multisea.io' }, origins);
  assert.equal(allowed['access-control-allow-origin'], 'https://acme.example');
  const denied = corsHeaders({ headers: { get: k => k === 'origin' ? 'https://evil.example' : null } }, { ALLOWED_ORIGINS: 'https://multisea.io' }, origins);
  assert.equal(denied, null);
  assert.equal(partnerCorsHeaders('https://evil.example', origins), null);
  const key = issued.j.secret;
  assert.equal((await call('GET', '/partner/v1', null, { key, origin: 'https://evil.example' })).s, 403);
  assert.equal((await call('GET', '/partner/v1', null, { key, origin: 'https://acme.example' })).s, 200);
  assert.equal((await call('GET', '/partner/v1', null, { key })).s, 200, 'server-to-server (no origin) is allowed');
});

test('partner create auto-approves a single-chain drop and does not enter the review queue; ordinary submit still goes pending', async () => {
  const { call, env, L } = setup();
  const issued = await call('POST', '/admin/partners', { name: 'Acme', wallet: partnerWallet.address, origins: [] }, { as: ADMIN });
  const key = issued.j.secret;
  const created = await call('POST', '/partner/v1/collections', dropBody(), { key });
  assert.equal(created.s, 200);
  assert.equal(created.j.status, 'approved');
  assert.equal(created.j.slug, 'partner-drop');
  assert.match(created.j.mintUrl, /\/launchpad\/partner-drop$/);
  assert.match(created.j.snippet, /embed\.js/);
  assert.equal(await env.COLLECTIONS.get('lpending:partner-drop'), null);
  const rec = await env.COLLECTIONS.get('ldrop:partner-drop', 'json');
  assert.equal(rec.status, 'approved');
  assert.equal(rec.source, 'partner');
  assert.equal(rec.approvedBy, 'partner-auto');
  assert.equal(rec.submitter, lc(creator.address));
  const inbox = await call('GET', '/admin/partners/inbox', null, { as: ADMIN });
  assert.equal(inbox.j.inbox[0].slug, 'partner-drop');
  // ordinary launchpad submit is unchanged
  let who = lc(creator.address);
  const reqSess = async () => ({ address: who });
  const L2 = makeLaunchpad({ LP: { ...LP0, factories: { ...LP0.factories, base: FACTORY } }, chains: CFG.chains, lc, bad, ADDR, admins: () => [ADMIN], requireSession: reqSess, isDropOnChain: async () => true, now: () => 1_800_000_000_000 });
  const sub = await L2.handle({ json: async () => ({}) }, env, null, ['launchpad', 'submit'], 'POST', async () => ({ slug: 'ordinary-drop', name: 'Ordinary', symbol: 'ORD', chains: ['base'], maxSupply: 10, reveal: 'instant', baseURI: 'ipfs://bafyordinary/', phases: [{ kind: 'public', start: 1800000000, price: '1', maxPerWallet: 1 }] }));
  assert.equal(sub.status, 'pending');
  assert.ok(await env.COLLECTIONS.get('lpending:ordinary-drop'));
});

test('v1 refuses multichain, missing art, and a used slug; all launchpad chains are accepted', async () => {
  const { call } = setup();
  const issued = await call('POST', '/admin/partners', { name: 'Acme', wallet: partnerWallet.address, origins: [] }, { as: ADMIN });
  const key = issued.j.secret;
  assert.equal((await call('POST', '/partner/v1/collections', dropBody({ baseURI: '' }), { key })).s, 400);
  assert.equal((await call('POST', '/partner/v1/collections', dropBody({ mode: 'multichain', chains: ['base', 'bnb'] }), { key })).j.error.includes('single chain') || (await call('POST', '/partner/v1/collections', dropBody({ mode: 'multichain', chains: ['base', 'bnb'] }), { key })).s === 400, true);
  for (const chain of ['base', 'ethereum', 'apechain', 'bnb', 'robinhood']) {
    const r = await call('POST', '/partner/v1/collections', dropBody({ slug: 'on-' + chain, chain }), { key });
    assert.equal(r.s, 200, chain + ' ' + r.j.error);
    assert.equal(r.j.drop.chains[0], chain);
  }
  assert.equal((await call('POST', '/partner/v1/collections', dropBody({ slug: 'on-base' }), { key })).s, 400);
});

test('after revoke, new creates and approval signatures are refused; daily cap is enforced', async () => {
  const { call, env, L, as } = setup();
  const issued = await call('POST', '/admin/partners', { name: 'Acme', wallet: partnerWallet.address, origins: [], dailyCreateCap: 2 }, { as: ADMIN });
  const key = issued.j.secret;
  const id = issued.j.partner.id;
  await call('POST', '/partner/v1/collections', dropBody({ slug: 'one' }), { key });
  await call('POST', '/partner/v1/collections', dropBody({ slug: 'two' }), { key });
  assert.equal((await call('POST', '/partner/v1/collections', dropBody({ slug: 'three' }), { key })).s, 429);
  const ev = { ...LP0, factories: { ...LP0.factories, base: FACTORY } };
  const apprKey = generatePrivateKey();
  env.LAUNCHPAD_APPROVER_KEY = apprKey;
  as(creator.address);
  const signed = await L.handle({ json: async () => ({ chain: 'base' }) }, env, null, ['launchpad', 'approval', 'one'], 'POST', async () => ({ chain: 'base' }));
  assert.ok(signed.signature);
  await call('POST', `/admin/partners/${id}/revoke`, {}, { as: ADMIN });
  assert.equal((await call('GET', '/partner/v1', null, { key })).s, 401);
  const refused = await L.handle({ json: async () => ({ chain: 'base' }) }, env, null, ['launchpad', 'approval', 'one'], 'POST', async () => ({ chain: 'base' })).catch(e => e);
  assert.equal(refused.status, 403);
});

test('delist hides the drop from the public launchpad list', async () => {
  const { call, env, L, as } = setup();
  const issued = await call('POST', '/admin/partners', { name: 'Acme', wallet: partnerWallet.address, origins: [] }, { as: ADMIN });
  await call('POST', '/partner/v1/collections', dropBody(), { key: issued.j.secret });
  as(creator.address);
  await L.handle({ json: async () => ({}) }, env, null, ['launchpad', 'deployed', 'partner-drop'], 'POST', async () => ({ chain: 'base', address: '0x' + '22'.repeat(20) }));
  assert.equal((await env.COLLECTIONS.get('col:partner-drop', 'json')).status, 'approved');
  const listed = await L.handle({}, env, null, ['launchpad', 'drops'], 'GET', async () => ({}));
  assert.equal(listed.drops.some(d => d.slug === 'partner-drop'), true);
  const del = await call('POST', '/admin/partners/delist/partner-drop', {}, { as: ADMIN });
  assert.equal(del.j.status, 'delisted');
  const after = await L.handle({}, env, null, ['launchpad', 'drops'], 'GET', async () => ({}));
  assert.equal(after.drops.some(d => d.slug === 'partner-drop'), false);
  const one = await L.handle({}, env, null, ['launchpad', 'drops', 'partner-drop'], 'GET', async () => ({})).catch(e => e);
  assert.equal(one.status, 404);
  assert.equal((await env.COLLECTIONS.get('col:partner-drop', 'json')).status, 'delisted');
});

test('prepay tx builder and confirm; list-existing returns an unsigned list() tx', async () => {
  const dropId = keccak256(toBytes('partner-drop'));
  const evAbi = parseAbi(['event Prepaid_(bytes32 indexed dropId, address indexed payer, uint32[] eids, uint256 fee)']);
  const tx = '0x' + 'ab'.repeat(32);
  const { encodeAbiParameters } = await import('viem');
  const topics = encodeEventTopics({ abi: evAbi, eventName: 'Prepaid_', args: { dropId, payer: creator.address } });
  const receipt = {
    status: 'success',
    logs: [{ address: FACTORY, topics, data: encodeAbiParameters([{ type: 'uint32[]' }, { type: 'uint256' }], [[30184, 30101], 1000000000000000n]), logIndex: 0 }],
  };
  const { call } = setup({ receipts: { [tx]: receipt } });
  const issued = await call('POST', '/admin/partners', { name: 'Acme', wallet: partnerWallet.address, origins: [] }, { as: ADMIN });
  const key = issued.j.secret;
  await call('POST', '/partner/v1/collections', dropBody(), { key });
  const hint = await call('GET', '/partner/v1/collections/partner-drop/prepay', null, { key });
  assert.equal(hint.s, 200);
  assert.equal(hint.j.tx.to, FACTORY);
  assert.ok(hint.j.tx.data.startsWith('0x'));
  assert.equal(hint.j.tx.value, '1000000000000000');
  const conf = await call('POST', '/partner/v1/collections/partner-drop/prepay', { tx }, { key });
  assert.equal(conf.s, 200, conf.j.error);
  assert.equal(conf.j.bridgePrepay.tx, tx);
  const listTx = await call('POST', '/partner/v1/collections/list-existing', { chain: 'base', nft: '0x' + '99'.repeat(20) }, { key });
  assert.equal(listTx.s, 200);
  assert.ok(listTx.j.tx.data.startsWith('0x'));
});

test('mint fee: 20% of the 0.5% platform fee accrues to the launching partner, idempotently', async () => {
  const { call, g, env } = setup();
  const issued = await call('POST', '/admin/partners', { name: 'Acme', wallet: partnerWallet.address, origins: [] }, { as: ADMIN });
  const paid = 10n ** 18n; // 1 ETH paid to mint
  const plat = paid * 50n / 10000n; // 0.5%
  const share = plat * 2000n / 10000n; // 20% of that
  const tx = '0x' + 'cd'.repeat(32);
  const first = await g.accrueMintFee(env, { partnerWallet: partnerWallet.address, slug: 'partner-drop', chain: 'base', tx, logIndex: 0, paidWei: paid.toString(), feeWei: plat.toString(), refBps: 2000, partnerId: issued.j.partner.id });
  assert.equal(first.amount, share.toString());
  const again = await g.accrueMintFee(env, { partnerWallet: partnerWallet.address, slug: 'partner-drop', chain: 'base', tx, logIndex: 0, paidWei: paid.toString(), feeWei: plat.toString(), refBps: 2000, partnerId: issued.j.partner.id });
  assert.equal(again.duplicate, true);
  const stats = await g.refStats(env, partnerWallet.address);
  assert.equal(stats.earnings.perChain.base, share.toString());
  assert.equal(stats.earnings.mints, 1);
});
