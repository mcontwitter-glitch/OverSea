// /deploy-bridge-v3-fix, V5 Solana steps (the admin's Phantom wallet signs; MultiSea sends nothing):
//   1. Upgrade the MultiSea Solana program to the build with bridge mirrors (done on /deploy-solana, step "Upgrade").
//   2. Per chain whose gateway is deployed above: set_gateway (the program accepts MOVE only from that gateway for mirrors) +
//      the LayerZero nonce account for the gateway path. One "Approve all".
// Also shows the Store's Solana-side DVN config per chain (must stay LayerZero Labs + Horizen, 2 required, both ways).
import './btc/polyfill';
import { PublicKey, type TransactionInstruction } from '@solana/web3.js';
import { esc } from './shell';
import A5 from '../config/bridgev5-artifact.json';
import SA from './solartifacts.json';
import * as O from './solanaomni';

type Item = { id: string; label: string; done: boolean; ixs?: () => Promise<TransactionInstruction[]> };
const ADMIN_SOL = 'HeD3GA1aRCZpG1sLQP4heqh8PHyAramxCuqpY39yZkvf';
const S: { key: string; loading: boolean; upgraded?: boolean; items: Item[]; dvn: Record<string, string>; msg: string; cls: string; busy: boolean } = { key: '', loading: false, items: [], dvn: {}, msg: '', cls: 'mut', busy: false };
const PID = () => new PublicKey((A5 as any).solana.programId);
const SO = (SA as any).so as { size: number; sha256: string };
let getGws: () => Record<string, string> = () => ({});
const rerender = () => { const el = document.getElementById('solgw'); if (el) render(el); };

async function load(gws: Record<string, string>) {
  S.loading = true; rerender();
  try {
    const { solConn } = await import('./solwallet');
    const { EndpointPDADeriver, EndpointProgram } = await import('@layerzerolabs/lz-solana-sdk-v2');
    const { programDataOf } = await import('./solprogdeploy');
    const der = new EndpointPDADeriver(O.LZ_ENDPOINT_ID); const ep = new EndpointProgram.Endpoint(O.LZ_ENDPOINT_ID);
    const pid = PID(), store = O.storePda(pid);
    const pd = await solConn.getAccountInfo(programDataOf(pid));
    if (pd) { const body = pd.data.subarray(45, 45 + SO.size); const h = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(body)))).map(b => b.toString(16).padStart(2, '0')).join('');
      S.upgraded = h === SO.sha256 && pd.data.subarray(45 + SO.size).every(b => b === 0); }
    const ks = Object.keys((A5 as any).chains).filter(k => /^0x[0-9a-fA-F]{40}$/.test(gws[k] || ''));
    const keys: PublicKey[] = []; for (const k of ks) { const eid = (A5 as any).chains[k].eid, g32 = O.evmTo32(gws[k]); keys.push(O.gatewayPda(eid, pid), der.nonce(store, eid, g32)[0]); }
    const acc = keys.length ? await solConn.getMultipleAccountsInfo(keys) : [];
    S.items = ks.map((k, i) => { const eid = (A5 as any).chains[k].eid, g32 = O.evmTo32(gws[k]); const [ga, na] = [acc[2 * i], acc[2 * i + 1]];
      const gwOk = !!ga && O.hexOf(O.decodeGateway(ga.data).address) === O.hexOf(g32);
      return { id: 'gw-' + k, label: `${k}: link gateway ${gws[k]} (set_gateway${na ? '' : ' + LayerZero nonce'})`, done: gwOk && !!na,
        ixs: async () => { const admin = new PublicKey(ADMIN_SOL); return [...(gwOk ? [] : [O.setGatewayIx(admin, eid, g32, pid)]), ...(na ? [] : [ep.initOAppNonce(admin, eid, store, g32) as any])]; } };
    });
    // Solana-side DVN config (shared by every path to that chain)
    const { solRouteBlockSolOnly } = await import('./solmirrorcheck');
    for (const k of Object.keys((A5 as any).chains)) S.dvn[k] = await solRouteBlockSolOnly((A5 as any).solana.store, (A5 as any).chains[k].eid).catch(e => 'read failed: ' + (e?.message || e));
    S.msg = ''; 
  } catch (e: any) { S.msg = 'Could not read Solana: ' + (e?.message || e); S.cls = 'err'; }
  S.loading = false; rerender();
}

