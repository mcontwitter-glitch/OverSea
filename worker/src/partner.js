// Public MultiSea partner launch API. Partners launch collections on existing Launchpad
// factories; creators pay list()/prepay()/createDrop themselves; the worker only auto-approves
// and (when LAUNCHPAD_APPROVER_KEY is set) signs EIP-712 approvals for those drops.
// API keys are issued by a MultiSea admin only. The secret is shown once; only its SHA-256 is stored.
// KV (COLLECTIONS): partner:<id>, partnerkey:<hash>, partner:origins, partnercap:<id>:<day>,
// pmod:<ts>:<slug>, plus existing ldrop:/col:/bjob: records.
// New listings / prepays go to MultiSeaFactoryV4 (2-of-2 DVN wiring) once its address is recorded in bridge.json, else the V3 `factory`.
const curFac = ch => (ch?.factoryV4 && !/^0x0{40}$/i.test(ch.factoryV4) ? ch.factoryV4 : ch?.factory);
import { keccak256, toBytes, encodeFunctionData, parseAbi, parseEventLogs, createPublicClient, http, fallback } from 'viem';

export const KEY_PREFIX_LIVE = 'ms_live_';
export const KEY_PREFIX_TEST = 'ms_test_';
export const KEY_RE = /^ms_(live|test)_[a-zA-Z0-9]{32,128}$/;
export const DEFAULT_DAILY_CREATE = 20;
export const DEFAULT_REF_BPS = 2000;
const FAC_ABI = parseAbi([
  'function listingFee(uint32[] eids) view returns (uint256)',
  'function prepay(bytes32 dropId, uint32[] eids) payable',
  'function list(address nft, uint32[] eids) payable',
  'event Prepaid_(bytes32 indexed dropId, address indexed payer, uint32[] eids, uint256 fee)',
  'event Listed(uint256 indexed id, address indexed nft, address indexed owner, address escrow, uint32[] eids, uint256 fee)',
]);
const MINT_ABI = parseAbi([
  'event Minted(address indexed to, uint256 indexed phaseId, uint256 qty, uint256 paid)',
]);

export async function hashKey(secret) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(secret)));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}
export function safeEq(a, b) {
  const x = String(a || ''), y = String(b || '');
  if (x.length !== y.length) return false;
  let d = 0; for (let i = 0; i < x.length; i++) d |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return d === 0;
}
function newSecret(live = true) {
  const raw = [...crypto.getRandomValues(new Uint8Array(32))].map(b => b.toString(16).padStart(2, '0')).join('');
  return (live ? KEY_PREFIX_LIVE : KEY_PREFIX_TEST) + raw;
}
function newId() {
  return [...crypto.getRandomValues(new Uint8Array(6))].map(b => b.toString(16).padStart(2, '0')).join('');
}
function originOk(o) {
  try { const u = new URL(o); return (u.protocol === 'https:' || /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(o)) && !u.username; } catch { return false; }
}
function normOrigins(list) {
  const out = [];
  for (const raw of Array.isArray(list) ? list : []) {
    const s = String(raw || '').trim().replace(/\/+$/, '');
    if (!s) continue;
    if (!originOk(s)) throw Object.assign(new Error('origins must be https:// URLs (or http://localhost)'), { status: 400 });
    if (!out.includes(s)) out.push(s);
  }
  return out.slice(0, 20);
}
export function partnerCorsHeaders(origin, allowed) {
  const o = origin || '';
  if (!o || !allowed.includes(o)) return null;
  return {
    'access-control-allow-origin': o,
    'access-control-allow-methods': 'GET,POST,OPTIONS',
    'access-control-allow-headers': 'content-type,authorization,solana-client,accept,x-api-key',
    'access-control-max-age': '86400',
    vary: 'origin',
  };
}

