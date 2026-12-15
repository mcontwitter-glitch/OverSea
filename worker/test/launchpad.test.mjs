// Unit tests for worker/src/launchpad.js: in-memory KV, THROWAWAY keys only. Run: node --test test/launchpad.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { verifyTypedData, keccak256, concat, decodeAbiParameters } from 'viem';
import { makeLaunchpad, solSwitchMessage, configHash, omniConfigHash, collectionIdOf, merkle, proofFor, leafOf, APPROVAL_TYPES, OMNI_APPROVAL_TYPES, agentConfigHash, AGENT_APPROVAL_TYPES, agentKit, KIT_T, GROWTH_T } from '../src/launchpad.js';
const CFG = JSON.parse(fs.readFileSync(new URL('../../config/collections.json', import.meta.url)));
const LP0 = JSON.parse(fs.readFileSync(new URL('../../config/launchpad.json', import.meta.url)));
const lc = s => String(s || '').toLowerCase();
class HttpError extends Error { constructor(s, m) { super(m); this.status = s; } }
const bad = (m, s = 400) => { throw new HttpError(s, m); };
const ADDR = /^0x[0-9a-fA-F]{40}$/;
const ADMIN = '0xca89ae48a5c61d13e78236daa4ac29ee588ea475';
function kv() { const m = new Map(); return { m, async get(k, t) { const v = m.get(k); return v == null ? null : t === 'json' ? JSON.parse(v) : v; }, async put(k, v) { m.set(k, String(v)); }, async delete(k) { m.delete(k); }, async list({ prefix = '' }) { return { keys: [...m.keys()].filter(k => k.startsWith(prefix)).sort().map(name => ({ name })) }; } }; }
const creator = privateKeyToAccount(generatePrivateKey());
const FACTORY = '0x' + '11'.repeat(20); const ESC = '0x' + '33'.repeat(20);
function setup(over = {}) {
  const LP = { ...LP0, factories: { ...LP0.factories, base: FACTORY, bnb: FACTORY }, omniEscrows: { ...LP0.omniEscrows, base: ESC, bnb: ESC }, ...over.LP };
  const env = { COLLECTIONS: kv(), ADMIN_ADDRESSES: ADMIN, ...over.env };
  let who = lc(creator.address);
  const L = makeLaunchpad({ LP, chains: CFG.chains, lc, bad, ADDR, admins: e => [ADMIN], requireSession: async () => ({ address: who }), isDropOnChain: async (k, f, a) => over.isDrop ?? true, verifySolana: over.verifySolana, now: () => 1_800_000_000_000 });
  const call = (M, path, b) => L.handle({ json: async () => b ?? {} }, env, null, path.split('/').filter(Boolean), M, async () => b);
  return { env, call, as: a => { who = lc(a); } };
}
const AL = ['0x00000000000000000000000000000000000000a1', '0x00000000000000000000000000000000000000b2', '0x00000000000000000000000000000000000000c3'];
const drop = (o = {}) => ({ slug: 'lil-foots-drop', name: 'LIL FOOTS', symbol: 'foot', chains: ['base'], maxSupply: 4404, creatorReserve: 4, royaltyBps: 500, reveal: 'delayed', preRevealURI: 'ipfs://bafyplaceholder/hidden.json',
  phases: [{ name: 'Foot holders', kind: 'allowlist', start: 1800000000, end: 1800086400, price: '2000000000000000', maxPerWallet: 2, allowlist: AL }, { name: 'Public', kind: 'public', start: 1800086400, end: 0, price: '3000000000000000', maxPerWallet: 5 }], ...o });

test('configHash matches the Solidity vector (contracts/test/Launchpad.t.sol)', () => {
  const C = '0x0000000000000000000000000000000000c0ffee';
  const h = configHash({ name: 'LIL FOOTS', symbol: 'FOOT', owner: C, payout: C, feeWallet: '0x000000000000000000000000000000000000dEaD', platformFeeBps: 77, maxSupply: 4404, creatorReserve: 4, royaltyReceiver: C, royaltyBps: 500n, baseURI: '', preRevealURI: 'ipfs://placeholder.json',
    phases: [{ start: 1800000000n, end: 1800086400n, price: 2000000000000000n, maxPerWallet: 2, maxSupply: 0, merkleRoot: '0x' + '0'.repeat(60) + '1234' }, { start: 1800086400n, end: 0n, price: 3000000000000000n, maxPerWallet: 5, maxSupply: 0, merkleRoot: '0x' + '0'.repeat(64) }] });
  assert.equal(h, '0xfc8c74bbfa70ed04370cd57335455f3e8cf1a05cfc2eca561f366324e19823e5');
});

test('merkle proofs verify (OZ sorted-pair) and reject outsiders', () => {
  const { root, layers } = merkle(AL);
  for (const a of AL) { let h = leafOf(a); for (const s of proofFor(layers, a)) h = keccak256(h < s ? concat([h, s]) : concat([s, h])); assert.equal(h, root); }
  assert.equal(proofFor(layers, '0x00000000000000000000000000000000000000d4'), null);
});

test('submit validates input', async () => {
  const { call } = setup();
  await assert.rejects(call('POST', '/launchpad/submit', drop({ chains: ['abstract'] })), /supported chains/);
  await assert.rejects(call('POST', '/launchpad/submit', drop({ royaltyBps: 2000 })), /royalty/);
  await assert.rejects(call('POST', '/launchpad/submit', drop({ reveal: 'instant', baseURI: '' })), /instant reveal/);
  await assert.rejects(call('POST', '/launchpad/submit', drop({ phases: [{ kind: 'allowlist', start: 1, price: '1', allowlist: ['nope'] }] })), /allowlist/);
  await assert.rejects(call('POST', '/launchpad/submit', drop({ preRevealURI: 'javascript:alert(1)' })), /ipfs/);
  await assert.rejects(call('POST', '/launchpad/submit', drop({ phases: [{ kind: 'public', start: 1800000000, price: '1', maxSupply: 5000 }] })), /max supply/);
  await assert.rejects(call('POST', '/launchpad/submit', drop({ chains: ['base', 'bnb'], allocations: { base: 4000, bnb: 300 } })), /add up/);
  const ok = await call('POST', '/launchpad/submit', drop({ slug: 'multi-chain', chains: ['base', 'bnb'], allocations: { base: 3404, bnb: 1000 } })); assert.equal(ok.status, 'pending');
});

