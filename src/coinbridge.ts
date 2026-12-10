// Profile "Bridge": move a chain's native coin to another chain, delivered to one of the profile's own linked wallets.
// Relay route, quoted EXACT_INPUT with no app fee. The user signs one deposit transaction in their own wallet and pays
// every cost; MultiSea adds no fee and uses no server wallet, escrow or subsidy.
import { createWalletClient, custom, formatUnits, parseUnits, type Hex } from 'viem';
import { wallet, readClient, ensureChain, vchain, friendly } from './wallet';
import { chains, esc, short, logo, sleep } from './gx';
import { RELAY, ZERO } from './xpaycore';

type Dest = { k: string; name: string; chainId: number; currency: string; symbol: string; decimals: number; sol?: boolean };
const DESTS: Dest[] = [
  { k: 'base', name: 'Base', chainId: 8453, currency: ZERO, symbol: 'ETH', decimals: 18 },
  { k: 'bnb', name: 'BNB Chain', chainId: 56, currency: ZERO, symbol: 'BNB', decimals: 18 },
  { k: 'ethereum', name: 'Ethereum', chainId: 1, currency: ZERO, symbol: 'ETH', decimals: 18 },
  { k: 'solana', name: 'Solana', chainId: 792703809, currency: '11111111111111111111111111111111', symbol: 'SOL', decimals: 9, sol: true },
  { k: 'apechain', name: 'ApeChain', chainId: 33139, currency: ZERO, symbol: 'APE', decimals: 18 },
];
const REFRESH_MS = 20_000;
const LOSS_WARN = 10;

/** Relay quote body for a bridge. Deliberately no `appFees`: MultiSea charges nothing on bridges. */
export function bridgeQuoteBody(user: string, recipient: string, originChainId: number, d: { chainId: number; currency: string }, amount: bigint) {
  return { user, recipient, refundTo: user, originChainId, destinationChainId: d.chainId, originCurrency: ZERO, destinationCurrency: d.currency, amount: amount.toString(), tradeType: 'EXACT_INPUT' };
}
type QErr = { kind: 'min' | 'none' | 'net'; msg: string };
async function bridgeQuote(body: ReturnType<typeof bridgeQuoteBody>): Promise<any> {
  let r: Response;
  try { r = await fetch(`${RELAY()}/quote/v2`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); }
  catch { throw { kind: 'net', msg: "Couldn't reach the quote service. Retrying…" } as QErr; }
  const j = await r.json().catch(() => ({}));
  if (r.ok && j.steps) return j;
  const msg = String(j.message || `Quote failed (${r.status})`);
  if (r.status === 429 || r.status >= 500) throw { kind: 'net', msg: "Couldn't get a quote right now. Retrying…" } as QErr;
  if (j.errorCode === 'AMOUNT_TOO_LOW' || /minimum|too small|too low|rent|at least/i.test(msg)) throw { kind: 'min', msg } as QErr;
  throw { kind: 'none', msg } as QErr;
}
const num = (x: any) => Number(x || 0);
const usd = (v: number) => (v > 0 && v < 0.01 ? '<$0.01' : '$' + v.toFixed(2));
const fmt = (n: bigint, d = 18) => Number(formatUnits(n, d)).toLocaleString(undefined, { maximumFractionDigits: 6 });
const reqId = (q: any) => q.steps?.find((s: any) => s.requestId)?.requestId || q.requestId;
/** The single native deposit transaction of a quote, or an error if the route needs anything else. */
function depositTx(q: any, originChainId: number, amount: bigint) {
  const steps = q.steps || [];
  const items = steps.flatMap((s: any) => (s.items || []).map((it: any) => ({ kind: s.kind, it })));
  if (steps.some((s: any) => s.kind !== 'transaction') || items.length !== 1) throw Error('This route needs more than one step, which the profile bridge does not support.');
  const d = items[0].it.data;
  if (Number(d.chainId) !== originChainId) throw Error('Unexpected chain in the Relay quote.');
  if (BigInt(d.value || 0) !== amount) throw Error('Unexpected amount in the Relay quote.');
  return { to: d.to as Hex, data: (d.data || '0x') as Hex, value: BigInt(d.value || 0), gas: d.gas ? BigInt(d.gas) : undefined };
}

