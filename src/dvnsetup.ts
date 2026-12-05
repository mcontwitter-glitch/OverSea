// /dvn-setup — the bridge admin wallet moves every live existing-collection escrow to a 1-of-3 DVN setup
// (no required DVN; optional LayerZero Labs, Twinstake, Horizen; threshold 1) on BOTH the send and the receive side of every route.
// MultiSea signs and sends nothing: each transaction is simulated on-chain, then your wallet is asked. State is re-read from the chain
// after every step, so you can stop and continue later, and routes that already match are skipped.
import { createWalletClient, custom, formatEther, formatGwei, type Address } from 'viem';
import { wallet, openConnect, onWallet, ensureChain, ensureAccount, vchain, readClient, friendly, esc, API } from './wallet';
import { navHtml, bindNav } from './shell';
import CHAINS from '../config/collections.json';
import RAW from '../config/dvnsetup.json';
import { plan, readEscrow, pairMismatches, probeDvns, describe, type Cfg, type EscrowLive, type Plan } from './dvnsetupsteps';

const cfg = RAW as unknown as Cfg;
const ADMIN = cfg.admin;
const meta = CHAINS.chains as Record<string, { name: string; native: string; explorer: string }>;
const ORDER = ['robinhood', 'base', 'bnb', 'ethereum', 'apechain'].filter(k => cfg.chains[k]);
const logo = (k: string) => `<img class="cl" src="/logos/${k}.svg" alt="">`;
const app = document.getElementById('app')!;
document.title = '1-of-3 DVN setup · MultiSea';
const isAdmin = () => !!wallet.address && wallet.address.toLowerCase() === ADMIN.toLowerCase();
const short = (a?: string) => (a ? a.slice(0, 8) + '…' + a.slice(-6) : '—');
const fmt = (w: bigint) => { const [a, b = ''] = formatEther(w).split('.'); return a + (b ? '.' + b.slice(0, 6).replace(/0+$/, '') : ''); };
const LS = 'multisea.dvnsetup.owners'; // escrow -> factory it was taken from, so a reload after step 1 still knows where to return it
let hints: Record<string, Address> = {}; try { hints = JSON.parse(localStorage.getItem(LS) || '{}'); } catch {}

type Coll = Cfg['collections'][number];
let colls: Coll[] = cfg.collections.map(c => ({ ...c }));
let paused: Record<string, string> = { apechain: 'ApeChain bridges are paused' };
let disabledSlugs: string[] = [];
type Row = { live?: EscrowLive; plan?: Plan; err?: string; busy?: string; ok?: string };
const rows: Record<string, Row> = {}; // key = slug|chain
const key = (slug: string, ch: string) => slug + '|' + ch;
const probe: Record<string, string[] | undefined> = {};
const chainInfo: Record<string, { bal?: bigint; gp?: bigint }> = {};
let loading = true; let log = ''; let running = false; let globalErr = '';

async function loadSources() {
  try { const j = await (await fetch('/bridge.json', { cache: 'no-store' })).json(); paused = j.pausedChains || {}; disabledSlugs = j.bridgeDisabled || []; } catch { /* keep the safe default: ApeChain blocked */ }
  try { // new listings since this page was built: merge them in, but only ever act on an escrow whose owner is a known MultiSea factory
    const j = await (await fetch(`${API}/bridge/collections`, { cache: 'no-store' })).json();
    for (const c of (j.collections || j) as any[]) {
      if (!c?.escrows || c.kind === 'omni') continue;
      const have = colls.find(x => x.slug === c.slug);
      if (have) { for (const [ch, e] of Object.entries(c.escrows as Record<string, string>)) if (!have.escrows[ch] && cfg.chains[ch]) have.escrows[ch] = e as Address; }
      else colls.push({ slug: c.slug, name: c.name || c.slug, escrows: Object.fromEntries(Object.entries(c.escrows as Record<string, string>).filter(([ch]) => cfg.chains[ch])) as any, note: 'Listed after this page was built.' });
    }
  } catch { /* static list only */ }
}
const remoteBlocked = () => Object.fromEntries(Object.entries(paused).filter(([k]) => cfg.chains[k]).map(([k, v]) => [k, `${meta[k]?.name || k} is halted (${v}); not touched`]));
const chainBlockedReason = (ch: string) => (paused[ch] ? `${meta[ch]?.name || ch} is halted (${paused[ch]}); not touched` : undefined);

