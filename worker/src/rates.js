// Live USD rates for ETH, APE, BNB and SOL. CoinGecko first; Coinbase spot if CoinGecko
// refuses the Worker IP. Cached at most 5 minutes. If both sources fail, the last good
// KV copy is returned with stale: true — never a hardcoded price.
export const RATES_TTL_SEC = 300;
export const RATES_KV = 'cache:usd-rates:v1';

const UA = { accept: 'application/json', 'user-agent': 'multisea-api' };
const ok = r => r && r.ETH > 0 && r.APE > 0 && r.BNB > 0;

async function fromGecko() {
  const j = await fetch('https://api.coingecko.com/api/v3/simple/price?ids=ethereum,apecoin,binancecoin,solana&vs_currencies=usd', { headers: UA, signal: AbortSignal.timeout(8000) }).then(r => r.json());
  return { ETH: j?.ethereum?.usd, APE: j?.apecoin?.usd, BNB: j?.binancecoin?.usd, SOL: j?.solana?.usd, source: 'coingecko' };
}

async function fromCoinbase() {
  const cb = async s => +(await fetch(`https://api.coinbase.com/v2/prices/${s}-USD/spot`, { headers: UA, signal: AbortSignal.timeout(8000) }).then(r => r.json()))?.data?.amount || null;
  const [ETH, APE, BNB, SOL] = await Promise.all(['ETH', 'APE', 'BNB', 'SOL'].map(s => cb(s).catch(() => null)));
  return { ETH, APE, BNB, SOL, source: 'coinbase' };
}

export async function fetchLiveRates() {
  for (const fn of [fromGecko, fromCoinbase]) {
    try {
      const r = await fn();
      if (ok(r)) return { USD: 1, ETH: +r.ETH, APE: +r.APE, BNB: +r.BNB, SOL: r.SOL > 0 ? +r.SOL : null, source: r.source, at: Math.floor(Date.now() / 1000), stale: false };
    } catch {}
  }
  return null;
}

export async function getRates(env, { fresh = false } = {}) {
  const now = Math.floor(Date.now() / 1000);
  let cached = null;
  if (env?.COLLECTIONS) try { cached = await env.COLLECTIONS.get(RATES_KV, 'json'); } catch {}
  if (!fresh && cached && ok(cached) && typeof cached.at === 'number' && now - cached.at < RATES_TTL_SEC) return { USD: 1, ...cached, stale: false };
  const live = await fetchLiveRates();
  if (live) {
    if (env?.COLLECTIONS) await env.COLLECTIONS.put(RATES_KV, JSON.stringify(live), { expirationTtl: 3600 }).catch(() => {});
    return live;
  }
  if (cached && ok(cached)) return { USD: 1, ...cached, stale: true, source: `${cached.source || 'cache'}+stale` };
  throw new Error('rates');
}

export function ratesJson(r) {
  return new Response(JSON.stringify({ ETH: r.ETH, APE: r.APE, BNB: r.BNB, SOL: r.SOL ?? null, at: r.at, source: r.source, stale: !!r.stale }), {
    headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=30, s-maxage=30, stale-while-revalidate=60, stale-if-error=300' },
  });
}

export async function handleRates(req, env, url) {
  const p = url.pathname.split('/').filter(Boolean);
  if (req.method !== 'GET' || p[0] !== 'rates' || p.length !== 1) return undefined;
  try {
    const r = await getRates(env, { fresh: url.searchParams.get('fresh') === '1' });
    return ratesJson(r);
  } catch {
    return new Response(JSON.stringify({ error: 'rates unavailable' }), { status: 502, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
  }
}
