// Sharks (LNFT) — 100% on-chain living 3D shark collection on Robinhood Chain (4663).
// Not registered in the MultiSea Worker, so the frontend knows it directly: the collection record, every token's
// on-chain tokenURI (SVG image + interactive 3D WebGL2 animation_url + traits) and the owner actions are read from chain.
import { parseAbi, createWalletClient, custom, type Hex } from 'viem';
import { readClient, bulkClient, wallet, ensureChain, ensureAccount, openConnect, friendly } from './wallet';
import { decodeDataJson } from './datauri';

export const SHARKS_SLUG = 'sharks';
export const SHARKS_CHAIN = 'robinhood';
export const SHARKS_ADDRESS = '0xcE71b151FA71F574dBA03CD6d11402fCA869020f' as Hex;
const MC3 = '0xcA11bde05977b3631167028862bE2a173976CA11' as Hex; // Multicall3 (same address on Robinhood Chain)
export const isSharks = (slug: string) => slug === SHARKS_SLUG;

export const sharksRecord = {
  slug: SHARKS_SLUG, name: 'Sharks', symbol: 'LNFT',
  description: 'Sharks (LNFT): living 3D sharks rendered entirely on-chain on Robinhood Chain. 30 Genesis sharks across 5 species. Feed a shark fish to keep it alive, and pair a female and a male to hatch a baby shark after 5 days. Every shark\'s SVG art and interactive 3D viewer live on-chain.',
  logo: '', banner: '', status: 'approved', source: 'onchain',
  deployments: [{ chain: SHARKS_CHAIN, address: SHARKS_ADDRESS }], escrow: [],
};

const ABI = parseAbi([
  'function nextId() view returns (uint256)',
  'function aliveCount() view returns (uint256)',
  'function totalMinted() view returns (uint256)',
  'function exists(uint256 id) view returns (bool)',
  'function ownerOf(uint256 id) view returns (address)',
  'function tokenURI(uint256 id) view returns (string)',
  'function sharkOf(uint256 id) view returns ((uint64 genes, uint8 species, uint8 sex, uint8 state, uint16 feeds, uint16 lifetimeFeeds, bool immortal, uint8 generation, uint32 mom, uint32 dad, uint32 mate, uint40 born, uint40 lastFed, uint40 eggReadyAt, address owner))',
  'function feed(uint256[] ids)',
  'function revive(uint256[] ids)',
  'function pair(uint256 momId, uint256 dadId)',
  'function unpair(uint256 momId)',
  'function hatchEgg(uint256 momId) returns (uint256)',
]);

export type SharkMeta = { id: number; name: string; image: string; animation: string; attrs: [string, string][]; traits: { type: string; value: string }[] };
const metaCache = new Map<number, Promise<SharkMeta | null>>();

/** Ids 1..nextId-1 that still exist (expired sharks can be burned), plus supply counters. */
export async function sharksRange(): Promise<{ ids: number[]; alive: number; minted: number }> {
  const pc = readClient(SHARKS_CHAIN);
  const [next, alive, minted] = await Promise.all([
    pc.readContract({ address: SHARKS_ADDRESS, abi: ABI, functionName: 'nextId' }),
    pc.readContract({ address: SHARKS_ADDRESS, abi: ABI, functionName: 'aliveCount' }).catch(() => 0n),
    pc.readContract({ address: SHARKS_ADDRESS, abi: ABI, functionName: 'totalMinted' }).catch(() => 0n),
  ]);
  const all = Array.from({ length: Math.max(0, Number(next) - 1) }, (_, i) => i + 1);
  let ids = all;
  if (Number(alive) && Number(alive) < all.length) {
    const ex = await bulkClient(SHARKS_CHAIN).multicall({ multicallAddress: MC3, allowFailure: true, contracts: all.map(id => ({ address: SHARKS_ADDRESS, abi: ABI, functionName: 'exists' as const, args: [BigInt(id)] })) });
    ids = all.filter((_, i) => ex[i].status !== 'success' || ex[i].result === true);
  }
  return { ids, alive: Number(alive) || ids.length, minted: Number(minted) || all.length };
}

