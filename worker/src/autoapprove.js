// Auto-approve for launchpad drops and marketplace collection submissions (MC-approved design, Dec 2026).
// A submission that passes every light check is approved straight away; anything else goes to the admin
// review queue with a `flagReason` (never rejected automatically).
// KV (COLLECTIONS):
//   lp:autoApprove   'off' = launchpad drops go to manual review (default on)
//   sub:autoApprove  'off' = marketplace submissions go to manual review (default on)
//   aa:blocklist     JSON array of blocked submitter wallets (EVM lowercase or Solana base58)
//   aacap:<lp|sub>:<wallet>:<yyyy-mm-dd>  submissions counted per wallet per UTC day

export const DAILY_CAP = 3;
export const SERVER_APPROVER = '0xdd18e947f2f039fab9c0bBCe27438011e459eaa1';
export const BRAND_BLOCKLIST = [
  'cryptopunks', 'cryptopunk', 'bayc', 'boredape', 'boredapeyachtclub', 'mutantape', 'mayc', 'azuki', 'pudgypenguins', 'pudgy', 'doodles',
  'moonbirds', 'milady', 'clonex', 'artblocks', 'nike', 'adidas', 'opensea', 'multisea', 'lilfoots', 'bigneighbors',
];
const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const day = ms => new Date(ms).toISOString().slice(0, 10);
const PINATA = 'https://gateway.pinata.cloud/ipfs/';
const PINATA_ALT = 'https://ipfs.filebase.io/ipfs/';

export function brandHit(name, symbol, extraNames = []) {
  const n = norm(name), sy = norm(symbol);
  for (const b of BRAND_BLOCKLIST) if (n.includes(b) || (sy && sy === b)) return b;
  for (const e of extraNames) { const x = norm(e); if (x && (n === x || (x.length >= 5 && n.includes(x)))) return e; }
  return null;
}

/** Turn ipfs:// / ar:// / https:// into fetchable https URLs (IPFS via Pinata first). */
export function fetchUrls(u) {
  const s = String(u || '').trim();
  if (!s) return [];
  let m = s.match(/^ipfs:\/\/(?:ipfs\/)?(.+)$/i);
  if (m) return [PINATA + m[1], PINATA_ALT + m[1]];
  m = s.match(/^ar:\/\/(.+)$/i);
  if (m) return ['https://arweave.net/' + m[1]];
  m = s.match(/^https?:\/\/[^/]+\/ipfs\/(.+)$/i);
  if (m) return [PINATA + m[1], s];
  return /^https:\/\//i.test(s) ? [s] : [];
}

