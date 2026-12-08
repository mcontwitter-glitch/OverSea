// /deploy-bridge-v3-fix — the bridge admin wallet deploys + configures MultiSea bridge factories on each chain from his own browser wallet.
// Two sections: MultiSeaFactoryV4 (new listings wired with LayerZero Labs + Horizen as 2 required DVNs) and the earlier V3 fix.
// No server key. Per chain, 7 transactions in order; each is re-simulated on-chain right before the wallet is asked, and a step that
// is already done on-chain is skipped (so you can stop and resume). Nothing here changes bridge.json: pointing new listings at the
// new factory is a separate step (MultiSea records the addresses as `factoryV4` once every chain verifies).
import { createWalletClient, custom, formatEther, formatGwei, type Address } from 'viem';
import { wallet, openConnect, onWallet, ensureChain, ensureAccount, vchain, readClient, friendly, esc } from './wallet';
import { navHtml, bindNav } from './shell';
import CFG from '../config/collections.json';
import { A, ADMIN, stepsFor, readLive, doneSteps, verifyChain, type Live, type State, type Step } from './bridgev3fixsteps';
import { A4, stepsFor4, doneSteps4, verifyChain4 } from './bridgev4steps';
import { A5, STEPS5, stepsFor5, doneSteps5, verifyChain5 } from './bridgev5steps';
import { mountSolGatewaySetup } from './solgatewaysetup';

const chains = CFG.chains as Record<string, { name: string; native: string; explorer: string }>;
const logo = (k: string) => `<img class="cl" src="/logos/${k}.svg" alt="">`;
const app = document.getElementById('app')!;
document.title = 'Deploy the MultiSea bridge factory · MultiSea';
const isAdmin = () => !!wallet.address && wallet.address.toLowerCase() === ADMIN.toLowerCase();
const short = (a?: string) => (a ? a.slice(0, 8) + '…' + a.slice(-6) : '—');
const fmt = (w: bigint) => { const [a, b = ''] = formatEther(w).split('.'); return a + (b ? '.' + b.slice(0, 6).replace(/0+$/, '') : ''); };

type Row = { headAge?: number; st: State; live?: Live; done: Record<number, boolean>; verified?: string[]; bal?: bigint; gp?: bigint; busy?: string; err?: string; loading: boolean; ok?: string };
type Gen = { id: 'v5' | 'v4' | 'v3'; art: any; LS: string; gas: bigint; n: number; rows: Record<string, Row>; keys: string[];
  steps: (k: string, l: Live, st: State) => Step[]; done: (k: string, l: Live, st: State, pub: any) => Promise<Record<number, boolean>>; verify: (k: string, l: Live, st: State, pub: any) => Promise<string[]> };
// ApeChain is listed last (it was halted Dec 2–8, 2026; the card warns again if its latest block is ever more than 30 minutes old).
const order = (ks: string[]) => [...ks.filter(k => k !== 'apechain'), ...ks.filter(k => k === 'apechain')];
function mkGen(id: Gen['id'], art: any, LS: string, gas: bigint, steps: Gen['steps'], done: Gen['done'], verify: Gen['verify'], n = 7): Gen {
  const keys = order(Object.keys(art.chains)); let saved: Record<string, State> = {};
  try { saved = JSON.parse(localStorage.getItem(LS) || '{}'); } catch {}
  const rows: Record<string, Row> = {}; for (const k of keys) rows[k] = { st: saved[k] || {}, done: {}, loading: true };
  return { id, art, LS, gas, n, rows, keys, steps, done, verify };
}
// GAS: all 7 steps measured on forks of every chain (V3 7.21M, V4 7.42M) + headroom.
const G4 = mkGen('v4', A4, 'multisea.bridgev4', 7_600_000n, stepsFor4, doneSteps4, verifyChain4);
const G3 = mkGen('v3', A, 'multisea.bridgev3fix', 7_300_000n, stepsFor, doneSteps, verifyChain);
// V5 = the V4 steps + gateway deploy (~2.4M) + wire (~0.25M) + setSolanaGateway: ~10.2M + headroom.
const G5 = mkGen('v5', A5, 'multisea.bridgev5', 10_600_000n, stepsFor5 as any, doneSteps5 as any, verifyChain5 as any, STEPS5);
const GENS: Record<string, Gen> = { v5: G5, v4: G4, v3: G3 };
const persist = (g: Gen) => { const o: Record<string, State> = {}; for (const k of g.keys) o[k] = g.rows[k].st; localStorage.setItem(g.LS, JSON.stringify(o)); };
let log = '';

