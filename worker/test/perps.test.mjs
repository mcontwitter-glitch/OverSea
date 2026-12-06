// Perps gate: Island holder check + token-gated app file. Run: node --test test/perps.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { makePerps } from '../src/perps.js';
const CFG = JSON.parse(fs.readFileSync(new URL('../../config/collections.json', import.meta.url)));
const lc = s => String(s || '').toLowerCase();
const bad = (m, s = 400) => { throw Object.assign(new Error(m), { status: s }); };
const ADDR = /^0x[0-9a-fA-F]{40}$/;
const IS = CFG.collections.find(c => c.slug === 'multi-islands');
const HOLDER = '0x00000000000000000000000000000000000000a1', OTHER = '0x00000000000000000000000000000000000000b2';
const kv = () => { const m = new Map(); return { m, async get(k, t) {
  const v = m.get(k); if (v == null) return null;
  if (t === 'json') return JSON.parse(typeof v === 'string' ? v : new TextDecoder().decode(v));
  if (t === 'stream') return new Response(v).body;
  if (t === 'arrayBuffer') {
    if (v instanceof ArrayBuffer) return v;
    if (ArrayBuffer.isView(v)) return v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength);
    return new TextEncoder().encode(String(v)).buffer;
  }
  return v;
}, async put(k, v) { m.set(k, v); }, async delete(k) { m.delete(k); } }; };
function setup({ balances = {}, failChains = [] } = {}) {
  const env = { NONCES: kv(), COLLECTIONS: kv() };
  env.COLLECTIONS.m.set('perps:app', '<html>SECRET PERPS APP</html>');
  const rpcFanout = async (chain, payload) => {
    const k = Object.keys(CFG.chains).find(x => CFG.chains[x] === chain);
    if (failChains.includes(k)) throw new Error('rpc down');
    const who = lc('0x' + payload.params[0].data.slice(-40));
    return { result: '0x' + BigInt(balances[`${k}:${who}`] || 0).toString(16).padStart(64, '0') };
  };
  let session = null;
  const requireSession = async () => { if (!session) bad('sign in with your wallet first', 401); return session; };
  const perps = makePerps({ CFG, lc, bad, ADDR, requireSession, rpcFanout });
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
  assert.match(g.headers.get('cache-control'), /private, max-age=3600/);
  assert.equal(g.headers.get('content-encoding'), null);
  const et = g.headers.get('etag'); assert.ok(et);
  const g304 = await call(perps, env, 'GET', '/perps/app/' + t); // same isolate cache
  // if-none-match 304
  const inm = await perps(new Request('https://api.multisea.io/perps/app/' + t, { method: 'GET', headers: { 'if-none-match': et } }), env, new URL('https://api.multisea.io/perps/app/' + t), ['perps','app',t], 'GET');
  assert.equal(inm.status, 304);
  assert.equal((await call(perps, env, 'HEAD', '/perps/app/' + t)).status, 200);
  env.NONCES.m.delete('perps:' + t); // KV TTL expiry
  assert.equal(await status(() => call(perps, env, 'GET', '/perps/app/' + t)), 401);
});
test('gate: other paths under /perps are not found', async () => {
  const { perps, env } = setup();
  assert.equal(await status(() => call(perps, env, 'GET', '/perps/token')), 404);
  assert.equal(await status(() => call(perps, env, 'GET', '/perps/x/y/z')), 404);
});

test('gate: gzipped app is served with content-encoding gzip and unauthenticated still 401', async () => {
  const { gzipSync } = await import('node:zlib');
  const { perps, env, as } = setup({ balances: { [`base:${HOLDER}`]: 1 } });
  const raw = '<html>GZIPPED SECRET</html>';
  env.COLLECTIONS.m.set('perps:app', gzipSync(Buffer.from(raw)));
  as(HOLDER);
  const r = await call(perps, env, 'POST', '/perps/token'); const t = (await r.json()).url.split('/').pop();
  const g = await call(perps, env, 'GET', '/perps/app/' + t);
  assert.equal(g.status, 200);
  assert.equal(g.headers.get('content-encoding'), 'gzip');
  const { gunzipSync } = await import('node:zlib');
  assert.equal(gunzipSync(Buffer.from(await g.arrayBuffer())).toString(), raw);
  assert.equal(await status(() => call(perps, env, 'GET', '/perps/app/' + 'b'.repeat(64))), 401);
});
