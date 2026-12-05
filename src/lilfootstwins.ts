// /lilfoots-twins — the bridge admin wallet mints the 5 undelivered Lil Foots twins on Base to the wallets the senders chose.
// MultiSea signs nothing; every transaction is simulated first, the chain is re-read after each, and already-minted IDs are skipped.
import { createWalletClient, custom, formatEther, type Address } from 'viem';
import { wallet, openConnect, onWallet, ensureChain, ensureAccount, vchain, readClient, friendly, esc } from './wallet';
import { navHtml, bindNav } from './shell';
import CHAINS from '../config/collections.json';
import RAW from '../config/lilfoots-twins.json';
import { readTwin, planTwins, type TwinCfg, type TwinLive } from './lilfootstwinsteps';

const cfg = RAW as unknown as TwinCfg; const ch = cfg.chain;
const meta = (CHAINS.chains as any)[ch] as { name: string; native: string; explorer: string };
const app = document.getElementById('app')!;
document.title = 'Mint the stuck Lil Foots on Base · MultiSea';
const isAdmin = () => !!wallet.address && wallet.address.toLowerCase() === cfg.admin.toLowerCase();
const short = (a?: string) => (a ? a.slice(0, 8) + '…' + a.slice(-6) : '—');
const fmt = (w: bigint) => { const [a, b = ''] = formatEther(w).split('.'); return a + (b ? '.' + b.slice(0, 6).replace(/0+$/, '') : ''); };
let live: TwinLive | undefined; let err = ''; let busy = ''; let ok = ''; let log = ''; let running = false;