test('submit -> admin queue -> approve -> proof -> approval signature -> deployed + auto-listed', async () => {
  const { call, env, as } = setup();
  const r = await call('POST', '/launchpad/submit', drop()); assert.equal(r.status, 'pending');
  assert.equal((await call('POST', '/launchpad/submit', drop({ description: 'redo' }))).status, 'pending'); // creator may redo their own pending drop
  await assert.rejects(call('GET', '/admin/launchpad/pending'), /admin only/);
  as(ADMIN); const q = await call('GET', '/admin/launchpad/pending'); assert.equal(q.pending.length, 1); assert.equal(q.pending[0].allowlistCounts[0], 3); assert.equal(q.pending[0].allowlists, undefined);
  const ap = await call('POST', '/admin/launchpad/approve/lil-foots-drop'); assert.equal(ap.status, 'approved');
  { const l = (await call('GET', '/launchpad/drops')).drops; assert.equal(l.length, 1); assert.equal(l[0].deployed, false, 'approved, no contract yet -> deployed: false'); }
  const pr = await call('GET', `/launchpad/proof/lil-foots-drop/0/${AL[1]}`); assert.ok(pr.eligible && pr.proof.length >= 1);
  assert.equal((await call('GET', `/launchpad/proof/lil-foots-drop/0/0x00000000000000000000000000000000000000d4`)).eligible, false);
  as(creator.address);
  await assert.rejects(call('POST', '/launchpad/approval/lil-foots-drop', { chain: 'base' }), /waiting for MultiSea/); // no key, approver set, nothing signed yet -> 409
  env.LAUNCHPAD_APPROVER_KEY = (await import('viem/accounts')).generatePrivateKey(); const appr = privateKeyToAccount(env.LAUNCHPAD_APPROVER_KEY);
  const a = await call('POST', '/launchpad/approval/lil-foots-drop', { chain: 'base' });
  assert.equal(a.factory, FACTORY);
  const ok = await verifyTypedData({ address: appr.address, domain: { name: 'MultiSeaLaunchpad', version: '1', chainId: CFG.chains.base.chainId, verifyingContract: FACTORY }, types: APPROVAL_TYPES, primaryType: 'DropApproval', message: { creator: creator.address, configHash: a.configHash, salt: a.salt, deadline: BigInt(a.deadline) }, signature: a.signature });
  assert.ok(ok, 'approval signature recovers to approver');
  await assert.rejects(call('POST', '/launchpad/approval/lil-foots-drop', { chain: 'ethereum' }), /no factory/);
  as(AL[0]); await assert.rejects(call('POST', '/launchpad/approval/lil-foots-drop', { chain: 'base' }), /only the creator/);
  as(creator.address);
  const dep = await call('POST', '/launchpad/deployed/lil-foots-drop', { chain: 'base', address: '0x' + '22'.repeat(20) });
  assert.equal(dep.drop.status, 'live'); assert.equal(dep.drop.deployed, true);
  assert.equal((await call('GET', '/launchpad/drops/lil-foots-drop')).drop.deployed, true);
  const col = await env.COLLECTIONS.get('col:lil-foots-drop', 'json'); assert.equal(col.status, 'approved'); assert.equal(col.source, 'launchpad'); assert.equal(col.deployments[0].chain, 'base');
});

test('deployed rejects addresses that are not factory drops', async () => {
  const { call, as } = setup({ isDrop: false });
  await call('POST', '/launchpad/submit', drop()); as(ADMIN); await call('POST', '/admin/launchpad/approve/lil-foots-drop'); as(creator.address);
  await assert.rejects(call('POST', '/launchpad/deployed/lil-foots-drop', { chain: 'base', address: '0x' + '22'.repeat(20) }), /not a MultiSea launchpad drop/);
});

test('reject stores reason and clears queue', async () => {
  const { call, env, as } = setup();
  await call('POST', '/launchpad/submit', drop()); as(ADMIN);
  await call('POST', '/admin/launchpad/reject/lil-foots-drop', { reason: 'art rights unclear' });
  assert.equal((await call('GET', '/admin/launchpad/pending')).pending.length, 0);
  assert.equal((await env.COLLECTIONS.get('lrejected:lil-foots-drop', 'json')).reason, 'art rights unclear');
});

test('omniConfigHash matches the Solidity vector (contracts/test/LaunchpadOmniBatch.t.sol)', () => {
  const C = '0x0000000000000000000000000000000000c0ffee';
  const h = omniConfigHash({ name: 'LIL FOOTS', symbol: 'FOOT', owner: C, payout: C, feeWallet: '0x000000000000000000000000000000000000dEaD', platformFeeBps: 50, maxSupply: 30, royaltyReceiver: C, royaltyBps: 500n,
    baseURI: 'ipfs://bafyFINAL/', preRevealURI: '', phases: [{ start: 1800000000n, end: 0n, price: 0n, maxPerWallet: 0, maxSupply: 0, merkleRoot: '0x' + '0'.repeat(64) }],
    eids: [1, 2, 3, 4], hubEid: 1, prices: [3000000000000000n, 12000000000000000000n, 12000000000000000n, 3000000000000000n], copyMode: 0, batchK: 10, batchT: 1800 });
  assert.equal(h, '0x068ab953ecedf908bd1fb28662c5717ef80c2450ad1b1566d170ae8b437ed827');
});