function parseMeta(id: number, uri: string): SharkMeta | null {
  const j = decodeDataJson(uri) as any; if (!j) return null;
  const traits = (Array.isArray(j.attributes) ? j.attributes : []).filter((a: any) => a && a.trait_type != null).map((a: any) => ({ type: String(a.trait_type), value: String(a.value) }));
  return { id, name: String(j.name || `Shark #${id}`), image: typeof j.image === 'string' ? j.image : '', animation: typeof j.animation_url === 'string' ? j.animation_url : '', attrs: traits.map((t: any) => [t.type, t.value] as [string, string]), traits };
}

/** tokenURI(id) straight from Robinhood Chain, decoded. Cached per id. */
export function sharkMeta(id: number): Promise<SharkMeta | null> {
  const hit = metaCache.get(id);
  if (hit) return hit;
  {
    const p: Promise<SharkMeta | null> = readClient(SHARKS_CHAIN).readContract({ address: SHARKS_ADDRESS, abi: ABI, functionName: 'tokenURI', args: [BigInt(id)] })
      .then((uri: string) => parseMeta(id, uri)).catch(() => { metaCache.delete(id); return null; });
    metaCache.set(id, p);
    return p;
  }
}
export function forgetShark(id: number) { metaCache.delete(id); }

export async function sharksLoadAll(onEach: (m: SharkMeta) => void): Promise<number[]> {
  const { ids } = await sharksRange();
  // Small batches keep each RPC response reasonable (every tokenURI is ~55 KB of base64).
  for (let i = 0; i < ids.length; i += 6) {
    await Promise.all(ids.slice(i, i + 6).map(async id => { const m = await sharkMeta(id); if (m) onEach(m); }));
  }
  return ids;
}

/** Trait counts for the filter sidebar, from the loaded on-chain metadata. */
export function sharksTraitIndex(list: SharkMeta[]) {
  const tr: Record<string, { value: string; count: number; pct: number }[]> = {};
  for (const m of list) for (const [t, v] of m.attrs) { const a = (tr[t] ??= []); const e = a.find(x => x.value === v); e ? e.count++ : a.push({ value: v, count: 1, pct: 0 }); }
  for (const a of Object.values(tr)) for (const e of a) e.pct = Math.round((1000 * e.count) / Math.max(1, list.length)) / 10;
  return { traits: tr };
}

// ---- 3D viewer ----
/** data:text/html;base64 -> Blob URL (same handling for every browser; the sandboxed frame runs the on-chain WebGL2 page). */
export function htmlBlobUrl(uri: string, opts: { card?: boolean } = {}): string {
  const m = uri.match(/^data:text\/html(?:;charset=[^;,]+)?(;base64)?,([\s\S]+)$/i); if (!m) return '';
  try {
    const txt = m[1] ? new TextDecoder().decode(Uint8Array.from(atob(m[2]), c => c.charCodeAt(0))) : decodeURIComponent(m[2]);
    // Home card preview: hide the viewer's HUD and buttons so the card shows just the live 3D shark.
    const html = opts.card ? txt.replace('</head>', '<style>#hud,#bar{display:none!important}</style></head>') : txt;
    return URL.createObjectURL(new Blob([html], { type: 'text/html' }));
  } catch { return ''; }
}
const blobUrls = new Map<number, string>();
const viewMode = new Map<number, '3d' | 'svg'>();
const esc = (s: any) => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));

/** Item modal media: live 3D viewer by default, with a 3D Live / Static SVG toggle in a slim strip below the media
 *  (never over the viewer's own HUD or the modal's close button). Adds an always-visible close button and makes the
 *  "Sharks" label a back-to-collection control. */
