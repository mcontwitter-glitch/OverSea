// Listing step for Solana (MultiSeaFactoryV5 listings that picked Solana): the creator registers the collection's Solana side
// once. The EVM wallet that listed signs the registration (EIP-191, binds the Solana payer + every parameter + the collection
// id), then the creator's Solana wallet sends register_mirror and pays the rent (≈0.0125 SOL: drop account + Core collection).
// No NFT is created here; each one is minted on Solana the first time a holder bridges it (the bridger pays that rent).
import './btc/polyfill';
import { parseAbi, type Address } from 'viem';
import { PublicKey } from '@solana/web3.js';
import { wallet, API } from './wallet';
import { esc } from './shell';
import { pubFor, curFactory, FACTORY, type BCfg } from './bridgekit';
import { mirrorsCfg, isRegistered } from './solmirror';
import * as O from './solanaomni';

const NFTM = parseAbi(['function name() view returns (string)', 'function royaltyInfo(uint256,uint256) view returns (address,uint256)']);
const ESC3 = parseAbi(['function cid() view returns (bytes32)']);
export const REGISTER_SOL = 0.0125;
type St = { key: string; done: boolean; msg: string; cls: string; busy: boolean; checked: boolean };
const S: St = { key: '', done: false, msg: '', cls: 'mut', busy: false, checked: false };
const trunc = (s: string, max: number) => { let o = ''; for (const ch of s) { if (new TextEncoder().encode(o + ch).length > max) break; o += ch; } return o; };

/** HTML for the step; `ctx` = native chain key, nft, the EVM chains picked. Call bindSolMirrorReg after inserting. */
export function solMirrorRegHtml(cfg: BCfg, ctx: { native: string; nft: string; chains: string[] }) {
  const m = mirrorsCfg(cfg); if (!m) return '';
  const key = `${ctx.native}:${ctx.nft.toLowerCase()}`; if (S.key !== key) Object.assign(S, { key, done: false, msg: '', checked: false });
  const cost = Number((cfg as any).solanaMirrors?.registerSol || REGISTER_SOL);
  return `<div class="fcard" id="lpsolreg"><b>Solana: register your collection (one time)</b>
    <p class="mut small">Your EVM wallet (the one that listed) signs to approve, then your Solana wallet pays the one-time Solana registration (≈${cost} SOL: the collection account + its Metaplex Core collection with your royalty enforced). Holders who bridge an NFT to Solana pay that NFT's Solana rent themselves.</p>
    <p class="msg ${S.cls}">${S.done ? '✓ Registered on Solana. Holders can bridge to Solana once the listing is live.' : esc(S.msg)}</p>
    ${S.done ? '' : `<button type="button" class="bbtn" data-act="solreg" ${S.busy ? 'disabled' : ''}>${S.busy ? 'Working…' : 'Register on Solana'}</button>`}</div>`;
}
export function bindSolMirrorReg(root: HTMLElement, cfg: BCfg, ctx: { native: string; nft: string; chains: string[] }, redraw: () => void) {
  const m = mirrorsCfg(cfg); if (!m) return;
  root.querySelector('[data-act=solreg]')?.addEventListener('click', e => { e.stopPropagation(); void register(cfg, ctx, redraw); });
  if (!S.checked) { S.checked = true; void (async () => {
    try { const cid = await cidOf(cfg, ctx); if (cid && await isRegistered(m, cid)) { S.done = true; redraw(); } } catch {} })(); }
}
async function cidOf(cfg: BCfg, ctx: { native: string; nft: string }) {
  const c = cfg.chains[ctx.native]; const pub = pubFor(c);
  const esc_ = await pub.readContract({ address: curFactory(c), abi: FACTORY, functionName: 'escrowOf', args: [ctx.nft as Address] }) as Address;
  if (/^0x0{40}$/i.test(esc_)) return null;
  return await pub.readContract({ address: esc_, abi: ESC3, functionName: 'cid' }) as `0x${string}`;
}
async function register(cfg: BCfg, ctx: { native: string; nft: string; chains: string[] }, redraw: () => void) {
  const m = mirrorsCfg(cfg)!; S.busy = true; S.msg = 'Reading the listing…'; S.cls = 'mut'; redraw();
  try {
    if (!wallet.address) throw new Error('Connect the EVM wallet that listed the collection.');
    const SW = await import('./solwallet');
    if (!SW.solWallet.pubkey) { (await import('./solmenu')).openSolConnect(); throw new Error('Connect your Solana wallet (Phantom / Solflare), then press Register again.'); }
    const c = cfg.chains[ctx.native]; const pub = pubFor(c);
    const cid = await cidOf(cfg, ctx); if (!cid) throw new Error('This collection is not listed on the current factory yet. Pay the listing first.');
    const lister = wallet.address as Address;
    if (O.mirrorCid(c.eid, ctx.nft, lister).toLowerCase() !== cid.toLowerCase()) throw new Error('Connect the EVM wallet that paid the listing (it must sign the Solana registration).');
    if (await isRegistered(m, cid)) { S.done = true; S.busy = false; return redraw(); }
    const name = trunc(String(await pub.readContract({ address: ctx.nft as Address, abi: NFTM, functionName: 'name' }).catch(() => 'Collection')), 32) || 'Collection';
    let royaltyBps = 0;
    try { const [, amt] = await pub.readContract({ address: ctx.nft as Address, abi: NFTM, functionName: 'royaltyInfo', args: [1n, 10_000n] }) as [Address, bigint]; royaltyBps = Math.min(1000, Number(amt)); } catch {}
    const eids = [ctx.native, ...ctx.chains.filter(k => k !== ctx.native)].filter(k => cfg.chains[k]?.factoryV5 && !/^0x0{40}$/i.test(cfg.chains[k].factoryV5!)).map(k => cfg.chains[k].eid).slice(0, 8);
    if (eids.length < 2) throw new Error('Solana needs at least 2 EVM chains on the V5 factory in this listing.');
    const base = `${String(API).replace(/\/$/, '')}/sol/mirror/${ctx.native}/${ctx.nft.toLowerCase()}/`;
    const payer: PublicKey = SW.solWallet.pubkey;
    const params: O.MirrorParams = { nativeEid: c.eid, nft: ctx.nft, lister, name, collectionUri: base + 'collection.json', baseUri: base, json: false, payout: payer, royaltyBps, eids };
    const pid = new PublicKey(m.programId!);
    const digest = O.mirrorDigest(payer, params, pid);
    S.msg = 'Step 1/2: sign the Solana registration with your EVM wallet (no gas)…'; redraw();
    const sig = await wallet.provider.request({ method: 'personal_sign', params: [digest, wallet.address] }) as string;
    const { sig: rs, recoveryId } = O.splitApprovalSig(sig);
    S.msg = `Step 2/2: approve in your Solana wallet (≈${REGISTER_SOL} SOL)…`; redraw();
    await SW.sendSol([O.registerMirrorIx({ payer, params, sig: rs, recoveryId }, pid)], 400_000, { landed: () => isRegistered(m, cid) });
    S.done = true; S.msg = '';
  } catch (e: any) { S.msg = e?.code === 4001 || /reject|denied|cancel/i.test(e?.message || '') ? 'Rejected in wallet.' : (e?.shortMessage || e?.message || String(e)); S.cls = 'err'; }
  S.busy = false; redraw();
}