async function refresh(g: Gen, k: string) {
  const r = g.rows[k]; const pub = readClient(k);
  try {
    r.live = r.live || await readLive(k, g.art.chains[k].liveFactory, pub);
    r.done = await g.done(k, r.live, r.st, pub);
    r.headAge = await pub.getBlock().then((b: any) => Math.max(0, Date.now() / 1000 - Number(b.timestamp))).catch(() => r.headAge);
    r.gp = await pub.getGasPrice().catch(() => r.gp);
    r.bal = await pub.getBalance({ address: ADMIN }).catch(() => r.bal);
    r.verified = Array.from({ length: g.n }, (_, i) => i + 1).every(i => r.done[i]) ? await g.verify(k, r.live, r.st, pub) : undefined;
    r.err = '';
  } catch (e: any) { r.err = 'Could not read the chain: ' + (friendly(e, k) || e?.message); }
  r.loading = false; draw();
}
const stepIds = (g: Gen) => Array.from({ length: g.n }, (_, i) => i + 1);
const stepsLeft = (g: Gen, r: Row) => stepIds(g).filter(i => !r.done[i]).length;
const okKeys = (g: Gen) => g.keys.filter(k => g.rows[k].verified && g.rows[k].verified!.length === 0);

function grid(g: Gen) {
  return `<div class="ldchgrid">${g.keys.map(k => {
    const r = g.rows[k]; const c = chains[k] || { name: k, native: 'ETH', explorer: '' }; const need = r.gp ? (g.gas * r.gp * 13n) / 10n : 0n; const short_ = r.bal != null && need > r.bal;
    const left = stepsLeft(g, r); const names = r.live ? g.steps(k, r.live, r.st) : [];
    return `<div class="fcard ldchrow ${left === 0 && r.verified?.length === 0 ? 'on' : ''}">${logo(k)}<b>${esc(c.name)}</b>
      <div class="mut small">Gas wallet balance ${r.bal != null ? esc(fmt(r.bal)) : '…'} ${esc(c.native)} · needs ≈ ${r.gp ? esc(fmt(need)) : '…'} (gas ${r.gp ? esc(formatGwei(r.gp)) : '…'} gwei, 30% margin)</div>
      ${r.headAge != null && r.headAge > 1800 ? `<p class="err small">${esc(c.name)} has produced no block for ${Math.round(r.headAge / 60)} minutes (halted). Do not sign here until it runs again.</p>` : ''}
      ${short_ ? `<p class="err small">Short by ${esc(fmt(need - r.bal!))} ${esc(c.native)}: send that to ${esc(short(ADMIN))} on ${esc(c.name)} first.</p>` : ''}
      <ol class="small" style="margin:.4rem 0 .4rem 1.1rem">${names.map(s => `<li>${r.done[s.id] ? '✓' : '·'} ${esc(s.label)}${s.key && r.st[s.key] ? ` <a class="mono" href="${esc(c.explorer)}/address/${esc(r.st[s.key]!)}" target="_blank" rel="noopener">${esc(short(r.st[s.key]))}</a>` : ''}</li>`).join('')}</ol>
      ${r.verified ? (r.verified.length ? `<p class="err small">Verification found problems: ${esc(r.verified.join('; '))}</p>` : `<p class="ok small">✓ Verified on-chain (owner, endpoint, route${g.id !== 'v3' ? ' incl. Labs + Horizen' : ''}, deployers, gas costs${g.id === 'v5' ? ', Solana gateway 2-of-2 both ways' : ''}).</p>`) : ''}
      ${r.err ? `<p class="err small">${esc(r.err)}</p>` : ''}${r.busy ? `<p class="mut small"><span class="spin"></span> ${esc(r.busy)}</p>` : ''}${r.ok ? `<p class="ok small">${esc(r.ok)}</p>` : ''}
      ${isAdmin() && left > 0 && !r.busy && !r.loading && !running ? `<button class="pill sm" data-run="${g.id}|${k}">${left === g.n ? 'Start' : 'Continue'} on ${esc(c.name)} (${left} left)</button>` : ''}</div>`;
  }).join('')}</div>
  <p class="mut small">Progress is kept in this browser. Addresses so far (copy this if you switch device, then paste it into "Restore" there):</p>
  <textarea id="json-${g.id}" class="fcard small mono" style="width:100%;min-height:7rem" readonly>${esc(JSON.stringify(Object.fromEntries(g.keys.map(k => [k, g.rows[k].st])), null, 1))}</textarea>
  <p><button class="pill sm" data-restore="${g.id}">Restore from pasted JSON</button> <span class="mut small">(paste into the box above first)</span></p>`;
}