async function load() { try { live = await readTwin(readClient(ch) as any, cfg); err = ''; } catch (e: any) { err = 'Could not read Base: ' + (friendly(e, ch) || e?.message); live = undefined; } }
async function run() {
  if (running) return; running = true; err = ''; ok = ''; draw();
  try {
    if (!isAdmin()) throw new Error('Connect the admin wallet first.');
    const pub = readClient(ch);
    for (let g = 0; g < 10; g++) {
      busy = 'Reading Base…'; draw(); await load(); if (!live) throw new Error(err);
      const p = planTwins(cfg, live); if (p.blocked) throw new Error(p.blocked); const s = p.next;
      if (!s) { if (p.left) throw new Error('Waiting for the previous step to show on-chain. Try again in a moment.'); break; }
      const tag = `Step ${p.steps.indexOf(s) + 1}/${p.steps.length}`;
      busy = `Switching to ${meta.name}…`; draw(); await ensureChain(ch);
      const acc = await ensureAccount(); if (acc.toLowerCase() !== cfg.admin.toLowerCase()) throw new Error('Your wallet switched to another account. Select the admin account.');
      busy = `${tag}: simulating “${s.label}”…`; draw();
      let gas: bigint;
      try { gas = await pub.estimateGas({ account: acc, to: s.to, data: s.data }); }
      catch (e: any) { throw new Error(`${tag} (${s.label}) would fail, so nothing was sent: ${String(friendly(e, ch) || e?.shortMessage || e?.message).split('\n')[0].slice(0, 220)}`); }
      const gp = await pub.getGasPrice(); const bal = await pub.getBalance({ address: acc }); const cost = (gas * 125n / 100n) * gp;
      if (bal < cost) throw new Error(`Not enough ETH on Base: need ≈ ${fmt(cost)}, have ${fmt(bal)}.`);
      busy = `${tag}: confirm “${s.label}” in your wallet (≈ ${fmt(cost)} ETH gas)…`; draw();
      const w = createWalletClient({ account: acc, chain: vchain(ch), transport: custom(wallet.provider || (window as any).ethereum) });
      const hash = await w.sendTransaction({ account: acc, chain: vchain(ch), to: s.to, data: s.data, gas: gas * 125n / 100n } as any);
      log += `${tag} ${s.label}: ${hash}\n`; busy = `${tag}: waiting for confirmation…`; draw();
      const rc = await pub.waitForTransactionReceipt({ hash }); if (rc.status !== 'success') throw new Error(`${tag} reverted on-chain (${hash}).`);
      let done = false; for (let t = 0; t < 6 && !done; t++) { await load(); done = !!live && s.done(live); if (!done) await new Promise(r => setTimeout(r, 1500)); }
      if (!done) throw new Error(`${tag} was mined but Base does not show the expected result. Stopped; re-open the page to re-check.`);
    }
    await load(); const p = live && planTwins(cfg, live); ok = p && !p.blocked && p.left === 0 ? 'All 5 Lil Foots are minted on Base and your wallet no longer holds the minter role.' : '';
  } catch (e: any) { err = friendly(e, ch) || e?.message || String(e); }
  busy = ''; running = false; draw();
}
function draw() {
  const p = live && planTwins(cfg, live);
  const items = cfg.items.map((it, i) => { const o = live?.owners[i];
    return `<li><b>#${it.tokenId}</b> → <a class="mono" href="${esc(meta.explorer)}/address/${esc(it.to)}" target="_blank" rel="noopener">${esc(short(it.to))}</a>
      ${!live ? '' : o ? (o.toLowerCase() === it.to.toLowerCase() ? '<span class="ok">✓ minted</span>' : `<span class="mut">already exists (holder ${esc(short(o))}); skipped</span>`) : '<span>to mint</span>'}
      <div class="mut small">Abstract lock tx <a class="mono" href="https://abscan.org/tx/${esc(it.abstractTx)}" target="_blank" rel="noopener">${esc(short(it.abstractTx))}</a></div></li>`; }).join('');
  const steps = p ? p.steps.map(s => `<li>${!s.needed ? '✓' : '○'} ${esc(s.label)}</li>`).join('') : '';
  app.innerHTML = `${navHtml('launchpad')}<main class="page ld"><h1>Mint the 5 stuck Lil Foots on Base</h1>
    <p>These 5 Lil Foots were bridged from Abstract to Base, but the Base side was never delivered: the originals are locked on Abstract and nothing arrived on Base. You (admin of the Base twin <a class="mono" href="${esc(meta.explorer)}/address/${esc(cfg.twin)}" target="_blank" rel="noopener">${esc(short(cfg.twin))}</a>) give your wallet the minter role, mint each twin to the wallet the sender chose in the original bridge, then remove the role again. Each transaction is simulated first; anything already minted is skipped. MultiSea sends nothing.</p>
    ${!wallet.address ? `<div class="fcard cta"><button class="bbtn" data-act="connect">Connect wallet</button></div>` : !isAdmin() ? `<p class="mut small">Connected ${esc(short(wallet.address))}. Only the admin wallet ${esc(short(cfg.admin))} can do this.</p>` : `<p class="ok small">Admin wallet connected.</p>`}
    <div class="fcard" style="display:block"><ul class="small" style="list-style:none;margin:0">${items}</ul>
      ${!live && !err ? '<p class="mut small"><span class="spin"></span> Reading Base…</p>' : ''}
      ${p?.blocked ? `<p class="err small">Blocked: ${esc(p.blocked)}</p>` : p ? `<ol class="small" style="margin:.5rem 0 .3rem 1.1rem">${steps}</ol>` : ''}
      ${p && !p.blocked && p.left === 0 ? '<p class="ok small">✓ Done: every twin exists and your wallet does not hold the minter role.</p>' : ''}
      ${err ? `<p class="err small">${esc(err)}</p>` : ''}${busy ? `<p class="mut small"><span class="spin"></span> ${esc(busy)}</p>` : ''}${ok ? `<p class="ok small">${esc(ok)}</p>` : ''}
      ${isAdmin() && p && !p.blocked && p.next && !running ? `<button class="pill sm" data-act="run">${p.left === p.steps.length ? 'Start' : 'Continue'} (${p.left} transaction${p.left === 1 ? '' : 's'} left)</button>` : ''}</div>
    ${log ? `<pre class="fcard small" style="white-space:pre-wrap">${esc(log)}</pre>` : ''}</main>`;
  bindNav();
}
app.addEventListener('click', e => { const t = e.target as HTMLElement; if (t.closest('[data-act="connect"]')) openConnect(); if (t.closest('[data-act="run"]')) run(); });
onWallet(draw); draw(); load().then(draw);