export function makeAutoApprove({ lc, staticNames = [], fetchImpl = (...a) => fetch(...a), now = () => Date.now(), solRpc = 'https://solana-rpc.publicnode.com', solRpcs = null }) {
  solRpcs = [...new Set((solRpcs || [solRpc, 'https://solana.api.pocket.network', 'https://api.tatum.io/v3/blockchain/node/solana-mainnet', 'https://solana-rpc.publicnode.com']).filter(Boolean))];
  let solCache = { at: 0, approver: null, admin: null };

  async function tryFetch(url, ms = 8000) {
    try { const r = await fetchImpl(url, { signal: AbortSignal.timeout(ms), redirect: 'follow' }); return r; } catch { return null; }
  }
  /** true if the URI (file or folder) resolves. For a metadata folder, also requires one token file (0/1, .json or not). */
  async function reachable(u, folder = false) {
    const urls = fetchUrls(u);
    if (!urls.length) return false;
    for (const url of urls) {
      const r = await tryFetch(url);
      if (!r || !r.ok) continue;
      if (!folder) return true;
      const ct = r.headers.get('content-type') || '';
      if (!/text\/html/i.test(ct)) return true; // a single metadata file
      const base = url.replace(/\/?$/, '/');
      for (const f of ['0.json', '1.json', '0', '1']) { const x = await tryFetch(base + f); if (x && x.ok) return true; }
      return false;
    }
    return false;
  }
  async function mediaOk(env, ref) {
    if (!ref) return true;
    if (/^\/media\//.test(ref)) { if (!env.MEDIA) return true; try { return !!(await env.MEDIA.head(ref.slice('/media/'.length))); } catch { return false; } }
    return reachable(ref);
  }

  async function listJson(K, prefix) {
    const out = []; let cursor;
    do { const l = await K.list({ prefix, cursor }); for (const k of l.keys) { const v = await K.get(k.name, 'json'); if (v) out.push(v); } cursor = l.list_complete === false ? l.cursor : undefined; } while (cursor);
    return out;
  }
  async function existingNames(K, wallet) {
    const cols = await listJson(K, 'col:'), drops = await listJson(K, 'ldrop:'), pend = await listJson(K, 'lpending:'), pends = await listJson(K, 'pending:');
    // A creator's own pending launchpad drops don't count as a name match (e.g. redoing "Omni Prime" as "Omni Primes").
    const w = String(wallet || '').toLowerCase();
    const pendOthers = pend.filter(x => !(w && String(x.submitter || '').toLowerCase() === w));
    return { names: [...staticNames, ...cols, ...drops, ...pendOthers, ...pends].map(x => (typeof x === 'string' ? x : x.name)).filter(Boolean), all: [...cols, ...drops] };
  }

  async function isOff(K, key) { const v = await K.get(key); return String(v || '').trim().toLowerCase() === 'off'; }
  async function blocklist(K) { const v = await K.get('aa:blocklist', 'json'); return Array.isArray(v) ? v : []; }
  async function isBlocked(K, wallet) { const b = await blocklist(K); const w = String(wallet || ''); return b.some(x => String(x).toLowerCase() === w.toLowerCase()); }
  async function capCount(K, kind, wallet) { return Number(await K.get(`aacap:${kind}:${lc(wallet)}:${day(now())}`)) || 0; }
  async function bumpCap(K, kind, wallet) { const k = `aacap:${kind}:${lc(wallet)}:${day(now())}`; await K.put(k, String((Number(await K.get(k)) || 0) + 1)); }

  /** Reads the Solana store account: approver (20-byte EVM address at offset 72) and admin (offset 8). Cached 60 s.
   *  Tries the Solana RPC fallback list in turn (publicnode rate-limits Cloudflare IPs with HTTP 429, which used to
   *  make the read fail and flag drops as "solana approver not switched"). approver stays null if no RPC answered. */
  async function solanaStore(env) {
    if (solCache.approver && now() - solCache.at < 60_000) return solCache;
    const rec = await env.COLLECTIONS.get('lp:solana', 'json').catch(() => null);
    const store = rec?.store; if (!store) return { approver: null, admin: null };
    for (const rpc of solRpcs) {
      try {
        const r = await fetchImpl(rpc, { method: 'POST', headers: { 'content-type': 'application/json', 'user-agent': 'Mozilla/5.0 (compatible; MultiSea/1.0; +https://multisea.io)' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getAccountInfo', params: [store, { encoding: 'base64' }] }), signal: AbortSignal.timeout(8000) });
        if (!r.ok) continue;
        const j = await r.json(); const b64 = j?.result?.value?.data?.[0]; if (!b64) continue;
        const bin = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
        if (bin.length < 92) continue;
        const approver = '0x' + [...bin.slice(72, 92)].map(x => x.toString(16).padStart(2, '0')).join('');
        solCache = { at: now(), approver, admin: null };
        return solCache;
      } catch { /* next RPC */ }
    }
    return { approver: null, admin: null };
  }

  /** A drop includes Solana only if it carries a Solana side (Solana is stored in rec.solana, not in rec.chains). */
  const hasSolana = rec => !!rec?.solana || (Array.isArray(rec?.chains) && rec.chains.some(c => (typeof c === 'string' ? c : c?.chain) === 'solana'));

  /** Admin view of a held item: drop the stored Solana flag when the drop has no Solana side, or when the store
   *  approver reads as the server approver right now. Read-only; never approves anything. Other reasons are kept. */
  async function liveFlagReason(env, rec) {
    const fr = String(rec?.flagReason || '');
    if (!/solana approver not switched/.test(fr)) return fr;
    let drop = !hasSolana(rec);
    if (!drop) { const s = await solanaStore(env); drop = s.approver ? lc(s.approver) === lc(SERVER_APPROVER) : !!(await env.COLLECTIONS.get('lp:solana', 'json').catch(() => null))?.programId; }
    if (!drop) return fr;
    return fr.split(';').map(x => x.trim()).filter(x => x && x !== 'solana approver not switched').join('; ');
  }

  async function common(env, kind, rec, wallet) {
    const K = env.COLLECTIONS; const reasons = [];
    if (await isOff(K, kind === 'lp' ? 'lp:autoApprove' : 'sub:autoApprove')) reasons.push('auto-approve is off');
    const { names } = await existingNames(K, wallet);
    const others = names.filter(n => norm(n) !== '' );
    const hit = brandHit(rec.name, rec.symbol, others.filter(n => norm(n) !== norm(rec.name)));
    if (hit) reasons.push(`name matches a known brand or existing collection (${hit})`);
    const dup = [...(await listJson(K, 'col:')), ...(await listJson(K, 'ldrop:'))].some(x => x.slug !== rec.slug && norm(x.name) === norm(rec.name));
    if (dup || staticNames.some(n => norm(n) === norm(rec.name))) { if (!reasons.some(r => r.startsWith('name matches'))) reasons.push('duplicate name of an existing collection'); }
    if ((await capCount(K, kind, wallet)) >= DAILY_CAP) reasons.push(`daily limit of ${DAILY_CAP} automatic approvals per wallet reached`);
    return reasons;
  }

  /** Launchpad drop. Returns { ok, reasons }. */
  async function checkDrop(env, rec, wallet) {
    const reasons = await common(env, 'lp', rec, wallet);
    const meta = rec.reveal === 'delayed' ? rec.preRevealURI : rec.baseURI;
    const folder = !!meta && !/\.json(\?.*)?$/i.test(meta);
    if (meta && !(await reachable(meta, folder))) reasons.push('metadata not reachable');
    if (rec.logo && !(await mediaOk(env, rec.logo))) reasons.push('logo image not reachable');
    if (hasSolana(rec)) {
      const s = await solanaStore(env);
      // Only a successful read of a different approver holds the drop; if no RPC answered, fall back to the KV switch record
      // (lp:solana is written only after the on-chain check that the store approver is the server approver).
      if (s.approver ? lc(s.approver) !== lc(SERVER_APPROVER) : !(await env.COLLECTIONS.get('lp:solana', 'json').catch(() => null))?.programId) reasons.push('solana approver not switched');
    }
    return { ok: reasons.length === 0, reasons };
  }

  /** Marketplace submission. hasCode(chain, address) -> bool. */
  async function checkSubmission(env, rec, wallet, hasCode) {
    const reasons = await common(env, 'sub', rec, wallet);
    for (const d of rec.deployments || []) {
      if (!(await hasCode(d.chain, d.address).catch(() => false))) { reasons.push(`no contract code at ${d.address} on ${d.chain}`); break; }
    }
    if (rec.logo && !(await mediaOk(env, rec.logo))) reasons.push('logo image not reachable');
    return { ok: reasons.length === 0, reasons };
  }

  return { checkDrop, checkSubmission, liveFlagReason, isBlocked, bumpCap, blocklist, solanaStore,
    async status(K) { return { launchpad: (await isOff(K, 'lp:autoApprove')) ? 'off' : 'on', submissions: (await isOff(K, 'sub:autoApprove')) ? 'off' : 'on', blocklist: await blocklist(K), dailyCap: DAILY_CAP }; } };
}
