// 1200x630 share-card PNG for X/OG: banner (or token-art collage), avatar, name, floor, chain icons, MultiSea wordmark.
// Pure SVG rendered with resvg-wasm (images embedded as data URIs; resvg decodes PNG/JPEG/WebP/SVG).
import { Resvg, initWasm } from '@resvg/resvg-wasm';
import WASM from '@resvg/resvg-wasm/index_bg.wasm';
import F600 from './og/inter-600.bin';
import F800 from './og/inter-800.bin';
import decodeWebp, { init as initWebp } from '@jsquash/webp/decode';
import WEBP_WASM from '@jsquash/webp/codec/dec/webp_dec.wasm';
import { refCardSvg } from './ogsvg.js';

const SITE = 'https://multisea.io';
let ready;
const init = () => (ready ||= initWasm(WASM));
let webpReady;
// resvg can't decode WebP (the site's thumbnails are .webp), so decode with libwebp and re-encode as a plain PNG.
const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
const crc32 = (u, c = 0xffffffff) => { for (let i = 0; i < u.length; i++) c = CRC[(c ^ u[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
export async function rgbaToPng(w, h, rgba) {
  const raw = new Uint8Array((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) raw.set(rgba.subarray(y * w * 4, (y + 1) * w * 4), y * (w * 4 + 1) + 1);
  const z = new Uint8Array(await new Response(new Blob([raw]).stream().pipeThrough(new CompressionStream('deflate'))).arrayBuffer());
  const chunk = (type, data) => { const out = new Uint8Array(12 + data.length), dv = new DataView(out.buffer); dv.setUint32(0, data.length); for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i); out.set(data, 8); dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length))); return out; };
  const ihdr = new Uint8Array(13), dv = new DataView(ihdr.buffer); dv.setUint32(0, w); dv.setUint32(4, h); ihdr.set([8, 6, 0, 0, 0], 8);
  const parts = [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', z), chunk('IEND', new Uint8Array())];
  const png = new Uint8Array(parts.reduce((a, p) => a + p.length, 0)); let o = 0; for (const p of parts) { png.set(p, o); o += p.length; } return png;
}
async function webpToPng(buf, max) {
  await (webpReady ||= initWebp(WEBP_WASM)); const im = await decodeWebp(buf);
  const src = new Uint8Array(im.data.buffer, im.data.byteOffset, im.data.byteLength), W = im.width, H = im.height;
  if (!max || (W <= max && H <= max)) return rgbaToPng(W, H, src);
  const k = max / Math.max(W, H), w = Math.max(1, Math.round(W * k)), h = Math.max(1, Math.round(H * k)), out = new Uint8Array(w * h * 4), s32 = new Uint32Array(src.buffer, src.byteOffset, W * H), o32 = new Uint32Array(out.buffer);
  for (let y = 0; y < h; y++) { const sy = Math.min(H - 1, Math.floor(y / k)) * W; for (let x = 0; x < w; x++) o32[y * w + x] = s32[sy + Math.min(W - 1, Math.floor(x / k))]; }
  return rgbaToPng(w, h, out);
}
const x = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const b64 = buf => { const u = new Uint8Array(buf); let s = ''; for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000)); return btoa(s); };
const MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', svg: 'image/svg+xml', gif: 'image/gif' };
// Animated WebP (ANIM/ANMF): rebuild a still WebP from the first frame so libwebp can decode it.
function firstFrame(u) {
  const dv = new DataView(u.buffer, u.byteOffset, u.byteLength), tag = o => String.fromCharCode(u[o], u[o + 1], u[o + 2], u[o + 3]);
  let o = 12, w = 0, h = 0;
  while (o + 8 <= u.length) {
    const t = tag(o), sz = dv.getUint32(o + 4, true);
    if (t === 'VP8X') { w = 1 + (u[o + 12] | u[o + 13] << 8 | u[o + 14] << 16); h = 1 + (u[o + 15] | u[o + 16] << 8 | u[o + 17] << 16); }
    if (t === 'ANMF') {
      if (o + 8 + sz > u.length) return null;
      const subs = u.subarray(o + 8 + 16, o + 8 + sz); const alpha = tag(o + 24) === 'ALPH';
      const hdr = alpha ? new Uint8Array(18) : new Uint8Array(0);
      if (alpha) { hdr.set([86, 80, 56, 88, 10, 0, 0, 0, 0x10, 0, 0, 0]); const W = w - 1, H = h - 1; hdr.set([W & 255, W >> 8 & 255, W >> 16 & 255, H & 255, H >> 8 & 255, H >> 16 & 255], 12); }
      const out = new Uint8Array(12 + hdr.length + subs.length), od = new DataView(out.buffer);
      out.set([82, 73, 70, 70]); od.setUint32(4, out.length - 8, true); out.set([87, 69, 66, 80], 8); out.set(hdr, 12); out.set(subs, 12 + hdr.length);
      return out.buffer;
    }
    o += 8 + sz + (sz & 1);
  }
  return null;
}
// Ask CDNs (OpenSea's i2c.seadn.io serves AVIF by default) for formats resvg can paint; ordinals.com refuses requests without a UA.
const IMG_HEADERS = { 'user-agent': 'MultiSea/1 (nft-meta)', accept: 'image/png,image/jpeg,image/webp,image/*;q=0.8,*/*;q=0.5' };
const MAX_SRC = 8e6;
async function dataUri(url, ttl = 86400, max = 0, partial = false) {
  if (!url) return '';
  if (String(url).startsWith('data:')) {
    // Inline bytes (R2 media read directly): same conversion rules as fetched images.
    try {
      const d = dataUriBuf(String(url)); if (!d || d.buf.byteLength > MAX_SRC) return '';
      return await bytesToDataUri(d.buf, d.t, max);
    } catch { return ''; }
  }
  try {
    // partial: animated token art can be MBs; the first frame sits at the start, so ask for the first 128 KB only.
    let r = await fetch(url, { headers: partial ? { ...IMG_HEADERS, range: 'bytes=0-131071' } : IMG_HEADERS, cf: { cacheTtl: ttl, cacheEverything: true } }); if (!r.ok) return '';
    let buf = await r.arrayBuffer(); if (buf.byteLength > MAX_SRC) return '';
    const head = new Uint8Array(buf, 0, Math.min(64, buf.byteLength));
    if (String.fromCharCode(...head.subarray(8, 12)) === 'WEBP' && String.fromCharCode(...head.subarray(30, 34)) === 'ANIM' || String.fromCharCode(...head.subarray(12, 16)) === 'VP8X' && (head[20] & 2)) {
      let f = firstFrame(new Uint8Array(buf));
      if (!f && r.status === 206) { r = await fetch(url, { cf: { cacheTtl: ttl, cacheEverything: true } }); if (!r.ok) return ''; buf = await r.arrayBuffer(); if (buf.byteLength > 8e6) return ''; f = firstFrame(new Uint8Array(buf)); }
      if (!f) return '';
      return `data:image/png;base64,${b64(await webpToPng(f, max))}`;
    }
    if (r.status === 206) { r = await fetch(url, { headers: IMG_HEADERS, cf: { cacheTtl: ttl, cacheEverything: true } }); if (!r.ok) return ''; buf = await r.arrayBuffer(); if (buf.byteLength > MAX_SRC) return ''; } // not animated: the partial read isn't a whole image
    let t = (r.headers.get('content-type') || '').split(';')[0].trim();
    if (!t.startsWith('image/')) t = MIME[(url.split('?')[0].split('.').pop() || '').toLowerCase()] || 'image/png';
    return await bytesToDataUri(buf, t, max);
  } catch { return ''; }
}
// Bytes -> data URI resvg can paint: WebP is decoded and re-encoded as PNG; AVIF/SVG/HTML can't be painted, so '' (caller falls back).
async function bytesToDataUri(buf, t, max) {
  const u = new Uint8Array(buf);
  const tag = (o, n) => String.fromCharCode(...u.subarray(o, o + n));
  if (t === 'image/webp' || tag(8, 4) === 'WEBP') return `data:image/png;base64,${b64(await webpToPng(buf, max))}`;
  if (t === 'image/avif' || tag(4, 8).includes('ftyp')) return '';
  if (/svg|html|json|xml/.test(t) || /^\s*</.test(tag(0, 16))) return '';
  return `data:${t && t.startsWith('image/') ? t : 'image/png'};base64,${b64(buf)}`;
}
// Chain logos with <text> (ApeChain's "APE") are inlined so they use the card's fonts; resvg doesn't give nested SVG images any fonts.
async function logoSvg(c) {
  const url = `${SITE}/logos/${c}.svg`;
  try { const r = await fetch(url, { cf: { cacheTtl: 604800, cacheEverything: true } }); if (!r.ok) return ''; const t = await r.text();
    if (/<text/.test(t)) return { inline: t.replace(/font-family="[^"]*"/g, 'font-family="Inter"').replace(/font-weight="9\d\d"/g, 'font-weight="800"') };
    return `data:image/svg+xml;base64,${b64(new TextEncoder().encode(t))}`; } catch { return ''; }
}
const fit = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

function dataUriBuf(s) {
  const i = s.indexOf(',');
  if (i < 0) return null;
  const t = s.slice(5, i).split(';')[0];
  const bin = atob(s.slice(i + 1));
  const u = new Uint8Array(bin.length);
  for (let j = 0; j < bin.length; j++) u[j] = bin.charCodeAt(j);
  return { t, buf: u.buffer };
}
// resvg paints PNG/JPEG only. Convert a data URI (R2 avatars are often WebP) or fetch a URL.
async function embedAvatar(avatar, partial) {
  if (!avatar) return '';
  const s = String(avatar);
  if (s.startsWith('data:')) {
    try {
      const d = dataUriBuf(s); if (!d) return '';
      const head = new Uint8Array(d.buf, 0, Math.min(64, d.buf.byteLength));
      if (d.t === 'image/gif' || (head[0] === 0x47 && head[1] === 0x49 && head[2] === 0x46)) return '';
      if (d.t === 'image/webp' || new TextDecoder().decode(head.subarray(8, 12)) === 'WEBP') {
        if ((String.fromCharCode(...head.subarray(30, 34)) === 'ANIM') || (String.fromCharCode(...head.subarray(12, 16)) === 'VP8X' && (head[20] & 2))) {
          const f = firstFrame(new Uint8Array(d.buf));
          if (f) return `data:image/png;base64,${b64(await webpToPng(f, 200))}`;
        }
        return `data:image/png;base64,${b64(await webpToPng(d.buf, 200))}`;
      }
      return s;
    } catch { return ''; }
  }
  return dataUri(s, 86400, 200, partial);
}

// d: { name, sub?, floor, chains[], banner?, avatar?, tiles[] (urls), item? { name, image, color? }, referral? }
export async function renderCard(d) {
  if (d.referral) {
    const wanted = !!d.avatar;
    const avatar = await embedAvatar(d.avatar, d.partial);
    d.ok = !wanted || !!avatar; // false if the profile had a picture that failed to load
    return renderSvg(refCardSvg({ name: d.name, avatar }));
  }
  const [banner, avatar, itemImg, ...rest] = await Promise.all([
    dataUri(d.banner, 86400, 1200), dataUri(d.avatar, 86400, 200, d.partial), dataUri(d.item?.image, 86400, 450, d.partial),
    ...d.chains.map(c => logoSvg(c)),
    ...(d.banner ? [] : d.tiles.map(t => dataUri(t.url, 86400, 210, d.partial))),
  ]);
  const logos = rest.slice(0, d.chains.length), tiles = rest.slice(d.chains.length);
  d.ok = !!(banner || avatar || itemImg); // caller only keeps renders whose art actually loaded
  d.itemOk = !!itemImg; // item cards: did the item's own picture load (banner/avatar alone don't count)
  const W = 1200, H = 630, item = !!d.item;
  let bg = `<rect width="${W}" height="${H}" fill="#05070b"/>`;
  if (banner) bg += `<image href="${banner}" x="0" y="0" width="${W}" height="${H}" preserveAspectRatio="xMidYMid slice"/>`;
  else { const cw = 200, chh = 210; tiles.forEach((t, i) => { const cx = (i % 6) * cw, cy = Math.floor(i / 6) * chh; bg += `<rect x="${cx}" y="${cy}" width="${cw}" height="${chh}" fill="#${d.tiles[i].color || '1a2230'}"/>${t ? `<image href="${t}" x="${cx}" y="${cy}" width="${cw}" height="${chh}" preserveAspectRatio="xMidYMid slice"/>` : ''}`; }); }
  const L = 64;
  const title = fit(item ? d.item.name : d.name, item ? 20 : 24);
  const ts = title.length > 18 ? 58 : 72;
  const tx = item ? L : L + 236;
  const chainRow = logos.map((l, i) => `<circle cx="${tx + 26 + i * 64}" cy="548" r="27" fill="#0b0f17" stroke="#45bdfa66" stroke-width="2"/>${l?.inline ? l.inline.replace('<svg ', `<svg x="${tx + 8 + i * 64}" y="530" width="36" height="36" `) : l ? `<image href="${l}" x="${tx + 8 + i * 64}" y="530" width="36" height="36"/>` : ''}`).join('');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
<defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#05070b" stop-opacity="${item ? 0.7 : 0.35}"/><stop offset=".55" stop-color="#05070b" stop-opacity="${item ? 0.82 : 0.7}"/><stop offset="1" stop-color="#05070b" stop-opacity=".96"/></linearGradient>
<linearGradient id="h" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#05070b" stop-opacity=".75"/><stop offset=".7" stop-color="#05070b" stop-opacity="0"/></linearGradient>
<linearGradient id="a" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#1f6fd8"/><stop offset=".45" stop-color="#2684ce"/><stop offset="1" stop-color="#45bdfa"/></linearGradient>
<clipPath id="av"><rect x="${L}" y="300" width="200" height="200" rx="28"/></clipPath><clipPath id="it"><rect x="690" y="70" width="450" height="450" rx="28"/></clipPath></defs>
${bg}<rect width="${W}" height="${H}" fill="url(#g)"/><rect width="${W}" height="${H}" fill="url(#h)"/>
<rect x="0" y="${H - 8}" width="${W}" height="8" fill="url(#a)"/>
<text x="${L}" y="84" font-family="Inter" font-weight="800" font-size="38" fill="#ffffff">Multi<tspan fill="#45bdfa">Sea</tspan></text>
${item ? `<rect x="684" y="64" width="462" height="462" rx="32" fill="#45bdfa" fill-opacity=".9"/><rect x="690" y="70" width="450" height="450" rx="28" fill="#${d.item.color || '0b0f17'}"/>${itemImg ? `<image href="${itemImg}" x="690" y="70" width="450" height="450" clip-path="url(#it)" preserveAspectRatio="xMidYMid slice"/>` : ''}
<text x="${L}" y="300" font-family="Inter" font-weight="600" font-size="34" fill="#cfe9ff">${x(fit(d.name, 28))}</text>`
  : `<rect x="${L - 5}" y="295" width="210" height="210" rx="32" fill="#45bdfa" fill-opacity=".9"/><rect x="${L}" y="300" width="200" height="200" rx="28" fill="#0b0f17"/>${avatar ? `<image href="${avatar}" x="${L}" y="300" width="200" height="200" clip-path="url(#av)" preserveAspectRatio="xMidYMid slice"/>` : ''}`}
<text x="${tx}" y="${item ? 380 : 372}" font-family="Inter" font-weight="800" font-size="${ts}" fill="#ffffff">${x(title)}</text>
<text x="${tx}" y="${item ? 462 : 456}" font-family="Inter" font-weight="800" font-size="54" fill="#45bdfa">${x(d.floor || 'Omni chain NFTs')}</text>
${chainRow}
<text x="${W - 60}" y="${item ? 590 : 84}" text-anchor="end" font-family="Inter" font-weight="600" font-size="24" fill="#cfe9ff" fill-opacity=".85">multisea.io</text>
</svg>`;
  return renderSvg(svg);
}

async function renderSvg(svg) {
  await init();
  const rv = new Resvg(svg, { font: { fontBuffers: [new Uint8Array(F600), new Uint8Array(F800)], defaultFontFamily: 'Inter', loadSystemFonts: false }, fitTo: { mode: 'width', value: 1200 } });
  try { const img = rv.render(); try { return img.asPng(); } finally { img.free(); } } finally { rv.free(); }
}