async function approveAll() {
  S.busy = true; S.msg = 'Approve in Phantom…'; S.cls = 'mut'; rerender();
  try {
    const { solConn, solWallet } = await import('./solwallet');
    if (!solWallet.pubkey || !solWallet.prov) { (await import('./solmenu')).openSolConnect(); throw new Error('Connect Phantom (the program admin wallet) first.'); }
    if (solWallet.pubkey.toBase58() !== ADMIN_SOL) throw new Error(`Connect the program admin wallet ${ADMIN_SOL} in Phantom.`);
    if (!S.upgraded) throw new Error('Upgrade the Solana program first (/deploy-solana → Upgrade).');
    const p = solWallet.prov;
    const signer = { publicKey: solWallet.pubkey, signTransaction: (t: any) => p.signTransaction(t), signAllTransactions: async (ts: any[]) => ((p as any).signAllTransactions ? (p as any).signAllTransactions(ts) : Promise.all(ts.map(t => p.signTransaction(t)))) };
    const { runSetup } = await import('./solsetup');
    const sigs = await runSetup(solConn, signer as any, S.items as any, m => { S.msg = m; rerender(); });
    S.msg = `✓ Sent ${Array.isArray(sigs) ? sigs.length : ''} transaction(s).`; S.cls = 'ok';
  } catch (e: any) { S.msg = /reject|denied|cancel/i.test(e?.message || '') ? 'Rejected in wallet.' : (e?.message || String(e)); S.cls = 'err'; }
  S.busy = false; S.key = ''; rerender();
}

function render(el: HTMLElement) {
  const gws = getGws(); const key = JSON.stringify(gws);
  if (key !== S.key && !S.loading) { S.key = key; void load(gws); }
  const left = S.items.filter(i => !i.done).length;
  el.innerHTML = `<b>Solana steps (Phantom, program admin ${esc(ADMIN_SOL.slice(0, 6))}…)</b>
    <ol class="small" style="margin:.4rem 0 .4rem 1.1rem">
      <li>${S.upgraded ? '✓' : '·'} Upgrade the program to the bridge-mirror build (${SO.size.toLocaleString()} bytes, sha256 <span class="mono">${esc(SO.sha256.slice(0, 16))}…</span>) on <a href="/deploy-solana">/deploy-solana</a> → Upgrade (2 approvals: extend by 10,240 bytes ≈ 0.0713 SOL rent, then upgrade; the ≈0.76 SOL upload deposit comes back).</li>
      ${S.items.length ? S.items.map(i => `<li>${i.done ? '✓' : '·'} ${esc(i.label)}</li>`).join('') : '<li>· Link each chain\'s gateway (appears here once its gateway is deployed above)</li>'}
    </ol>
    <p class="small">Solana-side verifiers per chain: ${Object.keys(S.dvn).length ? Object.entries(S.dvn).map(([k, v]) => `${esc(k)} ${v ? `<span class="err">${esc(v)}</span>` : '<span class="ok">Labs + Horizen 2-of-2 ✓</span>'}`).join(' · ') : '…'}</p>
    ${S.loading ? '<p class="mut small"><span class="spin"></span> Reading Solana…</p>' : ''}
    ${S.msg ? `<p class="small ${S.cls}">${esc(S.msg)}</p>` : ''}
    ${left && !S.busy ? `<button class="pill sm" data-solgw="go">Approve all (${left} link${left > 1 ? 's' : ''})</button>` : ''} <button class="pill sm" data-solgw="re">Re-check</button>`;
  el.querySelector('[data-solgw=go]')?.addEventListener('click', e => { e.stopPropagation(); approveAll(); });
  el.querySelector('[data-solgw=re]')?.addEventListener('click', e => { e.stopPropagation(); S.key = ''; rerender(); });
}
export function mountSolGatewaySetup(el: HTMLElement, gws: () => Record<string, string>) { getGws = gws; render(el); }
