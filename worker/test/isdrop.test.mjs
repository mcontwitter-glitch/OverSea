// Launchpad isDrop check: RPC failures must not read as "not a drop". Run: node --test test/isdrop.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { checkDropOnChain } from '../src/isdrop.js';
import { makeLaunchpad } from '../src/launchpad.js';
const CFG = JSON.parse(fs.readFileSync(new URL('../../config/collections.json', import.meta.url)));
const LP0 = JSON.parse(fs.readFileSync(new URL('../../config/launchpad.json', import.meta.url)));
const RH = CFG.chains.robinhood, BASE = CFG.chains.base;
const RH_F = LP0.factories.robinhood, BASE_F = LP0.factories.base;
const RH_DROP = '0xe8c38b5dfd5be5384bdde436bc799a7404c71951', BASE_DROP = '0x84961f928c1c25e2919ccfea1e9b0efcbb20c949';
const RAND = '0x000000000000000000000000000000000000dEaD';
const T = '0x' + '0'.repeat(63) + '1', F = '0x' + '0'.repeat(64);
const resp = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => { if (body === undefined) throw new Error('not json'); return body; } });
const sel = body => JSON.parse(body).params[0].data.slice(0, 10);

test('live: real drops on Robinhood and Base read true', async () => {
  assert.equal(await checkDropOnChain(RH, RH_F, RH_DROP), true);
  assert.equal(await checkDropOnChain(BASE, BASE_F, BASE_DROP), true);
});
test('live: a non-drop address reads false', async () => {
  assert.equal(await checkDropOnChain(RH, RH_F, RAND), false);
  assert.equal(await checkDropOnChain(BASE, BASE_F, RAND), false);
});
test('live: Robinhood still verifies when its official RPC returns 403 (fallbacks answer)', async () => {
  const hit = [];
  const f = async (u, o) => { hit.push(u); if (u === RH.rpc) return resp(403); return fetch(u, o); };
  assert.equal(await checkDropOnChain(RH, RH_F, RH_DROP, { fetchImpl: f }), true);
  assert.ok(hit.includes(RH.rpc));
});
test('simulated: first RPC 403 / timeout / JSON-RPC error, fallback answers -> definitive result', async () => {
  const urls = ['https://a.example', 'https://b.example', 'https://c.example'];
  const cfg = { rpc: urls[0], rpcs: urls };
  const f = async (u, o) => {
    if (u === urls[0]) return resp(403);
    if (u === urls[1]) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    if (sel(o.body) === '0xd7cff6ed') return resp(200, { jsonrpc: '2.0', id: 1, result: T });
    return resp(200, { jsonrpc: '2.0', id: 1, error: { code: 3, message: 'execution reverted' } });
  };
  assert.equal(await checkDropOnChain(cfg, RH_F, RH_DROP, { fetchImpl: f }), true);
  const g = async (u, o) => u !== urls[2] ? resp(200, { error: { code: -32005, message: 'rate limit' } }) : resp(200, { result: F });
  assert.equal(await checkDropOnChain(cfg, RH_F, RAND, { fetchImpl: g }), false);
});
test('simulated: every RPC fails -> \'error\' (retried once), never false', async () => {
  const urls = ['https://a.example', 'https://b.example'];
  let n = 0;
  const f = async () => { n++; return resp(403); };
  assert.equal(await checkDropOnChain({ rpcs: urls }, RH_F, RH_DROP, { fetchImpl: f }), 'error');
  assert.equal(n, urls.length * 2); // 2 rounds over the list
  assert.equal(await checkDropOnChain({ rpcs: urls }, RH_F, RH_DROP, { fetchImpl: async () => { throw new Error('network'); } }), 'error');
  assert.equal(await checkDropOnChain({ rpcs: urls }, RH_F, RH_DROP, { fetchImpl: async () => resp(200, { error: { code: -32603, message: 'internal error' } }) }), 'error');
  assert.equal(await checkDropOnChain({ rpcs: urls }, RH_F, RH_DROP, { fetchImpl: async () => resp(503, undefined) }), 'error');
});
test('simulated: isDrop false but isPacks unverifiable -> \'error\'', async () => {
  const f = async (u, o) => sel(o.body) === '0xd7cff6ed' ? resp(200, { result: F }) : resp(403);
  assert.equal(await checkDropOnChain({ rpcs: ['https://a.example'] }, RH_F, RAND, { fetchImpl: f }), 'error');
});
test('simulated: timeout counts as failure', async () => {
  const f = (u, o) => new Promise((_, rej) => o.signal.addEventListener('abort', () => rej(Object.assign(new Error('x'), { name: 'AbortError' }))));
  assert.equal(await checkDropOnChain({ rpcs: ['https://a.example'] }, RH_F, RH_DROP, { fetchImpl: f, timeoutMs: 50 }), 'error');
});

// /launchpad/deployed maps the tri-state to 200 / 400 / 503
test('/launchpad/deployed: true -> ok, false -> 400 not a drop, error -> 503 retryable', async () => {
  const lc = s => String(s || '').toLowerCase();
  class HttpError extends Error { constructor(s, m) { super(m); this.status = s; } }
  const bad = (m, s = 400) => { throw new HttpError(s, m); };
  const creator = '0x' + 'ab'.repeat(20);
  for (const [v, want] of [[true, 200], [false, 400], ['error', 503]]) {
    const m = new Map();
    const K = { async get(k, t) { const x = m.get(k); return x == null ? null : t === 'json' ? JSON.parse(x) : x; }, async put(k, x) { m.set(k, String(x)); }, async delete(k) { m.delete(k); }, async list() { return { keys: [] }; } };
    m.set('ldrop:t-drop', JSON.stringify({ slug: 't-drop', name: 'T', submitter: creator, chains: ['robinhood'], status: 'approved', deployments: [] }));
    const L = makeLaunchpad({ LP: LP0, chains: CFG.chains, lc, bad, ADDR: /^0x[0-9a-fA-F]{40}$/, admins: () => [], requireSession: async () => ({ address: creator }), isDropOnChain: async () => v, now: () => 1_800_000_000_000 });
    const b = { chain: 'robinhood', address: RH_DROP };
    let status = 200, msg = '';
    try { await L.handle({ json: async () => b }, { COLLECTIONS: K }, null, ['launchpad', 'deployed', 't-drop'], 'POST', async () => b); } catch (e) { status = e.status; msg = e.message; }
    assert.equal(status, want, String(v));
    if (want === 400) assert.match(msg, /address is not a MultiSea launchpad drop on robinhood/);
    if (want === 503) assert.equal(msg, 'could not verify drop on robinhood right now (RPC error) — tap again to retry');
    if (want !== 200) assert.equal(JSON.parse(m.get('ldrop:t-drop')).deployments.length, 0);
  }
});
