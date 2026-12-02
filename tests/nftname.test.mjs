// NFT display names: add "Token N" only when the metadata name does not already end with that id.
// Run: node --test --experimental-strip-types tests/nftname.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { nameEndsWithId, nftTitle, nftNameHtml } from '../src/nftname.ts';

test('Winnie reused metadata gets the real token id', () => {
  assert.equal(nameEndsWithId('Winnie-the-Pooh #14', 529), false);
  assert.equal(nftTitle('Winnie-the-Pooh #14', 529), 'Winnie-the-Pooh #14 · Token 529');
  assert.equal(nftTitle('Winnie-the-Pooh #14', 535), 'Winnie-the-Pooh #14 · Token 535');
  assert.match(nftNameHtml('Winnie-the-Pooh #14', 529), /Winnie-the-Pooh #14<span class="nfttid">Token 529<\/span>/);
});

test('name that already ends with the same id is left alone', () => {
  assert.equal(nameEndsWithId('Claymons #123', 123), true);
  assert.equal(nftTitle('Claymons #123', 123), 'Claymons #123');
  assert.equal(nftNameHtml('Claymons #123', 123), 'Claymons #123');
  assert.equal(nftTitle("Island's #5", 5), "Island's #5");
  assert.equal(nftTitle('LIL FOOT #3751', 3751), 'LIL FOOT #3751');
  assert.equal(nftTitle('#42', 42), '#42');
  assert.equal(nftTitle('Winnie-the-Pooh #14', 14), 'Winnie-the-Pooh #14');
});

test('leading zeros still count as the same number; a longer suffix does not', () => {
  assert.equal(nameEndsWithId('Foo #014', 14), true);
  assert.equal(nftTitle('Foo #014', 14), 'Foo #014');
  assert.equal(nameEndsWithId('Foo #140', 14), false);
  assert.equal(nftTitle('Foo #140', 14), 'Foo #140 · Token 14');
});

test('missing name falls back to #id without a second Token label', () => {
  assert.equal(nftTitle('', 7), '#7');
  assert.equal(nftTitle(null, 7), '#7');
  assert.equal(nftNameHtml('', 7), '#7');
});

test('HTML escapes the metadata name', () => {
  assert.equal(nftNameHtml('<b>X</b> #1', 2), '&lt;b&gt;X&lt;/b&gt; #1<span class="nfttid">Token 2</span>');
});
