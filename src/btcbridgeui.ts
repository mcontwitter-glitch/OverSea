// Bitcoin (Ordinals) bridge UI: Founders-tab "Enable Bitcoin bridge" and the Bitcoin panel of a collection's Bridge tab.
// Lazy-loaded; renders nothing unless config/btcbridge.json has the chain's factory + coordinator (see src/btcbridge.ts).
import type { Hex } from 'viem';
import { wallet, esc, friendly, openConnect, readClient } from './wallet';
import { chains, logo } from './gx';
import * as K from './btcbridge';

type Dep = { chain: string; address: string; original?: boolean };
const fmt = (w: bigint, d = 18) => { const s = (Number(w) / 10 ** d); return s < 0.0001 ? s.toPrecision(2) : s.toFixed(5).replace(/0+$/, '').replace(/\.$/, ''); };
const cname = (k: string) => chains[k]?.name || k;
const ERC721 = [{ type: 'function', name: 'ownerOf', stateMutability: 'view', inputs: [{ type: 'uint256' }], outputs: [{ type: 'address' }] }] as const;

/** Deployments of this collection on chains where the Bitcoin bridge is configured, home chain first. */
export function btcDeps(deps: Dep[]): Dep[] {
  const home = K.homeDep(deps);
  return [...deps].sort((a, b) => (a === home ? -1 : b === home ? 1 : 0)).filter(d => K.btcBridgeConfigured(d.chain));
}

/** The live gateway for this collection (first configured chain that has one), or null. */
export async function liveGateway(deps: Dep[]): Promise<{ chain: string; nft: string; gw: Hex } | null> {
  for (const d of btcDeps(deps)) { const gw = await K.gatewayFor(d.chain, d.address); if (gw) return { chain: d.chain, nft: d.address, gw }; }
  return null;
}

// ---------------------------------------------------------------- Founders tab
export async function mountFounderBtc(el: HTMLElement | null, deps: Dep[]) {
  if (!el) return;
  const ds = btcDeps(deps); if (!ds.length) { el.hidden = true; el.innerHTML = ''; return; }
  const live = await liveGateway(deps);
  el.hidden = false;
  if (live) { el.innerHTML = `<h4>${logo('bitcoin')} Bitcoin bridge</h4><p class="small">Live on ${esc(cname(live.chain))}. Holders can move each NFT to Bitcoin as an ordinal and back from the Bridge tab. Gateway <span class="mono">${esc(live.gw)}</span></p>`; return; }
  const d = ds[0];
  const fee = await readClient(d.chain).readContract({ address: K.factoryOf(d.chain) as Hex, abi: K.FACTORY_ABI, functionName: 'setupFeeWei' }).catch(() => null) as bigint | null;
  const draw = (msg = '', busy = false) => {
    el.innerHTML = `<h4>${logo('bitcoin')} Bitcoin bridge</h4>
      <p class="mut small">Let holders move each NFT to Bitcoin as an ordinal and back, on ${esc(cname(d.chain))}. One signature. Setup cost ${fee == null ? '…' : fee === 0n ? 'only gas' : `${fmt(fee)} ${esc(chains[d.chain]?.native || 'ETH')} + gas`}. Each holder pays the Bitcoin network fee (and the inscription the first time a token goes over). Releases run automatically through MultiSea's 2-of-3 signers; you can pause either direction any time. Unaudited.</p>
      <button class="bbtn sm" data-btcb="enable" ${busy ? 'disabled' : ''}>${busy ? 'Working…' : 'Enable Bitcoin bridge'}</button>${msg ? `<p class="small">${msg}</p>` : ''}`;
  };
  draw();
  el.onclick = async e => {
    if (!(e.target as HTMLElement).closest('[data-btcb="enable"]')) return;
    e.preventDefault();
    if (!wallet.address) { openConnect(); return; }
    draw('Confirm in your wallet…', true);
    try { const gw = await K.enableGateway(d.chain, d.address); el.innerHTML = `<h4>${logo('bitcoin')} Bitcoin bridge</h4><p class="small">Enabled on ${esc(cname(d.chain))}. Gateway <span class="mono">${esc(gw)}</span>. The Bitcoin option is now on your collection's Bridge tab.</p>`; }
    catch (err) { draw(`<span class="err">${esc(friendly(err, d.chain))}</span>`); }
  };
}

