// Island holders only: Perps Alchemy (single static HTML file) is served by the worker, never by the public site.
//   POST /perps/token  (Bearer SIWE session) -> holds >=1 Island (balanceOf on every Islands chain; escrow is a different
//                         address so escrow-held copies never count) ? { url } : 403. The URL carries a random token (KV, TTL).
//   GET|HEAD /perps/app/<token> -> the app HTML, only for a live token; anything else 401. Not edge-cached.
// The app file lives in KV key 'perps:app' (COLLECTIONS), uploaded with wrangler kv key put, not in any public repo/site.
//
// Solana Islands count too (Islands bridged to Solana are Metaplex Core assets in the holder's Solana wallet). No EVM session needed:
//   POST /perps/sol/nonce  { address }                       -> { nonce, message, expiresIn }  (message is built server-side, domain = request Origin)
//   POST /perps/sol/token  { address, nonce, signature(b64) } -> same { url, expiresIn } as /perps/token, or 403 'Holders only'
// The wallet signs the server's message (ed25519, no transaction). The nonce is single-use (consumed on a valid signature), expires in 5 min
// and the message names the site domain. Holding = the wallet owns >= 1 Island copy: the Core asset PDAs the Islands mover derives
// (['Asset', collectionId, id]) are read with getMultipleAccounts (works on every configured RPC; DAS / getProgramAccounts do not),
// each must be a Metaplex Core AssetV1 whose update authority is the Islands collection PDA. Copies owned by the program's Store PDA
// are the locked/escrow side of a bridge and never count. RPC failure with no positive result -> 503, like the EVM check.
import { solFanout } from './solrpc.js';
import { findPda, storePdaOf, b58 } from './solswitch.js';
import { b58decode, SOL_ADDR, verifyEd25519 } from './solanalink.js';
export const PERPS_TTL = 2 * 3600;
export const PERPS_SOL_NONCE_TTL = 300;
const MAINNET_PID = 'ELFn27BHnJV5MxtpwsZSebgfjRqFwfHEf2Ar3gzGD2LH';
const CORE_PROGRAM = 'CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d';
const CID_SEL = '0x3d26bb67'; // collectionId()
const S = s => new TextEncoder().encode(s);
const le32 = n => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n >>> 0, true); return b; };
const hex32 = h => Uint8Array.from(String(h).replace(/^0x/, '').match(/../g) || [], x => parseInt(x, 16));
const b64d = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
const hostOf = o => { try { return new URL(o).host; } catch { return ''; } };
const TOKEN = /^[0-9a-f]{64}$/;
const BAL = '0x70a08231';

