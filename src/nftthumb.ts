// Tiny NFT thumbnail previews for escrow deposit pickers (Founder "Fund with NFTs" / "Deposit more NFTs").
// Resolves an image URL per (chain, collection, tokenId), caches it in memory, and fills placeholders lazily
// (only boxes near the viewport) with a small number of concurrent lookups.
import { parseAbi, type Hex } from 'viem';
import CFG from '../config/collections.json';
import { API, readClient } from './wallet';
import { imageSrc, ipfsPath, decodeDataJson } from './datauri';
import { esc } from './gx';

type Col = { slug: string; deployments: { chain: string; address: string }[]; idStart?: number; idEnd?: number };
const BUILTIN = (CFG as any).collections as Col[];
const cache = new Map<string, string>();          // key -> resolved URL ('' = none found)
const inflight = new Map<string, Promise<string>>();
const slugCache = new Map<string, Promise<string>>();
let listP: Promise<Col[]> | null = null;
const keyOf = (chain: string, col: string, id: number) => chain + ':' + col.toLowerCase() + ':' + id;
const apiBase = () => (API || 'https://api.multisea.io').replace(/\/$/, '');
const URI = parseAbi(['function tokenURI(uint256) view returns (string)', 'function uri(uint256) view returns (string)']);

const builtin = (chain: string, col: string) => BUILTIN.find(c => c.deployments.some(d => d.chain === chain && d.address.toLowerCase() === col.toLowerCase()));

/** MultiSea slug for a collection contract (built-in list first, then the API's community collections). */
function slugOf(chain: string, col: string, hint?: string): Promise<string> {
  if (hint) return Promise.resolve(hint);
  const b = builtin(chain, col); if (b) return Promise.resolve(b.slug);
  const k = chain + ':' + col.toLowerCase();
  let p = slugCache.get(k);
  if (!p) {
    listP ??= fetch(apiBase() + '/collections').then(r => r.ok ? r.json() : null).then(j => (j?.collections || []) as Col[]).catch(() => [] as Col[]);
    p = listP.then(list => list.find(c => (c.deployments || []).some(d => d.chain === chain && String(d.address).toLowerCase() === col.toLowerCase()))?.slug || '');
    slugCache.set(k, p);
  }
  return p;
}

async function fromApi(chain: string, col: string, id: number, slugHint?: string): Promise<string> {
  const slug = await slugOf(chain, col, slugHint); if (!slug) return '';
  try {
    const r = await fetch(apiBase() + '/os/' + encodeURIComponent(slug) + '/nft?chain=' + encodeURIComponent(chain) + '&id=' + id, { signal: AbortSignal.timeout(15_000) });
    if (!r.ok) return '';
    const j = await r.json();
    return typeof j?.image === 'string' && j.image ? imageSrc(j.image, apiBase()) : '';
  } catch { return ''; }
}

async function metaJson(uri: string): Promise<any> {
  if (/^data:application\/json/i.test(uri)) return decodeDataJson(uri);
  const p = ipfsPath(uri);
  const u = p ? apiBase() + '/img/ipfs/' + p : /^https:\/\/\S+$/i.test(uri) ? uri : '';
  if (!u) return null;
  try { const r = await fetch(u, { signal: AbortSignal.timeout(15_000) }); return r.ok ? await r.json() : null; } catch { return null; }
}

async function fromChain(chain: string, col: string, id: number): Promise<string> {
  const pc = readClient(chain);
  let uri = '';
  for (const fn of ['tokenURI', 'uri'] as const) {
    try { uri = String(await pc.readContract({ address: col as Hex, abi: URI, functionName: fn, args: [BigInt(id)] }) || ''); if (uri) break; } catch {}
  }
  if (!uri) return '';
  if (uri.startsWith('data:image/')) return uri;
  if (/^data:application\/json/i.test(uri)) { const j = decodeDataJson(uri); return typeof j?.image === 'string' ? imageSrc(j.image, apiBase()) : ''; }
  if (/\.(png|jpe?g|gif|webp|svg)(\?.*)?$/i.test(uri)) return imageSrc(uri, apiBase());
  const j = await metaJson(uri.replace(/\{id\}/g, id.toString(16).padStart(64, '0')));
  const img = j && typeof j.image === 'string' ? j.image : (j && typeof j.image_url === 'string' ? j.image_url : '');
  return img ? imageSrc(img, apiBase()) : '';
}

