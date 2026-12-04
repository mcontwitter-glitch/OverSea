// /deploy-btc-bridge: MC signs the Bitcoin (Ordinals) bridge factory deploys himself, one per EVM chain. UNAUDITED.
// Never uses a server key. Refuses to deploy until config/btcbridge.json has the 3 signers' PUBLIC keys and MC's backup key.
import { createWalletClient, custom, encodeDeployData, formatEther, formatGwei, type Hex } from 'viem';
import CFG from '../config/collections.json';
import BB from '../config/btcbridge.json';
import ART from '../config/btcbridge-artifact.json';
import { wallet, openConnect, onWallet, ensureChain, vchain, readClient, friendly, esc } from './wallet';
import { navHtml, bindNav } from './shell';
const logo = (k: string, cls = 'cl') => `<img class="${cls}" src="/logos/${k}.svg" alt="">`;

const CHAINS = ['ethereum', 'base', 'bnb', 'robinhood', 'apechain'] as const; // Abstract excluded
const chains = CFG.chains as Record<string, { name: string; native: string; explorer: string; chainId: number }>;
const S = BB.signers as { btcKeys: string[]; attesters: string[]; backupKey: string; recoveryDelay: number };
const X32 = /^0x[0-9a-fA-F]{64}$/, ADDR = /^0x[0-9a-fA-F]{40}$/;
const FACT = BB.factories as Record<string, string>;
const FEES = BB.chains as Record<string, { minLockFeeWei: string; setupFeeWei: string }>;

/** Why the config can't be deployed yet ('' = ready). Mirrors MultiSeaBtcBridgeFactory._checkKeyset. */
function configProblem(): string {
  if (BB.btcNetwork !== 'mainnet') return 'btcNetwork must be "mainnet" for these chains.';
  if (S.btcKeys.length !== 3 || !S.btcKeys.every(k => X32.test(k))) return 'signers.btcKeys needs the 3 signers\' x-only Bitcoin public keys (run `npm run keygen` on each signer host).';
  const lo = S.btcKeys.map(k => k.toLowerCase());
  if (!(lo[0] < lo[1] && lo[1] < lo[2])) return 'signers.btcKeys must be sorted ascending (and distinct).';
  if (S.attesters.length !== 3 || !S.attesters.every(a => ADDR.test(a)) || new Set(S.attesters.map(a => a.toLowerCase())).size !== 3) return 'signers.attesters needs the 3 signers\' distinct EVM addresses.';
  if (!X32.test(S.backupKey) || lo.includes(S.backupKey.toLowerCase())) return 'signers.backupKey needs MC\'s offline backup x-only key (not one of the signer keys).';
  if (!(S.recoveryDelay >= 256 && S.recoveryDelay <= 32767)) return 'signers.recoveryDelay must be 256..32767 blocks.';
  if (!ADDR.test(BB.gasWallet) || !ADDR.test(BB.opsRecipient)) return 'gasWallet and opsRecipient must be set.';
  return '';
}
const owner = (): Hex | '' => (ADDR.test(BB.owner) ? BB.owner : wallet.address || '') as Hex | '';
const keyset = () => ({ btcKeys: S.btcKeys as [Hex, Hex, Hex], attesters: S.attesters as [Hex, Hex, Hex], backupKey: S.backupKey as Hex, recoveryDelay: S.recoveryDelay, activeAt: 0n, revoked: false });
const initFor = (k: string) => encodeDeployData({ abi: (ART as any).factoryAbi, bytecode: (ART as any).factoryBytecode as Hex,
  args: [owner(), 0, keyset(), BB.gasWallet, BB.opsRecipient, BigInt(FEES[k].minLockFeeWei), BigInt(FEES[k].setupFeeWei)] });