export async function sharksMountMedia(m: HTMLElement, id: number) {
  const box = m.querySelector<HTMLElement>('.mimg'); if (!box) return;
  m.classList.add('shkmodal');
  const x = m.querySelector<HTMLElement>('.mx'); if (x) { x.setAttribute('aria-label', 'Close and back to Sharks'); x.title = 'Back to Sharks'; }
  const mcol = m.querySelector<HTMLElement>('.mcol');
  if (mcol && !mcol.querySelector('[data-shk-back]')) {
    mcol.innerHTML = `<button type="button" class="shkback" data-shk-back aria-label="Back to Sharks">← ${esc(mcol.textContent || 'Sharks')}</button>`;
    mcol.querySelector('button')!.addEventListener('click', () => m.remove());
  }
  const meta = await sharkMeta(id); if (!meta || !m.isConnected) return;
  if (!blobUrls.has(id) && meta.animation) { const u = htmlBlobUrl(meta.animation); if (u) blobUrls.set(id, u); }
  // Wrap media + strip so the modal's two-column grid still sees a single media cell.
  let wrap = box.parentElement as HTMLElement;
  if (!wrap.classList.contains('shkmediawrap')) { wrap = document.createElement('div'); wrap.className = 'shkmediawrap'; box.before(wrap); wrap.appendChild(box); }
  let strip = wrap.querySelector<HTMLElement>(':scope > .shkstrip');
  if (!strip) { strip = document.createElement('div'); strip.className = 'shkstrip'; wrap.appendChild(strip); }
  const paint = () => {
    const blob = blobUrls.get(id); const mode = blob ? (viewMode.get(id) || '3d') : 'svg';
    box.classList.add('shkmedia');
    box.innerHTML = mode === '3d'
      ? `<iframe class="shkframe" title="Shark #${id} live 3D" sandbox="allow-scripts" src="${esc(blob)}"></iframe>`
      : `<img class="shksvg" src="${esc(meta.image)}" alt="${esc(meta.name)}">`;
    strip!.innerHTML = `<button type="button" class="shkback" data-shk-back aria-label="Back to Sharks">← Back to Sharks</button>`
      + (blob ? `<div class="shktoggle" role="group" aria-label="View"><button type="button" data-shk-view="3d" class="${mode === '3d' ? 'on' : ''}">3D Live</button><button type="button" data-shk-view="svg" class="${mode === 'svg' ? 'on' : ''}">Static SVG</button></div>` : '');
  };
  paint();
  strip.onclick = (e: Event) => {
    const t = e.target as HTMLElement;
    if (t.closest('[data-shk-back]')) { m.remove(); return; }
    const b = t.closest<HTMLElement>('[data-shk-view]'); if (!b) return;
    viewMode.set(id, b.dataset.shkView as '3d' | 'svg'); paint();
  };
}

// ---- owner actions (connected wallet signs; nothing is sent automatically) ----
const STATE = ['Healthy', 'Hungry', 'Sunk', 'Expired', 'Immortal'];
type View = { sex: number; state: number; feeds: number; mate: number; eggReadyAt: number; owner: string; lastFed: number };
async function sharkView(id: number): Promise<View> {
  const v = await readClient(SHARKS_CHAIN).readContract({ address: SHARKS_ADDRESS, abi: ABI, functionName: 'sharkOf', args: [BigInt(id)] }) as any;
  return { sex: Number(v.sex), state: Number(v.state), feeds: Number(v.feeds), mate: Number(v.mate), eggReadyAt: Number(v.eggReadyAt), owner: String(v.owner), lastFed: Number(v.lastFed) };
}

