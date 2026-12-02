import assert from 'node:assert/strict';
import { nftImgFallback, imgAltList, imageSrc, ipfsPath } from '../src/datauri.ts';

const cid = 'bafybeihnbmzlng7gaximmptjp5fqyr2wrzbautbchzontiqu6z3pr26agu'.replace('mm','m');
// use a known valid CID pattern
const real = 'bafybeihnbmzlng7gaximwptjp5fqyr2wrzbautbchzontiqu6z3pr26agu';
assert.equal(ipfsPath('ipfs://' + real), real);
assert.equal(imageSrc('https://ordinals.com/content/abc'), 'https://ordinals.com/content/abc');
assert.equal(imageSrc('ipfs://' + real, 'https://api.multisea.io'), 'https://api.multisea.io/img/ipfs/' + real);

function el(init) {
  const d = { ...init.dataset };
  const node = {
    dataset: d,
    _src: init.src || '',
    get src() { return this._src; },
    set src(v) { this._src = v; },
    get currentSrc() { return this._src; },
    classList: { add(c) { node.cls = (node.cls || new Set()).add(c); } },
    onerror: init.onerror || (() => {}),
    getAttribute: (k) => (k === 'src' ? node.src : null),
  };
  return node;
}

const img = el({
  src: 'https://ordinals.com/content/meta',
  dataset: {
    img: 'https://ordinals.com/content/meta',
    imgApi: 'https://api.multisea.io',
    imgAlt: 'https://i2c.seadn.io/foo.jpeg',
    imgResolve: 'https://api.multisea.io/img/nft/robinhood/0xabc/445',
  },
});
assert.deepEqual(imgAltList(img), ['https://i2c.seadn.io/foo.jpeg']);
nftImgFallback(img);
assert.equal(img.src, 'https://i2c.seadn.io/foo.jpeg');
nftImgFallback(img);
assert.equal(img.src, 'https://api.multisea.io/img/nft/robinhood/0xabc/445');
nftImgFallback(img);
assert.equal(img.cls.has('broken'), true);

console.log('datauri tests ok');