async function readOne(c: Coll, ch: string) {
  const r = (rows[key(c.slug, ch)] ||= {});
  try { r.live = await readEscrow(readClient(ch), cfg, ch, c.escrows[ch] as Address); r.err = ''; }
  catch (e: any) { r.err = 'Could not read the chain: ' + (friendly(e, ch) || e?.message); r.live = undefined; }
}
function replan() {
  for (const c of colls) {
    const lives: Record<string, EscrowLive | undefined> = {}; for (const ch of Object.keys(c.escrows)) lives[ch] = rows[key(c.slug, ch)]?.live;
    const pm = pairMismatches(cfg, lives);
    for (const ch of Object.keys(c.escrows)) { const r = rows[key(c.slug, ch)]; if (!r?.live) { if (r) r.plan = undefined; continue; }
      const hint = c.owners?.[ch] || hints[r.live.escrow.toLowerCase()];
      r.plan = plan(cfg, r.live, { remoteBlocked: remoteBlocked(), pairMismatch: pm[ch], chainBlocked: chainBlockedReason(ch), priorOwnerHint: hint as Address }); }
  }
}
async function refreshAll() {
  loading = true; draw();
  await loadSources();
  await Promise.all(colls.flatMap(c => Object.keys(c.escrows).map(ch => readOne(c, ch))));
  replan();
  await Promise.all(ORDER.map(async ch => { const pub = readClient(ch); chainInfo[ch] = { gp: await pub.getGasPrice().catch(() => undefined), bal: await pub.getBalance({ address: ADMIN }).catch(() => undefined) }; }));
  for (const ch of ORDER) await runProbe(ch);
  loading = false; draw();
}
async function runProbe(ch: string) {
  const pend = colls.map(c => rows[key(c.slug, ch)]).find(r => r?.plan && !r.plan.blocked && r.plan.pending && r.live);
  if (!pend?.live) { probe[ch] = []; return; }
  const routes = pend.plan!.routes.filter(r => !r.skip).map(r => ({ eid: r.eid, confirmations: r.send.confirmations }));
  try { probe[ch] = await probeDvns(readClient(ch) as any, cfg, ch, pend.live.escrow, routes); } catch (e: any) { probe[ch] = ['probe failed: ' + (e?.message || e)]; }
}