export type BridgeOpts = { k: string; user: Hex; evm: Hex[]; sol: string[]; others: { w: Hex; native: bigint }[]; onDone?: () => void };
export function openBridge(o: BridgeOpts) {
  if (document.querySelector('.uwsend')) return;
  const src = chains[o.k]; const dests = DESTS.filter(d => d.k !== o.k);
  const screen = document.createElement('section');
  screen.className = 'uwsend cbr'; screen.setAttribute('role', 'dialog'); screen.setAttribute('aria-modal', 'true'); screen.setAttribute('aria-labelledby', 'cbr-title');
  screen.innerHTML = `<header class="uwsend-head"><button class="uwsend-back" aria-label="Close Bridge">←</button><h1 id="cbr-title">Bridge</h1></header><main class="uwsend-body"></main>`;
  const back = screen.querySelector('button')!, body = screen.querySelector('main')!;
  const prev = document.activeElement as HTMLElement | null, scrollY = window.scrollY;
  const savedBody = document.body.style.cssText, savedOverflow = document.documentElement.style.overflow;
  document.body.style.position = 'fixed'; document.body.style.top = `-${scrollY}px`; document.body.style.width = '100%'; document.body.style.overflow = 'hidden'; document.documentElement.style.overflow = 'hidden';
  document.body.appendChild(screen);
  let seq = 0, busy = false, sent = false, timer: ReturnType<typeof setTimeout> | undefined, refresh: ReturnType<typeof setInterval> | undefined;
  const close = () => { if (busy) return; ++seq; clearTimeout(timer); clearInterval(refresh); screen.remove(); document.removeEventListener('keydown', keys); document.body.style.cssText = savedBody; document.documentElement.style.overflow = savedOverflow; window.scrollTo(0, scrollY); prev?.focus({ preventScroll: true }); };
  const keys = (e: KeyboardEvent) => {
    if (e.key === 'Escape') { e.preventDefault(); close(); }
    if (e.key === 'Tab') {
      const f = [...screen.querySelectorAll<HTMLElement>('button:not(:disabled),input:not(:disabled),select:not(:disabled),a[href]')].filter(el => el.getClientRects().length);
      if (e.shiftKey && document.activeElement === f[0]) { e.preventDefault(); f[f.length - 1]?.focus(); }
      else if (!e.shiftKey && document.activeElement === f[f.length - 1]) { e.preventDefault(); f[0]?.focus(); }
    }
  };
  document.addEventListener('keydown', keys); back.addEventListener('click', close);

  const others = o.others.filter(x => x.w.toLowerCase() !== o.user.toLowerCase() && x.native > 0n);
  const switchNote = others.length ? `<p class="uwsend-note cbwarn">${others.map(x => `${fmt(x.native)} ${esc(src.native)} is in ${esc(short(x.w))}. Switch to ${esc(short(x.w))} to bridge these.`).join('<br>')}</p>` : '';
  body.innerHTML = `<div class="uwsend-content uwsend-step fwsend">
    <div class="uwsend-selected"><span class="uwsend-icon">${logo(o.k)}</span><div><b>${esc(src.native)}</b><small>From ${esc(src.name)} · ${esc(short(o.user))}</small></div><span class="uwsend-value"><b data-k="bal">…</b></span></div>
    ${o.k === 'abstract' ? '<p class="uwsend-note cbwarn">Abstract shuts down Dec 15.</p>' : ''}${switchNote}
    <label class="lbl" for="cbamt">Amount <span data-k="balance"></span></label><div class="fld"><input id="cbamt" data-k="amount" placeholder="0.0" inputmode="decimal" autocomplete="off"><button type="button" class="uwsend-max" data-k="max">Max</button></div>
    <div class="lbl">To chain</div><div class="cbchips">${dests.map(d => `<button type="button" class="chip" data-dest="${d.k}">${logo(d.k)}<span>${esc(d.name)}</span><em data-na="${d.k}"></em></button>`).join('')}</div>
    <div class="mut small" data-k="apenote" hidden>On ApeChain you receive APE.</div>
    <label class="lbl" for="cbto">To wallet</label><div class="fld"><select id="cbto" data-k="to"></select></div>
    <div class="mut small" data-k="solnote" hidden>No Solana wallet is linked. Link one with “Add wallet” on your profile to bridge to Solana.</div>
    <div class="fwsum" data-k="summary" aria-live="polite">Loading your balance…</div>
    <button class="bbtn" data-k="go" disabled>Bridge</button><div class="fwmsg" data-k="msg" role="status"></div></div>`;
  const q = (k: string) => body.querySelector(`[data-k="${k}"]`) as HTMLInputElement;
  const pc = readClient(o.k);
  let native = 0n, gasPrice = 0n, depositGas = o.k === 'abstract' ? 400_000n : 60_000n;
  let dest = dests[0]; const na: Record<string, QErr | null> = {};
  let quote: { q: any; amount: bigint; dest: Dest; to: string; fp: string } | null = null;
  const reserve = () => depositGas * gasPrice * 2n;
  const recipients = () => (dest.sol ? o.sol : o.evm);
  const fillTo = () => {
    const sel = q('to'), cur = sel.value; const list = recipients();
    sel.innerHTML = list.map(w => `<option value="${esc(w)}">${esc(w.startsWith('0x') ? short(w) : w.slice(0, 4) + '…' + w.slice(-4))}${w.toLowerCase() === o.user.toLowerCase() ? ' (this wallet)' : ''}</option>`).join('');
    if (list.includes(cur)) sel.value = cur;
    sel.disabled = !list.length; q('solnote').hidden = !(dest.sol && !list.length); q('apenote').hidden = dest.k !== 'apechain';
  };
  const chips = () => body.querySelectorAll<HTMLButtonElement>('[data-dest]').forEach(b => {
    const k = b.dataset.dest!, e = na[k]; b.classList.toggle('on', k === dest.k); b.classList.toggle('off', e?.kind === 'none');
    (b.querySelector('em') as HTMLElement).textContent = e?.kind === 'none' ? 'Not available' : '';
  });
  const amountOf = (): bigint => {
    const v = q('amount').value.trim();
    if (!/^\d+(?:\.\d+)?$/.test(v)) throw Error('Enter a positive amount.');
    if ((v.split('.')[1]?.length || 0) > 18) throw Error('Too many decimal places.');
    const a = parseUnits(v, 18); if (a <= 0n) throw Error('Enter a positive amount.');
    if (a + reserve() > native) throw Error(`Amount plus gas is more than your ${src.native} on ${src.name}. Use Max.`);
    return a;
  };
  const fp = () => [dest.k, q('amount').value.trim(), q('to').value].join('|');
  const showQuote = (x: any, d: Dest, to: string) => {
    const det = x.details || {}, ci = det.currencyIn || {}, co = det.currencyOut || {};
    const inUsd = num(ci.amountUsd), outUsd = num(co.amountUsd), gasUsd = num(x.fees?.gas?.amountUsd);
    const fee = Math.max(0, inUsd - outUsd) + gasUsd, pct = inUsd > 0 ? (fee / inUsd) * 100 : 0;
    const dec = co.currency?.decimals ?? d.decimals, sym = co.currency?.symbol || d.symbol;
    const min = co.minimumAmount ? fmt(BigInt(co.minimumAmount), dec) : '–';
    const t = num(det.timeEstimate);
    q('summary').innerHTML = `<div><span>You receive</span><b>${fmt(BigInt(co.amount || 0), dec)} ${esc(sym)}${outUsd ? ` (≈ ${usd(outUsd)})` : ''}</b></div><div><span>Minimum received</span><b>${min} ${esc(sym)}</b></div><div><span>Fee</span><b>${usd(fee)} (${pct.toFixed(1)}%) · relayer + ${esc(src.name)} gas</b></div><div><span>Arrival</span><b>${t ? `~${t < 60 ? Math.max(1, Math.round(t)) + ' s' : Math.round(t / 60) + ' min'}` : 'a few minutes'}</b></div><div><span>To</span><b class="mono" style="overflow-wrap:anywhere">${esc(to)} on ${esc(d.name)}</b></div><div><span>MultiSea fee</span><b>None</b></div>${pct > LOSS_WARN ? `<p class="err">Warning: ${pct.toFixed(0)}% of this amount goes to fees. Bridging a larger amount loses less.</p>` : ''}<div class="mut small">Route by Relay. Quote refreshes every 20 s.</div>`;
  };
  const update = async (probe: boolean, quiet = false) => {
    if (busy || sent || !screen.isConnected) return;
    const my = ++seq; quote = null; q('go').disabled = true;
    let amount: bigint;
    try { amount = amountOf(); } catch (e: any) { q('summary').innerHTML = `<span class="err">${esc(e.message)}</span>`; return; }
    const user = o.user;
    // Probe every destination for availability (so dead routes grey out), or only the selected one on refresh.
    const targets = probe ? dests : [dest];
    if (!quiet) q('summary').innerHTML = '<div class="spin"></div> Getting a quote…';
    const results = await Promise.all(targets.map(async d => {
      const to = d.k === dest.k ? q('to').value : (d.sol ? o.sol[0] : o.user);
      if (!to) return { d, to, err: null as QErr | null, x: null };
      try { return { d, to, err: null, x: await bridgeQuote(bridgeQuoteBody(user, to, src.chainId, d, amount)) }; }
      catch (e: any) { return { d, to, err: (e?.kind ? e : { kind: 'net', msg: friendly(e) }) as QErr, x: null }; }
    }));
    if (my !== seq || !screen.isConnected) return;
    for (const r of results) if (r.to) na[r.d.k] = r.err && r.err.kind !== 'net' ? r.err : null;
    chips();
    const mine = results.find(r => r.d.k === dest.k)!;
    if (!mine.to) { q('summary').innerHTML = dest.sol ? '<span class="err">Link a Solana wallet to bridge to Solana.</span>' : '<span class="err">Choose a wallet.</span>'; return; }
    if (mine.err) { q('summary').innerHTML = `<span class="err">${esc(mine.err.kind === 'none' ? `Not available from ${src.name} to ${dest.name}. ${mine.err.msg}` : mine.err.msg)}</span>`; return; }
    try { const tx = depositTx(mine.x, src.chainId, amount); if (tx.gas) depositGas = tx.gas; if (amount + reserve() > native) throw Error(`Amount plus gas is more than your ${src.native} on ${src.name}. Use Max.`); }
    catch (e: any) { q('summary').innerHTML = `<span class="err">${esc(e.message)}</span>`; return; }
    quote = { q: mine.x, amount, dest, to: mine.to, fp: fp() };
    showQuote(mine.x, dest, mine.to); q('go').disabled = false;
  };
  const changed = (probe = true) => { if (busy || sent) return; ++seq; quote = null; q('go').disabled = true; clearTimeout(timer); timer = setTimeout(() => update(probe), 500); };
  const setMax = async () => {
    const my = ++seq; q('max').disabled = true;
    try {
      [native, gasPrice] = await Promise.all([pc.getBalance({ address: o.user }) as Promise<bigint>, pc.getGasPrice() as Promise<bigint>]);
      if (my !== seq) return;
      q('bal').textContent = `${fmt(native)} ${src.native}`; q('balance').textContent = `Balance ${fmt(native)}`;
      if (native === 0n) { q('summary').innerHTML = `<span class="err">This wallet has no ${esc(src.native)} on ${esc(src.name)}.</span>`; return; }
      // Learn the deposit's gas limit from a quote, then reserve twice that at the current gas price.
      const probeTo = dest.sol ? o.sol[0] : o.user;
      if (probeTo) try { const x = await bridgeQuote(bridgeQuoteBody(o.user, probeTo, src.chainId, dest, native / 2n)); const g = x.steps?.[0]?.items?.[0]?.data?.gas; if (g) depositGas = BigInt(g); } catch {}
      if (my !== seq) return;
      const max = native > reserve() ? native - reserve() : 0n;
      if (!max) { q('summary').innerHTML = `<span class="err">Not enough ${esc(src.native)} to cover gas on ${esc(src.name)}.</span>`; return; }
      q('amount').value = formatUnits(max, 18); await update(true);
    } catch (e) { if (my === seq) q('summary').innerHTML = `<span class="err">${esc(friendly(e, o.k))}</span>`; }
    finally { q('max').disabled = false; }
  };
  body.addEventListener('input', () => changed(true));
  q('to').addEventListener('change', () => changed(false));
  q('max').addEventListener('click', () => { if (!busy && !sent) setMax(); });
  body.querySelectorAll<HTMLButtonElement>('[data-dest]').forEach(b => b.addEventListener('click', () => {
    if (busy || sent) return; const d = dests.find(x => x.k === b.dataset.dest)!; dest = d; fillTo(); chips(); changed(false);
  }));
  refresh = setInterval(() => { if (!busy && !sent && quote && document.visibilityState === 'visible') update(false, true); }, REFRESH_MS);
  q('go').addEventListener('click', async () => {
    if (busy || sent || !quote || quote.fp !== fp()) return;
    const plan = quote; busy = true; back.disabled = true; q('go').disabled = true; q('max').disabled = true;
    body.querySelectorAll('input,select,[data-dest]').forEach(e => (e as HTMLInputElement).disabled = true);
    const msg = q('msg'); let hash: Hex | null = null;
    try {
      if (!wallet.address || wallet.address.toLowerCase() !== o.user.toLowerCase()) throw Error(`Connect ${short(o.user)} to bridge.`);
      msg.textContent = 'Refreshing the quote…';
      // Relay quotes are short-lived: take a fresh one and stop if it would pay less than the minimum just shown.
      const fresh = await bridgeQuote(bridgeQuoteBody(o.user, plan.to, src.chainId, plan.dest, plan.amount)).catch((e: any) => { throw Error(e?.msg || friendly(e)); });
      const minShown = BigInt(plan.q.details?.currencyOut?.minimumAmount || 0);
      if (BigInt(fresh.details?.currencyOut?.amount || 0) < minShown) { quote = { ...plan, q: fresh }; showQuote(fresh, plan.dest, plan.to); throw Error('The price moved. Check the new quote and press Bridge again.'); }
      const tx = depositTx(fresh, src.chainId, plan.amount);
      await ensureChain(o.k);
      if (wallet.address?.toLowerCase() !== o.user.toLowerCase()) throw Error('Wallet changed. Reconnect and try again.');
      msg.textContent = 'Confirm the bridge deposit in your wallet…';
      hash = await createWalletClient({ chain: vchain(o.k), transport: custom(wallet.provider) }).sendTransaction({ account: o.user, chain: vchain(o.k), to: tx.to, data: tx.data, value: tx.value, ...(tx.gas ? { gas: tx.gas } : {}) });
      sent = true;
      const link = `<a href="${src.explorer}/tx/${hash}" target="_blank" rel="noopener">View deposit ↗</a>`;
      msg.innerHTML = `Deposit submitted. ${link}`;
      const rc = await pc.waitForTransactionReceipt({ hash, timeout: 240_000 });
      if (rc.status !== 'success') { msg.innerHTML = `Deposit reverted. Nothing was bridged. ${link}`; return; }
      const id = reqId(fresh); const track = id ? ` <a href="https://relay.link/transaction/${id}" target="_blank" rel="noopener">Track ↗</a>` : '';
      let st = '';
      for (const t0 = Date.now(); id && Date.now() - t0 < 15 * 60_000;) {
        msg.innerHTML = `<div class="spin"></div> Bridging to ${esc(plan.dest.name)}: ${esc(st || 'waiting')}…${track}`;
        await sleep(3000);
        const j = await fetch(`${RELAY()}/intents/status/v3?requestId=${id}`).then(r => r.json()).catch(() => ({}));
        st = j.status || st; if (['success', 'refund', 'refunded', 'failure'].includes(st)) break;
      }
      msg.innerHTML = st === 'success' ? `✓ Delivered to ${esc(plan.to)} on ${esc(plan.dest.name)}. ${link}${track}`
        : /refund/.test(st) ? `Relay refunded the deposit to ${esc(short(o.user))} on ${esc(src.name)}. ${link}${track}`
        : st === 'failure' ? `Relay reports a failure. Check the status.${track}` : `Still in progress. Check the status.${track}`;
      o.onDone?.();
    } catch (e: any) {
      msg.innerHTML = `<span class="err">${esc(e?.msg || friendly(e, o.k))}</span>${hash ? ` <a href="${src.explorer}/tx/${hash}" target="_blank" rel="noopener">View submitted transaction ↗</a>` : ''}`;
    } finally {
      busy = false; back.disabled = false;
      if (!sent) { q('max').disabled = false; body.querySelectorAll('input,select,[data-dest]').forEach(e => (e as HTMLInputElement).disabled = false); fillTo(); if (quote) q('go').disabled = false; }
    }
  });
  fillTo(); chips(); setMax(); back.focus();
}