async function resolve(chain: string, col: string, id: number, slug?: string): Promise<string> {
  const b = builtin(chain, col);
  if (b && (b.idStart == null || (id >= b.idStart && id <= (b.idEnd ?? Infinity)))) return import.meta.env.BASE_URL + 'img/' + b.slug + '/s/' + id + '.webp';
  const a = await fromApi(chain, col, id, slug);
  if (a) return a;
  return fromChain(chain, col, id);
}

export function thumbUrlFor(chain: string, col: string, id: number, slug?: string): Promise<string> {
  const k = keyOf(chain, col, id);
  if (cache.has(k)) return Promise.resolve(cache.get(k)!);
  let p = inflight.get(k);
  if (!p) {
    p = resolve(chain, col, id, slug).catch(() => '').then(u => { cache.set(k, u || ''); inflight.delete(k); return u || ''; });
    inflight.set(k, p);
  }
  return p;
}

/** Placeholder markup for one picker box. data-nth = chain|collection|id[|slug]. */
export function thumbSlot(chain: string, col: string, id: number, slug?: string): string {
  const k = keyOf(chain, col, id);
  const known = cache.has(k); const u = cache.get(k) || '';
  const inner = u ? '<img src="' + esc(u) + '" alt="" loading="lazy" decoding="async" width="28" height="28">' : '';
  return '<span class="nth' + (known && !u ? ' nth-none' : '') + '" data-nth="' + esc(chain + '|' + col + '|' + id + (slug ? '|' + slug : '')) + '"' + (known ? ' data-nth-done="1"' : '') + ' aria-hidden="true">' + inner + '</span>';
}

// ---- lazy fill: small concurrency, only for slots near the viewport ----
const MAX_CONCURRENT = 4;
let active = 0;
const queue: HTMLElement[] = [];
const io = typeof IntersectionObserver !== 'undefined' ? new IntersectionObserver(es => {
  for (const e of es) if (e.isIntersecting) { io!.unobserve(e.target); queue.push(e.target as HTMLElement); }
  pump();
}, { rootMargin: '200px' }) : null;

function paint(slot: HTMLElement, url: string) {
  slot.dataset.nthDone = '1';
  if (!url) { slot.classList.add('nth-none'); slot.innerHTML = ''; return; }
  const img = document.createElement('img');
  img.alt = ''; img.loading = 'lazy'; img.decoding = 'async'; img.width = 28; img.height = 28;
  img.onerror = () => { slot.classList.add('nth-none'); img.remove(); };
  img.src = url;
  slot.replaceChildren(img);
}

function pump() {
  while (active < MAX_CONCURRENT && queue.length) {
    const slot = queue.shift()!;
    if (!slot.isConnected || slot.dataset.nthDone) continue;
    const [chain, col, id, slug] = (slot.dataset.nth || '').split('|');
    if (!chain || !col || !/^\d+$/.test(id || '')) continue;
    active++;
    const attr = slot.dataset.nth || '';
    thumbUrlFor(chain, col, +id, slug || undefined).then(u => {
      // Fill every matching slot currently rendered (a redraw may have replaced this one).
      document.querySelectorAll<HTMLElement>('[data-nth="' + CSS.escape(attr) + '"]').forEach(s => { if (!s.dataset.nthDone) paint(s, u); });
      if (!slot.dataset.nthDone) paint(slot, u);
    }).finally(() => { active--; pump(); });
  }
}

/** Call after rendering a picker: observes new thumbnail slots and fills them lazily. */
export function hydrateThumbs(root: ParentNode | null | undefined) {
  if (!root) return;
  root.querySelectorAll<HTMLElement>('[data-nth]:not([data-nth-done])').forEach(slot => {
    const img = slot.querySelector('img');
    if (img) { img.onerror = () => { slot.classList.add('nth-none'); img.remove(); }; slot.dataset.nthDone = '1'; return; }
    if (io) io.observe(slot); else queue.push(slot);
  });
  if (!io) pump();
}
