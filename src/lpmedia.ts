// Launchpad create form: OpenSea-style media + metadata CSV upload. Files stay in memory (never in sessionStorage);
// on submit, media is pinned to IPFS via thirdweb storage (VITE_THIRDWEB_CLIENT_ID, no extra secret), then per-token
// JSON (tokenID.json) is generated and pinned as one folder; its ipfs://CID/ becomes the drop's baseURI.
import { esc } from './shell';
import { THIRDWEB_CLIENT_ID } from './embedded';

export const MEDIA_ACCEPT = 'image/png,image/jpeg,image/gif,image/webp,image/svg+xml,video/mp4,video/webm,audio/mpeg,audio/wav,model/gltf-binary,.glb,.gltf';
const MAX_FILE = 100 * 1024 * 1024; // per file
export const ONCHAIN_MAX = 24 * 1024;
export const ONCHAIN_ACCEPT = 'image/png,image/gif,image/webp,image/svg+xml,.svg,.png,.webp,.gif';
export const ONCHAIN_MIME = /^(image\/(png|gif|webp|svg\+xml))$/;
export const CSV_BASE = ['tokenID', 'name', 'description', 'file_name', 'external_url'];
export type Row = { line: number; tokenID: string; name: string; description: string; file_name: string; external_url: string; attrs: { trait_type: string; value: string }[]; errs: string[] };
export const PH_ACCEPT = 'image/png,image/jpeg,image/gif,image/webp,image/svg+xml,video/mp4,video/webm';
export const ph = { file: null as File | null, url: '' };
export function setPlaceholder(f: File | null) { if (ph.url) URL.revokeObjectURL(ph.url); ph.file = f; ph.url = f ? URL.createObjectURL(f) : ''; }
export const media = { files: new Map<string, File>(), rows: [] as Row[], csvName: '', csvErr: '', thumbs: new Map<string, string>() };

const isVid = (f: File) => /^(video|audio)\//.test(f.type) || /\.(mp4|webm|mov|mp3|wav)$/i.test(f.name);
export function addMedia(list: FileList | File[], maxBytes = MAX_FILE) {
  const skipped: string[] = [];
  for (const f of Array.from(list)) { if (f.size > maxBytes) { skipped.push(f.name); continue; } media.files.set(f.name, f); }
  validateRows(); return skipped;
}
export function clearMedia() { for (const u of media.thumbs.values()) URL.revokeObjectURL(u); media.files.clear(); media.thumbs.clear(); validateRows(); }
const thumb = (f: File) => { let u = media.thumbs.get(f.name); if (!u) { u = URL.createObjectURL(f); media.thumbs.set(f.name, u); } return u; };

