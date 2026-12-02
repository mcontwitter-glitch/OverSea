// Live USD conversion for listing prices, floors, volume and market cap.
// Amounts stay in their native currency (APE on ApeChain, never ETH); only the USD
// figure is derived, from usdRates() (Worker /rates, cache ≤5 min).

export type UsdPx = { ETH: number | null; APE: number | null; BNB: number | null; SOL?: number | null };
export type UsdRates = UsdPx & { at?: number; source?: string; stale?: boolean };
export const USD_CACHE_MS = 300_000; // 5 minutes; do not use a longer client cache
const STABLE = /^(USD[CGT]|DAI)$/i;

/** USD per 1 unit of `currency` (WETH→ETH, WAPE→APE). Stables are $1. */
export function unitRate(currency: string, rates: UsdRates | null | undefined): number | null {
  if (STABLE.test(currency)) return 1;
  if (!rates) return null;
  const c = currency.replace(/^W/i, '').toUpperCase();
  const r = (rates as Record<string, unknown>)[c];
  return typeof r === 'number' && r > 0 ? r : null;
}

export function priceInUsd(price: number, currency: string, rates?: UsdRates | null): number | null {
  if (!(price > 0)) return null;
  const r = unitRate(currency, rates);
  return r != null ? price * r : null;
}

/** ETH-equivalent of a listing price, for mixed-chain sort / floor comparison. */
export function priceInEth(price: number, currency: string, rates?: UsdRates | number | null): number | null {
  if (!(price > 0)) return null;
  if (/^W?ETH$/i.test(currency)) return price;
  if (typeof rates === 'number' || rates == null) {
    // Legacy signature: only stables convert when given a raw ETH/USD number.
    if (STABLE.test(currency) && rates) return price / rates;
    return null;
  }
  const usd = priceInUsd(price, currency, rates);
  return usd != null && rates.ETH ? usd / rates.ETH : null;
}

export function bestFloor<T extends { price: number; currency: string }>(listings: T[], rates?: UsdRates | number | null): (T & { priceEth: number }) | null {
  let best: (T & { priceEth: number }) | null = null;
  for (const l of listings) {
    const priceEth = priceInEth(l.price, l.currency, rates);
    if (priceEth == null) continue;
    if (!best || priceEth < best.priceEth) best = { ...l, priceEth };
  }
  return best;
}

export function mcapUsd(floorEth: number | null | undefined, supply: number, usd: number | null | undefined) {
  return floorEth && supply && usd ? '$' + Math.round(floorEth * supply * usd).toLocaleString() : '-';
}

/** Market cap from the floor in its own currency × live USD × supply. */
export function mcapFromFloor(price: number | null | undefined, currency: string | null | undefined, supply: number, rates?: UsdRates | null) {
  if (!(price && supply) || !currency) return '-';
  const u = priceInUsd(price, currency, rates);
  return u ? '$' + Math.round(u * supply).toLocaleString() : '-';
}

const fmtAmt = (n: number) => (n >= 100 ? n.toLocaleString(undefined, { maximumFractionDigits: 0 }) : (+n.toFixed(4)).toString());

/** Sum OpenSea-style per-chain volume by currency (never relabel APE as ETH). */
export function volumeText(stats: { volume?: number; volume_symbol?: string }[], rates?: UsdRates | null): { text: string; usd: number | null } {
  const parts = new Map<string, number>();
  let usd = 0, usdOk = true, any = false;
  for (const s of stats) {
    const v = s.volume || 0;
    if (!(v > 0)) continue;
    any = true;
    const sym = (s.volume_symbol || 'ETH').replace(/^W/i, '').toUpperCase();
    parts.set(sym, (parts.get(sym) || 0) + v);
    const r = unitRate(sym, rates);
    if (r == null) usdOk = false;
    else usd += v * r;
  }
  const text = parts.size ? [...parts].map(([k, v]) => `${fmtAmt(v)} ${k}`).join(' + ') : (any ? '0' : '-');
  return { text, usd: parts.size && usdOk ? usd : null };
}

export const usdTitle = (rates?: UsdRates | null) => (rates?.stale ? 'Using last cached USD rate' : '');