test('multichain drop: validation, shared supply via the Base hub, omni approval, escrow excluded on auto-list', async () => {
  const { call, env, as } = setup();
  const md = o => drop({ slug: 'omni-foots', mode: 'multichain', chains: ['base', 'bnb'], maxSupply: 4404, creatorReserve: 0,
    phases: [{ name: 'Public', kind: 'public', start: 1800000000, end: 0, price: '3000000000000000', prices: { bnb: '10000000000000000' }, maxPerWallet: 5 }], ...o });
  await assert.rejects(call('POST', '/launchpad/submit', md({ chains: ['base'] })), /at least 2 chains/);
  await assert.rejects(call('POST', '/launchpad/submit', md({ chains: ['apechain', 'bnb'], phases: [{ kind: 'public', start: 1800000000, price: '1', prices: { apechain: '1', bnb: '1' } }] })), /supply hub/);
  await assert.rejects(call('POST', '/launchpad/submit', md({ phases: [{ kind: 'public', start: 1800000000, price: '1' }] })), /price on bnb/);
  await assert.rejects(call('POST', '/launchpad/submit', md({ creatorReserve: 4 })), /reserve/);
  await assert.rejects(call('POST', '/launchpad/submit', md({ batchK: 5 })), /batch size K/);
  await assert.rejects(call('POST', '/launchpad/submit', md({ batchTMin: 2000 })), /batch window T/);
  await assert.rejects(call('POST', '/launchpad/submit', md({ copyMode: 'pools' })), /copyMode/);
  const am = await call('POST', '/launchpad/submit', md({ slug: 'omni-atmint', copyMode: 'at-mint' })); assert.equal(am.status, 'pending');
  assert.equal((await call('POST', '/launchpad/submit', md({ slug: 'omni-alloc', allocations: { base: 1, bnb: 1 } }))).status, 'pending'); // per-chain splits are ignored: one shared supply
  await call('POST', '/launchpad/submit', md()); as(ADMIN); await call('POST', '/admin/launchpad/approve/omni-foots'); as(creator.address);
  env.LAUNCHPAD_APPROVER_KEY = (await import('viem/accounts')).generatePrivateKey(); const appr = privateKeyToAccount(env.LAUNCHPAD_APPROVER_KEY);
  const a = await call('POST', '/launchpad/approval/omni-foots', { chain: 'bnb' });
  assert.equal(a.mode, 'multichain'); assert.equal(a.params.allocEnd, undefined); assert.equal(a.params.hubEid, 30184); assert.equal(a.params.maxSupply, 4404); assert.deepEqual(a.params.eids, [30184, 30102]);
  assert.equal(a.params.copyMode, 0, 'BATCHED is the default'); assert.equal(a.params.batchK, 50); assert.equal(a.params.batchT, 1800);
  assert.deepEqual(a.params.prices, ['3000000000000000', '10000000000000000']);
  assert.equal(a.collectionId, collectionIdOf('omni-foots', creator.address.toLowerCase()));
  const b2 = await call('POST', '/launchpad/approval/omni-foots', { chain: 'base' }); assert.equal(b2.configHash, a.configHash, 'same config on every chain');
  assert.ok(await verifyTypedData({ address: appr.address, domain: { name: 'MultiSeaLaunchpad', version: '1', chainId: CFG.chains.bnb.chainId, verifyingContract: FACTORY }, types: OMNI_APPROVAL_TYPES, primaryType: 'OmniDropApproval', message: { creator: creator.address, configHash: a.configHash, collectionId: a.collectionId, deadline: BigInt(a.deadline) }, signature: a.signature }));
  await call('POST', '/launchpad/deployed/omni-foots', { chain: 'base', address: '0x' + '44'.repeat(20) });
  await call('POST', '/launchpad/deployed/omni-foots', { chain: 'bnb', address: '0x' + '44'.repeat(20) });
  const col = await env.COLLECTIONS.get('col:omni-foots', 'json');
  assert.equal(col.deployments.length, 2); assert.deepEqual(col.escrow.map(e => e.chain), ['base', 'base', 'bnb', 'bnb'], 'V1 + V2 escrow per chain'); assert.equal(col.escrow[0].address, ESC);
});


test('Solana (last chain): refused until the program exists, then AT_MINT, lamport prices, EIP-191 approval over the program digest', async () => {
  const SOLC = '85W3XVZqLs15MUEKZE3wRHE3gL1tEiwzkBYLQgrbbZSS', PID = 'Abu55rcZKUwUvuMDbpNrHy28RF9A8PBasZa5BGGNWiA7';
  const md = o => drop({ slug: 'sol-foots', mode: 'multichain', chains: ['base', 'bnb'], maxSupply: 4404, creatorReserve: 0, solana: true, solanaCreator: SOLC,
    phases: [{ name: 'Public', kind: 'public', start: 1800000000, end: 0, price: '3000000000000000', prices: { bnb: '10000000000000000', solana: '50000000' }, maxPerWallet: 5 }], ...o });
  await assert.rejects(setup().call('POST', '/launchpad/submit', md()), /Solana is not available yet/);
  const { call, env, as } = setup({ LP: { solana: { ...LP0.solana, programId: PID, eid: 30168 } } });
  await assert.rejects(call('POST', '/launchpad/submit', md({ solanaCreator: '0xabc' })), /Solana address/);
  await assert.rejects(call('POST', '/launchpad/submit', md({ copyMode: 'batched' })), /at-mint/);
  await assert.rejects(call('POST', '/launchpad/submit', md({ phases: [{ kind: 'public', start: 1800000000, price: '1', prices: { bnb: '1' } }] })), /Solana \(lamports\)/);
  await call('POST', '/launchpad/submit', md()); as(ADMIN); await call('POST', '/admin/launchpad/approve/sol-foots'); as(creator.address);
  env.LAUNCHPAD_APPROVER_KEY = (await import('viem/accounts')).generatePrivateKey(); const appr = privateKeyToAccount(env.LAUNCHPAD_APPROVER_KEY);
  const e = await call('POST', '/launchpad/approval/sol-foots', { chain: 'base' });
  assert.deepEqual(e.params.eids, [30184, 30102, 30168], 'Solana is the last eid'); assert.equal(e.params.copyMode, 1, 'AT_MINT');
  assert.deepEqual(e.params.prices, ['3000000000000000', '10000000000000000', '50000000']);
  const s = await call('POST', '/launchpad/approval/sol-foots', { chain: 'solana' });
  assert.equal(s.programId, PID); assert.equal(s.creator, SOLC); assert.equal(s.collectionId, e.collectionId, 'same collection id as the EVM side');
  assert.equal(s.params.payout, SOLC); assert.deepEqual(s.params.eids, [30184, 30102, 30168]); assert.equal(s.params.phases[0].price, '50000000');
  const { dropApprovalDigest } = await import('../src/solanadrop.js');
  const P = { ...s.params, phases: s.params.phases.map(x => ({ ...x, start: BigInt(x.start), end: BigInt(x.end), price: BigInt(x.price) })) };
  const dg = dropApprovalDigest(PID, SOLC, s.collectionId, P, BigInt(s.deadline));
  assert.ok(await (await import('viem')).verifyMessage({ address: appr.address, message: { raw: dg }, signature: s.signature }));
});

