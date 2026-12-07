// Perps gate: Island holder check + token-gated app file. Run: node --test test/perps.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { makePerps } from '../src/perps.js';
import { findPda, storePdaOf, b58 } from '../src/solswitch.js';
import { b58decode } from '../src/solanalink.js';
const CFG = JSON.parse(fs.readFileSync(new URL('../../config/collections.json', import.meta.url)));
const lc = s => String(s || '').toLowerCase();
const bad = (m, s = 400) => { throw Object.assign(new Error(m), { status: s }); };
const ADDR = /^0x[0-9a-fA-F]{40}$/;
const IS = CFG.collections.find(c => c.slug === 'multi-islands');
const HOLDER = '0x00000000000000000000000000000000000000a1', OTHER = '0x00000000000000000000000000000000000000b2';
const CID = '0x03e2138e8ea4a2e7059bf4e43fe5f888fe6fd944fd42921f300efe55fac9852d';
const kv = () => { const m = new Map(); return { m, async get(k, t) { const v = m.get(k); if (v == null) return null; return t === 'json' ? JSON.parse(v) : t === 'stream' ? new Response(v).body : v; }, async put(k, v) { m.set(k, String(v)); }, async delete(k) { m.delete(k); } }; };
function setup({ balances = {}, failChains = [], solRpc } = {}) {
  const env = { NONCES: kv(), COLLECTIONS: kv() };
  env.COLLECTIONS.m.set('perps:app', '<html>SECRET PERPS APP</html>');
  const rpcFanout = async (chain, payload) => {
    const k = Object.keys(CFG.chains).find(x => CFG.chains[x] === chain);
    if (failChains.includes(k)) throw new Error('rpc down');
    if (payload.params[0].data === '0x3d26bb67') return { result: CID };
    const who = lc('0x' + payload.params[0].data.slice(-40));
    return { result: '0x' + BigInt(balances[`${k}:${who}`] || 0).toString(16).padStart(64, '0') };
  };
  let session = null;
  const requireSession = async () => { if (!session) bad('sign in with your wallet first', 401); return session; };
  const perps = makePerps({ CFG, lc, bad, ADDR, requireSession, rpcFanout, ...(solRpc ? { solRpc } : {}) });
  return { env, perps, as: a => { session = a ? { address: a } : null; } };
}
const call = (perps, env, method, path) => perps(new Request('https://api.multisea.io' + path, { method }), env, new URL('https://api.multisea.io' + path), path.split('/').filter(Boolean), method);
const status = async fn => { try { return (await fn()).status; } catch (e) { return e.status; } };