export function makePerps({ CFG, lc, bad, ADDR, requireSession, rpcFanout, solRpc = solFanout }) {
  const col = CFG.collections.find(c => c.slug === 'multi-islands');
  const escrow = new Set((col.escrow || []).map(e => lc(e.address)));
  const rand = (n = 32) => [...crypto.getRandomValues(new Uint8Array(n))].map(b => b.toString(16).padStart(2, '0')).join('');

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

  // ---- Solana Islands ----
  const pidOf = async env => (await env.COLLECTIONS?.get('lp:solana', 'json').catch(() => null))?.programId || (env.LP_NETWORK === 'testnet' ? null : MAINNET_PID);
  const ids = []; for (let i = 0; i < Number(col.supply || 0); i++) ids.push(Number(col.idStart ?? 1) + i);
  let layout; // { key, assets[], collPda, store }: derived once per program id + collectionId (both immutable)
  async function layoutOf(env) {
    const pid = await pidOf(env); if (!pid) throw new Error('no Solana program');
    if (layout?.pid === pid) return layout;
    const home = col.deployments.find(d => d.original) || col.deployments[0];
    const out = await rpcFanout(CFG.chains[home.chain], { jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to: home.address, data: CID_SEL }, 'latest'] });
    const raw = (Array.isArray(out) ? out[0] : out)?.result;
    if (!/^0x[0-9a-fA-F]{64}$/.test(raw || '')) throw new Error('bad collectionId');
    const cid = hex32(raw);
    layout = { pid, assets: ids.map(id => findPda([S('Asset'), cid, le32(id)], pid)), collPda: findPda([S('Collection'), cid], pid), store: storePdaOf(pid) };
    return layout;
  }
  async function readOwners(keys) { // getMultipleAccounts, 10 keys per call (publicnode's cap), a few in parallel
    const parts = []; for (let i = 0; i < keys.length; i += 10) parts.push(keys.slice(i, i + 10));
    const res = parts.map(() => null); let next = 0;
    await Promise.all(Array.from({ length: Math.min(4, parts.length) }, async () => {
      while (next < parts.length) {
        const n = next++;
        try {
          const j = await solRpc({ jsonrpc: '2.0', id: 1, method: 'getMultipleAccounts', params: [parts[n], { encoding: 'base64', commitment: 'confirmed' }] });
          const vals = j?.result?.value; if (!Array.isArray(vals) || vals.length !== parts[n].length) throw new Error('bad getMultipleAccounts');
          res[n] = vals;
        } catch { res[n] = null; }
      }
    }));
    return res;
  }
  /** true = the Solana wallet owns >= 1 Island Core asset (not the Store PDA); false = none; throws 503 if nothing positive and a read failed. */
  async function holdsSolIsland(env, address) {
    if (!SOL_ADDR.test(address || '')) return false;
    let L; try { L = await layoutOf(env); } catch { bad('Could not check Solana right now. Try again in a moment.', 503); }
    if (address === L.store) return false;
    const parts = await readOwners(L.assets);
    let ok = false, failed = 0;
    parts.forEach(vals => {
      if (!vals) { failed++; return; }
      for (const a of vals) {
        try {
          if (!a || a.owner !== CORE_PROGRAM || !a.data?.[0]) continue;
          const d = b64d(a.data[0]);
          if (d.length < 66 || d[0] !== 1 || d[33] !== 2 || b58(d.slice(34, 66)) !== L.collPda) continue; // AssetV1, update authority = Islands collection
          const owner = b58(d.slice(1, 33));
          if (owner !== L.store && owner === address) ok = true;
        } catch { /* skip a malformed account */ }
      }
    });
    if (!ok && failed) bad('Could not check Solana right now. Try again in a moment.', 503);
    return ok;
  }
  const allowedDomain = (env, host) => !!host && ((env.SIWE_DOMAINS || '').split(',').map(x => x.trim()).includes(host) || /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host));
  const solMessage = (domain, address, nonce, issued, expires) => `${domain} wants you to sign in with your Solana account:
${address}

Unlock Perps for Island holders. This is a signature only: no transaction, no gas.

URI: https://${domain}
Version: 1
Chain ID: mainnet
Nonce: ${nonce}
Issued At: ${issued}
Expiration Time: ${expires}`;
  const json = (o, st = 200) => new Response(JSON.stringify(o), { status: st, headers: { 'content-type': 'application/json', 'cache-control': 'private, no-store', 'x-robots-tag': 'noindex' } });
  async function issue(env, url, address, kind) {
    const t = rand();
    await env.NONCES.put('perps:' + t, JSON.stringify({ address, kind, at: Date.now() }), { expirationTtl: PERPS_TTL });
    return json({ url: `${url.origin}/perps/app/${t}`, expiresIn: PERPS_TTL });
  }

  async function handle(req, env, url, p, M) {
    if (p[0] !== 'perps') return undefined;
    const noStore = { 'cache-control': 'private, no-store', 'x-robots-tag': 'noindex' };
    if (M === 'POST' && p[1] === 'token' && p.length === 2) {
      const s = await requireSession(req, env);
      if (!(await holdsIsland(s.address))) bad('Holders only: hold an Island to unlock Perps', 403);
      return issue(env, url, lc(s.address), 'evm');
    }
    if (M === 'POST' && p[1] === 'sol' && p[2] === 'nonce' && p.length === 3) {
      const b = await req.json().catch(() => ({})); const address = String(b?.address || '');
      if (!SOL_ADDR.test(address) || (() => { try { return b58decode(address).length !== 32; } catch { return true; } })()) bad('invalid Solana address');
      const domain = hostOf(req.headers.get('origin') || ''); if (!allowedDomain(env, domain)) bad('wrong domain', 401);
      const nonce = rand(16), now = Date.now(), exp = now + PERPS_SOL_NONCE_TTL * 1000;
      const message = solMessage(domain, address, nonce, new Date(now).toISOString(), new Date(exp).toISOString());
      await env.NONCES.put('perps-sol:' + nonce, JSON.stringify({ address, domain, message, exp }), { expirationTtl: PERPS_SOL_NONCE_TTL });
      return json({ nonce, message, expiresIn: PERPS_SOL_NONCE_TTL });
    }
    if (M === 'POST' && p[1] === 'sol' && p[2] === 'token' && p.length === 3) {
      const b = await req.json().catch(() => ({})); const address = String(b?.address || ''), nonce = String(b?.nonce || ''), sig = String(b?.signature || '');
      if (!SOL_ADDR.test(address) || !/^[0-9a-f]{32}$/.test(nonce) || !/^[A-Za-z0-9+/]{86}==$/.test(sig)) bad('invalid input');
      const rec = await env.NONCES.get('perps-sol:' + nonce, 'json').catch(() => null);
      if (!rec || rec.address !== address || !(rec.exp > Date.now())) bad('nonce expired or unknown, start again', 401);
      const origin = req.headers.get('origin'); if (origin && hostOf(origin) !== rec.domain) bad('wrong domain', 401);
      let pub; try { pub = b58decode(address); } catch { pub = null; }
      if (!pub || pub.length !== 32 || !(await verifyEd25519(pub, S(rec.message), b64d(sig)))) bad('bad signature', 401);
      await env.NONCES.delete('perps-sol:' + nonce); // single use: consumed by the first valid signature
      if (!(await holdsSolIsland(env, address))) bad('Holders only: hold an Island to unlock Perps', 403);
      return issue(env, url, address, 'sol');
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
  handle.holdsSolIsland = holdsSolIsland;
  return handle;
}