test('mainnet: approver wallet signs in /admin (no key in the Worker), creator gets the stored signature', async () => {
  const apprAcct = privateKeyToAccount(generatePrivateKey()); const RANDO = '0x00000000000000000000000000000000000000e5';
  const { call, as } = setup({ LP: { approver: lc(apprAcct.address) } });
  await call('POST', '/launchpad/submit', drop()); await call('POST', '/launchpad/submit', drop({ slug: 'omni-one', mode: 'multichain', creatorReserve: 0, chains: ['base', 'bnb'], allocations: { base: 3404, bnb: 1000 }, phases: drop().phases.map(x => ({ ...x, prices: { base: x.price, bnb: x.price } })) }));
  as(ADMIN); await call('POST', '/admin/launchpad/approve/lil-foots-drop'); await call('POST', '/admin/launchpad/approve/omni-one');
  as(RANDO); await assert.rejects(call('GET', '/admin/launchpad/approvals'), /admin or approver only/);
  as(apprAcct.address); await assert.rejects(call('GET', '/admin/launchpad/pending'), /admin only/, 'approver is not an admin');
  const list = await call('GET', '/admin/launchpad/approvals'); assert.deepEqual(list.drops.map(d => d.slug).sort(), ['lil-foots-drop', 'omni-one']);
  for (const slug of ['lil-foots-drop', 'omni-one']) {
    const g = await call('GET', '/admin/launchpad/approvals/' + slug);
    for (const a of g.approvals) {
      const t = a.typed; const msg = { ...t.message, deadline: BigInt(t.message.deadline) };
      const wrong = await privateKeyToAccount(generatePrivateKey()).signTypedData({ ...t, message: msg });
      await assert.rejects(call('POST', '/admin/launchpad/approvals/' + slug, { chain: a.chain, signature: wrong, deadline: t.message.deadline }), /not the factory approver/);
      const sig = await apprAcct.signTypedData({ ...t, message: msg });
      assert.equal((await call('POST', '/admin/launchpad/approvals/' + slug, { chain: a.chain, signature: sig, deadline: t.message.deadline })).ok, true);
    }
  }
  as(creator.address); assert.deepEqual((await call('GET', '/launchpad/mine')).drops.map(d => d.slug).sort(), ['lil-foots-drop', 'omni-one']);
  as(RANDO); assert.equal((await call('GET', '/launchpad/mine')).drops.length, 0); as(creator.address);
  const a = await call('POST', '/launchpad/approval/lil-foots-drop', { chain: 'base' });
  assert.ok(await verifyTypedData({ address: apprAcct.address, domain: { name: 'MultiSeaLaunchpad', version: '1', chainId: CFG.chains.base.chainId, verifyingContract: FACTORY }, types: APPROVAL_TYPES, primaryType: 'DropApproval', message: { creator: creator.address, configHash: a.configHash, salt: a.salt, deadline: BigInt(a.deadline) }, signature: a.signature }));
  const o = await call('POST', '/launchpad/approval/omni-one', { chain: 'bnb' }); assert.equal(o.mode, 'multichain');
  assert.ok(await verifyTypedData({ address: apprAcct.address, domain: { name: 'MultiSeaLaunchpad', version: '1', chainId: CFG.chains.bnb.chainId, verifyingContract: FACTORY }, types: OMNI_APPROVAL_TYPES, primaryType: 'OmniDropApproval', message: { creator: creator.address, configHash: o.configHash, collectionId: o.collectionId, deadline: BigInt(o.deadline) }, signature: o.signature }));
});

// ---- ERC-463N7 agent drops (AgentDropFactory) ----
const AF = '0x' + '44'.repeat(20);
const AGON = { ...LP0.agentDrops, enabled: true, factories: { base: AF } };
const agentDrop = (o = {}) => ({ slug: 'agents-one', name: 'Agents', symbol: 'agt', nftType: 'erc463n7', chains: ['base'], maxSupply: 500, royaltyBps: 500, reveal: 'instant',
  phases: [{ name: 'Public', kind: 'public', start: 1800000000, end: 0, price: '10000000000000000', maxPerWallet: 0 }], agent: { starveDays: 30, deathSkill: true, skillPct: 5 }, ...o });

test('agentConfigHash matches the Solidity AgentDropFactory.configHash encoding (cast vector)', () => {
  const C = '0x0000000000000000000000000000000000c0ffee';
  const h = agentConfigHash({ name: 'Agents', symbol: 'AGT', owner: C, treasury: C, mintPrice: 10n ** 16n, maxSupply: 500, maxPerWallet: 0, royaltyBps: 500, starvationPeriod: 2592000, deathSkill: true, modelId: 11n,
    limits: { skillBps: 0, attackerCooldown: 86400, minTargetAge: 604800, grace: 172800, minGap: 86400, targetCooldown: 21600, requestTimeout: 86400 }, fertilityBps: 1000, twinBps: 2000, mutationBps: 500, mutationSkillBps: 1500,
    infect: true, infectLimits: { skillBps: 500, cooldown: 3600, maxPrice: 5n * 10n ** 16n, scoreReward: 25 }, repoBps: 300, queenBps: 200, queenCap: 10, zombieBps: 100, tributeFee: 5n * 10n ** 14n, tributePeriod: 604800,
    kit: agentKit({ mediaBase: 'ipfs://QmMedia/', mediaExt: '.png', deathURI: 'ipfs://QmDeath/death.png', phases: [{ start: 1800000000, end: 1800003600, price: 10n ** 16n, maxPerWallet: 2, maxSupply: 100, merkleRoot: '0x' + '11'.repeat(32) }, { start: 1800003600, end: 0, price: 2n * 10n ** 16n, maxPerWallet: 0, maxSupply: 0 }], traitRows: 1000 }) });
  assert.equal(h, '0x73d929236e5068b4a73d56f477e0fce37e7096d9cd8615e944626ba801f3365a'); // = AgentDropFactory.t.sol VECTOR (AgentInit + kit bytes incl. traitRows)
});

test('agent growth: kit defaults and validation are signed', async () => {
  const { call, as } = setup({ LP: { agentDrops: AGON } });
  await assert.rejects(call('POST', '/launchpad/submit', agentDrop({ agent: { skillInheritanceBoostBps: 2001 } })), /skill inheritance boost/);
  await assert.rejects(call('POST', '/launchpad/submit', agentDrop({ agent: { growthConfig: { mutationBps: 10001 } } })), /alternate-value chance/);
  await assert.rejects(call('POST', '/launchpad/submit', agentDrop({ agent: { growthConfig: { levels: [0, 100, 50] } } })), /level thresholds/);
  await call('POST', '/launchpad/submit', agentDrop({ agent: { skillInheritanceBoostBps: 1500, growthConfig: { mutationBps: 250, xp: [1, 2, 3, 4, 5, 6], levels: [0, 25, 100] } } }));
  as(ADMIN); const approved = await call('POST', '/admin/launchpad/approve/agents-one');
  assert.equal(approved.drop.agent.skillInheritanceBoostBps, 1500);
  const [, , , , , boost, cfg] = decodeAbiParameters(KIT_T, agentKit(approved.drop.agent));
  assert.equal(boost, 1500);
  const [decoded] = decodeAbiParameters(GROWTH_T, cfg);
  assert.equal(decoded.mutationBps, 250); assert.deepEqual(decoded.xp, [1, 2, 3, 4, 5, 6]); assert.deepEqual(decoded.levels, [0, 25, 100]);
});

