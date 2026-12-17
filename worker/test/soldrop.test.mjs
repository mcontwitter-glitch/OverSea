// Launchpad Solana deploy check: collectionId offset + RPC failures. Run: node --test test/soldrop.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { checkSolDrop, SOL_DROP_CID_OFF } from '../src/soldrop.js';
import { solRpcList } from '../src/solswitch.js';
import { makeLaunchpad, collectionIdOf } from '../src/launchpad.js';
const CFG = JSON.parse(fs.readFileSync(new URL('../../config/collections.json', import.meta.url)));
const LP0 = JSON.parse(fs.readFileSync(new URL('../../config/launchpad.json', import.meta.url)));
const PID = 'ELFn27BHnJV5MxtpwsZSebgfjRqFwfHEf2Ar3gzGD2LH';
const DROP = 'DhqZyDV8Rm7GLBjd36heaBaaEvQyhCGGDpKb1PvLzXdz';
const CID = collectionIdOf('lil-omnis', '0xaea9521c17799e5c6e593707417ace827cac538f').slice(2);
const OPT = { missingWaitMs: 0 };
const resp = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => { if (body === undefined) throw new Error('not json'); return body; } });
const b64 = u8 => Buffer.from(u8).toString('base64');
function fakeDrop(cidHex, kind = 3) { const b = new Uint8Array(1184); b[0] = kind; b.set(Buffer.from(cidHex, 'hex'), SOL_DROP_CID_OFF); return b64(b); }
const acct = (owner, data) => ({ jsonrpc: '2.0', id: 1, result: { context: { slot: 1 }, value: { owner, lamports: 1, data: [data, 'base64'], executable: false } } });
const missing = { jsonrpc: '2.0', id: 1, result: { context: { slot: 1 }, value: null } };

test('cid offset is 40 (decodeDrop layout)', () => assert.equal(SOL_DROP_CID_OFF, 40));

test('live: the real lil-omnis Solana Drop DhqZyDV8… verifies ok', async () => {
  assert.equal(CID, 'd55cb2e636930cb45b24e0448502e7f61f6a70e1db1fba1d37d88ceee75ba31a');
  assert.equal(await checkSolDrop(LP0, DROP, PID, CID, OPT), 'ok');
});
test('live: publicnode 429 falls back to the other Solana RPCs', async () => {
  const hit = [];
  const f = async (u, o) => { hit.push(u); if (u.includes('publicnode')) return resp(429); return fetch(u, o); };
  assert.equal(await checkSolDrop(LP0, DROP, PID, CID, { ...OPT, fetchImpl: f }), 'ok');
  assert.ok(hit.some(u => u.includes('publicnode')));
});
test('live: the Core collection 4SFK… (wrong owner) is a mismatch; an unknown account is missing', async () => {
  assert.equal(await checkSolDrop(LP0, '4SFKuFY7pCd6bSZfqRfGkCB61FjArEJRJtGFK42e83rT', PID, CID, OPT), 'mismatch');
  assert.equal(await checkSolDrop(LP0, '88vWcdA8bdFTgJAk6zEor7QvDAUUrHRcGEhBCHQt7hEu', PID, CID, OPT), 'missing');
});
test('wrong collectionId -> mismatch', async () => {
  const f = async () => resp(200, acct(PID, fakeDrop('11'.repeat(32))));
  assert.equal(await checkSolDrop(LP0, DROP, PID, CID, { ...OPT, fetchImpl: f }), 'mismatch');
});
test('cid at the old offset 8..40 is NOT accepted', async () => {
  const b = new Uint8Array(1184); b.set(Buffer.from(CID, 'hex'), 8);
  const f = async () => resp(200, acct(PID, b64(b)));
  assert.equal(await checkSolDrop(LP0, DROP, PID, CID, { ...OPT, fetchImpl: f }), 'mismatch');
});
test('every RPC 429 / 403 / timeout / JSON-RPC error -> error (not mismatch)', async () => {
  for (const f of [async () => resp(429), async () => resp(403), async () => { throw new Error('timeout'); },
    async () => resp(200, { jsonrpc: '2.0', id: 1, error: { code: -32005, message: 'rate limited' } }), async () => resp(200, undefined)])
    assert.equal(await checkSolDrop(LP0, DROP, PID, CID, { ...OPT, fetchImpl: f }), 'error');
});
test('lagging RPC says missing while another returns the account -> ok', async () => {
  const first = solRpcList(LP0)[0];
  const f = async (u, o) => u === first ? resp(200, missing) : fetch(u, o);
  assert.equal(await checkSolDrop(LP0, DROP, PID, CID, { ...OPT, fetchImpl: f }), 'ok');
});
test('account appears on the second round (confirmation lag) -> ok', async () => {
  let n = 0;
  const f = async (u, o) => (++n <= solRpcList(LP0).length ? resp(200, missing) : fetch(u, o));
  assert.equal(await checkSolDrop(LP0, DROP, PID, CID, { ...OPT, fetchImpl: f }), 'ok');
});