/** RFC4180-ish CSV parser (quotes, escaped quotes, CRLF). */
export function parseCsv(txt: string): string[][] {
  const out: string[][] = []; let row: string[] = [], cell = '', q = false;
  txt = txt.replace(/^\uFEFF/, '');
  for (let i = 0; i < txt.length; i++) {
    const c = txt[i];
    if (q) { if (c === '"') { if (txt[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += c; continue; }
    if (c === '"') q = true; else if (c === ',') { row.push(cell); cell = ''; } else if (c === '\n' || c === '\r') { if (c === '\r' && txt[i + 1] === '\n') i++; row.push(cell); out.push(row); row = []; cell = ''; } else cell += c;
  }
  if (cell || row.length) { row.push(cell); out.push(row); }
  return out.filter(r => r.some(v => v.trim()));
}
export function loadCsv(name: string, txt: string) {
  media.csvName = name; media.csvErr = ''; media.rows = [];
  const t = parseCsv(txt); if (!t.length) { media.csvErr = 'CSV is empty.'; return; }
  const head = t[0].map(h => h.trim()); const low = head.map(h => h.toLowerCase());
  const need = ['tokenid', 'name', 'file_name']; const miss = need.filter(n => !low.includes(n));
  if (miss.length) { media.csvErr = 'Missing column(s): ' + miss.join(', ') + '. Download the template.'; return; }
  const col = (n: string) => low.indexOf(n.toLowerCase());
  const traits = head.map((h, i) => [h.match(/^attributes\[(.+)\]$/i)?.[1]?.trim(), i] as const).filter(([n]) => n) as [string, number][];
  media.rows = t.slice(1).map((r, k) => ({ line: k + 2, tokenID: (r[col('tokenid')] || '').trim(), name: (r[col('name')] || '').trim(), description: col('description') >= 0 ? (r[col('description')] || '').trim() : '',
    file_name: (r[col('file_name')] || '').trim(), external_url: col('external_url') >= 0 ? (r[col('external_url')] || '').trim() : '',
    attrs: traits.map(([n, i]) => ({ trait_type: n, value: (r[i] || '').trim() })).filter(a => a.value), errs: [] }));
  if (!media.rows.length) media.csvErr = 'CSV has a header but no rows.';
  validateRows();
}
export function validateRows() {
  const seen = new Map<string, number>();
  for (const r of media.rows) {
    r.errs = [];
    if (!/^\d+$/.test(r.tokenID)) r.errs.push('tokenID must be a whole number');
    else if (seen.has(r.tokenID)) r.errs.push(`duplicate tokenID (also row ${seen.get(r.tokenID)})`); else seen.set(r.tokenID, r.line);
    if (!r.name) r.errs.push('name is empty');
    if (!r.file_name) r.errs.push('file_name is empty'); else if (!media.files.has(r.file_name)) r.errs.push(`no uploaded file "${r.file_name}"`);
    if (r.external_url && !/^https?:\/\/\S+$/.test(r.external_url)) r.errs.push('external_url must start with https://');
  }
}
export const badRows = () => media.rows.filter(r => r.errs.length);
export const usingUpload = () => media.files.size > 0 || media.rows.length > 0;
/** '' when ready to pin, else the first problem. */
export function uploadProblem(): string {
  if (!media.files.size) return 'Upload your media files.';
  if (media.csvErr) return 'Metadata CSV: ' + media.csvErr;
  if (!media.rows.length) return 'Upload the metadata CSV (download the template).';
  const b = badRows(); if (b.length) return `Metadata CSV: ${b.length} row${b.length > 1 ? 's have' : ' has'} errors (first: row ${b[0].line}, ${b[0].errs[0]}).`;
  const used = new Set(media.rows.map(r => r.file_name)); const unused = [...media.files.keys()].filter(n => !used.has(n));
  if (unused.length) return `${unused.length} uploaded file${unused.length > 1 ? 's are' : ' is'} not in the CSV (e.g. "${unused[0]}"). Remove it or add a row.`;
  return '';
}

export function templateCsv(traits = ['Background', 'Eyes']) {
  const head = [...CSV_BASE, ...traits.map(t => `attributes[${t}]`)];
  const rows = [['1', 'My NFT #1', 'The first one', '1.png', 'https://example.com/1', 'Blue', 'Laser'], ['2', 'My NFT #2', 'An animated one', '2.gif', '', 'Red', 'Sleepy'], ['3', 'My NFT #3', 'A video', '3.mp4', '', 'Green', '']];
  const q = (v: string) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
  return [head, ...rows].map(r => r.map(q).join(',')).join('\n') + '\n';
}
export function downloadTemplate() {
  const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([templateCsv()], { type: 'text/csv' })); a.download = 'multisea-metadata-template.csv';
  document.body.appendChild(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 500);
}

function cell(r: Row) {
  const f = media.files.get(r.file_name);
  const pv = f ? (isVid(f) ? (/^video\//.test(f.type) || /\.(mp4|webm|mov)$/i.test(f.name) ? `<video src="${thumb(f)}" muted loop playsinline autoplay></video>` : '<div class="lmnone">♪</div>') : `<img src="${thumb(f)}" alt="" loading="lazy">`) : '<div class="lmnone">?</div>';
  return `<div class="lmcell ${r.errs.length ? 'bad' : ''}">${pv}<div class="lmmeta"><b>#${esc(r.tokenID || '?')} ${esc(r.name || '(no name)')}</b><span class="mut mono">${esc(r.file_name || '—')}</span>${r.attrs.length ? `<span class="mut">${r.attrs.slice(0, 3).map(a => `${esc(a.trait_type)}: ${esc(a.value)}`).join(' · ')}</span>` : ''}${r.errs.map(e => `<span class="err">Row ${r.line}: ${esc(e)}</span>`).join('')}</div></div>`;
}
/** Media + CSV sections. */
export function onchainMediaProblem(): string {
  const used = new Set(media.rows.map(r => r.file_name));
  const files = [...media.files.entries()].filter(([n]) => !media.rows.length || used.has(n));
  for (const [n, f] of files) {
    const okType = ONCHAIN_MIME.test(f.type) || /\.(svg|png|webp|gif)$/i.test(n);
    if (!okType) return `"${n}" must be SVG, PNG, WebP, or GIF for on-chain storage (no video or 3D).`;
    if (f.size > ONCHAIN_MAX) return `"${n}" is ${fmtSize(f.size)} — on-chain art is capped at 24 KB per image. Use SVG, pixel art, or compressed WebP.`;
    if (f.size < 1) return `"${n}" is empty.`;
  }
  return '';
}
const fmtSize = (n: number) => n >= 1024 ? (n / 1024).toFixed(n >= 10 * 1024 ? 0 : 1) + ' KB' : n + ' B';

export function uploadHtml(supply: number, opts?: { onchain?: boolean }) {
  const onchain = !!opts?.onchain;
  const n = media.files.size; const bad = badRows();
  const total = [...media.files.values()].reduce((a, f) => a + f.size, 0);
  const sample = [...bad.slice(0, 4), ...media.rows.filter(r => !r.errs.length).slice(0, Math.max(0, 6 - Math.min(bad.length, 4)))].sort((a, b) => a.line - b.line);
  const used = new Set(media.rows.map(r => r.file_name)); const unused = media.rows.length ? [...media.files.keys()].filter(k => !used.has(k)) : [];
  const sizes = onchain && n ? `<div class="small" style="margin-top:6px">${[...media.files.entries()].map(([name, f]) => {
    const over = f.size > ONCHAIN_MAX; const typ = ONCHAIN_MIME.test(f.type) || /\.(svg|png|webp|gif)$/i.test(name);
    return `<div class="${over || !typ ? 'err' : ''}">${esc(name)} · ${fmtSize(f.size)}${over ? ' — over 24 KB' : !typ ? ' — use SVG, PNG, WebP, or GIF' : ''}</div>`;
  }).join('')}</div>` : '';
  const hint = onchain
    ? 'SVG, pixel art, PNG, WebP or GIF. <b>24 KB max per image</b> (enforced here and on-chain). File names must match the <span class="mono">file_name</span> column of your CSV. After deploy you will upload these bytes in batched wallet transactions.'
    : 'Images, GIFs, video (mp4/webm), audio or 3D (glb). Up to 100 MB per file. File names must match the <span class="mono">file_name</span> column of your CSV.';
  return `<div class="fcard ldup"><div class="gh">1. Media</div><p class="mut small">${hint}</p>
   <label class="lmdrop" data-drop><input type="file" class="fin" data-media multiple accept="${onchain ? ONCHAIN_ACCEPT : MEDIA_ACCEPT}"><b>Drag &amp; drop media here</b><span class="mut small">or <u>browse files</u></span></label>
   <div class="lmsum small">${n ? `<b>${n.toLocaleString()}</b> file${n > 1 ? 's' : ''} · ${onchain ? fmtSize(total) : (total / 1048576).toFixed(1) + ' MB'} <button type="button" class="pill sm" data-act="clrmedia">Clear</button>` : '<span class="mut">No media yet.</span>'}${sizes}</div></div>
  <div class="fcard ldup"><div class="gh">2. Metadata CSV</div><p class="mut small">One row per token: <span class="mono">${CSV_BASE.join(', ')}</span>, plus one <span class="mono">attributes[Trait]</span> column per trait. <button type="button" class="pill sm" data-act="csvtpl">Download CSV template</button></p>
   <label class="lmdrop" data-drop="csv"><input type="file" class="fin" data-mcsv accept=".csv,text/csv"><b>${media.csvName ? 'Replace metadata CSV' : 'Drag &amp; drop metadata CSV here'}</b><span class="mut small">${media.csvName ? esc(media.csvName) : 'or <u>browse files</u>'}</span></label>
   ${media.csvErr ? `<p class="err small">${esc(media.csvErr)}</p>` : ''}
   ${media.rows.length ? `<div class="lmsum small"><b>${media.rows.length.toLocaleString()}</b> rows · ${bad.length ? `<span class="err">${bad.length} with errors</span>` : '<span class="ok">all rows match a file ✓</span>'}${supply && supply !== media.rows.length ? ` · <span class="mut">supply is ${supply.toLocaleString()} (set in step 3)</span>` : ''}${unused.length ? ` · <span class="err">${unused.length} file${unused.length > 1 ? 's' : ''} not in CSV</span>` : ''}</div>
   <div class="gh pad small">Preview</div><div class="lmgrid">${sample.map(cell).join('')}</div>` : ''}</div>`;
}

let cid: Promise<any> | null = null;
const tw = () => (cid ??= Promise.all([import('thirdweb'), import('thirdweb/storage')]).then(([t, s]) => ({ client: t.createThirdwebClient({ clientId: THIRDWEB_CLIENT_ID }), upload: s.upload })));
export const pinningReady = () => !!THIRDWEB_CLIENT_ID;
/** ERC-463N7 agent drops: the onchain renderer shows media file `<n><ext>` for the n-th gen-0 mint, so the CSV must be
 * tokenID 1..N (mint order) and every file an image with one shared extension. '' when OK. */
export const AGENT_IMG_EXT = /\.(png|jpe?g|gif|webp|svg)$/i;
export const extOf = (n: string) => (n.match(/\.[a-z0-9]+$/i)?.[0] || '').toLowerCase();
export function agentMediaProblem(): string {
  const ids = media.rows.map(r => +r.tokenID).sort((a, b) => a - b);
  if (ids.some((v, i) => v !== i + 1)) return 'Agent drops: CSV tokenID must run 1, 2, 3… N (token N = the N-th agent minted).';
  const exts = new Set(media.rows.map(r => extOf(r.file_name)));
  if ([...exts].some(e => !AGENT_IMG_EXT.test(e))) return 'Agent drops: media must be images (png, jpg, gif, webp, svg); the token image is rendered onchain.';
  if (exts.size > 1) return `Agent drops: use one file type for all media (found ${[...exts].join(', ')}).`;
  return '';
}
/**
 * Batched IPFS pinning. thirdweb storage sits behind Cloudflare, which rejects a request body over ~200 MB with a 413
 * that has no CORS header, so the browser only sees "Failed to fetch". Large collections are uploaded in batches well
 * under that limit, a few at a time, with retries; each file gets its own ipfs://CID/<name> URI.
 */
const MB = 1048576;
export const PIN_BATCH_BYTES = 90 * MB;   // per request, well under the ~200 MB limit
export const PIN_BATCH_FILES = 200;      // per request
export const PIN_PARALLEL = 3;           // batches in flight
/** Phone-safe mode: coarse pointer, mobile UA, or <= 4 GB device memory -> 1 batch at a time, ~25 MB each. */
export function pinLimits(): { bytes: number; parallel: number; mobile: boolean } {
  let mobile = false;
  try {
    const nav: any = typeof navigator !== 'undefined' ? navigator : null;
    mobile = !!(typeof matchMedia === 'function' && matchMedia('(pointer:coarse)')?.matches) || /Android|iPhone|iPad|iPod|Mobile/i.test(nav?.userAgent || '') || (typeof nav?.deviceMemory === 'number' && nav.deviceMemory <= 4);
  } catch { mobile = false; }
  return mobile ? { bytes: 25 * MB, parallel: 1, mobile } : { bytes: PIN_BATCH_BYTES, parallel: PIN_PARALLEL, mobile };
}
// Screen wake lock while pinning (optional; silently ignored when unsupported or denied).
let wl: any = null, wlOn = false;
async function wakeAcquire() { try { const w = (navigator as any)?.wakeLock; if (wlOn && w?.request && !wl) { const l = await w.request('screen'); if (wlOn) { wl = l; l?.addEventListener?.('release', () => { if (wl === l) wl = null; }); } else { try { await l?.release?.(); } catch {} } } } catch {} }
function wakeVis() { try { if (wlOn && document?.visibilityState === 'visible') wakeAcquire(); } catch {} }
function wakeStart() { try { wlOn = true; document?.addEventListener?.('visibilitychange', wakeVis); wakeAcquire(); } catch {} }
function wakeStop() { try { wlOn = false; document?.removeEventListener?.('visibilitychange', wakeVis); const l = wl; wl = null; l?.release?.()?.catch?.(() => {}); } catch {} }
export const PIN_SINGLE_MAX = 190 * MB;  // one file (or the one metadata folder) must fit in one request
const PIN_URL = 'https://storage.thirdweb.com/ipfs/upload';
/** Progress of the current pinAll run (for the progress bar). */
export const pinProgress = { active: false, phase: '' as '' | 'media' | 'metadata', done: 0, total: 0, bytesDone: 0, bytesTotal: 0, resumed: 0 };
type Prog = (s: string) => void;
const fmtMB = (b: number) => (b / MB).toFixed(b < 10 * MB ? 1 : 0);
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const fkey = (f: File) => `${f.name}|${f.size}|${f.lastModified}`;

// Resume cache: finished files (name|size|lastModified -> ipfs URI), kept in localStorage for 14 days.
const RKEY = 'msPinResume.v1';
type Resume = Record<string, { u: string; t: number }>;
function resumeLoad(): Resume {
  try { const r = JSON.parse(localStorage.getItem(RKEY) || '{}') as Resume; const cut = Date.now() - 14 * 864e5; for (const k of Object.keys(r)) if (!(r[k]?.t > cut) || !/^ipfs:\/\/\w+/.test(r[k].u)) delete r[k]; return r; } catch { return {}; }
}
function resumeSave(r: Resume) {
  try { localStorage.setItem(RKEY, JSON.stringify(r)); } catch { try { const ks = Object.keys(r).sort((a, b) => r[a].t - r[b].t); for (const k of ks.slice(0, Math.ceil(ks.length / 2))) delete r[k]; localStorage.setItem(RKEY, JSON.stringify(r)); } catch {} }
}

class PinError extends Error { status: number; retry: boolean; tooBig: boolean; retryAfter: number;
  constructor(msg: string, o: { status?: number; retry?: boolean; tooBig?: boolean; retryAfter?: number } = {}) { super(msg); this.status = o.status || 0; this.retry = !!o.retry; this.tooBig = !!o.tooBig; this.retryAfter = o.retryAfter || 0; } }

/** One multipart upload to thirdweb storage. Resolves to ipfs://CID/<name> per file, in order. */
async function uploadBatch(files: File[]): Promise<string[]> {
  const form = new FormData();
  for (const f of files) form.append('file', f, `files/${f.name}`);
  form.append('pinataMetadata', JSON.stringify({ keyvalues: {}, name: 'Storage SDK' }));
  let res: Response;
  try { res = await fetch(PIN_URL, { method: 'POST', body: form, headers: { 'x-client-id': THIRDWEB_CLIENT_ID } }); }
  catch {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) throw new PinError('Your device is offline. Reconnect and click Submit again; images already pinned are kept.', { retry: true });
    throw new PinError('network', { retry: true });
  }
  if (!res.ok) {
    let detail = ''; try { const t = await res.text(); try { const j = JSON.parse(t); detail = String(j.error || j.message || ''); } catch { detail = t.slice(0, 160); } } catch {}
    const ra = parseInt(res.headers.get('retry-after') || '0') || 0;
    if (res.status === 413) throw new PinError('too large', { status: 413, tooBig: true });
    if (res.status === 429) throw new PinError('IPFS storage is rate limiting uploads (HTTP 429). Wait a minute and click Submit again; images already pinned are kept.', { status: 429, retry: true, retryAfter: ra });
    if (res.status >= 500) throw new PinError(`IPFS storage had a server error (HTTP ${res.status}). Click Submit again in a minute; images already pinned are kept.`, { status: res.status, retry: true });
    if (res.status === 402 || /limit|quota/i.test(detail)) throw new PinError('The IPFS storage quota for MultiSea is used up (HTTP ' + res.status + '). Tell MultiSea, or use "Advanced: I already have a base URI".');
    if (res.status === 401 || res.status === 403) throw new PinError(`IPFS storage refused the upload (HTTP ${res.status}${detail ? ': ' + detail : ''}). Reload the page and try again, or use "Advanced: I already have a base URI".`, { status: res.status });
    throw new PinError(`IPFS storage rejected the upload (HTTP ${res.status}${detail ? ': ' + detail : ''}).`, { status: res.status });
  }
  let cid = ''; try { cid = String((await res.json()).IpfsHash || ''); } catch {}
  if (!/^\w+$/.test(cid)) throw new PinError('IPFS storage returned an unexpected response. Click Submit again; images already pinned are kept.', { retry: true });
  return files.map(f => `ipfs://${cid}/${encodeURIComponent(f.name)}`);
}

async function withRetry(files: File[], onStep: Prog): Promise<string[]> {
  let last: PinError | null = null;
  for (let a = 0; a < 5; a++) {
    try { return await uploadBatch(files); }
    catch (e: any) {
      if (!(e instanceof PinError) || !e.retry) throw e;
      last = e;
      if (a < 4) { const wait = e.retryAfter ? Math.min(e.retryAfter, 30) * 1000 : Math.min(1500 * 2 ** a, 12000); onStep(`IPFS upload hiccup (${e.message === 'network' ? 'connection dropped' : 'HTTP ' + e.status}), retrying in ${Math.round(wait / 1000)}s…`); await sleep(wait); }
    }
  }
  throw last!;
}

/** Pins files in batches (parallel, retried, split on 413), reusing resumed URIs. Returns uri per file. */
async function pinBatched(files: File[], onStep: Prog, label: 'media' | 'metadata'): Promise<string[]> {
  const lim = pinLimits();
  const out: string[] = new Array(files.length);
  const resume = resumeLoad();
  const todo: number[] = [];
  files.forEach((f, i) => { const hit = resume[fkey(f)]; if (hit) { out[i] = hit.u; pinProgress.resumed++; pinProgress.done++; pinProgress.bytesDone += f.size; } else todo.push(i); });
  for (const f of files) if (f.size > PIN_SINGLE_MAX) throw new Error(`"${f.name}" is ${fmtMB(f.size)} MB. One file must be under ${PIN_SINGLE_MAX / MB} MB to pin to IPFS. Make it smaller and add it again.`);
  const queue: number[][] = []; let cur: number[] = [], bytes = 0;
  for (const i of todo) { const s = files[i].size; if (cur.length && (bytes + s > lim.bytes || cur.length >= PIN_BATCH_FILES)) { queue.push(cur); cur = []; bytes = 0; } cur.push(i); bytes += s; }
  if (cur.length) queue.push(cur);
  const unit = label === 'media' ? 'images' : 'metadata files';
  const show = () => onStep(`Pinning ${unit} to IPFS: ${pinProgress.done.toLocaleString()} / ${pinProgress.total.toLocaleString()} · ${fmtMB(pinProgress.bytesDone)} / ${fmtMB(pinProgress.bytesTotal)} MB${pinProgress.resumed ? ` (${pinProgress.resumed.toLocaleString()} already pinned earlier)` : ''}`);
  show();
  let failure: any = null;
  async function run(b: number[]): Promise<void> {
    if (failure) return;
    const fs = b.map(i => files[i]);
    try {
      const uris = await withRetry(fs, onStep);
      b.forEach((i, k) => { out[i] = uris[k]; resume[fkey(files[i])] = { u: uris[k], t: Date.now() }; pinProgress.done++; pinProgress.bytesDone += files[i].size; });
      resumeSave(resume); show();
    } catch (e: any) {
      // 413 (or a dropped connection on a big batch, which is how a CORS-less 413 shows up): split in half.
      const maybeBig = e instanceof PinError && (e.tooBig || (e.message === 'network' && fs.reduce((a, f) => a + f.size, 0) > 20 * MB));
      if (maybeBig && b.length > 1) { const h = Math.ceil(b.length / 2); queue.push(b.slice(0, h), b.slice(h)); return; }
      if (maybeBig && b.length === 1) { failure = new Error(`"${fs[0].name}" (${fmtMB(fs[0].size)} MB) could not be uploaded: IPFS storage rejected it as too large or the connection kept dropping. Try a smaller file, or check your connection and click Submit again.`); return; }
      if (e instanceof PinError && e.message === 'network') { failure = new Error(`Could not reach IPFS storage (storage.thirdweb.com). Check your connection, VPN or ad blocker, then click Submit again; ${pinProgress.done.toLocaleString()} of ${pinProgress.total.toLocaleString()} ${unit} are already pinned and will be skipped.`); return; }
      failure = e;
    }
  }
  async function worker() { while (!failure && queue.length) { const b = queue.shift()!; await run(b); } }
  await Promise.all(Array.from({ length: Math.min(lim.parallel, Math.max(1, queue.length)) }, worker));
  if (failure) throw failure;
  return out;
}

/** Set by pinAll({ agent: true }): folder of `<tokenID><ext>` for AgentInit.kit (mediaBase + n + mediaExt). */
export const agentPin = { mediaBase: '', mediaExt: '' };
/** Pins media, then tokenID.json metadata folder. Returns ipfs://CID/ (token N → baseURI + N.json). */
export async function pinAll(project: { description?: string; website?: string }, onStep: (s: string) => void, agent = false): Promise<string> {
  if (!pinningReady()) throw new Error('IPFS pinning is not configured on this site (thirdweb client id missing). Use "Advanced: I already have a base URI".');
  const ext = agent ? extOf(media.rows[0]?.file_name || '') : '';
  // agent: one file per token renamed <tokenID><ext> so the onchain renderer can derive it; else de-duplicated originals
  const files = agent ? media.rows.map(r => { const f = media.files.get(r.file_name)!; return new File([f], `${r.tokenID}${ext}`, { type: f.type, lastModified: f.lastModified }); })
    : media.rows.map(r => media.files.get(r.file_name)!).filter((f, i, a) => a.indexOf(f) === i);
  wakeStart();
  Object.assign(pinProgress, { active: true, phase: 'media', done: 0, total: files.length, bytesDone: 0, bytesTotal: files.reduce((a, f) => a + f.size, 0), resumed: 0 });
  const netMsg = (what: string) => `Could not reach IPFS storage (storage.thirdweb.com) while pinning ${what}. Check your connection, VPN or ad blocker, then click Submit again; anything already pinned is kept.`;
  try {
    let uriOf: Map<string, string>;
    if (agent) {
      // Agent drops need one folder of <tokenID><ext>, so the media stays one upload.
      const total = pinProgress.bytesTotal;
      if (total > PIN_SINGLE_MAX) throw new Error(`Agent drop media is ${fmtMB(total)} MB. Agent drops pin all media as one folder, which must be under ${PIN_SINGLE_MAX / MB} MB. Use smaller images.`);
      onStep(`Pinning ${files.length} media file${files.length > 1 ? 's' : ''} to IPFS…`);
      let mu: string[];
      try { mu = await withRetry(files, onStep); } catch (e: any) { if (e instanceof PinError && (e.message === 'network' || e.tooBig)) throw new Error(e.tooBig ? `Agent drop media (${fmtMB(total)} MB) is too large for one IPFS upload.` : netMsg('media')); throw e; }
      uriOf = new Map(media.rows.map((r, i) => [r.file_name + '#' + r.tokenID, mu[i]]));
      const mb = mu[0].replace(/[^/]+$/, ''); if (!/^ipfs:\/\/\w+\/$/.test(mb)) throw new Error('Unexpected IPFS response: ' + mu[0]); agentPin.mediaBase = mb; agentPin.mediaExt = ext;
      Object.assign(pinProgress, { done: files.length, bytesDone: total });
    } else {
      const mu = await pinBatched(files, onStep, 'media');
      uriOf = new Map(files.map((f, i) => [f.name, mu[i]]));
    }
    const metas = media.rows.map(r => { const f = media.files.get(r.file_name)!; const u = uriOf.get(agent ? r.file_name + '#' + r.tokenID : f.name)!;
      const j: Record<string, unknown> = { name: r.name, description: r.description || project.description || '', image: u };
      if (isVid(f)) j.animation_url = u;
      if (r.external_url || project.website) j.external_url = r.external_url || project.website;
      if (r.attrs.length) j.attributes = r.attrs;
      return new File([JSON.stringify(j)], `${r.tokenID}.json`, { type: 'application/json' }); });
    Object.assign(pinProgress, { phase: 'metadata', done: 0, total: metas.length, bytesDone: 0, bytesTotal: metas.reduce((a, f) => a + f.size, 0), resumed: 0 });
    onStep(`Pinning ${metas.length.toLocaleString()} metadata files…`);
    // One folder upload so baseURI is a single ipfs://CID/.
    if (pinProgress.bytesTotal > PIN_SINGLE_MAX) throw new Error(`The metadata JSON files add up to ${fmtMB(pinProgress.bytesTotal)} MB, over the ${PIN_SINGLE_MAX / MB} MB limit for one folder. Shorten the descriptions.`);
    let mout: string[];
    try { mout = await withRetry(metas, onStep); } catch (e: any) { if (e instanceof PinError && e.message === 'network') throw new Error(netMsg('metadata')); throw e; }
    const base = mout[0].replace(/[^/]+$/, '');
    Object.assign(pinProgress, { done: metas.length, bytesDone: pinProgress.bytesTotal });
    if (!/^ipfs:\/\/\w+\/$/.test(base)) throw new Error('Unexpected IPFS response: ' + base);
    return base;
  } finally { pinProgress.active = false; wakeStop(); }
}

/** Pins one creator-uploaded image for AgentGrowth.Value.art. */
export async function pinImage(f: File): Promise<string> {
  if (!pinningReady()) throw new Error('IPFS pinning is not configured on this site (thirdweb client id missing).');
  if (!/^image\//.test(f.type) || f.size > 20 * 1048576) throw new Error('Trait art must be an image of at most 20 MB.');
  const { client, upload } = await tw();
  const u: string = [].concat(await upload({ client, files: [f] }) as any)[0] as any;
  if (!/^ipfs:\/\/\w+\//.test(u)) throw new Error('Unexpected IPFS response: ' + u);
  return u;
}

/** Pins one JSON file (e.g. the agent CSV-traits encoding) and returns its ipfs://CID/<name> URI. */
export async function pinJson(name: string, obj: unknown): Promise<string> {
  const { client, upload } = await tw();
  const u: string[] = [].concat(await upload({ client, files: [new File([JSON.stringify(obj)], name, { type: 'application/json' })] }) as any);
  if (!/^ipfs:\/\/\w+\/[\w.-]+$/.test(u[0])) throw new Error('Unexpected IPFS response: ' + u[0]);
  return u[0];
}

/** Delayed-reveal placeholder drop box (single file) + optional name/description. */
export function placeholderHtml(name: string, desc: string, coll: string) {
  const f = ph.file; const vid = f && /^video\//.test(f.type);
  const pv = f ? (vid ? `<video class="lmphpv" src="${ph.url}" muted loop playsinline autoplay></video>` : `<img class="lmphpv" src="${ph.url}" alt="">`) : '';
  return `<div class="fcard ldup"><div class="gh">Placeholder (shown until reveal)</div><p class="mut small">One image (png, jpg, gif, webp, svg) or video (mp4, webm). Every token shows it until you reveal.</p>
   <div class="lmph">${pv}<label class="lmdrop" data-drop="ph"><input type="file" class="fin" data-phfile accept="${PH_ACCEPT}"><b>${f ? 'Replace placeholder' : 'Drag &amp; drop placeholder here'}</b><span class="mut small">${f ? `${esc(f.name)} · ${(f.size / 1048576).toFixed(2)} MB` : 'or <u>browse files</u>'}</span></label></div>
   <label>Placeholder name <span class="mut small">optional</span><input data-k="phName" value="${esc(name)}" placeholder="${esc((coll || 'Collection') + ' (Unrevealed)')}"></label>
   <label>Placeholder description <span class="mut small">optional</span><textarea data-k="phDesc" rows="2" placeholder="Revealing soon.">${esc(desc)}</textarea></label></div>`;
}
/** Pins the placeholder media then a single placeholder JSON. Returns its ipfs://CID/placeholder.json (the contract returns it verbatim for every token). */
export async function pinPlaceholder(meta: { name: string; description: string }, onStep: (s: string) => void): Promise<string> {
  if (!pinningReady()) throw new Error('IPFS pinning is not configured on this site. Use "Advanced: I already have a placeholder URI".');
  const f = ph.file; if (!f) throw new Error('Add a placeholder image.');
  const { client, upload } = await tw();
  onStep('Pinning placeholder to IPFS…');
  const u: string = [].concat(await upload({ client, files: [f] }) as any)[0] as any;
  const j: Record<string, unknown> = { name: meta.name, description: meta.description, image: u };
  if (/^video\//.test(f.type) || /\.(mp4|webm)$/i.test(f.name)) j.animation_url = u;
  const out: string = [].concat(await upload({ client, files: [new File([JSON.stringify(j)], 'placeholder.json', { type: 'application/json' })] }) as any)[0] as any;
  if (!/^ipfs:\/\/\w+\/placeholder\.json$/.test(out)) throw new Error('Unexpected IPFS response: ' + out);
  return out;
}

/** ERC-463N7 death image: one image shown for dead / burned agents instead of the onchain tombstone. */
export const DEATH_ACCEPT = 'image/png,image/jpeg,image/gif,image/webp,image/svg+xml,.png,.jpg,.jpeg,.gif,.webp,.svg';
export const DEATH_RE = /^(ipfs:\/\/[A-Za-z0-9]+\/[\w\-.%]+|https:\/\/[\w\-./%]+)\.(png|jpe?g|gif|webp|svg)$/i;
export const death = { file: null as File | null, url: '' };
export function setDeath(f: File | null): string {
  if (f && !AGENT_IMG_EXT.test(f.name)) return 'Death image: png, jpg, gif, webp or svg only.';
  if (f && f.size > 20 * 1048576) return 'Death image: 20 MB max.';
  if (death.url) URL.revokeObjectURL(death.url); death.file = f; death.url = f ? URL.createObjectURL(f) : ''; return '';
}
/** Same picture as AgentRenderer's onchain tombstone (dead agent, no custom image). */
export function tombstoneSvg(id = 1) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 350 350" font-family="monospace"><rect width="100%" height="100%" fill="#0b0b12"/><path d="M115 260 V140 a60 60 0 0 1 120 0 V260 Z" fill="#2a2a2a" stroke="#777" stroke-width="3"/><text x="175" y="175" text-anchor="middle" font-size="28" fill="#999">RIP</text><text x="20" y="30" font-size="16" fill="#fff">ERC-463N7 #${id}</text><text x="20" y="300" font-size="13" fill="#ccc">Dead | gen 0 | Common</text><text x="20" y="325" font-size="13" fill="#ccc">score 0</text></svg>`;
  return 'data:image/svg+xml;utf8,' + encodeURIComponent(svg);
}
export function deathHtml(pinned: string) {
  const f = death.file; const cur = f ? `<img class="lmphpv" src="${death.url}" alt="">` : pinned ? `<img class="lmphpv" src="${esc(pinned.replace(/^ipfs:\/\//, 'https://gateway.pinata.cloud/ipfs/'))}" alt="">` : '';
  return `<div class="fcard ldup lddeath"><div class="gh">🪦 Death image <span class="mut small">optional</span></div><p class="mut small">Shown for agents that die (starved or killed) or are burned, instead of the default tombstone. One image: png, jpg, gif, webp or svg. Fixed once the first agent is minted.</p>
   <div class="lddeathcmp"><figure><img class="lmphpv" src="${tombstoneSvg()}" alt="Default tombstone"><figcaption class="mut small">Default (onchain)</figcaption></figure>
   <figure>${cur || '<div class="lmphpv lddeathnone mut small">Your image</div>'}<figcaption class="mut small">${f ? esc(f.name) : pinned ? 'Pinned' : 'Yours'}</figcaption></figure></div>
   <label class="lmdrop" data-drop="death"><input type="file" class="fin" data-deathfile accept="${DEATH_ACCEPT}"><b>${f || pinned ? 'Replace death image' : 'Drag &amp; drop death image here'}</b><span class="mut small">${f ? `${esc(f.name)} · ${(f.size / 1048576).toFixed(2)} MB` : pinned ? `<span class="mono">${esc(pinned)}</span>` : 'or <u>browse files</u>'}</span></label>
   ${f || pinned ? '<button type="button" class="pill sm" data-act="deathclear">Use default tombstone</button>' : ''}</div>`;
}
/** Pins the death image as a direct image: ipfs://CID/death.<ext>. */
export async function pinDeath(onStep: (s: string) => void): Promise<string> {
  if (!pinningReady()) throw new Error('IPFS pinning is not configured on this site. Use "Advanced: I already have a death image URI".');
  const f = death.file; if (!f) throw new Error('Add a death image.');
  const { client, upload } = await tw();
  onStep('Pinning death image to IPFS…');
  const out: string = [].concat(await upload({ client, files: [new File([f], 'death' + extOf(f.name), { type: f.type })] }) as any)[0] as any;
  if (!DEATH_RE.test(out) || !/\/death\.\w+$/.test(out)) throw new Error('Unexpected IPFS response: ' + out);
  return out;
}
