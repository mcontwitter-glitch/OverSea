// Submit step 2: pick chains, see the live gas-only listing fee (the deploy + wiring gas MultiSea spends on each chain,
// read from the factory), prove ownership with SIWE (wallet must be the contract's owner()), then pay it on the native chain.
import { formatEther, recoverMessageAddress, type Address } from 'viem';
import { createSiweMessage, generateSiweNonce } from 'viem/siwe';
import { wallet, openConnect, onWallet, API } from './wallet';
import { esc } from './shell';
import { bridgeCfg, pubFor, walletFor, NFT, FACTORY, sym, curFactory, allFactories, type BCfg } from './bridgekit';
import { oneWayReason } from './twoway';
import { mirrorsCfg } from './solmirror';
import { solMirrorRegHtml, bindSolMirrorReg, REGISTER_SOL } from './solmirrorreg';

let S: any = null;
export async function mountListPay(el: HTMLElement) {
  const cfg0 = await bridgeCfg();
  if (!cfg0) { el.innerHTML = ''; return; }
  const cfg: BCfg = cfg0;
  const keys = Object.keys(cfg.chains);
  const s = (S ??= { native: keys[0], nft: '', sel: new Set<string>(keys), verified: '' as string, owner: '' as string, msg: '', cls: 'mut', busy: false, paid: '', fee: null as bigint | null, feeKey: '', sol: false, listed: false });
  // Solana (bridge mirror) is offered only when bridge.json switches solanaMirrors on and the native chain lists on factoryV5.
  const MCfg = mirrorsCfg(cfg);
  const solAvail = () => !!MCfg && !!cfg.chains[s.native].factoryV5 && !/^0x0{40}$/i.test(cfg.chains[s.native].factoryV5!);
  const withSol = () => s.sol && solAvail();
  const eidsOf = () => [...[s.native, ...[...s.sel].filter(k => k !== s.native)].map(k => cfg.chains[k].eid), ...(withSol() ? [MCfg!.eid] : [])];
  const N = () => sym(cfg.chains[s.native]);
  const fmt = (w: bigint) => { const [a, b = ''] = formatEther(w).split('.'); return a + (b ? '.' + b.slice(0, 6).replace(/0+$/, '') : ''); };
  async function loadFee() {
    const key = s.native + ':' + [...s.sel].sort().join(',') + (withSol() ? ':sol' : ''); if (s.feeKey === key) return; s.feeKey = key; s.fee = null; draw();
    if (s.sel.size < 2) return;
    try { const c = cfg.chains[s.native]; s.fee = await pubFor(c).readContract({ address: curFactory(c), abi: FACTORY, functionName: 'listingFee', args: [eidsOf()] }); }
    catch { s.fee = null; } if (s.feeKey === key) draw();
  }
  function draw() {
    const n = s.sel.size; const fee = s.fee;
    const okAddr = /^0x[0-9a-fA-F]{40}$/.test(s.nft);
    const me = wallet.address?.toLowerCase();
    const verified = !!me && s.verified === me && s.owner === me;
    el.innerHTML = `<div class="lp">
     <div class="gh">On-chain listing &amp; bridge <span class="tnet">${esc(cfg.network)}${cfg.mode === 'fork' ? ' · preview' : ''}</span></div>
     <p class="mut small">MultiSea deploys an escrow on your collection's native chain and a mirror collection (full supply held by its escrow) on each other chain you pick, then wires them over LayerZero so holders can bridge.</p>
     <div class="two"><label>Native chain<select data-k="native">${keys.map(k => `<option value="${k}" ${k === s.native ? 'selected' : ''}>${esc(cfg.chains[k].name)}</option>`).join('')}</select></label>
      <label>Collection contract on ${esc(cfg.chains[s.native].name)}<input data-k="nft" placeholder="0x…" value="${esc(s.nft)}"></label></div>
     <div class="gh">Chains <span class="mut small">(native chain always included)</span></div>
     <div class="lpchips">${keys.map(k => `<button type="button" class="lpchip ${s.sel.has(k) ? 'on' : ''}" data-chain="${k}" ${k === s.native ? 'disabled' : ''}><img class="cl" src="/logos/${cfg.chains[k].logo}.svg" alt="">${esc(cfg.chains[k].name)}${s.sel.has(k) ? ' ✓' : ''}</button>`).join('')}${solAvail() ? `<button type="button" class="lpchip ${s.sol ? 'on' : ''}" data-sol="1"><img class="cl" src="/logos/solana.svg" alt="">Solana${s.sol ? ' ✓' : ''}</button>` : ''}</div>
     ${withSol() ? `<p class="mut small">Solana: no MultiSea gas on Solana. After paying, you register the collection on Solana once from your Solana wallet (≈${REGISTER_SOL} SOL). Holders pay their NFT's Solana rent when they bridge it there.</p>` : ''}
     <div class="lpprice"><span>Listing fee for ${n} chain${n > 1 ? 's' : ''}</span><b>${n < 2 ? 'Pick at least 2 chains' : fee != null ? fmt(fee) + ' ' + N() : 'Loading…'}</b></div>
     <p class="mut small">The listing fee is just the gas MultiSea spends deploying your escrow and mirrors and wiring them together on each chain you pick, updated from live gas prices. There is no markup beyond a small buffer for gas spikes, and any overpayment is refunded in the same transaction.</p>
     <ol class="lpsteps">
      <li class="${wallet.address ? 'done' : ''}">Connect the wallet that deployed / owns the contract ${wallet.address ? '✓' : ''}</li>
      <li class="${verified ? 'done' : ''}">Verify ownership with Sign-In With Ethereum (must match the contract's <code>owner()</code>) ${verified ? '✓' : ''}</li>
      <li class="${s.paid ? 'done' : ''}">Pay the listing fee on ${esc(cfg.chains[s.native].name)} ${s.paid ? '✓' : ''}</li>${withSol() ? '<li>Register on Solana (one time, from your Solana wallet)</li>' : ''}</ol>
     <p class="msg ${s.cls}">${s.msg}</p>
     <div class="lpbtns">${!wallet.address ? '<button type="button" class="bbtn" data-act="lp-connect">Connect wallet</button>'
       : !verified ? `<button type="button" class="bbtn" data-act="lp-verify" ${okAddr && !s.busy ? '' : 'disabled'}>Verify ownership (SIWE)</button>`
       : s.paid || s.listed ? '' : `<button type="button" class="bbtn" data-act="lp-pay" ${n >= 2 && fee != null && !s.busy ? '' : 'disabled'}>Pay ${fee != null ? fmt(fee) + ' ' + N() : ''} &amp; list</button>`}</div>
    ${withSol() && (s.paid || s.listed) ? solMirrorRegHtml(cfg, { native: s.native, nft: s.nft, chains: [...s.sel] }) : ''}
    </div>`;
    if (withSol() && (s.paid || s.listed)) bindSolMirrorReg(el, cfg, { native: s.native, nft: s.nft, chains: [...s.sel] }, draw);
  }
  async function verify() {
    s.busy = true; s.msg = 'Reading owner() on-chain…'; s.cls = 'mut'; draw();
    try {
      const pub = pubFor(cfg.chains[s.native]);
      const owner = ((await pub.readContract({ address: s.nft as Address, abi: NFT, functionName: 'owner' })) as string).toLowerCase();
      const message = createSiweMessage({ domain: location.host, address: wallet.address as Address, statement: `Verify I own ${s.nft} on ${cfg.chains[s.native].name} to list it on MultiSea.`, uri: location.origin, version: '1', chainId: cfg.chains[s.native].chainId, nonce: generateSiweNonce(), issuedAt: new Date(), expirationTime: new Date(Date.now() + 600e3) });
      s.msg = 'Sign the message in your wallet…'; draw();
      const hex = '0x' + [...new TextEncoder().encode(message)].map(b => b.toString(16).padStart(2, '0')).join('');
      const sig = await wallet.provider.request({ method: 'personal_sign', params: [hex, wallet.address] });
      const signer = (await recoverMessageAddress({ message, signature: sig })).toLowerCase();
      s.verified = signer; s.owner = owner;
      if (signer !== owner) { s.msg = `This wallet isn't the contract owner. owner() is ${owner.slice(0, 6)}…${owner.slice(-4)}.`; s.cls = 'err'; }
      else { s.msg = '✓ Ownership verified: the signer is the contract owner.'; s.cls = 'ok'; }
    } catch (e: any) { s.msg = e?.code === 4001 ? 'Rejected in wallet.' : 'Could not verify: ' + (e.shortMessage || e.message); s.cls = 'err'; }
    s.busy = false; draw();
  }
  // Live progress from the Worker's bridge job for this listing (queued -> deploying -> wiring -> live). `existing` = only report if a job is known.
  async function track(existing = false): Promise<boolean> {
    const url = `${API}/bridge/direct/${s.native}/${s.nft}`; let seen = false;
    for (let i = 0; i < 150; i++) {
      const j: any = await fetch(url, { cache: 'no-cache' }).then(r => (r.ok ? r.json() : null)).catch(() => null);
      if (j?.known) {
        seen = true; const others = Math.max(0, (j.chains || 1) - 1);
        const m: Record<string, string> = {
          queued: 'Paid ✓. Queued: MultiSea is moving gas to the other chains…',
          deploying: `Paid ✓. Deploying mirror collections (${Math.max(0, (j.mirrors || 1) - 1)}/${others})…`,
          wiring: `Paid ✓. Mirrors deployed. Connecting the chains over LayerZero (${j.wired || 0}/${j.chains})…`,
          publishing: 'Paid ✓. Almost done, publishing to the Bridge page…',
          'waiting-gas': 'Paid ✓. Waiting for deployment gas to reach one of the chains. This continues automatically; nothing more for you to do.',
          held: 'Paid ✓. MultiSea is double-checking your collection’s token range before deploying; an admin will resume it. Nothing more to pay.',
          failed: 'Paid ✓. A deployment step hit an error. MultiSea has been alerted and will retry; nothing more to pay.' };
        if (j.state === 'live') { s.msg = '✓ Live on ' + (j.chains || '') + ' chains. Holders can bridge from the Bridge page.'; s.cls = 'ok'; draw(); return true; }
        s.msg = m[j.state] || 'Paid ✓. Working…'; s.cls = j.state === 'failed' || j.state === 'held' || j.state === 'waiting-gas' ? 'mut' : 'ok'; draw();
        if (j.state === 'failed' || j.state === 'held') return true;
      } else if (existing) return false;
      await new Promise(r => setTimeout(r, 4000)); if (!el.isConnected) return seen;
    }
    if (seen) { s.msg += ' (Still in progress; you can leave this page. It finishes on its own.)'; draw(); }
    return seen;
  }
  async function pay() {
    s.busy = true; s.msg = 'Switching network…'; s.cls = 'mut'; draw();
    try {
      const c = cfg.chains[s.native]; const pub = pubFor(c); const w = await walletFor(c);
      const eids = eidsOf();
      // already listed on the current factory OR an older one (a V4 factory does not know V3 listings)
      let ex = '0x0000000000000000000000000000000000000000';
      for (const f of allFactories(c)) { const e = await pub.readContract({ address: f, abi: FACTORY, functionName: 'escrowOf', args: [s.nft as Address] }).catch(() => ex) as string; if (!/^0x0{40}$/i.test(e)) { ex = e; break; } }
      if (!/^0x0{40}$/i.test(ex)) { s.listed = withSol(); if (await track(true)) { s.busy = false; draw(); return; } if (s.listed) { s.msg = 'Already listed. Register it on Solana below if you have not yet.'; s.cls = 'mut'; s.busy = false; draw(); return; } throw new Error('This collection is already listed on MultiSea (escrow ' + ex + ').'); }
      s.msg = 'Checking the collection can bridge both ways…'; draw();
      const oneWay = await oneWayReason(pub, s.nft as Address, wallet.address as Address, curFactory(c));
      if (oneWay) throw new Error(oneWay);
      const fee = await pub.readContract({ address: curFactory(c), abi: FACTORY, functionName: 'listingFee', args: [eids] });
      s.msg = `Confirm ${fmt(fee)} ${N()} in your wallet…`; draw();
      try { await pub.simulateContract({ account: wallet.address as Address, address: curFactory(c), abi: FACTORY, functionName: 'list', args: [s.nft as Address, eids], value: fee * 103n / 100n }); }
      catch (e: any) { throw new Error('This listing would fail, so nothing was sent: ' + String(e.shortMessage || e.message).split('\n')[0].slice(0, 160)); }
      const h = await w.writeContract({ address: curFactory(c), abi: FACTORY, functionName: 'list', args: [s.nft as Address, eids], value: fee * 103n / 100n }); // 3% buffer, refunded
      const r = await pub.waitForTransactionReceipt({ hash: h }); if (r.status !== 'success') throw new Error('Transaction reverted');
      s.paid = h; s.cls = 'ok'; s.msg = `✓ Paid ${fmt(fee)} ${N()} (any extra was refunded). Telling MultiSea to deploy your mirrors…`; draw();
      let ok = false;
      try { const rr = await fetch(API + '/bridge/direct', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chain: s.native, tx: h }) }); ok = rr.ok; if (!rr.ok) console.warn('bridge/direct', rr.status, await rr.text().catch(() => '')); } catch (e) { console.warn('bridge/direct', e); }
      if (!ok) { s.msg = `✓ Paid ${fmt(fee)} ${N()}. MultiSea's deployer couldn't be reached from here; it also scans for new listings every 15 minutes and will pick yours up on its own. Nothing else to pay.`; }
      else await track();
    } catch (e: any) { s.msg = e?.code === 4001 ? 'Rejected in wallet.' : (e.shortMessage || e.message); s.cls = 'err'; }
    s.busy = false; draw();
  }
  el.addEventListener('input', e => { const t = e.target as HTMLInputElement; if (t.dataset.k === 'nft') { s.nft = t.value.trim(); s.verified = ''; } });
  el.addEventListener('change', e => { const t = e.target as HTMLInputElement; if (t.dataset.k === 'native') { s.native = t.value; s.sel.add(t.value); s.verified = ''; draw(); loadFee(); } if (t.dataset.k === 'nft') setTimeout(draw); });
  el.addEventListener('click', e => { const t = e.target as HTMLElement; const ch = t.closest('[data-chain]') as HTMLElement | null; const a = t.closest('[data-act]') as HTMLElement | null;
    if (t.closest('[data-sol]')) { e.stopPropagation(); s.sol = !s.sol; draw(); loadFee(); return; }
    if (ch) { e.stopPropagation(); const k = ch.dataset.chain!; if (k !== s.native) { s.sel.has(k) ? s.sel.delete(k) : s.sel.add(k); draw(); loadFee(); } return; }
    if (!a) return; e.stopPropagation();
    if (a.dataset.act === 'lp-connect') openConnect(); if (a.dataset.act === 'lp-verify') verify(); if (a.dataset.act === 'lp-pay') pay(); });
  onWallet(() => el.isConnected && draw());
  draw(); loadFee();
}
