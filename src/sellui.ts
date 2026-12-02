// Shared List / Cancel / Buy button state for collection cards and wallet profiles.
// Pure (no DOM, no wallet) so it can be unit-tested. openSell / cancelListing / buyNative stay in sell.ts.
export type HolderLoc = { chain: string; owner: string; also?: { chain: string; owner: string }[] };
export type ListingRow = {
  chain: string; id: number; price: number; currency: string;
  orderHash?: string; protocolAddress?: string; seller?: string;
  source?: 'opensea' | 'multisea'; name?: string; image?: string; priceEth?: number | null;
  endTime?: number;
};

const lc = (s?: string | null) => String(s || '').toLowerCase();
export const listingKey = (chain: string, id: string | number) => chain + ':' + id;

export function mergeListingRows(os: ListingRow[] = [], nat: ListingRow[] = []): ListingRow[] {
  return [
    ...os.map(l => ({ ...l, source: (l.source || 'opensea') as 'opensea' })),
    ...nat.map(l => ({ ...l, source: 'multisea' as const })),
  ];
}

export function cheapestByKey(rows: ListingRow[]): Map<string, ListingRow> {
  const m = new Map<string, ListingRow>();
  for (const l of rows) {
    const k = listingKey(l.chain, l.id);
    const c = m.get(k);
    if (!c || l.price < c.price) m.set(k, l);
  }
  return m;
}

/** True when `me` holds this token on `chain` (primary location or a bridged mirror in `also`). */
export function holderOnChain(loc: HolderLoc | undefined, chain: string, me?: string | null): boolean {
  if (!me || !loc) return false;
  const m = lc(me);
  if (loc.chain === chain && lc(loc.owner) === m) return true;
  return !!loc.also?.some(a => a.chain === chain && lc(a.owner) === m);
}

/** Native MultiSea listings are allowed on every chain `/native/config` reports. OpenSea is optional extra. */
export function listSupport(chain: string, nativeChains?: Record<string, unknown> | null): { ok: true } | { ok: false; reason: string } {
  if (nativeChains && Object.prototype.hasOwnProperty.call(nativeChains, chain)) return { ok: true };
  if (nativeChains && Object.keys(nativeChains).length) {
    return { ok: false, reason: 'This token can’t be listed on this chain. MultiSea listings aren’t available here.' };
  }
  return { ok: false, reason: 'Listing isn’t available yet. Try again in a moment.' };
}

export function buyable(l?: ListingRow | null, osSlug?: string | null): boolean {
  if (!l) return false;
  if (l.source === 'multisea') return !!l.orderHash;
  return !!(osSlug || l.source === 'opensea');
}

export type SellBtn =
  | { kind: 'list' }
  | { kind: 'cancel'; price: number; currency: string }
  | { kind: 'buy' }
  | { kind: 'hidden' }
  | { kind: 'unsupported'; reason: string };

export function sellBtnState(opts: {
  me?: string | null;
  ownsOnChain: boolean;
  listing?: ListingRow | null;
  support: { ok: true } | { ok: false; reason: string };
  osSlug?: string | null;
}): SellBtn {
  const me = opts.me ? lc(opts.me) : '';
  const l = opts.listing || null;
  if (opts.ownsOnChain && me) {
    if (l && lc(l.seller) === me) return { kind: 'cancel', price: l.price, currency: l.currency };
    if (opts.support.ok) return { kind: 'list' };
    return { kind: 'unsupported', reason: opts.support.reason };
  }
  if (buyable(l, opts.osSlug) && (!me || lc(l!.seller) !== me)) return { kind: 'buy' };
  return { kind: 'hidden' };
}

const esc = (s: string) => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));

export function sellBtnHtml(st: SellBtn, key: string, cls = '', fmt: (n: number) => string = String): string {
  if (st.kind === 'list') return `<button type="button" class="buy ${cls}" data-sell="${esc(key)}">List for sale</button>`;
  if (st.kind === 'cancel') return `<button type="button" class="buy ghost ${cls}" data-cancel="${esc(key)}">Cancel listing · ${esc(fmt(st.price))} ${esc(st.currency)}</button>`;
  if (st.kind === 'buy') return `<button type="button" class="buy ${cls}" data-buy="${esc(key)}">Buy</button>`;
  if (st.kind === 'unsupported') return `<p class="mut small sell-na">${esc(st.reason)}</p>`;
  return '';
}