// ---------------------------------------------------------------- Bridge tab
export function mountBtcPanel(el: HTMLElement, g: { chain: string; nft: string; gw: Hex }, name: string) {
  const s = { dir: 'out' as 'out' | 'in', id: '', addr: '', quote: null as bigint | null, msg: '', busy: false, dep: '', txid: '', where: '' };
  const native = chains[g.chain]?.native || 'ETH';
  const draw = () => {
    const out = s.dir === 'out';
    el.innerHTML = `<div class="bridge btcb"><div class="gh">${logo('bitcoin')} Bitcoin (Ordinals)</div>
      <div class="chips"><button class="chip ${out ? 'on' : ''}" data-btcd="out">${logo(g.chain)} ${esc(cname(g.chain))} → Bitcoin</button><button class="chip ${out ? '' : 'on'}" data-btcd="in">Bitcoin → ${esc(cname(g.chain))}</button></div>
      ${out ? `<p class="mut small">Lock your ${esc(name)} NFT on ${esc(cname(g.chain))} and receive its ordinal at your Bitcoin taproot address. You pay the Bitcoin network fee (plus the inscription the first time this token goes to Bitcoin). If the release hasn't started within 3 days you can take the NFT back.</p>
        <label>Token ID<input data-btcf="id" inputmode="numeric" value="${esc(s.id)}" placeholder="e.g. 42"></label>${s.where ? `<div class="mut small">${esc(s.where)}</div>` : ''}
        <label>Your Bitcoin address (bc1p…)<input data-btcf="addr" value="${esc(s.addr)}" placeholder="bc1p…" spellcheck="false"></label>
        ${s.quote != null ? `<div class="small">Bitcoin network fee: ${fmt(s.quote)} ${esc(native)}</div>` : ''}
        <button class="bbtn" data-btcb="lock" ${s.busy ? 'disabled' : ''}>${s.busy ? 'Working…' : s.quote == null ? 'Get fee quote' : 'Lock and send to Bitcoin'}</button>`
      : `<p class="mut small">Send the ${esc(name)} ordinal to your deposit address below. After 3 Bitcoin confirmations the NFT is released to your connected wallet on ${esc(cname(g.chain))} automatically. The address is a MultiSea 2-of-3 escrow; it only decides who receives the NFT. Send only ordinals of this collection, and only from a wallet that supports ordinals.</p>
        ${!wallet.address ? `<button class="bbtn" data-btcb="connect">Connect wallet</button>` : s.dep ? `<label>Your deposit address<input readonly class="mono" value="${esc(s.dep)}"></label>
        <label>Bitcoin transaction id (after sending)<input data-btcf="txid" value="${esc(s.txid)}" placeholder="64 hex characters" spellcheck="false"></label>
        <button class="bbtn" data-btcb="notify" ${s.busy ? 'disabled' : ''}>${s.busy ? 'Working…' : "I've sent it"}</button>` : `<button class="bbtn" data-btcb="dep" ${s.busy ? 'disabled' : ''}>${s.busy ? 'Working…' : 'Show my deposit address'}</button>`}`}
      ${s.msg ? `<p class="small">${s.msg}</p>` : ''}<p class="mut small">Unaudited. Bitcoin side run by MultiSea's 2-of-3 signers; a daily cap and pause apply per collection.</p></div>`;
  };
  const err = (e: unknown) => { s.msg = `<span class="err">${esc(friendly(e, g.chain))}</span>`; };
  async function where() {
    s.where = ''; if (!/^\d+$/.test(s.id)) return;
    try {
      const t = await readClient(g.chain).readContract({ address: g.gw, abi: K.GATEWAY_ABI, functionName: 'tokenState', args: [BigInt(s.id)] }) as any;
      s.where = K.LOC[Number(t.loc)] || '';
      if (Number(t.loc) === 2) s.where += ': bring it back from the Bitcoin → tab';
    } catch { s.where = ''; }
    draw();
  }
  el.addEventListener('input', e => {
    const t = e.target as HTMLInputElement; const f = t.dataset.btcf;
    if (f === 'id') { s.id = t.value.trim(); s.quote = null; clearTimeout((where as any).t); (where as any).t = setTimeout(where, 400); }
    if (f === 'addr') s.addr = t.value.trim();
    if (f === 'txid') s.txid = t.value.trim();
  });
  el.addEventListener('click', async e => {
    const t = e.target as HTMLElement;
    const d = t.closest<HTMLElement>('[data-btcd]'); if (d) { s.dir = d.dataset.btcd as any; s.msg = ''; draw(); return; }
    const b = t.closest<HTMLElement>('[data-btcb]')?.dataset.btcb; if (!b || s.busy) return;
    e.preventDefault();
    if (b === 'connect' || !wallet.address) { openConnect(); return; }
    s.busy = true; s.msg = ''; draw();
    try {
      if (b === 'lock') {
        if (!/^\d+$/.test(s.id)) throw new Error('Enter the token ID.');
        if (!K.isTaproot(s.addr)) throw new Error('Use a Bitcoin taproot address (starts with bc1p).');
        const id = BigInt(s.id);
        const own = await readClient(g.chain).readContract({ address: g.nft as Hex, abi: ERC721, functionName: 'ownerOf', args: [id] }).catch(() => '') as string;
        if (own.toLowerCase() !== wallet.address.toLowerCase()) throw new Error(`Your connected wallet doesn't hold #${s.id} on ${cname(g.chain)}.`);
        if (s.quote == null) { s.quote = await K.quoteWei(g.chain, g.gw, id); }
        else {
          const h = await K.lockToBtc(g.chain, g.gw, g.nft, id, s.addr, s.quote);
          s.msg = `Locked. The ordinal goes to ${esc(s.addr)} once the signers release it (usually within an hour or two, after Bitcoin confirmations). <a target="_blank" rel="noopener" href="${esc(chains[g.chain]?.explorer || '')}/tx/${h}">View transaction ↗</a>`;
          s.quote = null;
        }
      }
      if (b === 'dep') s.dep = await K.depositAddress(g.chain, g.gw, wallet.address);
      if (b === 'notify') { await K.notifyDeposit(g.chain, g.gw, wallet.address, s.txid); s.msg = 'Got it. The NFT is released to your wallet after 3 Bitcoin confirmations (about 30 minutes).'; s.txid = ''; }
    } catch (x) { err(x); }
    s.busy = false; draw();
  });
  draw();
}