// ---- through POST /launchpad/deployed/<slug> ----
const lc = s => String(s || '').toLowerCase();
class HttpError extends Error { constructor(s, m) { super(m); this.status = s; } }
const bad = (m, s = 400) => { throw new HttpError(s, m); };
function kv() { const m = new Map(); return { m, async get(k, t) { const v = m.get(k); return v == null ? null : t === 'json' ? JSON.parse(v) : v; }, async put(k, v) { m.set(k, String(v)); }, async delete(k) { m.delete(k); }, async list() { return { keys: [] }; } }; }
const CREATOR = '0xaea9521c17799e5c6e593707417ace827cac538f';
function setup() {
  const env = { COLLECTIONS: kv(), ADMIN_ADDRESSES: CREATOR };
  env.COLLECTIONS.m.set('lp:solana', JSON.stringify({ programId: PID }));
  env.COLLECTIONS.m.set('ldrop:lil-omnis', JSON.stringify({ slug: 'lil-omnis', submitter: CREATOR, status: 'live', mode: 'multichain', chains: ['base'], solana: { creator: '8SAy1ajyQMX8xpdg2fQ2ZCPZhwqL7iL9HA1VLFgsGgiZ' }, deployments: [] }));
  const L = makeLaunchpad({ LP: LP0, chains: CFG.chains, lc, bad, ADDR: /^0x[0-9a-fA-F]{40}$/, admins: () => [], requireSession: async () => ({ address: CREATOR }), isDropOnChain: async () => true });
  return { env, call: (b) => L.handle({ json: async () => b }, env, null, ['launchpad', 'deployed', 'lil-omnis'], 'POST', async () => b) };
}
async function status(p) { try { const r = await p; return { status: 200, r }; } catch (e) { return { status: e.status, msg: e.message }; } }

test('route live: recording the real lil-omnis Solana drop succeeds and stores it', async () => {
  const { env, call } = setup();
  const r = await status(call({ chain: 'solana', address: DROP }));
  assert.equal(r.status, 200, r.msg);
  assert.equal(JSON.parse(env.COLLECTIONS.m.get('ldrop:lil-omnis')).solana.drop, DROP);
});
test('route: wrong account -> 400 not this drop; unknown account -> 400 not on-chain yet', async () => {
  let r = await status(setup().call({ chain: 'solana', address: '4SFKuFY7pCd6bSZfqRfGkCB61FjArEJRJtGFK42e83rT' }));
  assert.equal(r.status, 400); assert.match(r.msg, /not this drop on the MultiSea Solana program/);
  r = await status(setup().call({ chain: 'solana', address: '88vWcdA8bdFTgJAk6zEor7QvDAUUrHRcGEhBCHQt7hEu' }));
  assert.equal(r.status, 400); assert.match(r.msg, /not on-chain yet/);
});
test('route: every Solana RPC failing -> 503 retry message, nothing stored', async () => {
  const real = globalThis.fetch;
  globalThis.fetch = async (u, o) => String(u).includes('solana') || String(u).includes('tatum') ? resp(429) : real(u, o);
  try {
    const { env, call } = setup();
    const r = await status(call({ chain: 'solana', address: DROP }));
    assert.equal(r.status, 503); assert.match(r.msg, /could not verify the Solana drop right now/);
    assert.equal(JSON.parse(env.COLLECTIONS.m.get('ldrop:lil-omnis')).solana.drop, undefined);
  } finally { globalThis.fetch = real; }
});
