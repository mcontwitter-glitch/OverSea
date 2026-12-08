// Community collection page: the Worker record -> the shapes src/collection.ts reads.
import test from 'node:test';
import assert from 'node:assert/strict';
import { canBridgeRec, rangeOf, colFromRecord, emptySummary, applyStats } from '../src/dyncore.ts';

const ohmies = { slug: 'ohmies', name: 'Ohmies', idStart: 1, idEnd: 528, supply: 528, source: undefined,
  deployments: [{ chain: 'robinhood', address: '0xaa' }, { chain: 'base', address: '0xbb', mirror: true }, { chain: 'solana', address: 'So1' }],
  escrow: [{ chain: 'robinhood', address: '0xe1', label: 'Esc' }, { chain: 'solana', address: 'So2' }] };

test('rangeOf: record range, supply-only record, chain supply, unknown', () => {
  assert.deepEqual(rangeOf(ohmies), { idStart: 1, idEnd: 528, supply: 528 });
  assert.deepEqual(rangeOf({ supply: 100 }), { idStart: 1, idEnd: 100, supply: 100 });
  assert.deepEqual(rangeOf({ idStart: 0, idEnd: 9 }), { idStart: 0, idEnd: 9, supply: 10 });
  assert.deepEqual(rangeOf({}, 77), { idStart: 1, idEnd: 77, supply: 77 });
  assert.deepEqual(rangeOf({}), { idStart: 1, idEnd: 0, supply: 0 });
});

test('colFromRecord keeps only chains the site has config for, and labels escrows', () => {
  const c = colFromRecord(ohmies, rangeOf(ohmies));
  assert.deepEqual(c.deployments.map(d => d.chain), ['robinhood', 'base']);
  assert.deepEqual(c.escrow, [{ label: 'Esc', chain: 'robinhood', address: '0xe1' }]);
  assert.equal(c.standard, 'ERC-8004'); assert.equal(c.supply, 528); // Ohmies header label (display only)
  assert.equal(colFromRecord({ ...ohmies, slug: 'claymons-dd97cd' }, rangeOf(ohmies)).standard, 'ERC721'); assert.equal(c.idEnd, 528); assert.ok(c.ipfsGateways.length);
  assert.equal(colFromRecord({ slug: 'x', deployments: [{ chain: 'base', address: '0x1' }], escrow: [{ chain: 'base', address: '0x2' }] }, rangeOf({})).escrow[0].label, 'MultiSea bridge escrow');
});

test('canBridgeRec', () => {
  assert.equal(canBridgeRec({ source: 'bridge-listing' }), true);
  assert.equal(canBridgeRec({ source: 'launchpad' }), true);
  assert.equal(canBridgeRec(ohmies), true);
  assert.equal(canBridgeRec({ deployments: [{ chain: 'base' }], escrow: [{ chain: 'base' }] }), false);
  assert.equal(canBridgeRec(null), false);
});

test('applyStats: volume by currency (never APE as ETH), per-chain volume, owners', () => {
  const s = emptySummary();
  const owners = applyStats(s, { robinhood: { volume: 4.5, volume_symbol: 'ETH', sales: 3, num_owners: 10 }, apechain: { volume: 100, volume_symbol: 'WAPE', sales: 1, num_owners: 2 }, base: { volume: 0, volume_symbol: 'ETH', num_owners: 1 } });
  assert.equal(owners, 13);
  assert.deepEqual(s.volume, { ETH: 4.5, APE: 100 });
  assert.deepEqual(s.perChain.robinhood.volume, { ETH: 4.5 }); assert.equal(s.perChain.robinhood.sales, 3);
  assert.deepEqual(s.perChain.base.volume, {});
  assert.equal(s.perChain.robinhood.ok, false); // flips to true once live owners are read
  assert.equal(s.listingsAvailable, true);
});
