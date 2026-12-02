// Live APE/USD conversion helpers. Run: node --test --experimental-strip-types tests/usd.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { unitRate, priceInUsd, priceInEth, bestFloor, mcapFromFloor, volumeText, USD_CACHE_MS } from '../src/usd.ts';

const live = { ETH: 1668, APE: 0.060227, BNB: 563, SOL: 140, stale: false };

test('cache TTL is at most 5 minutes', () => {
  assert.ok(USD_CACHE_MS <= 300_000);
});

test('APE converts with the APE/USD rate, never ETH/USD', () => {
  assert.equal(unitRate('APE', live), 0.060227);
  assert.equal(unitRate('WAPE', live), 0.060227);
  const usd = priceInUsd(160, 'APE', live);
  assert.ok(usd);
  assert.equal(+usd.toFixed(4), +(160 * 0.060227).toFixed(4));
  // Must not be 160 * ETH
  assert.ok(Math.abs(usd - 160 * live.ETH) > 1000);
});

test('priceInEth uses live APE/ETH, not a snapshot', () => {
  const pe = priceInEth(160, 'APE', live);
  assert.ok(pe);
  assert.equal(+pe.toFixed(8), +(160 * live.APE / live.ETH).toFixed(8));
  assert.equal(priceInEth(0.003, 'ETH', live), 0.003);
  assert.equal(priceInEth(0.77, 'USDG', live), 0.77 / live.ETH);
});

test('bestFloor compares APE and ETH in one list', () => {
  const fl = bestFloor([
    { price: 160, currency: 'APE', id: 3751 },
    { price: 0.003, currency: 'ETH', id: 1 },
  ], live);
  // 160 APE ≈ $9.64; 0.003 ETH ≈ $5.00, so ETH wins
  assert.equal(fl.id, 1);
  const apeOnly = bestFloor([{ price: 160, currency: 'APE', id: 3751 }], live);
  assert.equal(apeOnly.id, 3751);
  assert.ok(apeOnly.priceEth > 0);
});

test('legacy priceInEth(number) still ignores APE (callers should pass UsdRates)', () => {
  assert.equal(priceInEth(160, 'APE', live.ETH), null);
});

test('mcapFromFloor uses the floor currency USD rate', () => {
  assert.equal(mcapFromFloor(160, 'APE', 100, live), '$' + Math.round(160 * 0.060227 * 100).toLocaleString());
  assert.equal(mcapFromFloor(0.003, 'ETH', 8000, live), '$' + Math.round(0.003 * 1668 * 8000).toLocaleString());
  assert.equal(mcapFromFloor(160, 'APE', 100, null), '-');
});

test('volumeText does not relabel APE as ETH', () => {
  const { text, usd } = volumeText([
    { volume: 16, volume_symbol: 'ETH' },
    { volume: 200, volume_symbol: 'APE' },
  ], live);
  assert.ok(text.includes('16 ETH'));
  assert.ok(text.includes('200 APE'));
  assert.ok(!text.endsWith('ETH') || text.includes('APE'));
  assert.equal(+usd.toFixed(2), +(16 * 1668 + 200 * 0.060227).toFixed(2));
});
