// /dvn-setup — the bridge admin wallet moves every live existing-collection escrow to the Islands-style DVN setup
// (2 required DVNs: LayerZero Labs + Horizen; no optional) on BOTH the send and the receive side of every route.
// MultiSea signs and sends nothing: each transaction is simulated on-chain, then your wallet is asked. State is re-read from the chain
// after every step, so you can stop and continue later, and routes that already match are skipped.
import { createWalletClient, custom, formatEther, formatGwei, type Address } from 'viem';
import { wallet, openConnect, onWallet, ensureChain, ensureAccount, vchain, readClient, friendly, esc, API } from './wallet';
import { navHtml, bindNav } from './shell';
import CHAINS from '../config/collections.json';
import RAW from '../config/dvnsetup.json';
import { plan, readEscrow, pairMismatches, remoteSendDone, probeDvns, describe, type Cfg, type EscrowLive, type Plan, type Step, type Extra } from './dvnsetupsteps';
import FIXRAW from '../config/bridgefix.json';
import { readRescue, planRescue, readSkip, skipSteps, skipDone, planRefuel, type FixCfg, type FixStep, type RescueState, type SkipState, type RefuelPlan } from './bridgefixsteps';
const FIX = FIXRAW as unknown as FixCfg;
const low = (a?: string) => String(a || '').toLowerCase();

const cfg = RAW as unknown as Cfg;
const ADMIN = cfg.admin;
const meta = CHAINS.chains as Record<string, { name: string; native: string; explorer: string }>;
const ORDER = ['robinhood', 'base', 'bnb', 'ethereum', 'apechain'].filter(k => cfg.chains[k]);
const logo = (k: string) => `<img class="cl" src="/logos/${k}.svg" alt="">`;
const app = document.getElementById('app')!;
document.title = 'Labs + Horizen DVN setup · MultiSea';
const isAdmin = () => !!wallet.address && wallet.address.toLowerCase() === ADMIN.toLowerCase();
const short = (a?: string) => (a ? a.slice(0, 8) + '…' + a.slice(-6) : '—');
const fmt = (w: bigint) => { const [a, b = ''] = formatEther(w).split('.'); return a + (b ? '.' + b.slice(0, 6).replace(/0+$/, '') : ''); };
const LS = 'multisea.dvnsetup.owners'; // escrow -> factory it was taken from, so a reload after step 1 still knows where to return it
let hints: Record<string, Address> = {}; try { hints = JSON.parse(localStorage.getItem(LS) || '{}'); } catch {}

type Coll = Cfg['collections'][number];
let colls: Coll[] = cfg.collections.map(c => ({ ...c }));
let paused: Record<string, string> = { apechain: 'ApeChain bridges are paused' };
let disabledSlugs: string[] = [];
type Row = { live?: EscrowLive; plan?: Plan; err?: string; busy?: string; ok?: string; rescue?: RescueState; skip?: SkipState; fix?: FixStep[]; summary?: string[]; gateFail?: string };
type RRow = { live?: EscrowLive; skip?: SkipState; plan?: RefuelPlan; skipSteps?: FixStep[]; err?: string; busy?: string; ok?: string };
const rrows: Record<string, RRow> = {}; // Refuel contract per chain
const headAge: Record<string, number> = {}; // seconds since the chain's latest block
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
// A chain counts as halted when its latest block is more than 30 minutes old. bridge.json's pausedChains only switches the PUBLIC bridge
// (ApeChain stays paused there after it resumes, until the admin has finished signing), so it is used here only if the block age could not be read.
const chainBlockedReason = (ch: string) => (headAge[ch] != null
  ? (headAge[ch] > 1800 ? `${meta[ch]?.name || ch} has produced no block for ${Math.round(headAge[ch] / 60)} minutes (halted); not touched` : undefined)
  : paused[ch] ? `${meta[ch]?.name || ch} is halted (${paused[ch]}); not touched` : undefined);
const remoteBlocked = () => Object.fromEntries(Object.keys(cfg.chains).map(k => [k, chainBlockedReason(k)]).filter(([, v]) => v));
const ctlOf = (l?: EscrowLive) => !!l && low(l.owner) === low(ADMIN) && low(l.delegate) === low(ADMIN);

