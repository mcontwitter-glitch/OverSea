// List / Cancel / Buy button state + Seaport 1.6 typed data for MultiSea listings.
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseUnits } from 'viem';
import { holderOnChain, listSupport, sellBtnState, sellBtnHtml, mergeListingRows, cheapestByKey, buyable } from '../src/sellui.ts';
import { buildListing, orderTypedData, splitPrice, ZERO, ZERO32 } from '../src/seaorder.ts';

const me = '0x51a0cE4B5281C1f140855369b9204bb0A0F61100';
const other = '0x1111111111111111111111111111111111111111';
const loc = { chain: 'robinhood', owner: me, also: [{ chain: 'base', owner: me }] };
const listed = { chain: 'robinhood', id: 1, price: 0.08, currency: 'ETH', seller: me, source: 'multisea', orderHash: '0x' + 'ab'.repeat(32) };
const support = { robinhood: { chainId: 4663, native: 'ETH' }, base: { chainId: 8453, native: 'ETH' }, ethereum: { chainId: 1, native: 'ETH' } };

test('holderOnChain: owner on native and on a bridged mirror, not a bystander', () => {
  assert.equal(holderOnChain(loc, 'robinhood', me), true);
  assert.equal(holderOnChain(loc, 'base', me), true);
  assert.equal(holderOnChain(loc, 'ethereum', me), false);
  assert.equal(holderOnChain(loc, 'robinhood', other), false);
  assert.equal(holderOnChain(loc, 'robinhood', null), false);
  assert.equal(holderOnChain(undefined, 'robinhood', me), false);
  // someone else holds the mirror
  const split = { chain: 'robinhood', owner: '0xescrow', also: [{ chain: 'base', owner: other }] };
  assert.equal(holderOnChain(split, 'base', me), false);
  assert.equal(holderOnChain(split, 'base', other), true);
});

test('sellBtnState: List for the owner, Cancel (with price) when they listed, hidden for non-owners unless there is a buyable listing', () => {
  const ok = { ok: true };
  assert.deepEqual(sellBtnState({ me, ownsOnChain: true, support: ok }), { kind: 'list' });
  assert.deepEqual(sellBtnState({ me, ownsOnChain: true, listing: listed, support: ok }), { kind: 'cancel', price: 0.08, currency: 'ETH' });
  assert.equal(sellBtnState({ me: other, ownsOnChain: false, listing: listed, support: ok, osSlug: null }).kind, 'buy');
  assert.equal(sellBtnState({ me: other, ownsOnChain: false, support: ok }).kind, 'hidden');
  assert.equal(sellBtnState({ me: null, ownsOnChain: false, listing: listed, support: ok }).kind, 'buy');
  const no = listSupport('abstract', support);
  assert.equal(no.ok, false);
  assert.match(no.reason, /can’t be listed|aren’t available/i);
  assert.equal(sellBtnState({ me, ownsOnChain: true, support: no }).kind, 'unsupported');
  assert.equal(listSupport('base', support).ok, true);
});

test('sellBtnHtml: Cancel includes the price; unsupported shows a reason, not a button', () => {
  const cancel = sellBtnHtml({ kind: 'cancel', price: 0.08, currency: 'ETH' }, 'robinhood:1', '', n => String(n));
  assert.match(cancel, /data-cancel="robinhood:1"/);
  assert.match(cancel, /Cancel listing · 0.08 ETH/);
  assert.match(sellBtnHtml({ kind: 'list' }, 'robinhood:1'), /data-sell="robinhood:1"/);
  assert.match(sellBtnHtml({ kind: 'buy' }, 'robinhood:1'), /data-buy="robinhood:1"/);
  const na = sellBtnHtml({ kind: 'unsupported', reason: 'This token can’t be listed on this chain. MultiSea listings aren’t available here.' }, 'x:1');
  assert.doesNotMatch(na, /data-sell|data-cancel|data-buy/);
  assert.match(na, /can’t be listed/);
});

test('mergeListingRows + cheapestByKey + buyable: MultiSea listings are buyable without an OpenSea slug', () => {
  const rows = mergeListingRows(
    [{ chain: 'base', id: 1, price: 1, currency: 'ETH', seller: other, orderHash: '0xos' }],
    [{ chain: 'robinhood', id: 2, price: 0.5, currency: 'ETH', seller: other, orderHash: '0xms' }],
  );
  assert.equal(rows[0].source, 'opensea');
  assert.equal(rows[1].source, 'multisea');
  const map = cheapestByKey([
    { chain: 'robinhood', id: 2, price: 0.8, currency: 'ETH', source: 'opensea' },
    { chain: 'robinhood', id: 2, price: 0.5, currency: 'ETH', source: 'multisea', orderHash: '0xms' },
  ]);
  assert.equal(map.get('robinhood:2')?.price, 0.5);
  assert.equal(buyable(rows[1], null), true);
  assert.equal(buyable(rows[0], null), true); // tagged opensea
  assert.equal(buyable(undefined, 'ethereum'), false);
});

test('buildListing + orderTypedData: 0.5% MultiSea fee, no zone, no conduit, Seaport 1.6', () => {
  const feeWallet = '0x25411039F77529A543344603bD8acdd65fABA4d0';
  const token = '0x1170EcBFdCeC893c6f8D2c9f11c491D387582f9a';
  const price = parseUnits('0.08', 18);
  const fees = [{ recipient: feeWallet, bps: 50, required: true, kind: 'multisea', ceil: true }];
  const { seller, parts } = splitPrice(price, fees);
  assert.equal(parts[0].amount, (price * 50n + 9999n) / 10000n);
  assert.equal(seller + parts[0].amount, price);
  const order = buildListing({
    offerer: me, token, id: 1, priceWei: price, fees, conduitKey: ZERO32, counter: 0n, now: 1_700_000_000, duration: 7 * 86400, salt: 1n,
  });
  assert.equal(order.zone, ZERO);
  assert.equal(order.conduitKey, ZERO32);
  assert.equal(order.orderType, 0); // FULL_OPEN
  assert.equal(order.offer[0].token, token.toLowerCase());
  assert.equal(order.offer[0].identifierOrCriteria, '1');
  assert.equal(order.offer[0].itemType, 2);
  assert.equal(order.consideration[0].recipient, me.toLowerCase());
  assert.equal(order.consideration[1].recipient, feeWallet.toLowerCase());
  assert.equal(order.consideration[1].startAmount, parts[0].amount.toString());
  const td = orderTypedData(4663, '0x0000000000000068F116a894984e2DB1123eB395', order);
  assert.equal(td.domain.name, 'Seaport');
  assert.equal(td.domain.version, '1.6');
  assert.equal(td.domain.chainId, 4663);
  assert.equal(td.primaryType, 'OrderComponents');
  assert.ok(td.message.consideration);
  assert.equal('totalOriginalConsiderationItems' in td.message, false);
});
