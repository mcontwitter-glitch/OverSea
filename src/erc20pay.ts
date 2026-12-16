// OpenSea listings priced in an ERC-20 (e.g. USDG on Robinhood): the buyer pays the token, so tx.value is 0 and Seaport
// pulls the token through the fulfiller's conduit. Without an ERC-20 approval to that conduit the purchase reverts
// with InsufficientAllowance (0x13be252b), which the buy screen used to report as "listing may have sold".
import { createWalletClient, custom, encodeFunctionData, parseAbi, formatUnits, type Hex } from 'viem';
import CFG from '../config/collections.json';
import { wallet, readClient, vchain, ensureChain } from './wallet';

const chains = CFG.chains as Record<string, any>;
const ERC20 = parseAbi(['function balanceOf(address) view returns (uint256)', 'function allowance(address,address) view returns (uint256)', 'function approve(address,uint256) returns (bool)', 'function symbol() view returns (string)', 'function decimals() view returns (uint8)']);
const MAX = (1n << 256n) - 1n;
export type Pay = { token: Hex; spender: Hex; amount: bigint; symbol: string; decimals: number; balance: bigint; allowance: bigint };

/** ERC-20 amounts the fulfiller must pay for an OpenSea fulfillment (transaction + orders), grouped by token. */
export function erc20Pays(chain: string, tx: any, orders: any[]): { token: Hex; spender: Hex; amount: bigint }[] {
  const ck = String(tx?.input_data?.fulfillerConduitKey || '').toLowerCase();
  let spender: string = tx?.to;
  if (ck && !/^0x0*$/.test(ck)) {
    const hit = Object.values(chains).map((c: any) => c.conduit).find((c: any) => c && String(c.key).toLowerCase() === ck);
    if (!hit) return []; // unknown conduit: leave the flow as it was
    spender = hit.address;
  }
  const adv = tx?.input_data?.advancedOrder; const num = BigInt(adv?.numerator ?? 1), den = BigInt(adv?.denominator ?? 1) || 1n;
  const out = new Map<string, { token: Hex; spender: Hex; amount: bigint }>();
  for (const o of orders || []) for (const c of (o.parameters || o).consideration || []) {
    if (Number(c.itemType) !== 1) continue;
    const k = String(c.token).toLowerCase(); const amt = (BigInt(c.startAmount) * num) / den;
    const e = out.get(k) || { token: c.token as Hex, spender: spender as Hex, amount: 0n }; e.amount += amt; out.set(k, e);
  }
  return [...out.values()];
}

export async function payStatus(chain: string, pays: { token: Hex; spender: Hex; amount: bigint }[]): Promise<Pay[]> {
  const pub = readClient(chain); const me = wallet.address as Hex;
  return Promise.all(pays.map(async p => {
    const rd = (functionName: any, args?: any) => pub.readContract({ address: p.token, abi: ERC20, functionName, args } as any).catch(() => null) as Promise<any>;
    const [balance, allowance, symbol, decimals] = await Promise.all([rd('balanceOf', [me]), rd('allowance', [me, p.spender]), rd('symbol'), rd('decimals')]);
    return { ...p, balance: balance ?? 0n, allowance: allowance ?? 0n, symbol: typeof symbol === 'string' ? symbol : 'tokens', decimals: decimals == null ? 18 : Number(decimals) };
  }));
}
export const fmtPay = (p: { decimals: number }, x: bigint) => (+formatUnits(x, p.decimals)).toLocaleString(undefined, { maximumFractionDigits: 6 });
export const shortPay = (p: Pay) => p.balance < p.amount;
export const needsApproval = (p: Pay) => p.allowance < p.amount;

