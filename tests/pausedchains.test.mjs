// Per-chain pause switch in /bridge.json (`pausedChains`). Re-enable a chain by deleting its key.
// Run: node --test --experimental-strip-types tests/pausedchains.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { pausedChains, chainPaused } from '../src/bridgeflag.ts';

const LABEL = 'ApeChain has paused bridges';
const cfg = { pausedChains: { apechain: LABEL } };

test('apechain is paused with the exact label; other chains stay live', () => {
  assert.equal(chainPaused('apechain', cfg), LABEL);
  assert.equal(chainPaused('base', cfg), '');
  assert.equal(chainPaused('ethereum', cfg), '');
  assert.equal(chainPaused('robinhood', cfg), '');
  assert.equal(chainPaused('bnb', cfg), '');
});

test('removing the key re-enables the chain', () => {
  const live = { pausedChains: { apechain: LABEL } };
  delete live.pausedChains.apechain;
  assert.equal(chainPaused('apechain', live), '');
  assert.deepEqual(pausedChains(live), {});
});

test('missing or empty pausedChains is a no-op', () => {
  assert.deepEqual(pausedChains({}), {});
  assert.deepEqual(pausedChains({ pausedChains: {} }), {});
  assert.deepEqual(pausedChains({ pausedChains: null }), {});
  assert.equal(chainPaused('apechain', null), '');
  assert.equal(chainPaused('apechain', { pausedChains: { apechain: '' } }), '');
});

const onDisk = new URL('../public/bridge.json', import.meta.url);
test('public/bridge.json carries the pause when present (gitignored local/prod config)', { skip: !existsSync(onDisk) }, () => {
  const file = JSON.parse(readFileSync(onDisk, 'utf8'));
  assert.equal(chainPaused('apechain', file), LABEL);
  assert.equal(chainPaused('base', file), '');
});