test('agent drop: Fertility rarity and twin chance reach the signed AgentInit (keys 12/13)', async () => {
  const L = setup({ LP: { agentDrops: AGON } });
  const { call, env, as } = L;
  await assert.rejects(call('POST', '/launchpad/submit', agentDrop({ agent: { starveDays: 30, fertility: true, fertPct: 10, twinPct: 51 } })), /Twin chance/);
  await call('POST', '/launchpad/submit', agentDrop({ agent: { starveDays: 30, deathSkill: true, skillPct: 5, fertility: true, fertPct: 10, twinPct: 35 } }));
  as(ADMIN); await call('POST', '/admin/launchpad/approve/agents-one');
  as(creator.address); env.LAUNCHPAD_APPROVER_KEY = generatePrivateKey();
  const a = await call('POST', '/launchpad/approval/agents-one', { chain: 'base' });
  assert.equal(a.params.fertilityBps, 1000); assert.equal(a.params.twinBps, 3500);
  const P = { ...a.params, mintPrice: BigInt(a.params.mintPrice), modelId: BigInt(a.params.modelId) };
  assert.equal(a.configHash, agentConfigHash(P));
  assert.notEqual(a.configHash, agentConfigHash({ ...P, twinBps: 2000 }), 'twin chance is bound by the signature');
});

test('agent drop: Mutation rarity and skill chance reach the signed AgentInit (keys 14/15)', async () => {
  const L = setup({ LP: { agentDrops: AGON } });
  const { call, env, as } = L;
  await assert.rejects(call('POST', '/launchpad/submit', agentDrop({ agent: { starveDays: 30, mutation: true, mutPct: 5, mutSkillPct: 51 } })), /Mutation skill chance/);
  await assert.rejects(call('POST', '/launchpad/submit', agentDrop({ agent: { starveDays: 30, mutation: true, mutPct: 0 } })), /Mutation rarity/);
  await call('POST', '/launchpad/submit', agentDrop({ agent: { starveDays: 30, deathSkill: true, skillPct: 5, mutation: true, mutPct: 7, mutSkillPct: 25 } }));
  as(ADMIN); await call('POST', '/admin/launchpad/approve/agents-one');
  as(creator.address); env.LAUNCHPAD_APPROVER_KEY = generatePrivateKey();
  const a = await call('POST', '/launchpad/approval/agents-one', { chain: 'base' });
  assert.equal(a.params.mutationBps, 700); assert.equal(a.params.mutationSkillBps, 2500);
  const P = { ...a.params, mintPrice: BigInt(a.params.mintPrice), modelId: BigInt(a.params.modelId) };
  assert.equal(a.configHash, agentConfigHash(P));
  assert.notEqual(a.configHash, agentConfigHash({ ...P, mutationSkillBps: 1500 }), 'skill chance is bound by the signature');
  assert.notEqual(a.configHash, agentConfigHash({ ...P, mutationBps: 0 }), 'rarity is bound by the signature');
});

test('agent drops are OFF by default (config flag) and rejected at submit', async () => {
  assert.equal(LP0.agentDrops.enabled, false);
  assert.deepEqual(LP0.agentDrops.factories, {});
  const { call } = setup();
  await assert.rejects(call('POST', '/launchpad/submit', agentDrop()), /not enabled/);
});

test('agent drop validation: single chain, ordered phases, ORA chains only for the Death skill, limit bounds', async () => {
  const { call } = setup({ LP: { agentDrops: AGON } });
  await assert.rejects(call('POST', '/launchpad/submit', agentDrop({ chains: ['base', 'bnb'], allocations: { base: 250, bnb: 250 } })), /single-chain/);
  await assert.rejects(call('POST', '/launchpad/submit', agentDrop({ chains: ['apechain'] })), /available on/);
  await assert.rejects(call('POST', '/launchpad/submit', agentDrop({ phases: [{ kind: 'public', start: 2, price: '1' }, { kind: 'public', start: 1, price: '1' }] })), /starts before/);
  await assert.rejects(call('POST', '/launchpad/submit', agentDrop({ agent: { starveDays: 0 } })), /starvation/);
  await assert.rejects(call('POST', '/launchpad/submit', agentDrop({ agent: { deathSkill: true, limits: { grace: 60 } } })), /grace/);
  await assert.rejects(call('POST', '/launchpad/submit', agentDrop({ agent: { deathSkill: true, skillPct: 0 } })), /rarity/);
  const { call: c2 } = setup({ LP: { agentDrops: { ...AGON, chains: ['base', 'apechain'] } } });
  await assert.rejects(c2('POST', '/launchpad/submit', agentDrop({ chains: ['apechain'] })), /needs ORA/);
  const ok = await call('POST', '/launchpad/submit', agentDrop()); assert.equal(ok.status, 'pending');
});

test('agent drop: approve -> AgentDropApproval signature (salt, cap via factory, fee fixed on-chain) -> deployed via agent factory', async () => {
  const L = setup({ LP: { agentDrops: AGON } });
  const { call, env, as } = L;
  await call('POST', '/launchpad/submit', agentDrop());
  as(ADMIN); await call('POST', '/admin/launchpad/approve/agents-one');
  as(creator.address);
  env.LAUNCHPAD_APPROVER_KEY = generatePrivateKey(); const appr = privateKeyToAccount(env.LAUNCHPAD_APPROVER_KEY);
  const a = await call('POST', '/launchpad/approval/agents-one', { chain: 'base' });
  assert.equal(a.kind, 'agent'); assert.equal(a.factory, AF);
  assert.equal(a.params.treasury, lc(creator.address)); assert.equal(a.params.starvationPeriod, 30 * 86400); assert.equal(a.params.limits.skillBps, 0); assert.equal(a.params.mintPrice, '10000000000000000');
  assert.equal(a.configHash, agentConfigHash({ ...a.params, mintPrice: BigInt(a.params.mintPrice), modelId: BigInt(a.params.modelId) }));
  const ok = await verifyTypedData({ address: appr.address, domain: { name: 'MultiSeaAgentLaunchpad', version: '1', chainId: CFG.chains.base.chainId, verifyingContract: AF }, types: AGENT_APPROVAL_TYPES, primaryType: 'AgentDropApproval',
    message: { creator: creator.address, configHash: a.configHash, salt: a.salt, deadline: BigInt(a.deadline) }, signature: a.signature });
  assert.ok(ok, 'agent approval recovers to approver');
  const dep = await call('POST', '/launchpad/deployed/agents-one', { chain: 'base', address: '0x' + '55'.repeat(20) });
  assert.equal(dep.drop.status, 'live');
});