const GAS_PER_ESCROW = 880_000n; // fork-simulated: all 5 steps for 3 routes ≈ 834k (ApeChain, when it resumes, ≈ 1.06M); each step is re-estimated before your wallet is asked
function chainCard(ch: string): string {
  const m = meta[ch] || { name: ch, native: 'ETH', explorer: '' }; const cs = colls.filter(c => c.escrows[ch]); const info = chainInfo[ch] || {};
  const left = cs.reduce((n, c) => n + (rows[key(c.slug, ch)]?.plan?.txLeft || 0), 0); const pr = probe[ch] || [];
  const halted = chainBlockedReason(ch);
  const pendEsc = cs.filter(c => { const p = rows[key(c.slug, ch)]?.plan; return p && !p.blocked && p.txLeft > 0; }).length;
  const need = info.gp && !halted ? (GAS_PER_ESCROW * BigInt(pendEsc) * info.gp * 13n) / 10n : 0n;
  const busyAny = cs.some(c => rows[key(c.slug, ch)]?.busy);
  return `<div class="fcard ${left === 0 && !halted && !loading ? 'on' : ''}" style="display:block"><div style="display:flex;align-items:center;gap:.5rem">${logo(ch)}<b style="font-size:1.1rem">${esc(m.name)}</b></div>
    <div class="mut small">${info.bal != null ? `Admin wallet balance ${esc(fmt(info.bal))} ${esc(m.native)}` : ''}${info.gp ? ` · gas ${esc(formatGwei(info.gp))} gwei` : ''}${need ? ` · needs ≈ ${esc(fmt(need))} ${esc(m.native)} for what is left (30% margin)` : ''}</div>
    ${need && info.bal != null && need > info.bal ? `<p class="err small">Short by ${esc(fmt(need - info.bal))} ${esc(m.native)}: top up ${esc(short(ADMIN))} on ${esc(m.name)} first.</p>` : ''}
    ${halted ? `<p class="err small">${esc(halted)}. Blocked: nothing is changed here, and routes to it are skipped on the other chains. Re-open this page after it resumes.</p>` : ''}
    ${pr.length ? `<p class="err small">DVN check failed, so nothing will be written on ${esc(m.name)}: ${esc(pr.join('; '))}</p>` : ''}
    ${cs.map(c => escrowBlock(c, ch)).join('')}
    ${isAdmin() && !halted && !pr.length && left > 0 && !busyAny && !loading && !running ? `<button class="pill sm" data-chain="${ch}">Run everything left on ${esc(m.name)} (${left} transactions)</button>` : ''}</div>`;
}
function escrowBlock(c: Coll, ch: string): string {
  const r = rows[key(c.slug, ch)] || {}; const p = r.plan; const m = meta[ch]; const cc = cfg.chains[ch];
  const dis = disabledSlugs.includes(c.slug) ? ' <span class="mut small">(bridge switched off on the site)</span>' : '';
  const head = `<div style="margin-top:.9rem;padding-top:.6rem;border-top:1px solid rgba(255,255,255,.08)"><b>${esc(c.name)}</b>${dis} <a class="mono small" href="${esc(m?.explorer || '')}/address/${esc(c.escrows[ch])}" target="_blank" rel="noopener">${esc(short(c.escrows[ch]))}</a></div>`;
  if (r.err && !p) return head + `<p class="err small">${esc(r.err)}</p>`;
  if (!p || !r.live) return head + `<p class="mut small">Reading…</p>`;
  const rt = p.routes.map(x => {
    const tag = (ok: boolean) => (ok ? '<span class="ok">✓ 1-of-3</span>' : x.skip ? '<span class="mut">—</span>' : '<span>to do</span>');
    return `<li>${esc(meta[x.remote]?.name || x.remote)}: ${x.skip ? `<span class="mut">skipped, ${esc(x.skip)}</span>` : `send ${tag(x.sendOk)}, receive ${tag(x.recvOk)}`}
      <div class="mut small mono" style="margin-left:.2rem">now · send: ${esc(describe(x.send, cc))} · receive: ${esc(describe(x.recv, cc))}</div></li>`; }).join('');
  const done = !p.blocked && p.txLeft === 0;
  const steps = p.steps.map(s => `<li title="${esc(s.detail)}">${!s.needed ? '✓' : '○'} ${esc(s.label)}</li>`).join('');
  return head + (p.blocked ? `<p class="err small">Blocked: ${esc(p.blocked)}</p>` : '') +
    `<ul class="small" style="list-style:none;margin:.3rem 0">${rt}</ul>
     ${p.blocked ? '' : `<ol class="small" style="margin:.3rem 0 .3rem 1.1rem">${steps}</ol>`}
     ${done ? `<p class="ok small">✓ All routes are 1-of-3 and the escrow is back with its factory.</p>` : ''}
     ${r.err ? `<p class="err small">${esc(r.err)}</p>` : ''}${r.busy ? `<p class="mut small"><span class="spin"></span> ${esc(r.busy)}</p>` : ''}${r.ok ? `<p class="ok small">${esc(r.ok)}</p>` : ''}
     ${isAdmin() && !p.blocked && p.txLeft > 0 && !r.busy && !running && !loading && !probe[ch]?.length ? `<button class="pill sm" data-run="${esc(c.slug)}|${ch}">${p.txLeft === 5 ? 'Start' : 'Continue'} this escrow (${p.txLeft} left)</button>` : ''}`;
}