function draw() {
  const ok4 = okKeys(G4);
  app.innerHTML = `${navHtml('launchpad')}<main class="page ld"><h1>Deploy the MultiSea bridge factory</h1>
    ${!wallet.address ? `<div class="fcard cta"><button class="bbtn" data-act="connect">Connect wallet</button></div>`
      : !isAdmin() ? `<p class="err">Connected ${esc(short(wallet.address))}. Connect the admin wallet ${esc(ADMIN)} to continue (read-only until then).</p>` : `<p class="ok small">Admin wallet connected.</p>`}
    <h2>Factory V5: Solana as a bridge mirror chain</h2>
    <p>Collections listed on <b>MultiSeaFactoryV5</b> can add Solana like any other chain. Holders bridge an NFT to Solana from the escrow (the Solana NFT is minted the first time, then released from a vault on later trips; nothing is burned) and back. Each chain gets a <b>MultiSeaSolanaGateway</b> wired to the MultiSea Solana program with <b>LayerZero Labs + Horizen as 2 required verifiers</b> on send and receive, and the factory is the V4 factory plus collection ids. Creators pay the Solana registration (≈0.0125 SOL), bridgers pay the Solana NFT rent inside the LayerZero fee. MultiSea pays nothing and sends nothing.</p>
    <p class="mut">10 transactions per chain (Abstract is not offered; ApeChain last): the 7 V4 steps → deploy the gateway → wire it to Solana (Labs + Horizen) → record it on the factory. Each step is simulated first. Then the Solana steps below (program upgrade + one link per chain). <b>This page does not switch the live site.</b> Once every chain and Solana show verified, send the JSON to MultiSea; we record <span class="mono">factoryV5</span> and switch <span class="mono">solanaMirrors</span> on.</p>
    ${grid(G5)}
    <div id="solgw" class="fcard"></div>
    <h2>Factory V4: new listings with LayerZero Labs + Horizen</h2>
    <p>LayerZero Labs stopped signing setups where it is the only verifier (Apr 19, 2026), and the current factory&apos;s <span class="mono">wire()</span> can only write one. <b>MultiSeaFactoryV4</b> is the same factory, except every collection it wires requires <b>2 verifiers, LayerZero Labs + Horizen</b>, on both the sending and the receiving side. It refuses a route with fewer than 2. The escrow and mirror deployers are the same contracts as today, deployed again for the new factory. You sign every transaction from <span class="mono">${esc(ADMIN)}</span>. MultiSea sends nothing.</p>
    <p class="mut">7 transactions per chain: deploy factory → deploy EscrowDeployer → deploy MirrorDeployer → link escrow deployer → link mirror deployer → set the route (Labs + Horizen) → copy today&apos;s listing gas costs. Each step is simulated first; if it would fail, your wallet is not asked. <b>This page does not switch the live site.</b> Once every chain shows verified, copy the addresses below and send them to MultiSea. We record them as <span class="mono">factoryV4</span>, and new listings, prepays and the auto-listing worker move to V4. Until then everything stays on today&apos;s factory.</p>
    ${grid(G4)}
    ${ok4.length ? `<div class="fcard"><b>V4 verified on: ${esc(ok4.map(k => chains[k]?.name || k).join(', '))}.</b>${ok4.length === G4.keys.filter(k => k !== 'apechain').length ? ' <span class="ok">All live chains are done. Send the JSON above to MultiSea.</span>' : ''}</div>` : ''}
    <details style="margin-top:1.5rem"><summary><b>Earlier: the V3 fix (Ohmies release check)</b></summary>
      <p>The previous Robinhood factory could not be upgraded. This section deploys the V3 fix factory (and its escrow and mirror deployers), whose release check understands Ohmies&apos; transfer validator. It is kept here for reference and resume. It still wires 1 verifier, which is why V4 above exists.</p>
      ${grid(G3)}
    </details>
    ${log ? `<pre class="fcard small" style="white-space:pre-wrap">${esc(log)}</pre>` : ''}</main>`;
  for (const g of [G5, G4, G3]) { const ta = document.getElementById('json-' + g.id) as HTMLTextAreaElement | null; if (ta && wallet.address) ta.readOnly = false; }
  bindNav();
  const sg = document.getElementById('solgw'); if (sg) mountSolGatewaySetup(sg, () => Object.fromEntries(G5.keys.map(k => [k, (G5.rows[k].st as any).gateway || ''])));
}