async function readOne(c: Coll, ch: string) {
  const r = (rows[key(c.slug, ch)] ||= {});
  try {
    r.live = await readEscrow(readClient(ch), cfg, ch, c.escrows[ch] as Address); r.err = '';
    const R = FIX.rescues[key(c.slug, ch)]; const g = FIX.apeGate;
    if (R && low(R.escrow) === low(r.live.escrow)) r.rescue = await readRescue(readClient(ch) as any, cfg, ch, R, ADMIN);
    if (g.slug === c.slug && g.chain === ch && low(g.escrow) === low(r.live.escrow)) r.skip = await readSkip(readClient(ch) as any, cfg, g, g.escrow);
  } catch (e: any) { r.err = 'Could not read the chain: ' + (friendly(e, ch) || e?.message); r.live = undefined; }
}
async function readRefuel(ch: string) {
  const rr = (rrows[ch] ||= {}); const a = FIX.refuel.contracts[ch] as Address; if (!a) return;
  try { rr.live = await readEscrow(readClient(ch), cfg, ch, a); if (FIX.refuel.skip.chain === ch) rr.skip = await readSkip(readClient(ch) as any, cfg, FIX.refuel.skip, a); rr.err = ''; }
  catch (e: any) { rr.err = 'Could not read the chain: ' + (friendly(e, ch) || e?.message); rr.live = undefined; }
}
const REFUEL_SKIP_MSG = 'cancel the 2 stuck Robinhood → Ethereum Refuel messages first (Ethereum row)';
function replanRefuel() {
  const lives: Record<string, EscrowLive | undefined> = {}; for (const ch of ORDER) lives[ch] = rrows[ch]?.live;
  const sk = FIX.refuel.skip; const skRow = rrows[sk.chain]; const skOk = !!skRow?.skip && skipDone(sk, skRow.skip);
  for (const ch of ORDER) { const rr = rrows[ch]; if (!rr?.live) { if (rr) rr.plan = undefined; continue; }
    rr.plan = planRefuel(cfg, rr.live, ADMIN, { remoteBlocked: remoteBlocked(), chainBlocked: chainBlockedReason(ch), remoteSendDone: remoteSendDone(cfg, lives, ch), skipFirst: skOk ? undefined : REFUEL_SKIP_MSG });
    rr.skipSteps = ch === sk.chain && rr.skip ? skipSteps(cfg, sk, rr.live.escrow, rr.skip, ctlOf(rr.live), 'stuck Robinhood → Ethereum Refuel message') : [];
  }
}
const refuelSteps = (rr: RRow): FixStep[] => (rr.plan ? [...(rr.skipSteps || []), ...rr.plan.steps] : []);
const refuelNext = (rr: RRow) => (rr.plan?.blocked ? undefined : refuelSteps(rr).find(s => s.needed && s.ready));
const refuelLeft = (rr: RRow) => (rr.plan?.blocked ? 0 : refuelSteps(rr).filter(s => s.needed).length);
function replan() {
  for (const c of colls) {
    const lives: Record<string, EscrowLive | undefined> = {}; for (const ch of Object.keys(c.escrows)) lives[ch] = rows[key(c.slug, ch)]?.live;
    const pm = pairMismatches(cfg, lives);
    for (const ch of Object.keys(c.escrows)) { const r = rows[key(c.slug, ch)]; if (!r?.live) { if (r) r.plan = undefined; continue; }
      const hint = c.owners?.[ch] || hints[r.live.escrow.toLowerCase()];
      // GB-34 extras: a rescue (Ohmies Base / Robinhood) or the ApeChain gate (Ohmies ApeChain) run between steps 1–2 and the conversion.
      let extra: Extra | undefined; let chainBlocked = r.gateFail || chainBlockedReason(ch); r.fix = undefined; r.summary = undefined;
      const R = FIX.rescues[key(c.slug, ch)]; const g = FIX.apeGate;
      if (R) {
        if (!r.rescue) chainBlocked ||= 'could not read the rescue state';
        else { const rp = planRescue(cfg, ch, R, r.rescue, r.live, ADMIN); r.fix = rp.steps; r.summary = rp.summary; extra = { pending: rp.pending, blocked: rp.blocked, steps: rp.steps as Step[], label: `finish “${R.title}”` }; }
      }
      if (ch === g.chain) {
        if (c.slug === g.slug) { if (!r.skip) chainBlocked ||= 'could not read the stuck-message lane'; else { const ss = skipSteps(cfg, g, g.escrow, r.skip, ctlOf(r.live), 'stuck Ohmies Robinhood → ApeChain message'); r.fix = ss; extra = { pending: !skipDone(g, r.skip), steps: ss as Step[], label: 'cancel the 2 stuck Ohmies Robinhood → ApeChain messages' }; } }
        else { const gr = rows[key(g.slug, g.chain)]; if (!gr?.skip || !skipDone(g, gr.skip)) chainBlocked ||= 'ApeChain lock: the 2 stuck Ohmies Robinhood → ApeChain messages are cancelled first (Ohmies card on ApeChain)'; }
      }
      r.plan = plan(cfg, r.live, { remoteBlocked: remoteBlocked(), pairMismatch: pm[ch], chainBlocked, priorOwnerHint: hint as Address, remoteSendDone: remoteSendDone(cfg, lives, ch), extra }); }
  }
}
async function refreshAll() {
  loading = true; draw();
  await loadSources();
  await Promise.all(ORDER.map(async ch => { try { const b = await readClient(ch).getBlock(); headAge[ch] = Math.max(0, Date.now() / 1000 - Number(b.timestamp)); } catch { /* unknown: rely on bridge.json */ } }));
  await Promise.all([...colls.flatMap(c => Object.keys(c.escrows).map(ch => readOne(c, ch))), ...ORDER.map(readRefuel)]);
  replan(); replanRefuel();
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

const GAS_PER_ESCROW = 680_000n; // fork-simulated: all 5 steps ≈ 0.50M for 3 routes, ≈ 0.61M for 4 routes (once ApeChain resumes); each step is re-estimated before your wallet is asked
function chainCard(ch: string): string {
  const m = meta[ch] || { name: ch, native: 'ETH', explorer: '' }; const cs = colls.filter(c => c.escrows[ch]); const info = chainInfo[ch] || {};
  const left = cs.reduce((n, c) => n + (rows[key(c.slug, ch)]?.plan?.txLeft || 0), 0); const pr = probe[ch] || [];
  const ready = cs.reduce((n, c) => n + (rows[key(c.slug, ch)]?.plan?.readyNow || 0), 0);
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
    ${left > 0 && !halted && !pr.length && !loading ? `<p class="mut small">${ready} transaction${ready === 1 ? '' : 's'} ready now${left > ready ? `, ${left - ready} waiting for other chains (send before receive)` : ''}.</p>` : ''}
    ${isAdmin() && !halted && !pr.length && ready > 0 && !busyAny && !loading && !running ? `<button class="pill sm" data-chain="${ch}">Run what is ready on ${esc(m.name)} (${ready} transaction${ready === 1 ? '' : 's'})</button>` : ''}</div>`;
}
function escrowBlock(c: Coll, ch: string): string {
  const r = rows[key(c.slug, ch)] || {}; const p = r.plan; const m = meta[ch]; const cc = cfg.chains[ch];
  const dis = disabledSlugs.includes(c.slug) ? ' <span class="mut small">(bridge switched off on the site)</span>' : '';
  const head = `<div style="margin-top:.9rem;padding-top:.6rem;border-top:1px solid rgba(255,255,255,.08)"><b>${esc(c.name)}</b>${dis} <a class="mono small" href="${esc(m?.explorer || '')}/address/${esc(c.escrows[ch])}" target="_blank" rel="noopener">${esc(short(c.escrows[ch]))}</a></div>`;
  if (r.err && !p) return head + `<p class="err small">${esc(r.err)}</p>`;
  if (!p || !r.live) return head + `<p class="mut small">Reading…</p>`;
  const rt = p.routes.map(x => {
    const tag = (ok: boolean) => (ok ? '<span class="ok">✓ Labs + Horizen</span>' : x.skip ? '<span class="mut">—</span>' : '<span>to do</span>');
    return `<li>${esc(meta[x.remote]?.name || x.remote)}: ${x.skip ? `<span class="mut">skipped, ${esc(x.skip)}</span>` : `send ${tag(x.sendOk)}, receive ${tag(x.recvOk)}`}
      <div class="mut small mono" style="margin-left:.2rem">now · send: ${esc(describe(x.send, cc))} · receive: ${esc(describe(x.recv, cc))}</div></li>`; }).join('');
  const done = !p.blocked && p.txLeft === 0;
  const steps = p.steps.map(s => `<li title="${esc(s.detail)}">${!s.needed ? '✓' : '○'} ${esc(s.label)}</li>`).join('');
  const R = FIX.rescues[key(c.slug, ch)];
  const resc = R && r.summary ? `<div class="small" style="margin:.3rem 0"><b>${esc(R.title)}</b><ul style="margin:.2rem 0 0 1.1rem">${r.summary.map(x => `<li>${esc(x)}</li>`).join('')}</ul></div>` : '';
  return head + resc + (p.blocked ? `<p class="err small">Blocked: ${esc(p.blocked)}</p>` : '') +
    `<ul class="small" style="list-style:none;margin:.3rem 0">${rt}</ul>
     ${p.blocked ? '' : `<ol class="small" style="margin:.3rem 0 .3rem 1.1rem">${steps}</ol>`}
     ${done ? `<p class="ok small">✓ All routes use Labs + Horizen and the escrow is back with its factory.</p>` : ''}
     ${p.waiting && !p.blocked ? `<p class="mut small">Paused: ${esc(p.waiting)}.</p>` : ''}
     ${r.err ? `<p class="err small">${esc(r.err)}</p>` : ''}${r.busy ? `<p class="mut small"><span class="spin"></span> ${esc(r.busy)}</p>` : ''}${r.ok ? `<p class="ok small">${esc(r.ok)}</p>` : ''}
     ${isAdmin() && !p.blocked && p.readyNow > 0 && !r.busy && !running && !loading && !probe[ch]?.length ? `<button class="pill sm" data-run="${esc(c.slug)}|${ch}">${p.txLeft === p.steps.length ? 'Start' : 'Continue'} this escrow (${p.readyNow} ready, ${p.txLeft} left)</button>` : ''}`;
}

function gateCard(): string {
  const g = FIX.apeGate; const r = rows[key(g.slug, g.chain)]; const p = r?.plan; const nm = meta[g.chain]?.name || g.chain;
  const head = `<b style="font-size:1.1rem">Step 1: cancel the 2 stuck Ohmies Robinhood → ${esc(nm)} messages (#505 = nonce 1, #48 = nonce 2)</b>`;
  const why = `<p class="small mut">Their NFTs were already returned on Robinhood, so these two original messages must never be delivered. Do this <b>before</b> any ${esc(nm)} conversion; the conversion stays locked until it is done.</p>`;
  if (!r || !p || !r.skip) return `<div class="fcard" style="display:block;border:1px solid rgba(255,255,255,.25)">${head}${why}<p class="mut small">${loading ? 'Reading…' : esc(r?.err || 'Could not read the chain yet.')}</p></div>`;
  const done = skipDone(g, r.skip);
  const list = p.steps.filter(x => x.id === 1 || x.id === 2 || typeof x.id === 'string').map(x => `<li>${x.needed ? '○' : '✓'} ${esc(x.label)}</li>`).join('');
  const left = p.steps.filter(x => (x.id === 1 || x.id === 2 || typeof x.id === 'string') && x.needed).length;
  const ready = !p.blocked && p.steps.some(x => (x.id === 1 || x.id === 2 || typeof x.id === 'string') && x.needed && x.ready);
  return `<div class="fcard ${done ? 'on' : ''}" style="display:block;border:1px solid rgba(255,255,255,.25)">${head}${why}
    <p class="mono small mut">${esc(nm)} endpoint now: next expected nonce ${r.skip.lazy + 1} · verified up to nonce ${r.skip.inbound}${r.skip.inbound > r.skip.lazy ? ' <span class="err">(a message is already verified: tell MultiSea before signing)</span>' : ''}</p>
    ${p.blocked ? `<p class="err small">Blocked: ${esc(p.blocked)}</p>` : `<ol class="small" style="margin:.3rem 0 .3rem 1.1rem">${list}</ol>`}
    ${done ? '<p class="ok small">✓ Both stuck messages are cancelled on ApeChain. They can never be delivered.</p>' : ''}
    ${r.busy ? `<p class="mut small"><span class="spin"></span> ${esc(r.busy)}</p>` : ''}${r.err ? `<p class="err small">${esc(r.err)}</p>` : ''}${r.ok ? `<p class="ok small">${esc(r.ok)}</p>` : ''}
    ${isAdmin() && ready && !r.busy && !running && !loading ? `<button class="pill sm" data-gate="1">Start step 1 (${left} transaction${left === 1 ? '' : 's'})</button>` : ''}</div>`;
}
function draw() {
  app.innerHTML = `${navHtml('launchpad')}<main class="page ld"><h1>Labs + Horizen DVN setup for existing collections</h1>
    <p>Moves every live existing-collection escrow (Ohmies, Winnie-the-Pooh, Claymons) to the same setup as the Islands bridge: <b>2 required verifiers, LayerZero Labs + Horizen, no optional ones</b>, on <b>both</b> the sending and the receiving side of every route. Labs refuses to sign when it is the only verifier (1/1) since Apr 19, 2026, so a second required verifier is what makes it sign again. Confirmations stay exactly as they are now, the same on both ends of each route. You sign every transaction from <span class="mono">${esc(ADMIN)}</span>. MultiSea sends nothing.</p>
    <div class="fcard small"><b>Order:</b> on every route the sending side is switched before the receiving side, so a message is never sent to one verifier while the receiver already demands two (the page pauses an escrow&apos;s receive step until the other chains&apos; send step is done).</div>
    <div class="fcard small"><b>Per escrow, 5 transactions in order</b> (plus the rescue / lock steps above on the Ohmies Base, Robinhood and ApeChain cards, which run after the delegate step and before the send config): take ownership from its factory → set your wallet as LayerZero delegate → send config (all live routes at once) → receive config (all live routes at once, after the other chains&apos; send step) → give the escrow back to its factory. Each one is simulated first; if it would fail, your wallet is not asked. The page re-reads the chain after each step, switches your wallet to the right network, resumes where it stopped, and skips routes that already match. An escrow converted earlier (your wallet is still its delegate) only needs the config steps, without the ownership round-trip.</div>
    <div class="fcard small"><b>The 3 stuck Ohmies are handled here, before the conversion.</b> <b>Base card:</b> #152 (stuck Robinhood → Base) is delivered to the wallet that bridged it: your wallet temporarily becomes the only verifier for that one lane, verifies the real stuck message, commits and delivers it, then the original receive config is restored and read back. <b>Robinhood card:</b> #505 and #48 are released from the Robinhood escrow back to their senders, using an unused lane (ApeChain&apos;s id with your wallet as sender, so it can never collide with real ApeChain traffic): temporary peer + temporary verifier, release both, then the original config and peer are restored and read back. If a read-back does not match exactly, the page stops and sends nothing more on that escrow. <b>ApeChain card:</b> the first ApeChain action cancels the two original stuck messages (nonces 1 and 2, whose tokens were returned on Robinhood), and every ApeChain conversion stays locked until that is done. ApeChain stays blocked while it is halted. Every step re-reads the chain first and is skipped if already done.</div>
    <div class="fcard small"><b>Heads-up about new listings.</b> The factory&apos;s <span class="mono">wire()</span> still writes Labs-only config for <i>new</i> escrows, so a collection listed later needs this page again. For the escrows converted here, your wallet stays the LayerZero delegate, so a later <span class="mono">wire()</span> on them reverts instead of silently overwriting the setup. Rough gas for all 5 steps per escrow, measured on forks: ≈ 0.5M (≈ 0.6M once ApeChain is included). New bridge sends cost a little more because the sender pays both verifiers: about +0.3 to +1.2% on most routes and about +10 to +11% on routes into Ethereum (fork quotes).</div>
    ${!wallet.address ? `<div class="fcard cta"><button class="bbtn" data-act="connect">Connect wallet</button></div>`
      : !isAdmin() ? `<p class="mut small">Connected ${esc(short(wallet.address))}. Actions are only shown to the admin wallet.</p>` : `<p class="ok small">Admin wallet connected.</p>`}
    ${globalErr ? `<p class="err small">${esc(globalErr)}</p>` : ''}${loading ? `<p class="mut small"><span class="spin"></span> Reading every escrow from the chains…</p>` : ''}
    <div style="display:grid;gap:1rem;margin-top:1rem">${gateCard()}${ORDER.map(chainCard).join('')}${refuelCard()}</div>
    ${log ? `<pre class="fcard small" style="white-space:pre-wrap">${esc(log)}</pre>` : ''}</main>`;
  bindNav();
}

// Simulate, check gas money, ask the wallet, wait for the receipt. Nothing is sent if the simulation fails.
async function sendTx(ch: string, step: { to: Address; data: `0x${string}`; label: string }, tag: string, setBusy: (s: string) => void, logName: string) {
  const pub = readClient(ch);
  setBusy(`Switching to ${meta[ch].name}…`); await ensureChain(ch);
  const acc = await ensureAccount(); if (acc.toLowerCase() !== ADMIN.toLowerCase()) throw new Error('Your wallet switched to another account. Select the admin account.');
  setBusy(`${tag}: simulating “${step.label}”…`);
  let gas: bigint;
  try { gas = await pub.estimateGas({ account: acc, to: step.to, data: step.data }); }
  catch (e: any) { throw new Error(`${tag} (${step.label}) would fail, so nothing was sent: ${String(friendly(e, ch) || e?.shortMessage || e?.message).split('\n')[0].slice(0, 220)}`); }
  const gp = await pub.getGasPrice(); const bal = await pub.getBalance({ address: acc }); const cost = (gas * 125n / 100n) * gp;
  if (bal < cost) throw new Error(`Not enough ${meta[ch].native} on ${meta[ch].name} for this step: need ≈ ${fmt(cost)}, have ${fmt(bal)}.`);
  setBusy(`${tag}: confirm “${step.label}” in your wallet (≈ ${fmt(cost)} ${meta[ch].native} gas)…`);
  const w = createWalletClient({ account: acc, chain: vchain(ch), transport: custom(wallet.provider || (window as any).ethereum) });
  const hash = await w.sendTransaction({ account: acc, chain: vchain(ch), to: step.to, data: step.data, gas: gas * 125n / 100n } as any);
  log += `${meta[ch].name} ${logName} ${tag} ${step.label}: ${hash}\n`; setBusy(`${tag}: waiting for confirmation…`);
  const rc = await pub.waitForTransactionReceipt({ hash });
  if (rc.status !== 'success') throw new Error(`${tag} reverted on-chain (${hash}).`);
  return hash;
}
async function runEscrow(slug: string, ch: string, stopAfterGate = false) {
  const c = colls.find(x => x.slug === slug)!; const r = rows[key(slug, ch)]; r.err = ''; r.ok = '';
  for (let guard = 0; guard < 16; guard++) {
    r.busy = 'Reading the chain…'; draw(); await readOne(c, ch); replan();
    const p = r.plan!; if (!r.live || !p) throw new Error(r.err || 'Could not read this escrow.');
    if (p.blocked) throw new Error(p.blocked);
    // Step 1 button: stop as soon as the ownership, delegate and cancel steps are done (the conversion is step 2, signed separately).
    if (stopAfterGate && !p.steps.some(x => (x.id === 1 || x.id === 2 || typeof x.id === 'string') && x.needed)) { r.busy = ''; r.ok = 'The 2 stuck messages are cancelled. Next: the ApeChain conversion below.'; draw(); return; }
    const step = p.nextStep;
    if (!step) {
      if (p.waiting) { r.busy = ''; r.ok = `Paused: ${p.waiting}. Do the other chains first, then come back here.`; draw(); return; }
      if (p.txLeft > 0) throw new Error('Nothing can be sent yet: waiting for the previous step to show on-chain. Try again in a moment.');
      break;
    }
    if (probe[ch]?.length) throw new Error('DVN check failed on this chain; nothing sent.');
    const tag = `Step ${p.steps.indexOf(step) + 1}/${p.steps.length}`;
    if (step.id === 1) { hints[r.live.escrow.toLowerCase()] = r.live.owner; localStorage.setItem(LS, JSON.stringify(hints)); }
    const hash = await sendTx(ch, step, tag, s => { r.busy = s; draw(); }, c.name);
    // Re-read and confirm the step really took effect.
    r.busy = 'Confirming on-chain…'; draw();
    let okNow = false;
    for (let t = 0; t < 6 && !okNow; t++) {
      await readOne(c, ch); replan(); const l = r.live!, np = r.plan!;
      if (step.id === 1) okNow = l.owner.toLowerCase() === ADMIN.toLowerCase();
      else if (step.id === 2) okNow = l.delegate.toLowerCase() === ADMIN.toLowerCase();
      else if (step.id === 3) okNow = np.routes.filter(x => !x.skip).every(x => x.sendOk);
      else if (step.id === 4) okNow = np.routes.filter(x => !x.skip).every(x => x.recvOk);
      else if (typeof step.id === 'string') { const f = r.fix?.find(x => x.id === step.id); okNow = !!f && f.done((r.rescue || r.skip) as any); }
      else okNow = l.owner.toLowerCase() !== ADMIN.toLowerCase();
      if (!okNow) await new Promise(res => setTimeout(res, 1500));
    }
    if (!okNow && step.gate) { // hard read-back gate: refuse to continue on this escrow
      r.gateFail = `Read-back check FAILED after “${step.label}” (${hash}): the ${step.gate === 'peer' ? 'peer' : 'receive config'} on-chain does not match the recorded original. Stopped; nothing else will be sent on this escrow. Send this to MultiSea.`;
      replan(); throw new Error(r.gateFail);
    }
    if (!okNow) throw new Error(`${tag} was mined but the chain does not show the expected result. Stopped; re-open the page to re-check.`);
  }
  r.busy = ''; await readOne(c, ch); replan();
  r.ok = r.plan && !r.plan.blocked && r.plan.txLeft === 0 ? `${c.name} on ${meta[ch].name} is done.` : '';
}
async function runRefuel(ch: string) {
  const rr = rrows[ch]; rr.err = ''; rr.ok = '';
  for (let guard = 0; guard < 8; guard++) {
    rr.busy = 'Reading the chain…'; draw(); await Promise.all(ORDER.map(readRefuel)); replanRefuel();
    if (!rr.live || !rr.plan) throw new Error(rr.err || 'Could not read the Refuel contract.');
    if (rr.plan.blocked) throw new Error(rr.plan.blocked);
    const step = refuelNext(rr);
    if (!step) { if (refuelLeft(rr) > 0) { rr.busy = ''; rr.ok = `Paused: ${rr.plan.waiting || 'waiting for the previous step'}.`; draw(); return; } break; }
    const all = refuelSteps(rr); const tag = `Refuel step ${all.indexOf(step) + 1}/${all.length}`;
    const hash = await sendTx(ch, step, tag, s => { rr.busy = s; draw(); }, 'Refuel');
    rr.busy = 'Confirming on-chain…'; draw();
    let okNow = false;
    for (let t = 0; t < 6 && !okNow; t++) {
      await Promise.all(ORDER.map(readRefuel)); replanRefuel(); const act = rr.plan?.routes.filter(x => !x.skip) || [];
      okNow = step.id.startsWith('skip-') ? !!rr.skip && rr.skip.lazy >= Number(step.id.slice(5)) : step.id === 'refuel-send' ? act.every(x => x.sendOk) : act.every(x => x.recvOk);
      if (!okNow) await new Promise(res => setTimeout(res, 1500));
    }
    if (!okNow) throw new Error(`${tag} was mined (${hash}) but the chain does not show the expected result. Stopped; re-open the page to re-check.`);
  }
  rr.busy = ''; rr.ok = refuelLeft(rr) === 0 && !rr.plan?.blocked ? `Refuel on ${meta[ch].name} is done.` : '';
}
async function guardedRefuel(ch: string) {
  if (running) return; running = true; globalErr = ''; draw();
  try { if (!isAdmin()) throw new Error('Connect the admin wallet first.'); await runRefuel(ch); }
  catch (e: any) { const rr = rrows[ch]; rr.err = friendly(e, ch) || e?.message || String(e); rr.busy = ''; }
  running = false; draw();
}
function refuelCard(): string {
  const items = ORDER.filter(ch => FIX.refuel.contracts[ch]).map(ch => {
    const rr = rrows[ch] || {}; const m = meta[ch]; const cc = cfg.chains[ch]; const p = rr.plan;
    const head = `<div style="margin-top:.9rem;padding-top:.6rem;border-top:1px solid rgba(255,255,255,.08)">${logo(ch)} <b>${esc(m.name)}</b> <a class="mono small" href="${esc(m.explorer)}/address/${esc(FIX.refuel.contracts[ch])}" target="_blank" rel="noopener">${esc(short(FIX.refuel.contracts[ch]))}</a></div>`;
    if (rr.err && !p) return head + `<p class="err small">${esc(rr.err)}</p>`;
    if (!p) return head + `<p class="mut small">Reading…</p>`;
    const rt = p.routes.map(x => `<li>${esc(meta[x.remote]?.name || x.remote)}: ${x.skip ? `<span class="mut">skipped, ${esc(x.skip)}</span>` : `send ${x.sendOk ? '<span class="ok">✓</span>' : 'to do'}, receive ${x.recvOk ? '<span class="ok">✓</span>' : 'to do'}`}</li>`).join('');
    const st = refuelSteps(rr).map(s => `<li title="${esc(s.detail)}">${!s.needed ? '✓' : '○'} ${esc(s.label)}</li>`).join('');
    const left = refuelLeft(rr); const nx = refuelNext(rr);
    return head + (p.blocked ? `<p class="err small">Blocked: ${esc(p.blocked)}</p>` : `<ul class="small" style="list-style:none;margin:.3rem 0">${rt}</ul><ol class="small" style="margin:.3rem 0 .3rem 1.1rem">${st}</ol>`)
      + (!p.blocked && left === 0 ? `<p class="ok small">✓ Refuel on ${esc(m.name)} uses Labs + Horizen.</p>` : '') + (!p.blocked && left > 0 && !nx && p.waiting ? `<p class="mut small">Paused: ${esc(p.waiting)}.</p>` : '')
      + (rr.err ? `<p class="err small">${esc(rr.err)}</p>` : '') + (rr.busy ? `<p class="mut small"><span class="spin"></span> ${esc(rr.busy)}</p>` : '') + (rr.ok ? `<p class="ok small">${esc(rr.ok)}</p>` : '')
      + (isAdmin() && nx && !rr.busy && !running && !loading ? `<button class="pill sm" data-refuel="${ch}">Continue Refuel on ${esc(m.name)} (${left} left)</button>` : '');
  }).join('');
  return `<div class="fcard" style="display:block"><b style="font-size:1.1rem">Refuel (gas top-up on the destination)</b>
    <p class="small mut">The new-listing pipeline sends gas to each chain through Refuel, so it must use Labs + Horizen too. First the two stuck Robinhood → Ethereum Refuel messages (nonces 1 and 2) are cancelled on Ethereum, because they can never be delivered; then each chain gets a send config and, after the other chains&apos; send, a receive config. You own the Refuel contracts directly, so there is no ownership step.</p>${items}</div>`;
}
async function guarded(slugs: [string, string][], stopAfterGate = false) {
  if (running) return; running = true; globalErr = ''; draw();
  try {
    if (!isAdmin()) throw new Error('Connect the admin wallet first.');
    for (const [s, ch] of slugs) { try { await runEscrow(s, ch, stopAfterGate); } catch (e: any) { const r = rows[key(s, ch)]; r.err = friendly(e, ch) || e?.message || String(e); r.busy = ''; running = false; draw(); return; } }
  } catch (e: any) { globalErr = e?.message || String(e); }
  running = false; for (const ch of ORDER) await runProbe(ch); draw();
}
app.addEventListener('click', e => {
  const t = e.target as HTMLElement;
  if (t.closest('[data-act="connect"]')) openConnect();
  const f = t.closest<HTMLElement>('[data-refuel]'); if (f) guardedRefuel(f.dataset.refuel!);
  if (t.closest('[data-gate]')) guarded([[FIX.apeGate.slug, FIX.apeGate.chain]], true);
  const b = t.closest<HTMLElement>('[data-run]'); if (b) { const [s, ch] = b.dataset.run!.split('|'); guarded([[s, ch]]); }
  const k = t.closest<HTMLElement>('[data-chain]'); if (k) { const ch = k.dataset.chain!; guarded(colls.filter(c => c.escrows[ch] && (rows[key(c.slug, ch)]?.plan?.txLeft || 0) > 0).map(c => [c.slug, ch] as [string, string])); }
});
onWallet(draw);
draw();
refreshAll();