export async function sharksMountActions(m: HTMLElement, id: number, refresh: () => void) {
  const info = m.querySelector<HTMLElement>('.minfo'); if (!info) return;
  let v: View; try { v = await sharkView(id); } catch { return; }
  if (!m.isConnected) return;
  const me = wallet.address?.toLowerCase() || '';
  const mine = !!me && v.owner.toLowerCase() === me;
  const now = Date.now() / 1000;
  const mom = v.sex === 1 ? id : v.mate;
  const box = document.createElement('div'); box.className = 'shkacts'; box.dataset.shkActs = String(id);
  const canFeed = v.state === 0 || v.state === 1 || v.state === 4;
  const eggReady = v.eggReadyAt > 0 && now >= v.eggReadyAt;
  const btns: string[] = [];
  if (canFeed) btns.push(`<button type="button" class="obtn sm" data-shk="feed">🐟 Feed</button>`);
  if (v.state === 2 && mine) btns.push(`<button type="button" class="obtn sm" data-shk="revive">Revive</button>`);
  if (mine && v.state <= 1 || mine && v.state === 4) {
    if (!v.mate) btns.push(`<button type="button" class="obtn sm" data-shk="pair">Pair</button>`);
    else if (v.sex === 1) btns.push(`<button type="button" class="obtn sm" data-shk="unpair">Unpair</button>`);
  }
  if (mine && mom && eggReady) btns.push(`<button type="button" class="obtn sm" data-shk="hatch">🥚 Hatch Egg</button>`);
  const eggTxt = v.eggReadyAt ? (eggReady ? 'Egg ready to hatch' : `Egg hatches ${new Date(v.eggReadyAt * 1000).toLocaleString()}`) : v.mate ? `Paired with #${v.mate}` : '';
  box.innerHTML = `<div class="gh">Living shark</div><div class="shkstat"><span>${esc(STATE[v.state] || '')}</span><span>Feeds ${v.feeds}</span>${v.mate ? `<span>Mate #${v.mate}</span>` : ''}${eggTxt && v.eggReadyAt ? `<span>${esc(eggTxt)}</span>` : ''}</div>
    <div class="shkbtns">${btns.join('')}</div><div class="shkpair" hidden><input type="number" min="1" inputmode="numeric" placeholder="${v.sex === 1 ? 'Male shark # you own' : 'Female shark # you own'}"><button type="button" class="obtn sm" data-shk="pairgo">Confirm pair</button></div>
    <div class="mut small shkmsg">${me ? (mine ? '' : 'Feed is open to anyone. Pair, Hatch and Revive are for the owner.') : 'Connect a wallet to feed this shark.'}</div>`;
  const anchor = info.querySelector('.pricebox'); if (anchor) anchor.after(box); else info.appendChild(box);
  const msg = box.querySelector<HTMLElement>('.shkmsg')!;
  const run = async (fn: 'feed' | 'revive' | 'pair' | 'unpair' | 'hatchEgg', args: any[], label: string) => {
    try {
      if (!wallet.provider) { openConnect(); return; }
      msg.textContent = 'Switch to Robinhood Chain in your wallet…';
      await ensureChain(SHARKS_CHAIN);
      const account = await ensureAccount();
      const pc = readClient(SHARKS_CHAIN);
      const { request } = await pc.simulateContract({ address: SHARKS_ADDRESS, abi: ABI, functionName: fn, args, account } as any);
      msg.textContent = `Confirm ${label} in your wallet…`;
      const wc = createWalletClient({ transport: custom(wallet.provider) });
      const hash = await wc.writeContract({ ...(request as any), account, chain: null });
      msg.textContent = `${label} sent. Waiting for confirmation…`;
      const rc = await pc.waitForTransactionReceipt({ hash });
      if (rc.status !== 'success') throw new Error(`${label} transaction failed`);
      msg.textContent = `✓ ${label} confirmed`;
      forgetShark(id); refresh();
    } catch (e: any) { msg.textContent = friendly(e, SHARKS_CHAIN); }
  };
  box.addEventListener('click', e => {
    const b = (e.target as HTMLElement).closest<HTMLElement>('[data-shk]'); if (!b) return;
    const a = b.dataset.shk;
    if (a === 'feed') run('feed', [[BigInt(id)]], 'Feed');
    else if (a === 'revive') run('revive', [[BigInt(id)]], 'Revive');
    else if (a === 'unpair') run('unpair', [BigInt(id)], 'Unpair');
    else if (a === 'hatch') run('hatchEgg', [BigInt(mom)], 'Hatch Egg');
    else if (a === 'pair') { const p = box.querySelector<HTMLElement>('.shkpair')!; p.hidden = !p.hidden; }
    else if (a === 'pairgo') {
      const other = Number((box.querySelector('.shkpair input') as HTMLInputElement).value);
      if (!Number.isInteger(other) || other < 1 || other === id) { msg.textContent = 'Enter the other shark\'s token ID.'; return; }
      run('pair', v.sex === 1 ? [BigInt(id), BigInt(other)] : [BigInt(other), BigInt(id)], 'Pair');
    }
  });
}

/** Unique owners of all living sharks, read with ownerOf on Robinhood Chain. 0 if it can't be read. */
export async function sharksOwnerCount(): Promise<number> {
  try {
    const { ids } = await sharksRange();
    const res = await bulkClient(SHARKS_CHAIN).multicall({ multicallAddress: MC3, allowFailure: true, contracts: ids.map(id => ({ address: SHARKS_ADDRESS, abi: ABI, functionName: 'ownerOf' as const, args: [BigInt(id)] })) });
    return new Set(res.filter((r: any) => r.status === 'success').map((r: any) => String(r.result).toLowerCase())).size;
  } catch { return 0; }
}