function draw() {
  app.innerHTML = `${navHtml('launchpad')}<main class="page ld"><h1>1-of-3 DVN setup for existing collections</h1>
    <p>Moves every live existing-collection escrow (Ohmies, Winnie-the-Pooh, Claymons) so a bridge message is delivered as soon as <b>any one</b> of three independent verifiers signs it: LayerZero Labs, Twinstake or Horizen. No verifier is required (required count 255), optional threshold 1, on <b>both</b> the sending and the receiving side of every route. Confirmations stay exactly as they are now. You sign every transaction from <span class="mono">${esc(ADMIN)}</span>. MultiSea sends nothing.</p>
    <div class="fcard small"><b>Per escrow, 5 transactions in order:</b> take ownership from its factory → set your wallet as LayerZero delegate → send config (all live routes at once) → receive config (all live routes at once) → give the escrow back to its factory. Each one is simulated first; if it would fail, your wallet is not asked. The page re-reads the chain after each step, switches your wallet to the right network, resumes where it stopped, and skips routes that already match.</div>
    <div class="fcard small"><b>In-flight messages are safe.</b> Labs is in the 1-of-3 on both sides, so anything already assigned to Labs only (RH→Base #152, nonce 1) can still be verified and delivered. Messages already sent keep their old DVN assignment and are verified under the receiving side&apos;s rule at commit time, which now accepts Labs <i>or</i> Twinstake <i>or</i> Horizen. Any half-converted route (one side done, the other not) also works. ApeChain is halted and untouched, so RH→Ape messages since Dec 2 are not affected.</div>
    <div class="fcard small"><b>Heads-up about new listings.</b> The factory&apos;s <span class="mono">wire()</span> still writes Labs-only config for <i>new</i> escrows, so a collection listed later needs this page again. For the escrows converted here, your wallet stays the LayerZero delegate, so a later <span class="mono">wire()</span> on them reverts instead of silently overwriting the setup. Rough gas for all 5 steps per escrow, measured on forks: ≈ 0.84M (ApeChain ≈ 1.06M). Each escrow here also makes new bridge sends a little dearer, because the sender pays all three verifiers: about +2% to Robinhood and Base, a few percent more to BNB, and more to Ethereum (verifier fees there are higher).</div>
    ${!wallet.address ? `<div class="fcard cta"><button class="bbtn" data-act="connect">Connect wallet</button></div>`
      : !isAdmin() ? `<p class="mut small">Connected ${esc(short(wallet.address))}. Actions are only shown to the admin wallet.</p>` : `<p class="ok small">Admin wallet connected.</p>`}
    ${globalErr ? `<p class="err small">${esc(globalErr)}</p>` : ''}${loading ? `<p class="mut small"><span class="spin"></span> Reading every escrow from the chains…</p>` : ''}
    <div style="display:grid;gap:1rem;margin-top:1rem">${ORDER.map(chainCard).join('')}</div>
    ${log ? `<pre class="fcard small" style="white-space:pre-wrap">${esc(log)}</pre>` : ''}</main>`;
  bindNav();
}

