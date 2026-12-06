// Island holders only: Perps Alchemy (single static HTML file) is served by the worker, never by the public site.
//   POST /perps/token  (Bearer SIWE session) -> holds >=1 Island (balanceOf on every Islands chain; escrow is a different
//                         address so escrow-held copies never count) ? { url } : 403. The URL carries a random token (KV, TTL).
//   GET|HEAD /perps/app/<token> -> the app HTML, only for a live token; anything else 401. Not edge-cached.
// The app file lives in KV key 'perps:app' (COLLECTIONS). Prefer a gzip payload (magic 1f 8a); plain HTML still works.
// Upload with: node scripts/build-perps-app.mjs <index.html> /tmp/perps-app.html.gz && wrangler kv key put perps:app --path /tmp/perps-app.html.gz ...
export const PERPS_TTL = 2 * 3600;
const TOKEN = /^[0-9a-f]{64}$/;
const BAL = '0x70a08231';
const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
const isGzip = u8 => u8.length >= 2 && u8[0] === 0x1f && u8[1] === 0x8b;

export function makePerps({ CFG, lc, bad, ADDR, requireSession, rpcFanout }) {
  const col = CFG.collections.find(c => c.slug === 'multi-islands');
  const escrow = new Set((col.escrow || []).map(e => lc(e.address)));
  const rand = () => [...crypto.getRandomValues(new Uint8Array(32))].map(b => b.toString(16).padStart(2, '0')).join('');
  let appCache = null; // { buf, etag, gzip, at }

  /** true = holds >= 1 Island (non-escrow) on some chain; false = none on any chain; throws 503 if nothing positive and a chain could not be read. */
  async function holdsIsland(address) {
    if (!ADDR.test(address || '')) return false;
    const a = lc(address); if (escrow.has(a)) return false;
    let ok = false, failed = 0;
    await Promise.all(col.deployments.map(async d => {
      try {
        const out = await rpcFanout(CFG.chains[d.chain], { jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to: d.address, data: BAL + a.slice(2).padStart(64, '0') }, 'latest'] });
        const r = Array.isArray(out) ? out[0] : out;
        if (!r?.result || r.result === '0x') throw new Error('empty');
        if (BigInt(r.result) >= 1n) ok = true;
      } catch { failed++; }
    }));
    if (!ok && failed) bad('Could not check every chain right now. Try again in a moment.', 503);
    return ok;
  }

  async function appFile(env) {
    if (appCache?.buf) return appCache;
    let raw = await env.COLLECTIONS.get('perps:app', 'arrayBuffer');
    if (raw == null) return null;
    if (raw instanceof ArrayBuffer) { /* ok */ }
    else if (ArrayBuffer.isView(raw)) raw = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
    else if (typeof raw === 'string') raw = new TextEncoder().encode(raw).buffer;
    else return null;
    const u8 = new Uint8Array(raw);
    if (!u8.byteLength) return null;
    const etag = '"' + hex(await crypto.subtle.digest('SHA-256', raw)).slice(0, 32) + '"';
    appCache = { buf: raw, etag, gzip: isGzip(u8), at: Date.now() };
    return appCache;
  }

  async function handle(req, env, url, p, M) {
    if (p[0] !== 'perps') return undefined;
    const noStore = { 'cache-control': 'private, no-store', 'x-robots-tag': 'noindex' };
    if (M === 'POST' && p[1] === 'token' && p.length === 2) {
      const s = await requireSession(req, env);
      if (!(await holdsIsland(s.address))) bad('Holders only: hold an Island to unlock Perps', 403);
      const t = rand();
      await env.NONCES.put('perps:' + t, JSON.stringify({ address: lc(s.address), at: Date.now() }), { expirationTtl: PERPS_TTL });
      return new Response(JSON.stringify({ url: `${url.origin}/perps/app/${t}`, expiresIn: PERPS_TTL }), { headers: { 'content-type': 'application/json', ...noStore } });
    }
    if ((M === 'GET' || M === 'HEAD') && p[1] === 'app' && p.length === 3) {
      const deny = (m, st) => new Response(m, { status: st, headers: { 'content-type': 'text/plain', ...noStore } });
      if (!TOKEN.test(p[2])) return deny('Unauthorized', 401);
      const t = await env.NONCES.get('perps:' + p[2], 'json').catch(() => null);
      if (!t?.address) return deny('Unauthorized', 401);
      const file = await appFile(env);
      if (!file) return deny('Perps is not available right now', 503);
      const headers = {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'private, max-age=3600',
        'etag': file.etag,
        'x-robots-tag': 'noindex',
        'content-security-policy': 'frame-ancestors https://multisea.io https://www.multisea.io',
        'referrer-policy': 'no-referrer',
        'x-content-type-options': 'nosniff',
        vary: 'accept-encoding',
      };
      if (file.gzip) headers['content-encoding'] = 'gzip';
      if (req.headers.get('if-none-match') === file.etag) return new Response(null, { status: 304, headers });
      return new Response(M === 'HEAD' ? null : file.buf, { headers });
    }
    bad('not found', 404);
  }
  handle.holdsIsland = holdsIsland;
  handle._resetAppCache = () => { appCache = null; };
  return handle;
}