test('agent drop: full phases (times, prices, caps, allowlist root) + media base + death image reach AgentInit.kit', async () => {
  const L = setup({ LP: { agentDrops: AGON } });
  const { call, env, as } = L;
  const art = { starveDays: 30, mediaBase: 'ipfs://QmMediaFolder/', mediaExt: '.png', deathURI: 'ipfs://QmDeathImg/death.png' };
  await assert.rejects(call('POST', '/launchpad/submit', agentDrop({ agent: { ...art, deathURI: 'ipfs://QmDeathImg/' } })), /death image/);
  await assert.rejects(call('POST', '/launchpad/submit', agentDrop({ agent: { ...art, deathURI: 'ipfs://QmDeathImg/meta.json' } })), /death image/);
  await assert.rejects(call('POST', '/launchpad/submit', agentDrop({ agent: { ...art, mediaBase: 'ipfs://QmMediaFolder/1.png' } })), /media base/);
  await assert.rejects(call('POST', '/launchpad/submit', agentDrop({ agent: { ...art, mediaExt: '.mp4' } })), /media extension/);
  await assert.rejects(call('POST', '/launchpad/submit', agentDrop({ agent: { ...art, traitRows: 501 } })), /CSV trait rows/); // > maxSupply
  await assert.rejects(call('POST', '/launchpad/submit', agentDrop({ agent: { ...art, traitRows: 2.5 } })), /CSV trait rows/);
  await assert.rejects(call('POST', '/launchpad/submit', agentDrop({ agent: { ...art, traitRows: 3, traitsURI: 'https://x.io/t.json' } })), /traits table/);
  art.traitRows = 3; art.traitsURI = 'ipfs://QmTraits/traits.json'; // 3 CSV lines -> kit.expectedRows: mint gated until kit.uploadTraits seals them (or skipTraits)
  const al = [creator.address, '0x' + '22'.repeat(20)];
  await call('POST', '/launchpad/submit', agentDrop({ agent: art, phases: [
    { name: 'AL', kind: 'allowlist', start: 1800000000, end: 1800003600, price: '5000000000000000', maxPerWallet: 2, maxSupply: 100, allowlist: al },
    { name: 'Public', kind: 'public', start: 1800003600, end: 0, price: '10000000000000000', maxPerWallet: 5, maxSupply: 0 }] }));
  as(ADMIN); await call('POST', '/admin/launchpad/approve/agents-one');
  as(creator.address);
  env.LAUNCHPAD_APPROVER_KEY = generatePrivateKey();
  const a = await call('POST', '/launchpad/approval/agents-one', { chain: 'base' });
  assert.equal(a.params.mintPrice, '5000000000000000'); // engine price = lowest phase price (only the mint price: spawning was removed)
  assert.equal(a.params.maxPerWallet, 0); // per-wallet caps are per phase in the kit
  const [mb, ext, death, ph, rows, boost, growth] = decodeAbiParameters(KIT_T, a.params.kit);
  assert.equal(boost, 1000); assert.equal(growth, '0x');
  assert.equal(rows, 3);
  assert.equal(mb, 'ipfs://QmMediaFolder/'); assert.equal(ext, '.png'); assert.equal(death, 'ipfs://QmDeathImg/death.png');
  assert.equal(ph.length, 2);
  assert.deepEqual([ph[0].start, ph[0].end, ph[0].price, ph[0].maxPerWallet, ph[0].maxSupply], [1800000000n, 1800003600n, 5000000000000000n, 2, 100]);
  assert.equal(ph[0].merkleRoot, merkle(al).root);
  assert.equal(ph[1].merkleRoot, '0x' + '00'.repeat(32)); assert.equal(ph[1].price, 10n ** 16n); assert.equal(ph[1].maxPerWallet, 5);
  assert.equal(a.configHash, agentConfigHash({ ...a.params, mintPrice: BigInt(a.params.mintPrice), modelId: BigInt(a.params.modelId) }));
});

test('agent drop: Infect rarity, cooldown, max price and score reward reach the signed AgentInit', async () => {
  const L = setup({ LP: { agentDrops: AGON } });
  const { call, env, as } = L;
  await assert.rejects(call('POST', '/launchpad/submit', agentDrop({ agent: { starveDays: 30, infect: true, infPct: 101 } })), /Infect rarity/);
  await assert.rejects(call('POST', '/launchpad/submit', agentDrop({ agent: { starveDays: 30, infect: true, infCooldownH: 0 } })), /Infect cooldown/);
  await assert.rejects(call('POST', '/launchpad/submit', agentDrop({ agent: { starveDays: 30, infect: true, infMaxEth: '0' } })), /Infect max price/);
  await assert.rejects(call('POST', '/launchpad/submit', agentDrop({ agent: { starveDays: 30, infect: true, infMaxEth: 'abc' } })), /Infect max price/);
  await assert.rejects(call('POST', '/launchpad/submit', agentDrop({ agent: { starveDays: 30, infect: true, infScore: 0 } })), /Infect score/);
  await call('POST', '/launchpad/submit', agentDrop({ agent: { starveDays: 30, deathSkill: true, skillPct: 5, infect: true, infPct: 8, infCooldownH: 2, infMaxEth: '0.05', infScore: 30 } }));
  as(ADMIN); await call('POST', '/admin/launchpad/approve/agents-one');
  as(creator.address); env.LAUNCHPAD_APPROVER_KEY = generatePrivateKey();
  const a = await call('POST', '/launchpad/approval/agents-one', { chain: 'base' });
  assert.equal(a.params.infect, true);
  assert.equal(a.params.infectLimits.skillBps, 800); assert.equal(a.params.infectLimits.cooldown, 7200);
  assert.equal(String(a.params.infectLimits.maxPrice), '50000000000000000'); assert.equal(a.params.infectLimits.scoreReward, 30);
  const P = { ...a.params, mintPrice: BigInt(a.params.mintPrice), modelId: BigInt(a.params.modelId), infectLimits: { ...a.params.infectLimits, maxPrice: BigInt(a.params.infectLimits.maxPrice) } };
  assert.equal(a.configHash, agentConfigHash(P));
  assert.notEqual(a.configHash, agentConfigHash({ ...P, infectLimits: { ...P.infectLimits, maxPrice: 10n ** 18n } }), 'max price is bound by the signature');
  assert.notEqual(a.configHash, agentConfigHash({ ...P, infect: false }), 'the module flag is bound by the signature');
});