test('holder check: any Islands chain counts, others do not', async () => {
  const { perps } = setup({ balances: { [`bnb:${HOLDER}`]: 1 } });
  assert.equal(await perps.holdsIsland(HOLDER), true);
  assert.equal(await perps.holdsIsland(OTHER), false);
  assert.equal(await perps.holdsIsland('not an address'), false);
});
test('holder check: escrow contracts never qualify even with a balance', async () => {
  const e = IS.escrow[0]; const { perps } = setup({ balances: { [`${e.chain}:${lc(e.address)}`]: 50 } });
  assert.equal(await perps.holdsIsland(e.address), false);
});
test('holder check: a failed chain is never reported as "not a holder", a positive chain still passes', async () => {
  const a = setup({ failChains: ['base'] });
  await assert.rejects(a.perps.holdsIsland(OTHER), e => e.status === 503);
  const b = setup({ failChains: ['base'], balances: { [`ethereum:${HOLDER}`]: 2 } });
  assert.equal(await b.perps.holdsIsland(HOLDER), true);
});
test('gate: app files are refused without a valid token', async () => {
  const { perps, env } = setup();
  assert.equal(await status(() => call(perps, env, 'GET', '/perps/app')), 404);
  assert.equal(await status(() => call(perps, env, 'GET', '/perps/app/' + 'a'.repeat(64))), 401);
  assert.equal(await status(() => call(perps, env, 'GET', '/perps/app/short')), 401);
  assert.equal(await status(() => call(perps, env, 'HEAD', '/perps/app/' + 'a'.repeat(64))), 401);
});
test('gate: token needs a session and a held Island', async () => {
  const { perps, env, as } = setup({ balances: { [`base:${HOLDER}`]: 1 } });
  as(null); assert.equal(await status(() => call(perps, env, 'POST', '/perps/token')), 401);
  as(OTHER); assert.equal(await status(() => call(perps, env, 'POST', '/perps/token')), 403);
  assert.equal([...env.NONCES.m.keys()].filter(k => k.startsWith('perps:')).length, 0);
});
test('gate: holder gets a token URL that serves the app; expired token is refused again', async () => {
  const { perps, env, as } = setup({ balances: { [`robinhood:${HOLDER}`]: 1 } });
  as(HOLDER);
  const r = await call(perps, env, 'POST', '/perps/token'); assert.equal(r.status, 200);
  const j = await r.json(); const t = j.url.split('/').pop(); assert.match(t, /^[0-9a-f]{64}$/); assert.match(j.url, /^https:\/\/api\.multisea\.io\/perps\/app\//);
  const g = await call(perps, env, 'GET', '/perps/app/' + t); assert.equal(g.status, 200);
  assert.equal(await g.text(), '<html>SECRET PERPS APP</html>');
  assert.match(g.headers.get('content-security-policy'), /frame-ancestors https:\/\/multisea\.io/);
  assert.match(g.headers.get('cache-control'), /no-store/);
  assert.equal((await call(perps, env, 'HEAD', '/perps/app/' + t)).status, 200);
  env.NONCES.m.delete('perps:' + t); // KV TTL expiry
  assert.equal(await status(() => call(perps, env, 'GET', '/perps/app/' + t)), 401);
});
test('gate: other paths under /perps are not found', async () => {
  const { perps, env } = setup();
  assert.equal(await status(() => call(perps, env, 'GET', '/perps/token')), 404);
  assert.equal(await status(() => call(perps, env, 'GET', '/perps/x/y/z')), 404);
});

// ---- Solana Islands ----
const PID = 'ELFn27BHnJV5MxtpwsZSebgfjRqFwfHEf2Ar3gzGD2LH', CORE = 'CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d';
const S = x => new TextEncoder().encode(x);
const le32 = n => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n, true); return b; };
const cidBytes = Uint8Array.from(CID.slice(2).match(/../g), x => parseInt(x, 16));
const ORIGIN = { origin: 'https://multisea.io' };
const STORE = storePdaOf(PID), COLL = findPda([S('Collection'), cidBytes], PID), assetOf = id => findPda([S('Asset'), cidBytes, le32(id)], PID);
const b64 = u => btoa(String.fromCharCode(...u));
const coreAcc = (owner, { auth = COLL, program = CORE, tag = 2, key = 1 } = {}) => {
  const d = new Uint8Array(100); d[0] = key; d.set(b58decode(owner), 1); d[33] = tag; d.set(b58decode(auth), 34);
  return { owner: program, data: [b64(d), 'base64'], lamports: 1, executable: false };
};
/** Fake Solana RPC: `accts` maps a pubkey to an account; everything else is a missing account (null). */
const fakeSol = (accts, { fail = () => false } = {}) => async payload => {
  assert.equal(payload.method, 'getMultipleAccounts'); assert.ok(payload.params[0].length <= 10);
  if (fail(payload.params[0])) throw new Error('rpc down');
  return { result: { value: payload.params[0].map(k => accts[k] || null) } };
};
async function keypair() {
  const k = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  return { addr: b58(new Uint8Array(await crypto.subtle.exportKey('raw', k.publicKey))), sign: async m => b64(new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, k.privateKey, S(m)))) };
}
const post = (perps, env, path, body, headers = ORIGIN) => perps(new Request('https://api.multisea.io' + path, { method: 'POST', headers, body: JSON.stringify(body) }), env, new URL('https://api.multisea.io' + path), path.split('/').filter(Boolean), 'POST');
const signIn = async (perps, env, kp, { sign = kp.sign, address = kp.addr, headers } = {}) => {
  const n = await (await post(perps, env, '/perps/sol/nonce', { address: kp.addr })).json();
  return { n, res: async () => post(perps, env, '/perps/sol/token', { address, nonce: n.nonce, signature: await sign(n.message) }, headers) };
};
const solSetup = (accts, opt) => { const t = setup({ solRpc: fakeSol(accts, opt) }); t.env.SIWE_DOMAINS = 'multisea.io,www.multisea.io'; return t; };