/** Ask the wallet for an ERC-20 approval (unlimited, so later buys of the same token need no new approval) and wait for it. */
export async function approvePay(chain: string, p: Pay, say?: (s: string) => void) {
  const me = wallet.address as Hex; await ensureChain(chain);
  const wc = createWalletClient({ chain: vchain(chain), transport: custom(wallet.provider) }); const pub = readClient(chain);
  const send = async (amt: bigint) => { const h = await wc.sendTransaction({ account: me, to: p.token, data: encodeFunctionData({ abi: ERC20, functionName: 'approve', args: [p.spender, amt] }) }); const rc = await pub.waitForTransactionReceipt({ hash: h, timeout: 180_000 }); if (rc.status !== 'success') throw new Error(p.symbol + ' approval failed.'); };
  say?.('Approve ' + p.symbol + ' in your wallet (one-time)…');
  try { await send(MAX); }
  catch (e: any) { if (e?.code === 4001 || /rejected|denied/i.test(e?.message || '')) throw e; await send(0n); await send(MAX); } // tokens that refuse changing a non-zero allowance
  for (let i = 0; i < 10; i++) { const a = await pub.readContract({ address: p.token, abi: ERC20, functionName: 'allowance', args: [me, p.spender] }).catch(() => 0n); if (a >= p.amount) { p.allowance = a; return; } await new Promise(r => setTimeout(r, 1500)); }
  throw new Error(p.symbol + ' approval is not visible yet. Please try again in a moment.');
}

/** Cart / sweep: approve every ERC-20 the OpenSea purchases on this chain need. Throws a clear message if the buyer lacks the tokens. */
export async function ensureApprovals(chain: string, items: { tx: any; orders?: any[] }[], say?: (s: string) => void, opts?: { swap?: boolean }) {
  const merged = new Map<string, { token: Hex; spender: Hex; amount: bigint }>();
  for (const o of items) for (const p of erc20Pays(chain, o.tx, o.orders || [])) { const k = (p.token + p.spender).toLowerCase(); const e = merged.get(k); if (e) e.amount += p.amount; else merged.set(k, { ...p }); }
  if (!merged.size) return;
  for (const p of await payStatus(chain, [...merged.values()])) {
    if (shortPay(p) && opts?.swap) {
      // Short on the token: swap the chain's native coin into exactly the missing amount (+1% buffer) on Uniswap V3.
      const es = await import('./ethswap'); const nat = chains[chain]?.native || 'ETH';
      const q = await es.quoteSwap(chain, p);
      if (!q) throw Object.assign(new Error('Not enough ' + p.symbol + ' on ' + (chains[chain]?.name || chain) + ': these listings cost ' + fmtPay(p, p.amount) + ' ' + p.symbol + ' and you have ' + fmtPay(p, p.balance) + '. Paying with ' + nat + ' is not available right now (no ' + nat + ' → ' + p.symbol + ' route found).'), { kind: 'stale' });
      const pub = readClient(chain); const nb = await pub.getBalance({ address: wallet.address as Hex });
      const g = await es.swapGasNeed(chain, q, items.length + 1);
      if (nb < q.maxIn + g.gasWei) throw Object.assign(new Error('Not enough ' + nat + ' on ' + (chains[chain]?.name || chain) + ' to swap into ' + p.symbol + ': you need about ' + es.fmtEth(q.maxIn + g.gasWei) + ' ' + nat + ' (swap up to ' + es.fmtEth(q.maxIn) + ' + gas) and have ' + es.fmtEth(nb) + '.'), { kind: 'stale' });
      say?.(es.stepsHtml(['Swap ' + nat + ' → ' + p.symbol, 'Approve ' + p.symbol, 'Buy'], 0) + ' Swap: up to ' + es.fmtEth(q.maxIn) + ' ' + nat + ' for ' + fmtPay(p, q.amountOut) + ' ' + p.symbol + '.');
      await es.runSwap(q, p.amount, say);
      p.balance = await pub.readContract({ address: p.token, abi: ERC20, functionName: 'balanceOf', args: [wallet.address as Hex] }).catch(() => 0n);
    }
    if (shortPay(p)) throw Object.assign(new Error('Not enough ' + p.symbol + ' on ' + (chains[chain]?.name || chain) + ': these listings cost ' + fmtPay(p, p.amount) + ' ' + p.symbol + ' and you have ' + fmtPay(p, p.balance) + '.'), { kind: 'stale' });
    if (needsApproval(p)) await approvePay(chain, p, say);
  }
}