test('agent drop: Repo, Queen and Zombie reach the signed AgentInit', async () => {
  const L = setup({ LP: { agentDrops: AGON } });
  const { call, env, as } = L;
  await assert.rejects(call('POST', '/launchpad/submit', agentDrop({ agent: { starveDays: 30, deathSkill: false, repo: true } })), /Repo needs the Death skill/);
  await assert.rejects(call('POST', '/launchpad/submit', agentDrop({ agent: { starveDays: 30, queen: true, tribEth: '0.006' } })), /Tribute fee/);
  await assert.rejects(call('POST', '/launchpad/submit', agentDrop({ agent: { starveDays: 30, queen: true, tribDays: 0 } })), /Tribute period/);
  await assert.rejects(call('POST', '/launchpad/submit', agentDrop({ agent: { starveDays: 30, queen: true, queenCap: 0 } })), /Queen cap/);
  await assert.rejects(call('POST', '/launchpad/submit', agentDrop({ agent: { starveDays: 30, zombie: true, zombiePct: 101 } })), /Zombie rarity/);
  await call('POST', '/launchpad/submit', agentDrop({ agent: { starveDays: 30, deathSkill: true, skillPct: 5, repo: true, repoPct: 3, queen: true, queenPct: 2, queenCap: 4, tribEth: '0.001', tribDays: 3, zombie: true, zombiePct: 1 } }));
  as(ADMIN); await call('POST', '/admin/launchpad/approve/agents-one');
  as(creator.address); env.LAUNCHPAD_APPROVER_KEY = generatePrivateKey();
  const a = await call('POST', '/launchpad/approval/agents-one', { chain: 'base' });
  assert.equal(a.params.repoBps, 300); assert.equal(a.params.queenBps, 200); assert.equal(a.params.queenCap, 4); assert.equal(a.params.zombieBps, 100);
  assert.equal(String(a.params.tributeFee), '1000000000000000'); assert.equal(a.params.tributePeriod, 259200);
  const P = { ...a.params, mintPrice: BigInt(a.params.mintPrice), modelId: BigInt(a.params.modelId), tributeFee: BigInt(a.params.tributeFee), infectLimits: { ...a.params.infectLimits, maxPrice: BigInt(a.params.infectLimits.maxPrice) } };
  assert.equal(a.configHash, agentConfigHash(P));
  assert.notEqual(a.configHash, agentConfigHash({ ...P, tributeFee: 5n * 10n ** 15n }), 'tribute fee is bound by the signature');
});

test('agent drop: Infect off leaves zero limits in the signed AgentInit', async () => {
  const L = setup({ LP: { agentDrops: AGON } });
  const { call, env, as } = L;
  await call('POST', '/launchpad/submit', agentDrop());
  as(ADMIN); await call('POST', '/admin/launchpad/approve/agents-one');
  as(creator.address); env.LAUNCHPAD_APPROVER_KEY = generatePrivateKey();
  const a = await call('POST', '/launchpad/approval/agents-one', { chain: 'base' });
  assert.equal(a.params.infect, false); assert.equal(a.params.infectLimits.skillBps, 0); assert.equal(String(a.params.infectLimits.maxPrice), '0');
});

test('Solana switch: off until MC signs "turn Solana on" AND the on-chain check passes; then on for submit + approvals', async () => {
  const SOLC = '85W3XVZqLs15MUEKZE3wRHE3gL1tEiwzkBYLQgrbbZSS', PID = 'AHAsUmr3inyXdQZCrPjGcCshUE1xYTMgRg62q6fvf1tG';
  const mc = privateKeyToAccount(generatePrivateKey()); const rando = privateKeyToAccount(generatePrivateKey());
  let ready = { ok: false, problems: ['base: escrow not linked to this Solana program'] }; const checked = [];
  const { call, env, as } = setup({ LP: { solana: { ...LP0.solana, programId: null, switchSigner: mc.address } }, verifySolana: async pid => { checked.push(pid); return { ...ready, store: 'CHwuUxTTekChVii58cNEvpfkCSbXoyWUYsafJ4EArACa' }; } });
  const md = o => drop({ slug: 'sol-on', mode: 'multichain', chains: ['base', 'bnb'], maxSupply: 4404, creatorReserve: 0, solana: true, solanaCreator: SOLC,
    phases: [{ name: 'Public', kind: 'public', start: 1800000000, end: 0, price: '3000000000000000', prices: { bnb: '1', solana: '50000000' }, maxPerWallet: 5 }], ...o });
  assert.deepEqual(await call('GET', '/launchpad/solana'), { on: false, programId: null, store: null, escrows: null, enabledAt: null, signer: mc.address });
  await assert.rejects(call('POST', '/launchpad/submit', md()), /Solana is not available yet/);
  const iso = ms => new Date(ms).toISOString(); const NOW = 1_800_000_000_000;
  const msg = solSwitchMessage(PID, iso(NOW - 60_000));
  assert.equal(msg, `MultiSea: turn Solana on\nProgram: ${PID}\nIssued: ${iso(NOW - 60_000)}`);
  await assert.rejects(call('POST', '/launchpad/solana/enable', { message: msg, signature: await rando.signMessage({ message: msg }) }), e => e.status === 403 && /owner wallet/.test(e.message));
  const stale = solSwitchMessage(PID, iso(NOW - 16 * 60_000));
  await assert.rejects(call('POST', '/launchpad/solana/enable', { message: stale, signature: await mc.signMessage({ message: stale }) }), e => e.status === 401);
  const forged = msg + '\nextra';
  await assert.rejects(call('POST', '/launchpad/solana/enable', { message: forged, signature: await mc.signMessage({ message: forged }) }), /not a "turn Solana on" message/);
  const wrongSig = await mc.signMessage({ message: solSwitchMessage(PID, iso(NOW - 120_000)) });
  await assert.rejects(call('POST', '/launchpad/solana/enable', { message: msg, signature: wrongSig }), e => e.status === 403, 'signature over another message');
  // MC signs but the chains are not ready: refused, still off
  const sig = await mc.signMessage({ message: msg });
  await assert.rejects(call('POST', '/launchpad/solana/enable', { message: msg, signature: sig }), e => e.status === 409 && /escrow not linked/.test(e.message));
  assert.deepEqual(checked, [PID]); assert.equal((await call('GET', '/launchpad/solana')).on, false); assert.equal(env.COLLECTIONS.m.has('lp:solana'), false);
  await assert.rejects(call('POST', '/launchpad/submit', md()), /Solana is not available yet/);
  // everything verified: on
  ready = { ok: true, problems: [] };
  const r = await call('POST', '/launchpad/solana/enable', { message: msg, signature: sig }); assert.equal(r.on, true); assert.equal(r.programId, PID);
  const g = await call('GET', '/launchpad/solana'); assert.equal(g.on, true); assert.equal(g.programId, PID); assert.deepEqual(g.escrows, LP0.solana.v2.escrows); assert.equal(g.store, 'CHwuUxTTekChVii58cNEvpfkCSbXoyWUYsafJ4EArACa');
  const rec = JSON.parse(env.COLLECTIONS.m.get('lp:solana')); assert.equal(lc(rec.signedBy), lc(mc.address)); assert.equal(rec.message, msg);
  await call('POST', '/launchpad/submit', md()); as(ADMIN); await call('POST', '/admin/launchpad/approve/sol-on'); as(creator.address);
  env.LAUNCHPAD_APPROVER_KEY = generatePrivateKey();
  const s = await call('POST', '/launchpad/approval/sol-on', { chain: 'solana' }); assert.equal(s.programId, PID, 'approvals use the switched-on program id');
  // a fresh Worker isolate reads the switch from KV
  const L2 = makeLaunchpad({ LP: { ...LP0, solana: { ...LP0.solana, switchSigner: mc.address } }, chains: CFG.chains, lc, bad, ADDR, admins: () => [ADMIN], requireSession: async () => ({ address: lc(creator.address) }), isDropOnChain: async () => true, now: () => NOW });
  assert.equal((await L2.handle({}, env, null, ['launchpad', 'solana'], 'GET', async () => ({}))).programId, PID);
});

