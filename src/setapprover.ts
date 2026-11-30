// /set-approver — MC sets the launchpad factory approver from his connected wallet. No server key; we send nothing.
import { createWalletClient, custom, encodeFunctionData, type Address } from 'viem';
import LP from '../config/launchpad.json';
import CFG from '../config/collections.json';
import { wallet, openConnect, onWallet, ensureChain, vchain, readClient, friendly, esc } from './wallet';
import { navHtml, bindNav } from './shell';

const ABI = [
  { type: 'function', name: 'owner', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
  { type: 'function', name: 'approver', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
  { type: 'function', name: 'setApprover', stateMutability: 'nonpayable', inputs: [{ name: 'a', type: 'address' }], outputs: [] },
] as const;

const NEW = '0xdd18e947f2f039fab9c0bBCe27438011e459eaa1' as Address;
const mainnet = (LP as any).mainnet?.chains || {};
const CHAINS = ((LP.chains || Object.keys(mainnet)) as string[]).filter(k => mainnet[k]?.factory);
const names = (CFG.chains || {}) as Record<string, { name?: string }>;
const lc = (a?: string) => String(a || '').toLowerCase();
const logo = (k: string) => `<img class="cl" src="/logos/${k}.svg" alt="">`;

type Row = { k: string; factory: Address; owner?: string; approver?: string; busy?: string; err?: string };
const app = document.getElementById('app')!;
document.title = 'Set launchpad approver · MultiSea';
const rows: Row[] = CHAINS.map(k => ({ k, factory: mainnet[k].factory as Address }));
const nameOf = (k: string) => names[k]?.name || k;

function draw() {
  app.innerHTML = `${navHtml('launchpad')}<main class="page ld"><h1>Set launchpad approver</h1>
    <p class="mut small">Sets <span class="mono">${esc(NEW)}</span> as <span class="mono">approver()</span> on each mainnet launchpad factory. You sign in your wallet; MultiSea sends no transaction.</p>
    ${wallet.address ? `<p class="small">Connected: <span class="mono">${esc(wallet.address)}</span></p>` : '<p><button class="bbtn sm" data-act="connect">Connect wallet</button></p>'}
    <div class="fcard">${rows.map(r => {
      const done = !!r.approver && lc(r.approver) === lc(NEW);
      const isOwner = !!wallet.address && !!r.owner && lc(wallet.address) === lc(r.owner);
      const notOwner = !!wallet.address && !!r.owner && !isOwner;
      return `<div class="ldchrow" style="align-items:flex-start">
        <div>${logo(r.k)} <b>${esc(nameOf(r.k))}</b></div>
        <div class="small" style="flex:1">Factory <span class="mono">${esc(r.factory)}</span><br>
          Owner <span class="mono">${r.owner ? esc(r.owner) : '…'}</span><br>
          Approver <span class="mono">${r.approver ? esc(r.approver) : '…'}</span>
          ${done ? '<div class="ok">Done</div>' : ''}
          ${notOwner ? `<div class="mut">Owner is a timelock/other address — must go through timelock <span class="mono">${esc(r.owner!)}</span></div>` : ''}
          ${r.busy ? `<div class="mut">${esc(r.busy)}</div>` : ''}
          ${r.err ? `<div class="err">${esc(r.err)}</div>` : ''}
        </div>
        ${done || !wallet.address ? '' : `<button class="bbtn sm" data-set="${esc(r.k)}" ${r.busy || notOwner || !r.owner ? 'disabled' : ''}>Set approver</button>`}
      </div>`;
    }).join('')}</div>
  </main>`;
  bindNav();
}

async function refresh(k?: string) {
  const list = k ? rows.filter(r => r.k === k) : rows;
  await Promise.all(list.map(async r => {
    try {
      const pub = readClient(r.k);
      const [owner, approver] = await Promise.all([
        pub.readContract({ address: r.factory, abi: ABI, functionName: 'owner' }) as Promise<string>,
        pub.readContract({ address: r.factory, abi: ABI, functionName: 'approver' }) as Promise<string>,
      ]);
      r.owner = owner;
      r.approver = approver;
      if (!r.busy) r.err = undefined;
    } catch (e: any) {
      r.err = friendly(e, r.k) || e?.message || 'Could not read this factory';
    }
  }));
  draw();
}

async function setApprover(k: string) {
  const row = rows.find(r => r.k === k);
  if (!row || !wallet.address) return;
  try {
    row.busy = 'Switching chain…'; row.err = ''; draw();
    await ensureChain(k);
    const acc = wallet.address as Address;
    if (row.owner && lc(acc) !== lc(row.owner)) throw new Error('Connected wallet is not the owner');
    const w = createWalletClient({ account: acc, chain: vchain(k), transport: custom((window as any).ethereum) });
    const pub = readClient(k);
    const data = encodeFunctionData({ abi: ABI, functionName: 'setApprover', args: [NEW] });
    row.busy = 'Checking setApprover…'; draw();
    try {
      await pub.estimateGas({ account: acc, to: row.factory, data });
    } catch (e: any) {
      const reason = friendly(e, k) || e?.shortMessage || e?.details || e?.message || 'simulation failed';
      throw new Error(`setApprover would fail on this chain (${String(reason).split('\n')[0].slice(0, 200)}). No transaction was sent.`);
    }
    row.busy = 'Confirm in your wallet…'; draw();
    const hash = await w.writeContract({ address: row.factory, abi: ABI, functionName: 'setApprover', args: [NEW], account: acc, chain: vchain(k) });
    row.busy = 'Waiting for confirmation…'; draw();
    const rec = await pub.waitForTransactionReceipt({ hash });
    if (rec.status !== 'success') throw new Error('setApprover reverted');
    row.busy = '';
    await refresh(k);
  } catch (e: any) {
    row.err = friendly(e, k) || e?.message || String(e);
    row.busy = '';
    draw();
  }
}

app.addEventListener('click', e => {
  const t = e.target as HTMLElement;
  if (t.closest('[data-act="connect"]')) { openConnect(); return; }
  const b = t.closest('[data-set]') as HTMLElement | null;
  if (b?.dataset.set) setApprover(b.dataset.set);
});
onWallet(draw);
draw();
refresh();
