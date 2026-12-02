// Live USD rates: cache ≤5 min, CoinGecko then Coinbase, last-good stale fallback, no hardcoded price.
// Run: node --test test/rates.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { RATES_TTL_SEC, RATES_KV, fetchLiveRates, getRates, handleRates } from '../src/rates.js';

test('TTL is at most 5 minutes and the cache key is versioned', () => {
  assert.ok(RATES_TTL_SEC <= 300);
  assert.equal(RATES_KV, 'cache:usd-rates:v1');
});

test('CoinGecko apecoin is used when it answers', async () => {
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('coingecko.com')) return new Response(JSON.stringify({ ethereum: { usd: 1668 }, apecoin: { usd: 0.060227 }, binancecoin: { usd: 563 }, solana: { usd: 140 } }), { headers: { 'content-type': 'application/json' } });
    throw new Error('unexpected ' + u);
  };
  try {
    const r = await fetchLiveRates();
    assert.equal(r.APE, 0.060227);
    assert.equal(r.ETH, 1668);
    assert.equal(r.source, 'coingecko');
    assert.equal(r.stale, false);
  } finally { globalThis.fetch = real; }
});

test('Coinbase is the fallback when CoinGecko fails', async () => {
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('coingecko.com')) throw new Error('blocked');
    const m = u.match(/prices\/(\w+)-USD/);
    const px = { ETH: '1668', APE: '0.06074', BNB: '563', SOL: '140' };
    return new Response(JSON.stringify({ data: { amount: px[m[1]], base: m[1], currency: 'USD' } }));
  };
  try {
    const r = await fetchLiveRates();
    assert.equal(r.APE, 0.06074);
    assert.equal(r.source, 'coinbase');
  } finally { globalThis.fetch = real; }
});

test('fresh cache is reused; stale last-good is marked; no hardcoded number if empty', async () => {
  const now = Math.floor(Date.now() / 1000);
  const store = new Map();
  const env = { COLLECTIONS: { get: async (k, t) => { const v = store.get(k); return t === 'json' && v ? JSON.parse(v) : v ?? null; }, put: async (k, v) => { store.set(k, v); } } };
  const cached = { USD: 1, ETH: 1668, APE: 0.060227, BNB: 563, SOL: 140, source: 'coingecko', at: now - 10, stale: false };
  store.set(RATES_KV, JSON.stringify(cached));
  const real = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('offline'); };
  try {
    const hit = await getRates(env);
    assert.equal(hit.APE, 0.060227);
    assert.equal(hit.stale, false);

    store.set(RATES_KV, JSON.stringify({ ...cached, at: now - 400 }));
    const stale = await getRates(env);
    assert.equal(stale.APE, 0.060227);
    assert.equal(stale.stale, true);
    assert.match(stale.source, /stale/);

    store.clear();
    await assert.rejects(() => getRates(env), /rates/);
  } finally { globalThis.fetch = real; }
});

test('GET /rates returns APE and a short cache-control', async () => {
  const now = Math.floor(Date.now() / 1000);
  const env = { COLLECTIONS: { get: async () => ({ USD: 1, ETH: 1668, APE: 0.060227, BNB: 563, SOL: 140, source: 'coingecko', at: now, stale: false }), put: async () => {} } };
  const res = await handleRates(new Request('https://api.multisea.io/rates'), env, new URL('https://api.multisea.io/rates'));
  assert.equal(res.status, 200);
  const j = await res.json();
  assert.equal(j.APE, 0.060227);
  assert.equal(j.ETH, 1668);
  const cc = res.headers.get('cache-control') || '';
  const max = +((cc.match(/s-maxage=(\d+)/) || cc.match(/max-age=(\d+)/) || [])[1] || 9999);
  const staleErr = +((cc.match(/stale-if-error=(\d+)/) || [])[1] || 0);
  assert.ok(max <= 60, cc);
  assert.ok(staleErr <= 300, cc);
});