let running = false;
async function run(g: Gen, k: string) {
  if (running) return; running = true; const r = g.rows[k]; r.err = ''; r.ok = '';
  try {
    if (!isAdmin()) throw new Error('Connect the admin wallet first.');
    for (let guard = 0; guard < 12; guard++) {
      r.busy = 'Reading the chain…'; draw(); await refresh(g, k); r.busy = 'Reading the chain…';
      const pub = readClient(k); const live = r.live!;
      const next = stepIds(g).find(i => !r.done[i]);
      if (!next) break;
      const step = g.steps(k, live, r.st).find(s => s.id === next)!;
      if (next >= 2 && !r.st.factory) throw new Error('The factory address is missing. Paste your saved JSON into Restore.');
      r.busy = 'Switching to ' + (chains[k]?.name || k) + '…'; draw(); await ensureChain(k);
      const acc = await ensureAccount(); if (acc.toLowerCase() !== ADMIN.toLowerCase()) throw new Error('Your wallet switched to another account. Select the admin account.');
      r.busy = `Step ${next}/${g.n}: simulating “${step.label}” on-chain…`; draw();
      let gas: bigint;
      try { gas = await pub.estimateGas({ account: acc, to: step.to, data: step.data }); }
      catch (e: any) { throw new Error(`Step ${next} (${step.label}) would fail, so nothing was sent: ${String(friendly(e, k) || e?.shortMessage || e?.message).split('\n')[0].slice(0, 220)}`); }
      const gp = await pub.getGasPrice(); const bal = await pub.getBalance({ address: acc }); const cost = (gas * 125n / 100n) * gp;
      if (bal < cost) throw new Error(`Not enough ${chains[k].native} on ${chains[k].name} for this step: need ≈ ${fmt(cost)}, have ${fmt(bal)}.`);
      r.busy = `Step ${next}/${g.n}: confirm “${step.label}” in your wallet (≈ ${fmt(cost)} ${chains[k].native} gas)…`; draw();
      const w = createWalletClient({ account: acc, chain: vchain(k), transport: custom(wallet.provider || (window as any).ethereum) });
      const hash = await w.sendTransaction({ account: acc, chain: vchain(k), to: step.to, data: step.data, gas: gas * 125n / 100n } as any);
      log += `${g.id} ${k} step ${next} ${step.label}: ${hash}\n`; r.busy = `Step ${next}/${g.n}: waiting for confirmation…`; draw();
      const rc = await pub.waitForTransactionReceipt({ hash });
      if (rc.status !== 'success') throw new Error(`Step ${next} reverted on-chain (${hash}).`);
      if (step.kind === 'deploy') { r.st[step.key!] = rc.contractAddress as Address; log += `${g.id} ${k} ${step.key}: ${rc.contractAddress}\n`; persist(g); }
    }
    r.busy = ''; await refresh(g, k);
    r.ok = r.verified && r.verified.length === 0 ? `${chains[k].name} is fully deployed and verified.` : '';
  } catch (e: any) { r.err = friendly(e, k) || e?.message || String(e); }
  r.busy = ''; running = false; draw();
}

app.addEventListener('click', e => {
  const t = e.target as HTMLElement;
  if (t.closest('[data-act="connect"]')) openConnect();
  const b = t.closest<HTMLElement>('[data-run]'); if (b) { const [gid, k] = b.dataset.run!.split('|'); run(GENS[gid], k); }
  const rs = t.closest<HTMLElement>('[data-restore]');
  if (rs) { const g = GENS[rs.dataset.restore!];
    try { const o = JSON.parse((document.getElementById('json-' + g.id) as HTMLTextAreaElement).value);
      for (const k of g.keys) if (o[k]) g.rows[k].st = { factory: o[k].factory, escrowDeployer: o[k].escrowDeployer, mirrorDeployer: o[k].mirrorDeployer, ...(g.id === 'v5' && o[k].gateway ? { gateway: o[k].gateway } : {}) } as any;
      persist(g); g.keys.forEach(k => refresh(g, k)); draw(); } catch { alert('That is not valid JSON.'); }
  }
});
onWallet(draw);
draw();
for (const g of [G5, G4, G3]) g.keys.forEach(k => refresh(g, k));
