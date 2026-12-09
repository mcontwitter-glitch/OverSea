// MultiSea native marketplace: Seaport 1.6 listings stored in KV, validated server-side and re-checked on read.
import { createPublicClient, http, fallback, parseAbi, parseEventLogs, hashStruct, verifyTypedData, encodeFunctionData } from 'viem';

export const NATIVE_FEE_BPS = 50; // 0.5%
const ZERO = '0x0000000000000000000000000000000000000000';
const ZERO32 = '0x' + '0'.repeat(64);
const MAX_DAYS = 180;
const TYPES = {
  OrderComponents: [
    { name: 'offerer', type: 'address' }, { name: 'zone', type: 'address' }, { name: 'offer', type: 'OfferItem[]' }, { name: 'consideration', type: 'ConsiderationItem[]' },
    { name: 'orderType', type: 'uint8' }, { name: 'startTime', type: 'uint256' }, { name: 'endTime', type: 'uint256' }, { name: 'zoneHash', type: 'bytes32' },
    { name: 'salt', type: 'uint256' }, { name: 'conduitKey', type: 'bytes32' }, { name: 'counter', type: 'uint256' },
  ],
  OfferItem: [{ name: 'itemType', type: 'uint8' }, { name: 'token', type: 'address' }, { name: 'identifierOrCriteria', type: 'uint256' }, { name: 'startAmount', type: 'uint256' }, { name: 'endAmount', type: 'uint256' }],
  ConsiderationItem: [{ name: 'itemType', type: 'uint8' }, { name: 'token', type: 'address' }, { name: 'identifierOrCriteria', type: 'uint256' }, { name: 'startAmount', type: 'uint256' }, { name: 'endAmount', type: 'uint256' }, { name: 'recipient', type: 'address' }],
};
const SEA = parseAbi(['function getCounter(address) view returns (uint256)', 'function getOrderStatus(bytes32) view returns (bool isValidated, bool isCancelled, uint256 totalFilled, uint256 totalSize)']);
const EV = parseAbi(['event OrderCancelled(bytes32 orderHash, address indexed offerer, address indexed zone)', 'event CounterIncremented(uint256 newCounter, address indexed offerer)']);
const sleep = ms => new Promise(r => setTimeout(r, ms));
// Cron-precomputed listings ('nl:<slug>'): used while younger than 50 min; an unchanged copy is rewritten every 30 min.
export const PRE_MAX_AGE_MS = 50 * 60_000, PRE_REWRITE_MS = 30 * 60_000;
const NFT = parseAbi(['function ownerOf(uint256) view returns (address)', 'function isApprovedForAll(address,address) view returns (bool)']);

// Creator transfer rules (ERC721-C): some collections' transfer validator refuses Seaport as the caller, so a MultiSea
// (Seaport, no zone, no conduit) listing can never be filled. Those listings are hidden. Result cached per collection+chain.
const VB = parseAbi(['function getTransferValidator() view returns (address)', 'function validateTransfer(address caller,address from,address to,uint256 tokenId)']);
const PROBE_FROM = '0x00000000000000000000000000000000000a11ce', PROBE_TO = '0x00000000000000000000000000000000000b0b01';
export const VALIDATOR_TTL_S = 20 * 60;