test('multichain listing excludes both the existing (V1) and the new (V2) escrow from holder counts', async () => {
  const { call, env, as } = setup();
  await call('POST', '/launchpad/submit', drop({ slug: 'omni-esc', mode: 'multichain', creatorReserve: 0, chains: ['base', 'bnb'], allocations: { base: 3404, bnb: 1000 }, phases: drop().phases.map(x => ({ ...x, prices: { base: x.price, bnb: x.price } })) }));
  as(ADMIN); await call('POST', '/admin/launchpad/approve/omni-esc'); as(creator.address);
  await call('POST', '/launchpad/deployed/omni-esc', { chain: 'base', address: '0x' + '44'.repeat(20) });
  const col = JSON.parse(env.COLLECTIONS.m.get('col:omni-esc'));
  assert.deepEqual(col.escrow, [{ chain: 'base', address: ESC }, { chain: 'base', address: lc(LP0.solana.v2.escrows.base) }]);
});

test('Solana allowlist addresses are accepted on Solana drops, rejected on EVM-only, and proofs do not lowercase the key', async () => {
  const SOLC = '85W3XVZqLs15MUEKZE3wRHE3gL1tEiwzkBYLQgrbbZSS', PID = 'Abu55rcZKUwUvuMDbpNrHy28RF9A8PBasZa5BGGNWiA7';
  const SOLA = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
  await assert.rejects(setup().call('POST', '/launchpad/submit', drop({ phases: [{ name: 'AL', kind: 'allowlist', start: 1800000000, end: 0, price: '1', maxPerWallet: 1, allowlist: [AL[0], SOLA] }] })), /0x addresses/);
  const { call, as } = setup({ LP: { solana: { ...LP0.solana, programId: PID, eid: 30168 } } });
  const body = drop({ slug: 'sol-al', mode: 'multichain', chains: ['base', 'bnb'], maxSupply: 100, creatorReserve: 0, solana: true, solanaCreator: SOLC,
    phases: [{ name: 'Holders', kind: 'allowlist', start: 1800000000, end: 1800086400, price: '0', maxPerWallet: 1, allowlist: [AL[0], SOLA], prices: { base: '0', bnb: '0', solana: '0' } }, { name: 'Public', kind: 'public', start: 1800086400, end: 0, price: '1', maxPerWallet: 5, prices: { base: '1', bnb: '1', solana: '1' } }] });
  await call('POST', '/launchpad/submit', body);
  as(ADMIN); await call('POST', '/admin/launchpad/approve/sol-al');
  const evm = await call('GET', `/launchpad/proof/sol-al/0/${AL[0]}`);
  assert.equal(evm.eligible, true); assert.ok(evm.proof.length >= 1);
  const sol = await call('GET', `/launchpad/proof/sol-al/0/${SOLA}`);
  assert.equal(sol.eligible, true);
  const { root, layers } = merkle([AL[0], SOLA]);
  let h = leafOf(SOLA); for (const s of sol.proof) h = keccak256(h < s ? concat([h, s]) : concat([s, h]));
  assert.equal(h, root);
  assert.equal((await call('GET', `/launchpad/proof/sol-al/0/${AL[1]}`)).eligible, false);
});

test('card pack submit: rarity caps, one card per rarity, Solana refused', async () => {
  const { call, env } = setup();
  const packs = {
    packName: 'Island Packs', packSymbol: 'IPACK',
    rarities: [{ name: 'Common', weight: 70, cap: 70 }, { name: 'Rare', weight: 30, cap: 30 }],
    cards: [{ rarityId: 1, weight: 0 }, { rarityId: 2, weight: 0 }],
    tiers: [{ name: 'Standard', cardsPerPack: 5, guaranteedRarity: 2, maxPacks: 0, price: '10000000000000000' }],
    cardBaseURI: 'ipfs://cards/',
  };
  const base = { nftType: 'packs', packs, maxSupply: 100, reveal: 'instant', baseURI: 'ipfs://cards/', creatorReserve: 0 };
  await assert.rejects(call('POST', '/launchpad/submit', drop({ ...base, slug: 'packs-sol', solana: true })), /Solana|EVM only/);
  await assert.rejects(call('POST', '/launchpad/submit', drop({ ...base, slug: 'packs-miss', packs: { ...packs, cards: [{ rarityId: 1, weight: 0 }] } })), /at least one card/);
  const ok = await call('POST', '/launchpad/submit', drop({ ...base, slug: 'island-packs' }));
  assert.equal(ok.status, 'pending');
  const stored = await env.COLLECTIONS.get('lpending:island-packs', 'json');
  assert.equal(stored.nftType, 'packs');
  assert.equal(stored.maxSupply, 100);
  assert.equal(stored.packs.tiers[0].guaranteedRarity, 2);
});

test('submit keeps the Bitcoin bridge opt-in flag (strict true only)', async () => {
  const { call, as } = setup();
  await call('POST', '/launchpad/submit', drop({ slug: 'btc-yes', btcBridge: true }));
  await call('POST', '/launchpad/submit', drop({ slug: 'btc-str', btcBridge: 'yes' }));
  await call('POST', '/launchpad/submit', drop({ slug: 'btc-no' }));
  as(ADMIN); const mine = (await call('GET', '/admin/launchpad/pending')).pending; assert.equal(mine.length, 3);
  const f = s => mine.find(d => d.slug === s)?.btcBridge;
  assert.equal(f('btc-yes'), true); assert.equal(f('btc-str'), undefined); assert.equal(f('btc-no'), undefined);
});