const app = document.getElementById('app')!;
document.title = 'Deploy Bitcoin bridge · MultiSea';
type Row = { k: string; live: boolean; gas?: bigint; gp?: bigint; err?: string };
let rows: Row[] = []; let log = ''; let loading = true; const sent: Record<string, string> = {};
const PROB = configProblem();

async function probe(): Promise<Row[]> {
  return Promise.all(CHAINS.map(async k => {
    const pub = readClient(k);
    try {
      const f = FACT[k]; const live = !!f && ADDR.test(f) && ((await pub.getCode({ address: f as Hex })) || '0x') !== '0x';
      const gp = await pub.getGasPrice();
      let gas: bigint | undefined, err: string | undefined;
      if (!live && !PROB && owner()) { try { gas = await pub.estimateGas({ account: (wallet.address || owner()) as Hex, data: initFor(k) }); } catch (e: any) { err = e.shortMessage || e.message; } }
      return { k, live, gas, gp, err };
    } catch (e: any) { return { k, live: false, err: e.shortMessage || e.message }; }
  }));
}
const fmt = (w?: bigint) => (w == null ? '—' : (+formatEther(w)).toLocaleString(undefined, { maximumFractionDigits: 8 }));

function render() {
  const ready = !PROB && !!wallet.address;
  app.innerHTML = `${navHtml('admin')}<section class="page"><h2>Deploy Bitcoin (Ordinals) bridge</h2>
    <p class="mut">One <span class="mono">MultiSeaBtcBridgeFactory</span> per chain (it deploys the gateway implementation in its constructor). You sign and pay gas from your own wallet; nothing is sent until you confirm. There is no server wallet. <b>Unaudited.</b></p>
    <div class="kv bkv"><span>Factory owner</span><b class="mono">${esc(owner() || '(connect a wallet or set config owner)')}</b><span>Bitcoin network</span><b>${esc(BB.btcNetwork)}</b>
      <span>Signer BTC keys (2-of-3)</span><b class="mono small">${S.btcKeys.length ? S.btcKeys.map(esc).join('<br>') : '—'}</b><span>Signer EVM attesters</span><b class="mono small">${S.attesters.length ? S.attesters.map(esc).join('<br>') : '—'}</b>
      <span>Backup key (recovery only)</span><b class="mono small">${esc(S.backupKey || '—')}</b><span>Recovery delay</span><b>${S.recoveryDelay} blocks</b>
      <span>Setup fee to</span><b class="mono">${esc(BB.gasWallet)}</b><span>BTC network fees to</span><b class="mono">${esc(BB.opsRecipient)}</b></div>
    ${PROB ? `<p class="err">Not ready to deploy: ${esc(PROB)} Edit <span class="mono">config/btcbridge.json</span> (public values only) and rebuild.</p>` : ''}
    ${!wallet.address ? '<button class="bbtn sm" data-act="connect">Connect wallet</button>' : ''}
    ${ADDR.test(BB.owner) && wallet.address && wallet.address.toLowerCase() !== BB.owner.toLowerCase() ? `<p class="mut small">Owner is set to ${esc(BB.owner)} in config; you deploy from ${esc(wallet.address)} and the factory is owned by the config owner.</p>` : ''}
    ${loading ? '<p class="mut">Checking chains…</p>' : ''}
    <div class="ctab">${rows.map(r => { const c = chains[r.k]; const cost = r.gas != null && r.gp != null ? r.gas * (r.gp * 12n / 10n) : null; const f = FEES[r.k];
      return `<div class="cc">${logo(r.k, 'cl lg')}<div><h3>${esc(c.name)}</h3>
        <div class="kv"><span>Status</span>${r.live ? `<b class="ok">live</b>` : FACT[r.k] ? '<b class="err">configured address has no code</b>' : '<b>not deployed</b>'}<span>Min BTC fee per lock</span><b>${fmt(BigInt(f.minLockFeeWei))} ${esc(c.native)}</b><span>Founder setup fee</span><b>${f.setupFeeWei === '0' ? 'gas only' : fmt(BigInt(f.setupFeeWei)) + ' ' + esc(c.native)}</b>
        <span>Gas (est.)</span><b>${r.gas ? r.gas.toLocaleString() : '—'}</b><span>Gas price</span><b>${r.gp != null ? formatGwei(r.gp) + ' gwei' : '—'}</b><span>Est. cost</span><b>${cost != null ? fmt(cost) + ' ' + esc(c.native) : esc(r.err || '—')}</b></div>
        ${sent[r.k] ? `<p class="ok small mono">${esc(sent[r.k])}</p>` : ''}
        ${r.live ? `<a class="os" href="${c.explorer}/address/${FACT[r.k]}" target="_blank" rel="noopener">View factory ↗</a>` : ready && !sent[r.k] ? `<button class="bbtn sm" data-deploy="${r.k}">Deploy on ${esc(c.name)}</button>` : ''}
      </div></div>`; }).join('')}</div>
    <p class="mut small">After a chain confirms, put the factory address in <span class="mono">config/btcbridge.json</span> under <span class="mono">factories.&lt;chain&gt;</span> and that chain's coordinator URL under <span class="mono">coordinatorApi.&lt;chain&gt;</span>, then rebuild. The Bitcoin buttons stay hidden on any chain missing either. Same deploy from the CLI: <span class="mono">forge script script/btcbridge/DeployBtcBridge.s.sol --rpc-url &lt;rpc&gt; --ledger --broadcast</span>.</p>
    ${log ? `<pre class="small">${esc(log)}</pre>` : ''}</section>`;
  bindNav();
}