export function makePartner({ LP, chains, lc, bad, ADDR, HASH, admins, requireSession, launchpad, growth, now = () => Date.now(), fetchImpl = fetch, feeOf, receiptOf, site = 'https://multisea.io' }) {
  const put = (env, k, v) => env.COLLECTIONS.put(k, typeof v === 'string' ? v : JSON.stringify(v));
  const kvj = (env, k) => env.COLLECTIONS.get(k, 'json');
  const publicPartner = p => p && { id: p.id, name: p.name, contact: p.contact, wallet: p.wallet, origins: p.origins, webhookUrl: p.webhookUrl || null, status: p.status, dailyCreateCap: p.dailyCreateCap, createdAt: p.createdAt, createdBy: p.createdBy };

  async function allOrigins(env) {
    return (await kvj(env, 'partner:origins')) || [];
  }
  async function refreshOrigins(env) {
    const l = await env.COLLECTIONS.list({ prefix: 'partner:' });
    const set = new Set();
    for (const k of l.keys) {
      if (k.name === 'partner:origins' || k.name.startsWith('partner:origins')) continue;
      if (!/^partner:[0-9a-f]+$/.test(k.name)) continue;
      const rec = await kvj(env, k.name);
      if (rec?.status === 'active') for (const o of rec.origins || []) set.add(o);
    }
    const arr = [...set];
    await put(env, 'partner:origins', arr);
    return arr;
  }
  async function loadPartner(env, id) { return id ? kvj(env, 'partner:' + id) : null; }
  async function isActivePartner(env, id) {
    const p = await loadPartner(env, id);
    return !!(p && p.status === 'active');
  }

  function readSecret(req) {
    const raw = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '').trim()
      || (req.headers.get('x-api-key') || '').trim();
    return raw || '';
  }
  async function requirePartner(req, env) {
    const secret = readSecret(req);
    if (!KEY_RE.test(secret)) bad('missing or invalid partner API key', 401);
    const h = await hashKey(secret);
    const rec = await kvj(env, 'partnerkey:' + h);
    if (!rec?.id) bad('missing or invalid partner API key', 401);
    const p = await loadPartner(env, rec.id);
    if (!p || p.status !== 'active') bad('partner API key revoked', 401);
    const stored = rec.hash || h;
    if (!safeEq(stored, h) && rec.hash && !safeEq(rec.hash, h)) bad('missing or invalid partner API key', 401);
    const origin = (req.headers.get('origin') || '').replace(/\/+$/, '');
    if (origin && !(p.origins || []).includes(origin)) bad('origin not allowed', 403);
    await limitPartner(env, p.id);
    return p;
  }
  async function limitPartner(env, id) {
    if (env.PARTNER_RL?.limit) {
      const { success } = await env.PARTNER_RL.limit({ key: id });
      if (!success) bad('rate limited', 429);
    }
  }
  async function bumpDaily(env, p) {
    const day = new Date(now()).toISOString().slice(0, 10);
    const key = 'partnercap:' + p.id + ':' + day;
    const cap = Number(p.dailyCreateCap || DEFAULT_DAILY_CREATE);
    const cur = Number((await kvj(env, key))?.n || 0);
    if (cur >= cap) bad('daily create cap reached', 429);
    await put(env, key, { n: cur + 1 });
  }

  function v1Body(b) {
    if (!b || typeof b !== 'object') bad('invalid JSON');
    if (b.mode === 'multichain' || (Array.isArray(b.chains) && b.chains.length > 1)) bad('v1 supports a single chain per drop');
    if (b.nftType && b.nftType !== 'erc721') bad('v1 is standard ERC-721 only');
    const chain = String(b.chain || (Array.isArray(b.chains) ? b.chains[0] : '') || '');
    if (!chain) bad('chain required');
    const supply = b.maxSupply ?? b.supply;
    const price = b.price ?? b.phases?.[0]?.price;
    if (price == null || price === '') bad('price required (wei string)');
    const start = b.start ?? b.phases?.[0]?.start ?? Math.floor(now() / 1000);
    const end = b.end ?? b.phases?.[0]?.end ?? 0;
    const baseURI = String(b.baseURI || '').trim();
    if (!baseURI) bad('base URI required (partner-pinned ipfs://, ar:// or https://)');
    const creator = lc(b.creator || '');
    if (!ADDR.test(creator)) bad('creator wallet address required');
    const logo = String(b.logo || '').trim(), banner = String(b.banner || '').trim();
    return {
      name: b.name, symbol: b.symbol, slug: b.slug, description: b.description, website: b.website, x: b.x,
      logo: logo || undefined, banner: banner || undefined,
      mode: 'single', chains: [chain], maxSupply: supply, creatorReserve: b.creatorReserve ?? 0,
      royaltyBps: b.royaltyBps ?? 0, payout: b.payout || creator, royaltyReceiver: b.royaltyReceiver || b.payout || creator,
      reveal: 'instant', baseURI, phases: [{ name: String(b.phaseName || 'Public'), kind: 'public', start, end, price: String(price), maxPerWallet: b.maxPerWallet ?? 0, maxSupply: 0 }],
      _creator: creator,
    };
  }

  async function inbox(env, ev) {
    const id = String(now()).padStart(15, '0') + ':' + (ev.slug || 'drop');
    await put(env, 'pmod:' + id, ev);
    const urls = [ev.webhookUrl, env.MODERATION_WEBHOOK_URL].filter(Boolean);
    for (const url of urls) {
      try { await fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-multisea-event': ev.type || 'partner-submit' }, body: JSON.stringify(ev), signal: AbortSignal.timeout(8000) }); }
      catch (e) { console.log('partner webhook', e?.message); }
    }
  }

  async function cfg(env) {
    if (env.__bridgeCfg) return env.__bridgeCfg;
    const r = await fetchImpl(env.BRIDGE_CFG_URL || (site + '/bridge.json'), { cf: { cacheTtl: 300 } });
    if (!r?.ok) bad('bridge config unavailable', 502);
    return r.json();
  }
  function eidsFor(c, native) {
    const keys = Object.keys(c.chains || {}).filter(k => curFac(c.chains[k]));
    if (!keys.includes(native)) bad('no MultiSea factory on ' + native);
    return [native, ...keys.filter(k => k !== native)].map(k => Number(c.chains[k].eid));
  }
  async function listingFee(env, native, eids) {
    if (feeOf) return feeOf(native, eids);
    const c = await cfg(env); const ch = c.chains[native]; const fac = curFac(ch); if (!fac) bad('no factory on ' + native);
    const urls = [ch.rpc, ...(ch.rpcs || [])].filter(Boolean);
    const pub = createPublicClient({ transport: urls.length > 1 ? fallback(urls.map(u => http(u, { timeout: 10000, retryCount: 0 }))) : http(ch.rpc, { timeout: 15000 }) });
    const fee = await pub.readContract({ address: fac, abi: FAC_ABI, functionName: 'listingFee', args: [eids] });
    return { factory: fac, fee: fee.toString(), eids, chainId: ch.chainId, native: ch.native };
  }
  async function receipt(env, chain, tx) {
    if (receiptOf) return receiptOf(chain, tx);
    const c = await cfg(env); const ch = c.chains[chain]; if (!ch?.rpc) bad('unknown chain');
    const urls = [ch.rpc, ...(ch.rpcs || [])].filter(Boolean);
    const pub = createPublicClient({ transport: urls.length > 1 ? fallback(urls.map(u => http(u, { timeout: 10000, retryCount: 0 }))) : http(ch.rpc, { timeout: 15000 }) });
    const r = await pub.getTransactionReceipt({ hash: tx }).catch(() => null);
    if (!r) bad('transaction not found', 404);
    return r;
  }

  function mintLink(slug, ref) {
    const mintUrl = site + '/launchpad/' + slug;
    const embedUrl = site + '/embed/mint/?slug=' + encodeURIComponent(slug) + (ref ? ('&ref=' + encodeURIComponent(ref)) : '');
    const snippet = '<script src="' + site + '/embed.js" data-slug="' + slug + '"' + (ref ? (' data-ref="' + ref + '"') : '') + '></script>';
    return { mintUrl, embedUrl, snippet };
  }

  async function jobOf(env, slug) {
    return kvj(env, 'bjob:' + slug);
  }

  async function requireAdmin(req, env) {
    const s = await requireSession(req, env);
    if (!admins(env).includes(s.address)) bad('admin only', 403);
    return s;
  }

  async function handle(req, env, url, p, M, body) {
    // ---- admin: issue / list / revoke / rotate / delist / inbox ----
    if (p[0] === 'admin' && p[1] === 'partners') {
      const s = await requireAdmin(req, env);
      const autoSign = !!env.LAUNCHPAD_APPROVER_KEY;
      if (M === 'GET' && p.length === 2) {
        const l = await env.COLLECTIONS.list({ prefix: 'partner:' });
        const partners = [];
        for (const k of l.keys) {
          if (!/^partner:[0-9a-f]+$/.test(k.name)) continue;
          const rec = await kvj(env, k.name); if (rec) partners.push(publicPartner(rec));
        }
        return { partners, autoSign };
      }
      if (M === 'GET' && p[2] === 'inbox' && p.length === 3) {
        const l = await env.COLLECTIONS.list({ prefix: 'pmod:' });
        const items = [];
        for (const k of l.keys.slice(-100)) { const rec = await kvj(env, k.name); if (rec) items.push(rec); }
        items.sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));
        return { inbox: items.slice(0, 50), autoSign };
      }
      if (M === 'POST' && p.length === 2) {
        const b = await body();
        const name = String(b.name || '').trim().slice(0, 80); if (name.length < 2) bad('name required');
        const contact = String(b.contact || '').trim().slice(0, 200);
        const wallet = lc(b.wallet || ''); if (!ADDR.test(wallet)) bad('referral wallet address required');
        const origins = normOrigins(b.origins);
        const webhookUrl = String(b.webhookUrl || '').trim().slice(0, 300);
        if (webhookUrl && !/^https:\/\/\S+$/.test(webhookUrl)) bad('webhook must be https');
        const dailyCreateCap = Math.max(1, Math.min(1000, Number(b.dailyCreateCap || DEFAULT_DAILY_CREATE) || DEFAULT_DAILY_CREATE));
        const id = newId();
        const secret = newSecret(true);
        const hash = await hashKey(secret);
        const rec = { id, name, contact, wallet, origins, webhookUrl: webhookUrl || null, status: 'active', dailyCreateCap, createdAt: new Date(now()).toISOString(), createdBy: s.address };
        await put(env, 'partner:' + id, rec);
        await put(env, 'partnerkey:' + hash, { id, hash, at: rec.createdAt });
        await refreshOrigins(env);
        await growth?.registerCode?.(env, wallet);
        return { ok: true, partner: publicPartner(rec), secret, autoSign, note: 'Copy the secret now. MultiSea cannot show it again.' };
      }
      if (M === 'POST' && p[2] && p[3] === 'revoke' && p.length === 4) {
        const rec = await loadPartner(env, p[2]); if (!rec) bad('not found', 404);
        rec.status = 'revoked'; rec.revokedAt = new Date(now()).toISOString(); rec.revokedBy = s.address;
        await put(env, 'partner:' + rec.id, rec);
        const l = await env.COLLECTIONS.list({ prefix: 'partnerkey:' });
        for (const k of l.keys) { const row = await kvj(env, k.name); if (row?.id === rec.id) await env.COLLECTIONS.delete(k.name); }
        await refreshOrigins(env);
        return { ok: true, partner: publicPartner(rec) };
      }
      if (M === 'POST' && p[2] && p[3] === 'rotate' && p.length === 4) {
        const rec = await loadPartner(env, p[2]); if (!rec) bad('not found', 404);
        if (rec.status !== 'active') bad('partner is revoked', 400);
        const l = await env.COLLECTIONS.list({ prefix: 'partnerkey:' });
        for (const k of l.keys) { const row = await kvj(env, k.name); if (row?.id === rec.id) await env.COLLECTIONS.delete(k.name); }
        const secret = newSecret(true);
        const hash = await hashKey(secret);
        await put(env, 'partnerkey:' + hash, { id: rec.id, hash, at: new Date(now()).toISOString() });
        rec.rotatedAt = new Date(now()).toISOString(); rec.rotatedBy = s.address;
        await put(env, 'partner:' + rec.id, rec);
        return { ok: true, partner: publicPartner(rec), secret, note: 'Copy the new secret now. The previous key no longer works.' };
      }
      if (M === 'POST' && p[2] === 'delist' && p.length === 4) {
        const slug = p[3];
        const d = await kvj(env, 'ldrop:' + slug);
        if (!d) { // plain marketplace collection (no launchpad drop): delist col: directly
          const c = await kvj(env, 'col:' + slug); if (!c) bad('no such drop or collection', 404);
          await put(env, 'col:' + slug, { ...c, status: 'delisted', delistedAt: new Date(now()).toISOString(), delistedBy: s.address });
          return { ok: true, status: 'delisted', slug };
        }
        const live = { ...d, status: 'delisted', delistedAt: new Date(now()).toISOString(), delistedBy: s.address };
        await put(env, 'ldrop:' + slug, live);
        const col = await kvj(env, 'col:' + slug);
        if (col) { col.status = 'delisted'; col.delistedAt = live.delistedAt; col.delistedBy = s.address; await put(env, 'col:' + slug, col); }
        return { ok: true, status: 'delisted', slug };
      }
      return undefined;
    }

    // ---- public widget hints (same-origin embed on multisea.io; no key) ----
    if (M === 'GET' && p[0] === 'partner' && p[1] === 'v1' && p[2] === 'widget' && p.length === 4) {
      const d = await kvj(env, 'ldrop:' + p[3]);
      if (!d || d.status === 'delisted') bad('not found', 404);
      const partner = d.partnerId ? await loadPartner(env, d.partnerId) : null;
      const origins = (partner?.status === 'active' ? partner.origins : []) || [];
      return { slug: d.slug, name: d.name, status: d.status, embedOrigins: origins, ref: partner?.wallet ? undefined : d.partnerRef, partnerCode: d.partnerCode || null, deployed: d.status === 'live' && Array.isArray(d.deployments) && d.deployments.length > 0 };
    }

    if (M === 'POST' && p[0] === 'launchpad' && p[1] === 'report-mint' && p.length === 3) {
      const d = await kvj(env, 'ldrop:' + p[2]);
      if (!d || d.status === 'delisted' || d.source !== 'partner' || !d.partnerId) bad('not found', 404);
      const pr = await loadPartner(env, d.partnerId); if (!pr || pr.status !== 'active') bad('partner API key revoked', 403);
      const b = await body();
      return await reportMint(env, d, pr, String(b.chain || d.chains[0]), String(b.tx || ''));
    }
    if (p[0] !== 'partner' || p[1] !== 'v1') return undefined;

    // Path is /partner/v1… — require a key for the rest.
    if (p.length === 2 && M === 'GET') {
      const pr = await requirePartner(req, env);
      return { ok: true, partner: { id: pr.id, name: pr.name }, version: 1 };
    }
    const pr = await requirePartner(req, env);

    if (M === 'POST' && p[2] === 'collections' && p.length === 3 && p[2] !== 'collections-x') {
      // list-existing is a sibling route
    }
    if (M === 'POST' && p[2] === 'collections' && p[3] === 'list-existing' && p.length === 4) {
      const b = await body();
      const chain = String(b.chain || '');
      const nft = lc(b.nft || '');
      if (!chains[chain] || !ADDR.test(nft)) bad('chain and nft address required');
      const c = env.__bridgeCfg || await cfg(env);
      const eids = Array.isArray(b.eids) && b.eids.length ? b.eids.map(Number) : eidsFor(c, chain);
      const q = await listingFee(env, chain, eids);
      const data = encodeFunctionData({ abi: FAC_ABI, functionName: 'list', args: [nft, eids] });
      return { ok: true, tx: { to: q.factory, data, value: q.fee, chain, chainId: q.chainId, eids: q.eids }, fee: q.fee, native: q.native, note: 'The collection owner signs and pays this on the native chain, then POST /bridge/direct with the tx hash.' };
    }

    if (M === 'POST' && p[2] === 'collections' && p.length === 3) {
      const raw = await body();
      const b = v1Body(raw);
      const d = launchpad.validate(b, b._creator);
      if ((await kvj(env, 'ldrop:' + d.slug)) || (await env.COLLECTIONS.get('lpending:' + d.slug)) || (await env.COLLECTIONS.get('col:' + d.slug))) bad('slug already used');
      await bumpDaily(env, pr);
      const rec = {
        ...d, kind: 'drop', submitter: b._creator, status: 'approved', source: 'partner', partnerId: pr.id,
        submittedAt: new Date(now()).toISOString(), approvedAt: new Date(now()).toISOString(), approvedBy: 'partner-auto',
        partnerCode: (await growth?.registerCode?.(env, pr.wallet)) || undefined,
      };
      await put(env, 'ldrop:' + rec.slug, rec);
      await inbox(env, { type: 'partner-submit', at: rec.submittedAt, slug: rec.slug, name: rec.name, creator: rec.submitter, partnerId: pr.id, partner: pr.name, uris: { baseURI: rec.baseURI, logo: rec.logo || null, banner: rec.banner || null }, webhookUrl: pr.webhookUrl, chain: rec.chains[0], supply: rec.maxSupply });
      const ref = rec.partnerCode;
      return { ok: true, status: 'approved', slug: rec.slug, drop: launchpad.pub(rec), ...mintLink(rec.slug, ref), autoSign: !!env.LAUNCHPAD_APPROVER_KEY };
    }

    if (p[2] === 'collections' && p.length >= 4) {
      const slug = p[3];
      const d = await kvj(env, 'ldrop:' + slug);
      if (!d || d.partnerId !== pr.id) bad('not found', 404);

      if (M === 'GET' && p.length === 4) {
        const job = await jobOf(env, slug);
        return { drop: launchpad.pub(d), status: d.status, job: job ? { step: job.step, listingId: job.listingId || null, tries: job.tries, waiting: job.waiting || null } : null, ...mintLink(slug, d.partnerCode) };
      }
      if (M === 'GET' && p[4] === 'mint-link' && p.length === 5) return mintLink(slug, d.partnerCode);

      if (M === 'GET' && p[4] === 'prepay' && p.length === 5) {
        const chain = d.chains[0];
        const c = env.__bridgeCfg || await cfg(env);
        const eids = eidsFor(c, chain);
        const dropId = keccak256(toBytes(d.slug));
        const q = await listingFee(env, chain, eids);
        const data = encodeFunctionData({ abi: FAC_ABI, functionName: 'prepay', args: [dropId, eids] });
        return { ok: true, tx: { to: q.factory, data, value: q.fee, chain, chainId: q.chainId, eids: q.eids, dropId }, fee: q.fee, native: q.native, note: 'The creator signs and pays this, then POST .../prepay with the tx hash. The worker does not send this transaction.' };
      }
      if (M === 'POST' && p[4] === 'prepay' && p.length === 5) {
        const b = await body();
        const chain = d.chains[0];
        const tx = String(b.tx || '');
        if (!HASH.test(tx)) bad('tx hash required');
        const r = await receipt(env, chain, tx);
        if (r.status && r.status !== 'success' && r.status !== 1 && r.status !== '0x1') bad('prepay transaction failed');
        const ev = parseEventLogs({ abi: FAC_ABI, logs: r.logs || [], eventName: 'Prepaid_' })[0];
        if (!ev) bad('no Prepaid event in that transaction');
        const dropId = keccak256(toBytes(d.slug));
        if (String(ev.args.dropId).toLowerCase() !== dropId.toLowerCase()) bad('prepay is for a different drop');
        const live = { ...d, bridgePrepay: { chain, dropId, eids: ev.args.eids.map(Number), tx } };
        await put(env, 'ldrop:' + slug, live);
        return { ok: true, drop: launchpad.pub(live), bridgePrepay: live.bridgePrepay };
      }

      if (M === 'POST' && p[4] === 'report-mint' && p.length === 5) {
        const b = await body();
        return await reportMint(env, d, pr, String(b.chain || d.chains[0]), String(b.tx || ''));
      }
    }
    return undefined;
  }

  async function reportMint(env, d, pr, chain, tx) {
    if (d.status === 'delisted') bad('drop delisted', 404);
    if (!HASH.test(tx)) bad('tx hash required');
    const dep = (d.deployments || []).find(x => x.chain === chain);
    if (!dep) bad('drop is not deployed on ' + chain);
    const r = await receipt(env, chain, tx);
    const evs = parseEventLogs({ abi: MINT_ABI, logs: r.logs || [], eventName: 'Minted' });
    const addr = lc(dep.address);
    // Prefer logs whose address matches the drop; if the stub receipt has no address, accept all Minted logs.
    const hits = evs.filter(e => !e.address || lc(e.address) === addr);
    const use = hits.length ? hits : evs;
    if (!use.length) bad('no Minted event for this drop in that transaction');
    const feeBps = BigInt(LP.platformFeeBps ?? 50);
    const refBps = (await growth?.cfgOf?.(env))?.refBps ?? DEFAULT_REF_BPS;
    const out = [];
    for (const ev of use) {
      const paid = BigInt(ev.args.paid);
      const plat = paid * feeBps / 10000n;
      const rec = await growth.accrueMintFee(env, { partnerWallet: pr.wallet, slug: d.slug, chain, tx, logIndex: ev.logIndex ?? ev.index ?? 0, paidWei: paid.toString(), feeWei: plat.toString(), refBps, partnerId: pr.id });
      out.push(rec);
    }
    return { ok: true, mints: out };
  }

  return { handle, requirePartner, isActivePartner, hashKey, v1Body, publicPartner, allOrigins, refreshOrigins, mintLink };
}

export async function lookupPartnerOrigins(env, req) {
  const o = (req.headers.get('origin') || '').replace(/\/+$/, '');
  if (!o) return [];
  const listed = (await env.COLLECTIONS.get('partner:origins', 'json')) || [];
  return listed.includes(o) ? [o] : [];
}
