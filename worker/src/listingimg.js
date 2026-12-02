// Attach image (and name) to OpenSea listings for dyn collection pages.
// Lookup order per token: KV cache, tokenURI metadata (or the URI itself when it is an image), then OpenSea.
// Images are cached in KV for 14 days so later listing fetches do not hit OpenSea again.
// Cached and returned URLs for IPFS are rewritten to /img/ipfs/ (gateway fallback + edge cache).
// Empty images and non-image URLs (e.g. JSON metadata at tokenURI) are never cached as images.
import { kput } from './kvput.js';
import { GATEWAYS, ipfsPath, publicImage } from './ipfsimg.js';

const TTL = 14 * 24 * 3600;
const OS_BUDGET = 12; // leave room in the 60/min OpenSea budget for the listings pages themselves
const CONCURRENCY = 10;
const CACHE_VER = 'v2';
const FETCH_HEADERS = { 'user-agent': 'MultiSea/1 (nft-meta)', accept: 'application/json,image/*,*/*' };
const ipfs = (u) => publicImage(u);

export function cacheKey(chain, contract, id, lc = (s) => String(s || '').toLowerCase()) {
  return `nftimg:${CACHE_VER}:${chain}:${lc(contract)}:${id}`;
}
/** Older key (pre-v2). Kept so a deploy can delete bad entries that stored metadata URLs as images. */
export function legacyCacheKey(chain, contract, id, lc = (s) => String(s || '').toLowerCase()) {
  return `nftimg:${chain}:${lc(contract)}:${id}`;
}

