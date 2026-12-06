// Island holders only: Perps Alchemy (single static HTML file) is served by the worker, never by the public site.
//   POST /perps/token  (Bearer SIWE session) -> holds >=1 Island (balanceOf on every Islands chain; escrow is a different
//                         address so escrow-held copies never count) ? { url } : 403. The URL carries a random token (KV, TTL).
//   GET|HEAD /perps/app/<token> -> the app HTML, only for a live token; anything else 401. Not edge-cached.
// The app file lives in KV key 'perps:app' (COLLECTIONS), uploaded with wrangler kv key put, not in any public repo/site.
export const PERPS_TTL = 2 * 3600;
const TOKEN = /^[0-9a-f]{64}$/;
const BAL = '0x70a08231';

export function makePerps({ CFG, lc, bad, ADDR, requireSession, rpcFanout }) {
  const col = CFG.collections.find(c => c.slug === 'multi-islands');
  const escrow = new Set((col.escrow || []).map(e => lc(e.address)));
  const rand = () => [...crypto.getRandomValues(new Uint8Array(32))].map(b => b.toString(16).padStart(2, '0')).join('');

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
      const body = await env.COLLECTIONS.get('perps:app', 'stream');
      if (!body) return deny('Perps is not available right now', 503);
      return new Response(M === 'HEAD' ? null : body, { headers: {
        'content-type': 'text/html; charset=utf-8', ...noStore,
        'content-security-policy': 'frame-ancestors https://multisea.io https://www.multisea.io',
        'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff' } });
    }
    bad('not found', 404);
  }
  handle.holdsIsland = holdsIsland;
  return handle;
}
