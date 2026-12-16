// Pay for ERC-20 priced OpenSea listings (e.g. USDG on Robinhood) with the chain's native coin: swap native -> token
// for exactly the missing amount (+1% buffer) on Uniswap V3 SwapRouter02, exactOutputSingle + refundETH in one multicall.
// No new contracts. If there is no route or the quote fails, callers keep the plain token flow.
import { createWalletClient, custom, encodeFunctionData, parseAbi, formatUnits, type Hex } from 'viem';
import CFG from '../config/collections.json';
import { wallet, readClient, vchain, ensureChain } from './wallet';
import type { Pay } from './erc20pay';

const chains = CFG.chains as Record<string, any>;
// Uniswap V3 deployments (developers.uniswap.org deployments pages).
const UNI: Record<string, { weth: Hex; quoter: Hex; router: Hex }> = {
  robinhood: { weth: '0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73', quoter: '0x33e885eD0Ec9bF04EcfB19341582aADCb4c8A9E7', router: '0xCaf681a66D020601342297493863E78C959E5cb2' },
};
const FEES = [100, 500]; // 0.01% first, then 0.05%
export const BUFFER_BPS = 100n; // buy 1% more of the token than missing
const SLIP_BPS = 100n; // amountInMaximum = quote + 1%
const QUOTER = parseAbi(['struct QO { address tokenIn; address tokenOut; uint256 amount; uint24 fee; uint160 sqrtPriceLimitX96; }', 'function quoteExactOutputSingle(QO) returns (uint256 amountIn, uint160 sqrtPriceX96After, uint32 ticks, uint256 gasEstimate)']);
const ROUTER = parseAbi(['struct EOS { address tokenIn; address tokenOut; uint24 fee; address recipient; uint256 amountOut; uint256 amountInMaximum; uint160 sqrtPriceLimitX96; }', 'function exactOutputSingle(EOS) payable returns (uint256 amountIn)', 'function refundETH() payable', 'function multicall(bytes[] data) payable returns (bytes[] results)']);
const ERC20 = parseAbi(['function balanceOf(address) view returns (uint256)']);

export type SwapQuote = { chain: string; token: Hex; symbol: string; decimals: number; missing: bigint; amountOut: bigint; fee: number; amountIn: bigint; maxIn: bigint; data: Hex };

export const swapSupported = (chain: string) => !!UNI[chain];
const missingOf = (p: Pay) => (p.amount > p.balance ? p.amount - p.balance : 0n);

/** Live quote for swapping native coin into the missing token amount (+buffer). Null when unsupported / no route. */
export async function quoteSwap(chain: string, p: Pay): Promise<SwapQuote | null> {
  const u = UNI[chain]; const missing = missingOf(p);
  if (!u || missing <= 0n || p.token.toLowerCase() === u.weth.toLowerCase()) return null;
  const amountOut = missing + (missing * BUFFER_BPS) / 10_000n + 1n;
  const pub = readClient(chain);
  for (const fee of FEES) {
    try {
      const r = await pub.simulateContract({ address: u.quoter, abi: QUOTER, functionName: 'quoteExactOutputSingle', args: [{ tokenIn: u.weth, tokenOut: p.token, amount: amountOut, fee, sqrtPriceLimitX96: 0n }] });
      const amountIn = r.result[0]; if (!amountIn || amountIn <= 0n) continue;
      const maxIn = amountIn + (amountIn * SLIP_BPS) / 10_000n + 1n;
      const me = (wallet.address || '0x0000000000000000000000000000000000000001') as Hex;
      const swap = encodeFunctionData({ abi: ROUTER, functionName: 'exactOutputSingle', args: [{ tokenIn: u.weth, tokenOut: p.token, fee, recipient: me, amountOut, amountInMaximum: maxIn, sqrtPriceLimitX96: 0n }] });
      const refund = encodeFunctionData({ abi: ROUTER, functionName: 'refundETH' });
      const data = encodeFunctionData({ abi: ROUTER, functionName: 'multicall', args: [[swap, refund]] });
      return { chain, token: p.token, symbol: p.symbol, decimals: p.decimals, missing, amountOut, fee, amountIn, maxIn, data };
    } catch { /* try next fee tier */ }
  }
  return null;
}
export const swapRouter = (chain: string) => UNI[chain]?.router;
export const fmtEth = (x: bigint) => (+formatUnits(x, 18)).toLocaleString(undefined, { maximumFractionDigits: 6 });

/** Native balance needed: max swap input + gas for swap, approval(s) and purchase(s). */
export async function swapGasNeed(chain: string, q: SwapQuote, extraTxs: number): Promise<{ gasWei: bigint; swapGas: bigint }> {
  const pub = readClient(chain); const me = wallet.address as Hex;
  const [gp, est] = await Promise.all([pub.getGasPrice().catch(() => 0n), pub.estimateGas({ account: me, to: UNI[chain].router, data: q.data, value: q.maxIn }).catch(() => 220_000n)]);
  const swapGas = (est * 130n) / 100n;
  return { gasWei: gp * (swapGas + 80_000n * BigInt(extraTxs)), swapGas };
}

/** Send the swap and wait until the token balance covers the payment. */
export async function runSwap(q: SwapQuote, need: bigint, say?: (s: string) => void) {
  const me = wallet.address as Hex; await ensureChain(q.chain);
  const wc = createWalletClient({ chain: vchain(q.chain), transport: custom(wallet.provider) }); const pub = readClient(q.chain);
  // refresh the quote right before signing (price may have moved)
  say?.('Swap: confirm swapping ' + fmtEth(q.maxIn) + ' ' + (chains[q.chain]?.native || 'ETH') + ' to ' + q.symbol + ' in your wallet…');
  const h = await wc.sendTransaction({ account: me, to: UNI[q.chain].router, data: q.data, value: q.maxIn });
  say?.('Swap: pending… <a href="' + chains[q.chain]?.explorer + '/tx/' + h + '" target="_blank" rel="noopener">View ↗</a>');
  const rc = await pub.waitForTransactionReceipt({ hash: h, timeout: 180_000 });
  if (rc.status !== 'success') throw new Error('The swap to ' + q.symbol + ' failed. Nothing was bought; please try again.');
  for (let i = 0; i < 10; i++) { const b = await pub.readContract({ address: q.token, abi: ERC20, functionName: 'balanceOf', args: [me] }).catch(() => 0n); if (b >= need) return; await new Promise(r => setTimeout(r, 1500)); }
  throw new Error('The swap went through but ' + q.symbol + ' is not visible yet. Please try again in a moment.');
}

export const stepsHtml = (steps: string[], active = -1) => '<p class="mut small steps">' + steps.map((s, i) => (i === active ? '<b>' + s + '</b>' : s)).join(' → ') + '</p>';