export function looksLikeImageBytes(buf) {
  if (!buf || buf.length < 4) return false;
  const b = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return true; // JPEG
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return true; // PNG
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return true; // GIF
  if (b[0] === 0x42 && b[1] === 0x4d) return true; // BMP
  if (b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return true; // WEBP
  const head = new TextDecoder().decode(b.slice(0, 16));
  if (head.includes('ftypavif') || head.includes('ftypavis') || head.includes('ftypheic') || head.includes('ftypmif1')) return true;
  const text = new TextDecoder().decode(b.slice(0, 256)).trimStart();
  if (text.startsWith('<svg') || text.startsWith('<?xml')) return /<svg/i.test(text);
  return false;
}

export function looksLikeJsonText(text) {
  const s = String(text || '').trimStart();
  return s.startsWith('{') || s.startsWith('[');
}

function decodeString(hex) {
  try {
    const h = String(hex || '').replace(/^0x/, ''); if (h.length < 128) return '';
    const off = parseInt(h.slice(0, 64), 16) * 2, len = parseInt(h.slice(off, off + 64), 16); if (!len || len > 100000) return '';
    const b = h.slice(off + 64, off + 64 + len * 2);
    return new TextDecoder().decode(Uint8Array.from(b.match(/../g).map(x => parseInt(x, 16))));
  } catch { return ''; }
}

/** Fetch a tokenURI (or metadata image URL) and classify it as JSON metadata or a real image. Never treat JSON as an image. */
export async function readRemote(uri, fetchImpl = fetch) {
  if (!uri) return null;
  try {
    if (uri.startsWith('data:application/json;base64,')) {
      const meta = JSON.parse(atob(uri.slice(29)));
      return { kind: 'meta', meta, image: ipfs(meta.image || meta.image_url || ''), name: meta.name || '' };
    }
    if (uri.startsWith('data:application/json')) {
      const meta = JSON.parse(decodeURIComponent(uri.slice(uri.indexOf(',') + 1)));
      return { kind: 'meta', meta, image: ipfs(meta.image || meta.image_url || ''), name: meta.name || '' };
    }
    if (uri.startsWith('data:image/')) return { kind: 'image', image: uri, name: '' };
    const path = String(uri).replace(/^ipfs:\/\//, '').replace(/^https?:\/\/[^/]+\/ipfs\//, '');
    const urls = /^https?:\/\//.test(uri) && !/\/ipfs\//.test(uri)
      ? [uri]
      : [/\/ipfs\//.test(uri) ? uri : null, ...GATEWAYS.map(g => g + path)].filter(Boolean);
    for (const u of urls) {
      try {
        const r = await fetchImpl(u, { headers: FETCH_HEADERS, signal: AbortSignal.timeout(10000) });
        if (!r.ok) continue;
        const t = (r.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
        const buf = new Uint8Array(await r.arrayBuffer());
        if (looksLikeJsonText(new TextDecoder().decode(buf.slice(0, 8))) || /json/.test(t)) {
          try {
            const meta = JSON.parse(new TextDecoder().decode(buf));
            if (meta && typeof meta === 'object') {
              return { kind: 'meta', meta, image: ipfs(meta.image || meta.image_url || ''), name: meta.name || '', url: u };
            }
          } catch { continue; }
        }
        if ((t.startsWith('image/') && !/json/.test(t)) || looksLikeImageBytes(buf) || t === 'application/octet-stream') {
          return { kind: 'image', image: /^https?:\/\//.test(uri) && !/\/ipfs\//.test(uri) ? uri : publicImage(uri) || u, name: '' };
        }
      } catch {}
    }
  } catch {}
  return null;
}

async function jsonFrom(uri, fetchImpl) {
  const rec = await readRemote(uri, fetchImpl);
  return rec?.kind === 'meta' ? rec.meta : null;
}

async function pool(items, n, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) || 0 }, async () => {
    for (;;) { const j = i++; if (j >= items.length) return; out[j] = await fn(items[j], j); }
  }));
  return out;
}

export function makeListingImages({ chains, lc, osFetch, rpcCall, fetchImpl = fetch }) {
  const keyOf = (chain, contract, id) => cacheKey(chain, contract, id, lc);

  async function fromOS(env, chain, contract, id) {
    const os = chains[chain]?.openseaSlug; if (!os) return null;
    const r = await osFetch(env, `/chain/${os}/contract/${contract}/nfts/${id}`, { signal: AbortSignal.timeout(8000) });
    const j = await r.json().catch(() => ({}));
    const n = j.nft || j;
    const image = publicImage(n.display_image_url || n.image_url || n.original_image_url || '');
    const alt = publicImage(n.image_url && n.image_url !== (n.display_image_url || '') ? n.image_url : (n.original_image_url || ''));
    const name = n.name || '';
    return image ? { image, name, imageAlt: alt && alt !== image ? alt : '' } : null;
  }
  async function tokenURI(chain, contract, id, prefix) {
    if (prefix) return prefix + id + (prefix.endsWith('.json') ? '' : '');
    const hex = await rpcCall(chain, contract, '0xc87b56dd' + BigInt(id).toString(16).padStart(64, '0'));
    return decodeString(hex) || '';
  }
  function prefixOf(uri) {
    const m = String(uri || '').match(/^(.*\/)\d+(\.json)?$/);
    return m ? m[1] + (m[2] && !m[1].endsWith('.json') ? '' : '') : '';
  }
  async function fromURI(chain, contract, id, prefix) {
    const uri = await tokenURI(chain, contract, id, prefix);
    if (!uri) return null;
    const rec = await readRemote(uri, fetchImpl);
    const prefixOut = prefixOf(uri);
    if (!rec) return { uri, prefix: prefixOut };
    if (rec.kind === 'meta') {
      return { image: rec.image || '', name: rec.name || '', uri, prefix: prefixOut };
    }
    if (rec.kind === 'image') return { image: rec.image, name: rec.name || '', uri, prefix: prefixOut };
    return { uri, prefix: prefixOut };
  }

  async function resolveOne(env, chain, contract, id) {
    const rec = await fromURI(chain, contract, id, '').catch(() => null);
    if (rec?.image) return rec;
    const os = await fromOS(env, chain, contract, id).catch(() => null);
    if (os?.image) return { ...os, uri: rec?.uri, prefix: rec?.prefix };
    return rec;
  }

  async function enrich(env, col, listings, ctx) {
    if (!listings?.length) return listings || [];
    const seen = new Map(); // chain:id -> {chain, contract, id}
    for (const l of listings) {
      const k = l.chain + ':' + l.id; if (seen.has(k)) continue;
      const dep = (col.deployments || []).find(d => d.chain === l.chain); if (!dep) continue;
      seen.set(k, { chain: l.chain, contract: dep.address, id: l.id, k });
    }
    const jobs = [...seen.values()];
    const cached = await Promise.all(jobs.map(j => env.COLLECTIONS.get(keyOf(j.chain, j.contract, j.id), 'json').catch(() => null)));
    const have = new Map(); // k -> {image,name,imageAlt?}
    const miss = [];
    jobs.forEach((j, i) => { const img = publicImage(cached[i]?.image || ''); if (img) have.set(j.k, { image: img, name: cached[i].name || '', imageAlt: cached[i].imageAlt || '' }); else miss.push(j); });

    // Learn a tokenURI prefix (…/id) from one RPC, then fetch metadata for the rest without more eth_calls.
    // OpenSea is the fallback, capped, so a listings page does not burn the 60/min budget.
    const prefixBy = {};
    const byContract = new Map();
    for (const j of miss) { const pk = j.chain + ':' + lc(j.contract); (byContract.get(pk) || byContract.set(pk, []).get(pk)).push(j); }
    for (const [pk, js] of byContract) {
      const rec = await fromURI(js[0].chain, js[0].contract, js[0].id, '').catch(() => null);
      if (rec?.prefix) prefixBy[pk] = rec.prefix;
    }
    let osLeft = OS_BUDGET;
    const writes = [];
    const dropLegacy = [];
    await pool(miss, CONCURRENCY, async (j) => {
      const pk = j.chain + ':' + lc(j.contract);
      let rec = await fromURI(j.chain, j.contract, j.id, prefixBy[pk] || '').catch(() => null);
      if (rec?.prefix) prefixBy[pk] = rec.prefix;
      if (!rec?.image && osLeft > 0) { osLeft--; rec = await fromOS(env, j.chain, j.contract, j.id).catch(() => null); }
      const image = publicImage(rec?.image || ''); if (!image) return;
      rec = { image, name: rec.name || '', imageAlt: rec.imageAlt || '' };
      have.set(j.k, rec);
      writes.push(kput(env.COLLECTIONS, keyOf(j.chain, j.contract, j.id), JSON.stringify({ ...rec, at: Date.now() }), { expirationTtl: TTL }).catch(() => {}));
      dropLegacy.push(env.COLLECTIONS.delete(legacyCacheKey(j.chain, j.contract, j.id, lc)).catch(() => {}));
    });
    const done = Promise.all([...writes, ...dropLegacy]);
    if (ctx?.waitUntil) ctx.waitUntil(done); else await done;

    for (const l of listings) {
      const rec = have.get(l.chain + ':' + l.id);
      const prior = l.image || '';
      if (rec?.image) {
        const alts = [l.imageAlt, rec.imageAlt, prior && prior !== rec.image && !ipfsPath(prior) ? prior : ''].filter(u => u && u !== rec.image);
        if (alts[0]) l.imageAlt = publicImage(alts[0]) || alts[0];
        l.image = rec.image; if (rec.name) l.name = rec.name;
      } else if (prior) {
        const img = publicImage(prior); if (img) l.image = img;
      }
    }
    return listings;
  }

  async function handle(req, env, url, ctx) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return new Response('method', { status: 405 });
    const parts = url.pathname.replace(/^\/img\/nft\//, '').split('/').filter(Boolean);
    if (parts.length < 3) return new Response('bad path', { status: 400 });
    const [chain, contract, id] = parts;
    if (!chains[chain] || !/^0x[0-9a-fA-F]{40}$/.test(contract) || !/^\d{1,78}$/.test(id)) return new Response('bad path', { status: 400 });
    const key = keyOf(chain, contract, id);
    const cached = await env.COLLECTIONS.get(key, 'json').catch(() => null);
    let image = publicImage(cached?.image || '');
    if (!image) {
      const rec = await resolveOne(env, chain, contract, id).catch(() => null);
      image = publicImage(rec?.image || '');
      if (image && env?.COLLECTIONS) {
        const write = kput(env.COLLECTIONS, key, JSON.stringify({ image, name: rec?.name || '', imageAlt: rec?.imageAlt || '', at: Date.now() }), { expirationTtl: TTL }).catch(() => {});
        const drop = env.COLLECTIONS.delete(legacyCacheKey(chain, contract, id, lc)).catch(() => {});
        if (ctx?.waitUntil) ctx.waitUntil(Promise.all([write, drop])); else await Promise.all([write, drop]);
      }
    }
    if (!image) return new Response('no image', { status: 404, headers: { 'access-control-allow-origin': '*' } });
    return new Response(null, {
      status: 302,
      headers: {
        location: image,
        'cache-control': 'public, max-age=300, stale-while-revalidate=86400',
        'access-control-allow-origin': '*',
      },
    });
  }

  return { enrich, ipfs, jsonFrom, decodeString, fromURI, resolveOne, handle, readRemote };
}