export function makeNative({ CFG, chains, lc, bad, ADDR, HASH, getCollection, feeWallet, cached, hooks = {} }) {
  const SEAPORT = CFG.seaport;
  const client = k => createPublicClient({ transport: fallback((chains[k].rpcs?.length ? chains[k].rpcs : [chains[k].rpc]).map(u => http(u, { timeout: 8000, retryCount: 1 }))) });
  // eth_call across the chain's RPCs: {revert:data} for a contract revert, {result} on success; throws when no RPC answered.
  async function rpcCall(k, tx) {
    let last; const urls = chains[k].rpcs?.length ? chains[k].rpcs : [chains[k].rpc];
    for (const u of urls) {
      try {
        const r = await fetch(u, { method: 'POST', headers: { 'content-type': 'application/json', 'user-agent': 'Mozilla/5.0 MultiSea' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [tx, 'latest'] }), signal: AbortSignal.timeout(5000) });
        if (!r.ok) { last = new Error('rpc http ' + r.status); continue; }
        const j = await r.json();
        if (j.error) { if (j.error.code === 3 || /revert/i.test(j.error.message || '')) return { revert: typeof j.error.data === 'string' ? j.error.data : '0x' }; last = new Error('rpc error'); continue; }
        return { result: j.result };
      } catch (e) { last = e; }
    }
    throw last || new Error('no rpc');
  }
  // true only when the collection has a transfer validator that reverts for caller=Seaport; any RPC problem throws (callers fail open).
  async function seaportBlocked(k, token) {
    const v = await rpcCall(k, { to: token, data: encodeFunctionData({ abi: VB, functionName: 'getTransferValidator' }) });
    const validator = v.result && v.result.length >= 66 ? '0x' + v.result.slice(26, 66) : null;
    if (!validator || /^0x0{40}$/.test(validator)) return false;
    const r = await rpcCall(k, { from: token, to: validator, data: encodeFunctionData({ abi: VB, functionName: 'validateTransfer', args: [SEAPORT, PROBE_FROM, PROBE_TO, 0n] }) });
    return !!(r.revert && r.revert.length >= 10);
  }
  // Drop rows whose collection blocks Seaport on that chain. Cached 20 min per collection+chain; fails open on RPC errors.
  async function hideBlocked(env, col, rows, ctx) {
    const chainsIn = [...new Set(rows.map(r => r.chain))]; const blocked = new Set();
    await Promise.all(chainsIn.map(async k => {
      const d = (col.deployments || []).find(x => x.chain === k); if (!d?.address) return;
      const v = await cached(`vb:${k}:${lc(d.address)}`, VALIDATOR_TTL_S, async () => ({ blocked: await seaportBlocked(k, lc(d.address)) }), VALIDATOR_TTL_S, ctx).catch(() => null);
      if (v?.blocked) blocked.add(k);
    }));
    return blocked.size ? rows.filter(r => !blocked.has(r.chain)) : rows;
  }
  const message = p => ({ ...p, offer: p.offer.map(o => ({ ...o, identifierOrCriteria: BigInt(o.identifierOrCriteria), startAmount: BigInt(o.startAmount), endAmount: BigInt(o.endAmount) })), consideration: p.consideration.map(c => ({ ...c, identifierOrCriteria: BigInt(c.identifierOrCriteria), startAmount: BigInt(c.startAmount), endAmount: BigInt(c.endAmount) })), startTime: BigInt(p.startTime), endTime: BigInt(p.endTime), salt: BigInt(p.salt), counter: BigInt(p.counter) });
  const orderHash = p => hashStruct({ data: message(p), primaryType: 'OrderComponents', types: TYPES });
  const domain = k => ({ name: 'Seaport', version: '1.6', chainId: chains[k].chainId, verifyingContract: SEAPORT });
  const slugsFor = async (env, k, contract) => {
    const out = CFG.collections.filter(c => c.deployments.some(d => d.chain === k && lc(d.address) === lc(contract))).map(c => c.slug);
    const idx = await env.COLLECTIONS.get('idx:' + k + ':' + lc(contract)); if (idx && !out.includes(idx)) out.push(idx); return out;
  };
  // Creator royalty for a collection. With a chain, `recipient` is that chain's RevShareVault when the founder set one up
  // (royalty.vaults[chain]), else the default recipient. Without a chain the stored record is returned, incl. `vaults`.
  const royaltyFor = async (env, slug, chain) => { const c = slug ? await getCollection(env, slug) : null; const r = c?.royalty; if (!(r && r.bps > 0)) return null; const to = (chain && r.vaults?.[chain]) || r.recipient; if (!ADDR.test(to || '')) return null; return { recipient: lc(to), bps: Math.min(1000, Math.floor(r.bps)), ...(r.vaults && Object.keys(r.vaults).length ? { vaults: Object.fromEntries(Object.entries(r.vaults).filter(([, a]) => ADDR.test(a || '')).map(([k, a]) => [k, lc(a)])), defaultRecipient: ADDR.test(r.recipient || '') ? lc(r.recipient) : null } : {}) }; };

  // Shape + economics (no RPC). Returns normalized parameters.
  function clean(o, fee) {
    if (!o || typeof o !== 'object') bad('missing parameters');
    const now = Math.floor(Date.now() / 1000); const U = /^\d{1,78}$/;
    const num = v => { v = String(v ?? ''); if (!U.test(v)) bad('invalid number'); return v; };
    if (!ADDR.test(o.offerer || '')) bad('bad offerer');
    if (lc(o.zone) !== ZERO || Number(o.orderType) !== 0 || lc(o.zoneHash) !== ZERO32 || lc(o.conduitKey) !== ZERO32) bad('MultiSea listings use no zone (FULL_OPEN) and no conduit');
    if (!Array.isArray(o.offer) || o.offer.length !== 1) bad('exactly one offer item');
    const f = o.offer[0];
    if (Number(f.itemType) !== 2 || !ADDR.test(f.token || '') || !/^\d{1,30}$/.test(String(f.identifierOrCriteria)) || String(f.startAmount) !== '1' || String(f.endAmount) !== '1') bad('offer must be one ERC-721');
    if (!Array.isArray(o.consideration) || o.consideration.length < 2 || o.consideration.length > 4) bad('bad consideration');
    const cons = o.consideration.map(c => {
      if (Number(c.itemType) !== 0 || lc(c.token) !== ZERO || String(c.identifierOrCriteria) !== '0' || !ADDR.test(c.recipient || '')) bad('consideration must be native currency');
      const a = num(c.startAmount); if (String(c.endAmount) !== a || BigInt(a) === 0n) bad('fixed, non-zero amounts only');
      return { itemType: 0, token: ZERO, identifierOrCriteria: '0', startAmount: a, endAmount: a, recipient: lc(c.recipient) };
    });
    if (cons[0].recipient !== lc(o.offerer)) bad('first consideration must pay the seller');
    const total = cons.reduce((s, c) => s + BigInt(c.startAmount), 0n);
    const feeGot = cons.slice(1).filter(c => c.recipient === lc(fee)).reduce((s, c) => s + BigInt(c.startAmount), 0n);
    if (feeGot * 10000n < total * BigInt(NATIVE_FEE_BPS)) bad('MultiSea fee (0.5%) missing or too low');
    const st = Number(num(o.startTime)), et = Number(num(o.endTime));
    if (st > now + 600 || et <= now + 60 || et > now + MAX_DAYS * 86400 + 600) bad('bad start/end time');
    if (Number(o.totalOriginalConsiderationItems ?? cons.length) !== cons.length) bad('bad consideration count');
    return { offerer: lc(o.offerer), zone: ZERO, offer: [{ itemType: 2, token: lc(f.token), identifierOrCriteria: String(f.identifierOrCriteria), startAmount: '1', endAmount: '1' }], consideration: cons, orderType: 0, startTime: String(st), endTime: String(et), zoneHash: ZERO32, salt: num(o.salt), conduitKey: ZERO32, totalOriginalConsiderationItems: cons.length, counter: num(o.counter), _total: total };
  }

  // On-chain liveness: status, owner, approval, counter, expiry.
  async function live(k, p, hash) {
    const c = client(k); const id = BigInt(p.offer[0].identifierOrCriteria); const tok = p.offer[0].token;
    const [st, owner, appr, ctr] = await Promise.all([
      c.readContract({ address: SEAPORT, abi: SEA, functionName: 'getOrderStatus', args: [hash] }),
      c.readContract({ address: tok, abi: NFT, functionName: 'ownerOf', args: [id] }).catch(() => null),
      c.readContract({ address: tok, abi: NFT, functionName: 'isApprovedForAll', args: [p.offerer, SEAPORT] }).catch(() => false),
      c.readContract({ address: SEAPORT, abi: SEA, functionName: 'getCounter', args: [p.offerer] }),
    ]);
    if (st[2] > 0n) return { ok: false, why: 'filled' };
    if (st[1]) return { ok: false, why: 'cancelled' };
    if (ctr.toString() !== String(p.counter)) return { ok: false, why: 'counter' };
    if (Number(p.endTime) <= Date.now() / 1000) return { ok: false, why: 'expired' };
    if (!owner || lc(owner) !== lc(p.offerer)) return { ok: false, why: 'transferred' };
    if (!appr) return { ok: false, why: 'not-approved' };
    return { ok: true };
  }
  // Same check, but RPC trouble becomes a friendly 503 (details go to the Worker log).
  const liveOrFail = (k, p, hash) => live(k, p, hash).catch(e => { console.log('native rpc', k, e?.shortMessage || e?.message); bad(`Couldn't reach the ${chains[k].name} network. Please try again in a moment.`, 503); });
  const key = (k, p, hash) => `ord:${k}:${lc(p.offer[0].token)}:${p.offer[0].identifierOrCriteria}:${hash}`;
  // A write (list / remove / cancel / fill / drop) purges the edge copy and the cron-precomputed KV copy ('nl:<slug>').
  const bust = async (slug, env) => { if (!slug) return; await caches.default.delete(new Request('https://cache.multisea/n:' + slug)).catch(() => {}); if (env?.COLLECTIONS) await env.COLLECTIONS.delete('nl:' + slug).catch(() => {}); for (const pth of ['/native/', '/os/']) await caches.default.delete(new Request('https://cache.multisea/edge:' + pth + slug + '/listings')).catch(() => {}); };
  async function drop(env, k, rec, why, opt = {}) {
    await env.COLLECTIONS.delete(key(k, rec.parameters, rec.hash)); await bust(rec.slug, env);
    if (why === 'filled') {
      const fw = lc(feeWallet(env)); const cons = rec.parameters.consideration;
      const feeWei = cons.filter(c => c.recipient === fw).reduce((s, c) => s + BigInt(c.startAmount), 0n);
      const royaltyWei = cons.slice(1).filter(c => c.recipient !== fw && c.recipient !== lc(rec.parameters.offerer)).reduce((s, c) => s + BigInt(c.startAmount), 0n);
      await env.COLLECTIONS.put(`nfill:${Date.now()}:${rec.hash.slice(2, 10)}`, JSON.stringify({ at: new Date().toISOString(), chain: k, hash: rec.hash, id: rec.parameters.offer[0].identifierOrCriteria, priceWei: rec.priceWei, feeWei: feeWei.toString(), seller: rec.parameters.offerer }));
      // Growth ledger (revenue share now; referral + quests once the buyer is known from a reported tx).
      if (!opt.skipHook && hooks.onSale) await hooks.onSale(env, { chain: k, orderHash: rec.hash, buyer: opt.buyer || null, seller: rec.parameters.offerer, priceWei: rec.priceWei, feeWei: feeWei.toString(), royaltyWei: royaltyWei.toString(), items: [{ token: rec.parameters.offer[0].token, id: rec.parameters.offer[0].identifierOrCriteria, slug: rec.slug }], source: 'multisea' }).catch(e => console.log('onSale', String(e)));
    }
  }
  // Buyer-reported fill (growth.reportTx parses the receipt and records the sale itself).
  async function dropByHash(env, k, hash) {
    const l = await env.COLLECTIONS.list({ prefix: `ord:${k}:` }); const name = l.keys.find(x => x.name.endsWith(':' + lc(hash)))?.name; if (!name) return false;
    const rec = await env.COLLECTIONS.get(name, 'json'); if (!rec) return false; await drop(env, k, rec, 'filled', { skipHook: true }); return true;
  }
  const typedData = (k, p) => ({ domain: domain(k), types: TYPES, primaryType: 'OrderComponents', message: message(p) });

  async function list(env, b) {
    const k = Object.keys(chains).find(x => x === b.chain); if (!k) bad('unknown chain');
    if (!/^0x[0-9a-fA-F]{128,4096}$/.test(b.signature || '')) bad('bad signature');
    const p = clean(b.parameters, feeWallet(env)); const total = p._total; delete p._total;
    const slugs = await slugsFor(env, k, p.offer[0].token); if (!slugs.length) bad('collection not listed on MultiSea');
    const roy = await royaltyFor(env, slugs[0], k);
    if (roy) { const got = p.consideration.slice(1).filter(c => c.recipient === roy.recipient).reduce((s, c) => s + BigInt(c.startAmount), 0n); if (got * 10000n + 10000n < total * BigInt(roy.bps)) bad(`creator royalty (${roy.bps / 100}%) required by this collection`); }
    const hash = orderHash(p);
    const td = { domain: domain(k), types: TYPES, primaryType: 'OrderComponents', message: message(p) };
    let okSig = await verifyTypedData({ address: p.offerer, signature: b.signature, ...td }).catch(() => false);
    if (!okSig) okSig = await client(k).verifyTypedData({ address: p.offerer, signature: b.signature, ...td }).catch(() => false); // ERC-1271 smart wallets
    if (!okSig) bad('signature does not match offerer', 401);
    const l = await liveOrFail(k, p, hash); if (!l.ok) bad(l.why === 'not-approved' ? 'approve Seaport for this collection first' : 'order not valid on-chain: ' + l.why);
    const rec = { chain: k, hash, parameters: p, signature: b.signature, priceWei: total.toString(), slug: slugs[0], createdAt: new Date().toISOString() };
    await env.COLLECTIONS.put(key(k, p, hash), JSON.stringify(rec), { metadata: { p: total.toString(), s: p.offerer, e: Number(p.endTime) }, expiration: Math.max(Number(p.endTime), Math.floor(Date.now() / 1000) + 120) });
    for (const s of slugs) await bust(s, env);
    if (hooks.onList) await hooks.onList(env, p.offerer, k).catch(() => {});
    return { ok: true, orderHash: hash };
  }

  async function records(env, col) {
    // One KV list chain per deployment, run in parallel (was one deployment after another).
    const per = await Promise.all((col.deployments || []).map(async d => {
      const out = []; let cursor;
      do { const l = await env.COLLECTIONS.list({ prefix: `ord:${d.chain}:${lc(d.address)}:`, cursor }); cursor = l.list_complete ? null : l.cursor; for (const kk of l.keys) out.push({ name: kk.name, chain: d.chain }); } while (cursor);
      return out;
    }));
    return per.flat();
  }
  // Build the public listing rows. checkLive=false is used right after the cron sweep (which just validated every order).
  async function compute(env, col, checkLive = true, ctx) {
    const recs = await records(env, col); const out = [];
    await Promise.all(recs.map(async r => {
      const rec = await env.COLLECTIONS.get(r.name, 'json'); if (!rec) return;
      if (checkLive) {
        const l = await live(r.chain, rec.parameters, rec.hash).catch(() => ({ ok: true })); // RPC hiccup: keep
        if (!l.ok) { await drop(env, r.chain, rec, l.why); return; }
      }
      out.push({ source: 'multisea', chain: r.chain, id: Number(rec.parameters.offer[0].identifierOrCriteria), price: Number(rec.priceWei) / 1e18, currency: chains[r.chain].native, orderHash: rec.hash, protocolAddress: lc(SEAPORT), seller: rec.parameters.offerer, endTime: Number(rec.parameters.endTime) });
    }));
    const shown = await hideBlocked(env, col, out, ctx);
    return shown.sort((a, b) => a.chain.localeCompare(b.chain) || a.id - b.id || a.orderHash.localeCompare(b.orderHash));
  }
  // Public listings for a collection: the cron-precomputed KV copy when present (purged on every write), else built live
  // with on-chain validation. Edge-cached 60s fresh + 240s stale-while-revalidate.
  async function listings(env, slug, ctx) {
    const col = await getCollection(env, slug); if (!col) bad('not found', 404);
    return cached(`n:${slug}`, 60, async () => {
      const pre = await env.COLLECTIONS.get('nl:' + slug, 'json').catch(() => null);
      const now = Date.now();
      if (pre?.at && now - pre.at < PRE_MAX_AGE_MS && Array.isArray(pre.listings)) return hideBlocked(env, col, pre.listings.filter(l => l.endTime * 1000 > now), ctx);
      return compute(env, col, true, ctx);
    }, 30, ctx);
  }
  // Cron (after sweep): store each collection's listings in KV 'nl:<slug>'. Written only on change or when older than 1h.
  async function precompute(env, slugs) {
    const res = {};
    for (const slug of slugs) {
      try {
        const col = await getCollection(env, slug); if (!col) continue;
        const rows = await compute(env, col, false);
        const prev = await env.COLLECTIONS.get('nl:' + slug, 'json').catch(() => null);
        if (prev && JSON.stringify(prev.listings) === JSON.stringify(rows) && Date.now() - prev.at < PRE_REWRITE_MS) { res[slug] = 'unchanged'; continue; }
        await env.COLLECTIONS.put('nl:' + slug, JSON.stringify({ at: Date.now(), listings: rows }));
        await caches.default.delete(new Request('https://cache.multisea/n:' + slug)).catch(() => {});
        res[slug] = rows.length;
      } catch (e) { res[slug] = 'error ' + (e?.message || e); }
    }
    return res;
  }
  async function getOrder(env, k, hash) {
    const l = await env.COLLECTIONS.list({ prefix: `ord:${k}:` });
    const name = l.keys.find(x => x.name.endsWith(':' + lc(hash)))?.name; if (!name) bad('order not found', 404);
    const rec = await env.COLLECTIONS.get(name, 'json'); if (!rec) bad('order not found', 404);
    const lv = await liveOrFail(k, rec.parameters, rec.hash); if (!lv.ok) { await drop(env, k, rec, lv.why); bad('listing no longer valid: ' + lv.why, 409); }
    return { chain: k, orderHash: rec.hash, parameters: rec.parameters, signature: rec.signature, priceWei: rec.priceWei, protocolAddress: lc(SEAPORT) };
  }
  async function remove(env, k, hash, address) {
    const l = await env.COLLECTIONS.list({ prefix: `ord:${k}:` }); const name = l.keys.find(x => x.name.endsWith(':' + lc(hash)))?.name; if (!name) bad('order not found', 404);
    const rec = await env.COLLECTIONS.get(name, 'json'); if (lc(rec.parameters.offerer) !== lc(address)) bad('only the seller can remove this listing', 403);
    await env.COLLECTIONS.delete(name); await bust(rec.slug, env);
    return { ok: true, note: 'Removed from MultiSea. The signed order stays valid on-chain until it expires; cancel on-chain or call Seaport incrementCounter() to invalidate all your open orders.' };
  }
  // Instant removal after an on-chain Seaport.cancel: verify isCancelled (or the tx's OrderCancelled event), then delete.
  async function cancelled(env, k, hash, txHash) {
    const l = await env.COLLECTIONS.list({ prefix: `ord:${k}:` }); const name = l.keys.find(x => x.name.endsWith(':' + lc(hash)))?.name;
    if (!name) return { ok: true, removed: false, note: 'not stored (already removed)' };
    const rec = await env.COLLECTIONS.get(name, 'json'); if (!rec) return { ok: true, removed: false };
    const c = client(k);
    for (let i = 0; i < 4; i++) { // public RPCs can lag the wallet's RPC by a block or two
      const st = await c.readContract({ address: SEAPORT, abi: SEA, functionName: 'getOrderStatus', args: [rec.hash] }).catch(() => null);
      let ev = false;
      if (txHash) { const rc = await c.getTransactionReceipt({ hash: txHash }).catch(() => null); if (rc?.status === 'success') ev = parseEventLogs({ abi: EV, logs: rc.logs.filter(g => lc(g.address) === lc(SEAPORT)), eventName: 'OrderCancelled' }).some(e => lc(e.args.orderHash) === lc(rec.hash) && lc(e.args.offerer) === lc(rec.parameters.offerer)); }
      if (st?.[1] || ev) { await drop(env, k, rec, 'cancelled'); return { ok: true, removed: true }; }
      if (st && st[2] > 0n) { await drop(env, k, rec, 'filled'); return { ok: true, removed: true, why: 'filled' }; }
      if (i < 3) await sleep(1500);
    }
    bad('order is not cancelled on-chain (yet)', 409);
  }
  // Instant purge after Seaport.incrementCounter: drop every stored order of this seller on this chain with an older counter.
  async function counterBumped(env, k, seller, txHash) {
    const c = client(k); let ctr = 0n;
    for (let i = 0; i < 4; i++) {
      ctr = await c.readContract({ address: SEAPORT, abi: SEA, functionName: 'getCounter', args: [seller] });
      if (txHash) { const rc = await c.getTransactionReceipt({ hash: txHash }).catch(() => null); const e = rc && parseEventLogs({ abi: EV, logs: rc.logs.filter(g => lc(g.address) === lc(SEAPORT)), eventName: 'CounterIncremented' }).find(e => lc(e.args.offerer) === lc(seller)); if (e && ctr < e.args.newCounter) { await sleep(1500); continue; } }
      break;
    }
    let cursor, removed = 0;
    do {
      const l = await env.COLLECTIONS.list({ prefix: `ord:${k}:`, cursor }); cursor = l.list_complete ? null : l.cursor;
      for (const kk of l.keys) {
        if (kk.metadata?.s && lc(kk.metadata.s) !== lc(seller)) continue;
        const rec = await env.COLLECTIONS.get(kk.name, 'json'); if (!rec || lc(rec.parameters.offerer) !== lc(seller)) continue;
        if (BigInt(rec.parameters.counter) < ctr) { await drop(env, k, rec, 'counter'); removed++; }
      }
    } while (cursor);
    return { ok: true, counter: ctr.toString(), removed };
  }
  // Cron: re-validate every stored order.
  async function sweep(env) {
    let cursor, n = 0, dropped = 0;
    do {
      const l = await env.COLLECTIONS.list({ prefix: 'ord:', cursor }); cursor = l.list_complete ? null : l.cursor;
      for (const kk of l.keys) { n++; const k = kk.name.split(':')[1]; const rec = await env.COLLECTIONS.get(kk.name, 'json'); if (!rec) continue; const lv = await live(k, rec.parameters, rec.hash).catch(() => ({ ok: true })); if (!lv.ok) { dropped++; await drop(env, k, rec, lv.why); } }
    } while (cursor);
    return { checked: n, dropped };
  }
  async function fills(env) {
    const l = await env.COLLECTIONS.list({ prefix: 'nfill:' }); return (await Promise.all(l.keys.slice(-100).map(k => env.COLLECTIONS.get(k.name, 'json')))).filter(Boolean).reverse();
  }
  return { cancelled, counterBumped, list, listings, precompute, getOrder, remove, sweep, fills, royaltyFor, orderHash, clean, dropByHash, typedData };
}