async function runEscrow(slug: string, ch: string) {
  const c = colls.find(x => x.slug === slug)!; const r = rows[key(slug, ch)]; const pub = readClient(ch); r.err = ''; r.ok = '';
  for (let guard = 0; guard < 8; guard++) {
    r.busy = 'Reading the chain…'; draw(); await readOne(c, ch); replan();
    const p = r.plan!; if (!r.live || !p) throw new Error(r.err || 'Could not read this escrow.');
    if (p.blocked) throw new Error(p.blocked);
    const step = p.nextStep; if (!step) { if (p.txLeft > 0) throw new Error('Nothing can be sent yet: waiting for the previous step to show on-chain. Try again in a moment.'); break; }
    if (probe[ch]?.length) throw new Error('DVN check failed on this chain; nothing sent.');
    r.busy = `Switching to ${meta[ch].name}…`; draw(); await ensureChain(ch);
    const acc = await ensureAccount(); if (acc.toLowerCase() !== ADMIN.toLowerCase()) throw new Error('Your wallet switched to another account. Select the admin account.');
    r.busy = `Step ${step.id}/5: simulating “${step.label}”…`; draw();
    let gas: bigint;
    try { gas = await pub.estimateGas({ account: acc, to: step.to, data: step.data }); }
    catch (e: any) { throw new Error(`Step ${step.id} (${step.label}) would fail, so nothing was sent: ${String(friendly(e, ch) || e?.shortMessage || e?.message).split('\n')[0].slice(0, 220)}`); }
    const gp = await pub.getGasPrice(); const bal = await pub.getBalance({ address: acc }); const cost = (gas * 125n / 100n) * gp;
    if (bal < cost) throw new Error(`Not enough ${meta[ch].native} on ${meta[ch].name} for this step: need ≈ ${fmt(cost)}, have ${fmt(bal)}.`);
    if (step.id === 1) { hints[r.live.escrow.toLowerCase()] = r.live.owner; localStorage.setItem(LS, JSON.stringify(hints)); }
    r.busy = `Step ${step.id}/5: confirm “${step.label}” in your wallet (≈ ${fmt(cost)} ${meta[ch].native} gas)…`; draw();
    const w = createWalletClient({ account: acc, chain: vchain(ch), transport: custom(wallet.provider || (window as any).ethereum) });
    const hash = await w.sendTransaction({ account: acc, chain: vchain(ch), to: step.to, data: step.data, gas: gas * 125n / 100n } as any);
    log += `${meta[ch].name} ${c.name} step ${step.id} ${step.label}: ${hash}\n`; r.busy = `Step ${step.id}/5: waiting for confirmation…`; draw();
    const rc = await pub.waitForTransactionReceipt({ hash });
    if (rc.status !== 'success') throw new Error(`Step ${step.id} reverted on-chain (${hash}).`);
    // Re-read and confirm the step really took effect.
    r.busy = 'Confirming on-chain…'; draw();
    let okNow = false;
    for (let t = 0; t < 6 && !okNow; t++) {
      await readOne(c, ch); replan(); const l = r.live!, np = r.plan!;
      if (step.id === 1) okNow = l.owner.toLowerCase() === ADMIN.toLowerCase();
      else if (step.id === 2) okNow = l.delegate.toLowerCase() === ADMIN.toLowerCase();
      else if (step.id === 3) okNow = np.routes.filter(x => !x.skip).every(x => x.sendOk);
      else if (step.id === 4) okNow = np.routes.filter(x => !x.skip).every(x => x.recvOk);
      else okNow = l.owner.toLowerCase() !== ADMIN.toLowerCase();
      if (!okNow) await new Promise(res => setTimeout(res, 1500));
    }
    if (!okNow) throw new Error(`Step ${step.id} was mined but the chain does not show the expected result. Stopped; re-open the page to re-check.`);
  }
  r.busy = ''; await readOne(c, ch); replan();
  r.ok = r.plan && !r.plan.blocked && r.plan.txLeft === 0 ? `${c.name} on ${meta[ch].name} is done.` : '';
}
async function guarded(slugs: [string, string][]) {
  if (running) return; running = true; globalErr = ''; draw();
  try {
    if (!isAdmin()) throw new Error('Connect the admin wallet first.');
    for (const [s, ch] of slugs) { try { await runEscrow(s, ch); } catch (e: any) { const r = rows[key(s, ch)]; r.err = friendly(e, ch) || e?.message || String(e); r.busy = ''; running = false; draw(); return; } }
  } catch (e: any) { globalErr = e?.message || String(e); }
  running = false; for (const ch of ORDER) await runProbe(ch); draw();
}
app.addEventListener('click', e => {
  const t = e.target as HTMLElement;
  if (t.closest('[data-act="connect"]')) openConnect();
  const b = t.closest<HTMLElement>('[data-run]'); if (b) { const [s, ch] = b.dataset.run!.split('|'); guarded([[s, ch]]); }
  const k = t.closest<HTMLElement>('[data-chain]'); if (k) { const ch = k.dataset.chain!; guarded(colls.filter(c => c.escrows[ch] && (rows[key(c.slug, ch)]?.plan?.txLeft || 0) > 0).map(c => [c.slug, ch] as [string, string])); }
});
onWallet(draw);
draw();
refreshAll();
