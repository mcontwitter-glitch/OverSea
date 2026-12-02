import assert from 'node:assert/strict';
import { looksLikeImageBytes, looksLikeJsonText, readRemote, cacheKey, legacyCacheKey, makeListingImages } from '../src/listingimg.js';

assert.equal(looksLikeJsonText('{"image":"https://x"}'), true);
assert.equal(looksLikeJsonText('  [{"a":1}]'), true);
assert.equal(looksLikeJsonText('\xff\xd8\xff'), false);

const jpeg = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 16]);
const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
assert.equal(looksLikeImageBytes(jpeg), true);
assert.equal(looksLikeImageBytes(png), true);
assert.equal(looksLikeImageBytes(new TextEncoder().encode('{"name":"x"}')), false);

assert.equal(cacheKey('robinhood', '0xAbC', 445), 'nftimg:v2:robinhood:0xabc:445');
assert.equal(legacyCacheKey('robinhood', '0xAbC', 445), 'nftimg:robinhood:0xabc:445');

const metaUri = 'https://ordinals.com/content/meta445';
const imgUri = 'https://ordinals.com/content/img445';
const osImg = 'https://i2c.seadn.io/robinhood/foo.jpeg';
const metaBody = JSON.stringify({ name: 'Winnie-the-Pooh #12', image: imgUri });

const fetchImpl = async (url) => {
  if (url === metaUri) return new Response(metaBody, { status: 200, headers: { 'content-type': 'application/json' } });
  if (url === imgUri) return new Response(jpeg, { status: 200, headers: { 'content-type': 'image/jpeg' } });
  return new Response('no', { status: 404 });
};

const asMeta = await readRemote(metaUri, fetchImpl);
assert.equal(asMeta.kind, 'meta');
assert.equal(asMeta.image, imgUri);
assert.equal(asMeta.name, 'Winnie-the-Pooh #12');

const asImg = await readRemote(imgUri, fetchImpl);
assert.equal(asImg.kind, 'image');
assert.equal(asImg.image, imgUri);

// tokenURI that is JSON must never be used as the image, even when it does not end in .json
const encodeStr = (s) => {
  const b = Buffer.from(s);
  const off = Buffer.alloc(32); off.writeUInt32BE(32, 28);
  const len = Buffer.alloc(32); len.writeUInt32BE(b.length, 28);
  const pad = Buffer.alloc((32 - (b.length % 32)) % 32);
  return '0x' + Buffer.concat([off, len, b, pad]).toString('hex');
};
const kv = new Map();
const env = {
  COLLECTIONS: {
    get: async (k) => kv.get(k) || null,
    delete: async (k) => { kv.delete(k); },
    put: async (k, v) => { kv.set(k, v); },
  },
};
const { enrich, jsonFrom } = makeListingImages({
  chains: { robinhood: { openseaSlug: 'robinhood' } },
  lc: s => String(s).toLowerCase(),
  fetchImpl,
  rpcCall: async () => encodeStr(metaUri),
  osFetch: async () => new Response(JSON.stringify({ nft: { name: 'OS name', display_image_url: osImg, image_url: osImg } }), { status: 200 }),
});
const j = await jsonFrom(metaUri, fetchImpl);
assert.equal(j.image, imgUri);

const col = { deployments: [{ chain: 'robinhood', address: '0x8bd11d3ab533e911ac5dd2a628adb3507e4992fc' }] };
const rows = await enrich(env, col, [{ chain: 'robinhood', id: 445, image: osImg }], null);
assert.equal(rows[0].image, imgUri, 'must use metadata image, not the JSON tokenURI');
assert.notEqual(rows[0].image, metaUri);
assert.equal(rows[0].name, 'Winnie-the-Pooh #12');
assert.equal(rows[0].imageAlt, osImg);
assert.ok(kv.has('nftimg:v2:robinhood:0x8bd11d3ab533e911ac5dd2a628adb3507e4992fc:445'));
assert.equal(JSON.parse(kv.get('nftimg:v2:robinhood:0x8bd11d3ab533e911ac5dd2a628adb3507e4992fc:445')).image, imgUri);

// Cached v1 metadata-URL must be ignored (new key prefix) and re-resolved
const { enrich: enrich2 } = makeListingImages({
  chains: { robinhood: { openseaSlug: 'robinhood' } },
  lc: s => String(s).toLowerCase(),
  fetchImpl: async (url) => {
    if (url === metaUri) return new Response('timeout', { status: 504 }); // metadata fetch fails
    return new Response('no', { status: 404 });
  },
  rpcCall: async () => encodeStr(metaUri),
  osFetch: async () => new Response(JSON.stringify({ nft: { name: 'OS name', display_image_url: osImg, image_url: osImg } }), { status: 200 }),
});
const kv2 = new Map([['nftimg:robinhood:0x8bd11d3ab533e911ac5dd2a628adb3507e4992fc:919', JSON.stringify({ image: metaUri, name: '', at: 1 })]]);
const env2 = {
  COLLECTIONS: {
    get: async (k, _ty) => {
      const v = kv2.get(k); if (!v) return null;
      return _ty === 'json' ? JSON.parse(v) : v;
    },
    delete: async (k) => { kv2.delete(k); },
    put: async (k, v) => { kv2.set(k, v); },
  },
};
const rows2 = await enrich2(env2, col, [{ chain: 'robinhood', id: 919 }], null);
assert.equal(rows2[0].image, osImg, 'falls back to OpenSea when tokenURI JSON cannot be read');
assert.notEqual(rows2[0].image, metaUri);
assert.equal(rows2[0].name, 'OS name');

console.log('listingimg tests ok');