test('sol: the holder check counts a wallet that owns an Island Core asset, never the Store, never a stranger', async () => {
  const { perps, env } = solSetup({ [assetOf(11)]: coreAcc('625MJ4WFA3y3AsikRsgnwGQvvPhPD2bw38UjzRKcTQiu'), [assetOf(12)]: coreAcc(STORE) });
  assert.equal(await perps.holdsSolIsland(env, '625MJ4WFA3y3AsikRsgnwGQvvPhPD2bw38UjzRKcTQiu'), true);
  assert.equal(await perps.holdsSolIsland(env, STORE), false);
  assert.equal(await perps.holdsSolIsland(env, '4QspzUT7CJXSbKQ2bZdXeWqLXb9GXhmREKPH4nhK3ybN'), false);
  assert.equal(await perps.holdsSolIsland(env, 'not base58 !'), false);
});
test('sol: assets that are not real Islands do not count (wrong program, wrong update authority, not AssetV1)', async () => {
  const w = '4QspzUT7CJXSbKQ2bZdXeWqLXb9GXhmREKPH4nhK3ybN';
  for (const bad1 of [{ program: PID }, { auth: w }, { tag: 0 }, { key: 2 }]) {
    const { perps, env } = solSetup({ [assetOf(50)]: coreAcc(w, bad1) });
    assert.equal(await perps.holdsSolIsland(env, w), false, JSON.stringify(bad1));
  }
});
test('sol: an RPC failure is 503, never "not a holder"; a positive read still passes', async () => {
  const w = 'EneyGdZMRsQgdWbMNNpw3sSvjypX7EzjzjUUbGTq2xEY';
  const down = solSetup({ [assetOf(72)]: coreAcc(w) }, { fail: () => true });
  await assert.rejects(down.perps.holdsSolIsland(down.env, w), e => e.status === 503);
  const part = solSetup({ [assetOf(72)]: coreAcc(w) }, { fail: ks => ks.includes(assetOf(1)) });
  assert.equal(await part.perps.holdsSolIsland(part.env, w), true);
  const partNone = solSetup({}, { fail: ks => ks.includes(assetOf(1)) });
  await assert.rejects(partNone.perps.holdsSolIsland(partNone.env, w), e => e.status === 503);
});
test('sol: valid signature + holder gets the same 2h token that serves the app; nonce is single-use', async () => {
  const kp = await keypair(); const { perps, env } = solSetup({ [assetOf(80)]: coreAcc(kp.addr) });
  const a = await signIn(perps, env, kp);
  assert.match(a.n.nonce, /^[0-9a-f]{32}$/); assert.equal(a.n.expiresIn, 300);
  assert.match(a.n.message, /^multisea\.io wants you to sign in with your Solana account:\n/); assert.ok(a.n.message.includes(kp.addr) && a.n.message.includes(a.n.nonce) && a.n.message.includes('Expiration Time:'));
  const r = await a.res(); assert.equal(r.status, 200);
  const j = await r.json(); const t = j.url.split('/').pop(); assert.match(t, /^[0-9a-f]{64}$/); assert.equal(j.expiresIn, 7200);
  assert.equal((await call(perps, env, 'GET', '/perps/app/' + t)).status, 200);
  assert.equal(JSON.parse(env.NONCES.m.get('perps:' + t)).address, kp.addr);
  assert.equal(await status(() => a.res()), 401); // replay of the same signed message
});
test('sol: invalid signatures are refused (wrong key, tampered message, wrong address) and issue nothing', async () => {
  const kp = await keypair(), other = await keypair(); const { perps, env } = solSetup({ [assetOf(80)]: coreAcc(kp.addr), [assetOf(81)]: coreAcc(other.addr) });
  assert.equal(await status(async () => (await signIn(perps, env, kp, { sign: other.sign })).res()), 401);
  assert.equal(await status(async () => (await signIn(perps, env, kp, { sign: m => kp.sign(m + ' ') })).res()), 401);
  assert.equal(await status(async () => (await signIn(perps, env, kp, { address: other.addr })).res()), 401); // someone else's address, nonce was for kp
  assert.equal(await status(async () => (await signIn(perps, env, kp, { sign: async () => 'A'.repeat(86) + '==' })).res()), 401);
  assert.equal(await status(() => post(perps, env, '/perps/sol/token', { address: kp.addr, nonce: 'f'.repeat(32), signature: 'A'.repeat(86) + '==' })), 401); // unknown nonce
  assert.equal(await status(() => post(perps, env, '/perps/sol/token', { address: kp.addr, nonce: 'x', signature: 'y' })), 400);
  assert.equal([...env.NONCES.m.keys()].filter(k => k.startsWith('perps:')).length, 0);
});
test('sol: expired nonce and a wrong or foreign domain are refused', async () => {
  const kp = await keypair(); const { perps, env } = solSetup({ [assetOf(80)]: coreAcc(kp.addr) });
  const a = await signIn(perps, env, kp); const k = 'perps-sol:' + a.n.nonce;
  env.NONCES.m.set(k, JSON.stringify({ ...JSON.parse(env.NONCES.m.get(k)), exp: Date.now() - 1 }));
  assert.equal(await status(() => a.res()), 401);
  assert.equal(await status(() => post(perps, env, '/perps/sol/nonce', { address: kp.addr }, { origin: 'https://evil.example' })), 401);
  assert.equal(await status(() => post(perps, env, '/perps/sol/nonce', { address: kp.addr }, {})), 401);
  const b = await signIn(perps, env, kp);
  assert.equal(await status(() => post(perps, env, '/perps/sol/token', { address: kp.addr, nonce: b.n.nonce, signature: 'A'.repeat(86) + '==' }, { origin: 'https://www.multisea.io' })), 401); // other allowed host: nonce is bound to multisea.io
  assert.equal(await status(() => post(perps, env, '/perps/sol/nonce', { address: 'abc' })), 400);
});
test('sol: signed in but not a holder (nothing, or only an escrowed Store copy) is 403 with no token', async () => {
  const kp = await keypair(); const none = solSetup({});
  assert.equal(await status(async () => (await signIn(none.perps, none.env, kp)).res()), 403);
  const esc = solSetup({ [assetOf(31)]: coreAcc(STORE) });
  assert.equal(await status(async () => (await signIn(esc.perps, esc.env, kp)).res()), 403);
  for (const t of [none, esc]) assert.equal([...t.env.NONCES.m.keys()].filter(k => k.startsWith('perps:')).length, 0);
});
test('sol: an RPC outage during sign-in is 503 and issues no token', async () => {
  const kp = await keypair(); const { perps, env } = solSetup({}, { fail: () => true });
  assert.equal(await status(async () => (await signIn(perps, env, kp)).res()), 503);
});