async function deploy(k: string) {
  if (PROB || !wallet.address) return;
  const c = chains[k]; log += `Deploy ${c.name}…\n`; render();
  try {
    await ensureChain(k);
    const data = initFor(k);
    const r = rows.find(x => x.k === k); const bal = await readClient(k).getBalance({ address: wallet.address as Hex });
    if (r?.gas && r.gp && bal < r.gas * r.gp) throw new Error(`Not enough ${c.native} on ${c.name} for gas (about ${fmt(r.gas * r.gp)} ${c.native}).`);
    const wc = createWalletClient({ chain: vchain(k), transport: custom(wallet.provider) });
    const h = await wc.sendTransaction({ account: wallet.address as Hex, data, value: 0n, chain: vchain(k) } as any);
    log += `  tx ${h}\n`; render();
    const rc = await readClient(k).waitForTransactionReceipt({ hash: h, timeout: 300_000 });
    if (rc.status !== 'success' || !rc.contractAddress) throw new Error('Deploy transaction reverted.');
    const a = rc.contractAddress; const pub = readClient(k); const abi = (ART as any).factoryAbi;
    const [o, impl, net] = await Promise.all([pub.readContract({ address: a, abi, functionName: 'owner' }), pub.readContract({ address: a, abi, functionName: 'implementation' }), pub.readContract({ address: a, abi, functionName: 'btcNetwork' })]);
    if (String(o).toLowerCase() !== owner().toLowerCase() || !impl || Number(net) !== 0) throw new Error(`Post-deploy check failed at ${a}. Do not use it; check the explorer.`);
    sent[k] = `factories.${k} = "${a}"`; log += `  ok ${a} on ${c.name} (owner ${o})\n`;
  } catch (e: any) { log += '  error: ' + (friendly(e, k) || e?.shortMessage || e?.message || e) + '\n'; }
  render();
}

app.addEventListener('click', async e => {
  const t = e.target as HTMLElement;
  if (t.dataset.act === 'connect') openConnect();
  if (t.dataset.deploy) await deploy(t.dataset.deploy);
});
bindNav(); render();
onWallet(() => { render(); probe().then(r => { rows = r; render(); }); });
probe().then(r => { rows = r; loading = false; render(); }).catch(e => { loading = false; log += String(e?.message || e) + '\n'; render(); });
