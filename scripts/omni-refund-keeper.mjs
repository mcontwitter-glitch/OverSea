#!/usr/bin/env node
// Base hub auto-refund keeper for MultiSeaOmniEscrow / MultiSeaOmniEscrowV2.
// Calls permissionless claimRefund(address who) on Base whenever minters have unclaimed refundOf[who] > 0.
//
// Safe by default: runs in --dry-run mode unless --execute is explicitly passed.
// No private key is needed for --dry-run.
//
// Usage:
//   node scripts/omni-refund-keeper.mjs --dry-run
//   node scripts/omni-refund-keeper.mjs --dry-run --lookback 500000 --min-eth 0.0002
//   BASE_RPC_URL=https://mainnet.base.org REFUND_KEEPER_PRIVATE_KEY=0x... \
//     node scripts/omni-refund-keeper.mjs --execute --min-eth 0.0002 --max-gwei 1 --state /var/lib/multisea/refund-keeper.json
import fs from 'node:fs';
import path from 'node:path';
import {
  createPublicClient,
  createWalletClient,
  http,
  fallback,
  parseAbi,
  parseAbiItem,
  decodeFunctionData,
  decodeAbiParameters,
  formatEther,
  formatGwei,
  parseEther,
  parseGwei,
  getAddress,
  isAddress,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { base } from 'viem/chains';

const DEFAULT_ESCROW = '0xc1ad3776d1D5B30CAd8261A21195AE032620b456'; // Base V2 hub escrow (config/launchpad.json solana.v2.escrows.base)
const DEFAULT_RPCS = [
  'https://base-rpc.publicnode.com',
  'https://mainnet.base.org',
  'https://base.drpc.org',
];
const KIND_REQUEST = 2;

const ESCROW_ABI = parseAbi([
  'function refundOf(address who) view returns (uint256)',
  'function totalRefunds() view returns (uint256)',
  'function feeWallet() view returns (address)',
  'function claimRefund(address who) external',
]);

const RECEIVED_EVENT = parseAbiItem(
  'event Received(bytes32 indexed guid, bytes32 indexed collectionId, uint8 kind, uint32 srcEid)'
);

const LZ_ENDPOINT_ABI = parseAbi([
  'function lzReceive((uint32 srcEid, bytes32 sender, uint64 nonce) _origin, address _receiver, bytes32 _guid, bytes _message, bytes _extraData) payable',
]);

const EXECUTOR_ABI = parseAbi([
  'function execute302((address receiver, (uint32 srcEid, bytes32 sender, uint64 nonce) origin, bytes32 guid, bytes message, bytes extraData, uint256 gasLimit) _executionParams) payable',
  'function nativeDropAndExecute302((address receiver, uint256 amount)[] _nativeDropParams, uint256 _nativeDropGasLimit, (address receiver, (uint32 srcEid, bytes32 sender, uint64 nonce) origin, bytes32 guid, bytes message, bytes extraData, uint256 gasLimit) _executionParams) payable',
]);

const REQUEST_PARAMS = [
  { type: 'uint8' },
  { type: 'bytes32' },
  { type: 'uint256' },
  { type: 'uint256' },
  { type: 'uint256' },
  { type: 'bytes32' },
];

function parseArgs(argv) {
  const opts = {
    escrow: process.env.ESCROW_ADDRESS || DEFAULT_ESCROW,
    execute: false,
    dryRun: true,
    lookback: 1_500_000n,
    fromBlock: null,
    chunk: 10_000n,
    minEth: '0.0002',
    maxGwei: '1',
    statePath: null,
    addresses: [],
    watchSec: 0,
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${a}`);
      return argv[++i];
    };
    if (a === '--execute') { opts.execute = true; opts.dryRun = false; }
    else if (a === '--dry-run') { opts.execute = false; opts.dryRun = true; }
    else if (a === '--escrow') opts.escrow = next();
    else if (a === '--from-block') opts.fromBlock = BigInt(next());
    else if (a === '--lookback') opts.lookback = BigInt(next());
    else if (a === '--chunk') opts.chunk = BigInt(next());
    else if (a === '--min-eth') opts.minEth = next();
    else if (a === '--max-gwei') opts.maxGwei = next();
    else if (a === '--state') opts.statePath = next();
    else if (a === '--addresses') {
      for (const x of next().split(',').map(s => s.trim()).filter(Boolean)) {
        if (!isAddress(x)) throw new Error(`Invalid address: ${x}`);
        opts.addresses.push(getAddress(x));
      }
    }
    else if (a === '--watch') opts.watchSec = Math.max(0, Number(next()));
    else if (a === '--json') opts.json = true;
    else if (a === '-h' || a === '--help') opts.help = true;
    else throw new Error(`Unknown argument: ${a}`);
  }
  if (!isAddress(opts.escrow)) throw new Error(`Invalid --escrow address: ${opts.escrow}`);
  opts.escrow = getAddress(opts.escrow);
  return opts;
}

function loadState(statePath) {
  if (!statePath || !fs.existsSync(statePath)) return { lastScannedBlock: null, knownAddresses: [] };
  try {
    const j = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    return {
      lastScannedBlock: j.lastScannedBlock != null ? BigInt(j.lastScannedBlock) : null,
      knownAddresses: Array.isArray(j.knownAddresses) ? j.knownAddresses.filter(isAddress).map(getAddress) : [],
    };
  } catch {
    return { lastScannedBlock: null, knownAddresses: [] };
  }
}

function saveState(statePath, lastScannedBlock, knownAddresses) {
  if (!statePath) return;
  fs.mkdirSync(path.dirname(path.resolve(statePath)), { recursive: true });
  const tmp = `${statePath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({
    lastScannedBlock: lastScannedBlock.toString(),
    knownAddresses: [...new Set(knownAddresses)].sort(),
    updatedAt: new Date().toISOString(),
  }, null, 2));
  fs.renameSync(tmp, statePath);
}

function makeClient() {
  const urls = process.env.BASE_RPC_URL
    ? [process.env.BASE_RPC_URL, ...DEFAULT_RPCS.filter(u => u !== process.env.BASE_RPC_URL)]
    : DEFAULT_RPCS;
  const transport = fallback(urls.map(u => http(u, { timeout: 20_000, retryCount: 2 })));
  return createPublicClient({ chain: base, transport });
}

function refundeeFromBytes32(toBytes32, feeWallet) {
  const v = BigInt(toBytes32);
  if (v === 0n) return null;
  if ((v >> 160n) === 0n) {
    return getAddress('0x' + v.toString(16).padStart(40, '0'));
  }
  return feeWallet || null;
}

function decodeRequestMessage(msgHex, feeWallet) {
  if (!msgHex || msgHex === '0x' || msgHex.length < 2 + 64 * 6) return null;
  try {
    const [kind, , , , , to] = decodeAbiParameters(REQUEST_PARAMS, msgHex);
    if (Number(kind) !== KIND_REQUEST) return null;
    return refundeeFromBytes32(to, feeWallet);
  } catch {
    return null;
  }
}

function extractRefundeeFromInput(input, collectionId, feeWallet) {
  if (!input || input === '0x') return null;
  // 1. Direct LayerZero EndpointV2.lzReceive
  try {
    const d = decodeFunctionData({ abi: LZ_ENDPOINT_ABI, data: input });
    if (d.functionName === 'lzReceive') {
      const addr = decodeRequestMessage(d.args[3], feeWallet);
      if (addr) return addr;
    }
  } catch {}
  // 2. LayerZero Executor execute302 / nativeDropAndExecute302
  try {
    const d = decodeFunctionData({ abi: EXECUTOR_ABI, data: input });
    const execParams = d.functionName === 'execute302' ? d.args[0] : d.args[2];
    if (execParams?.message) {
      const addr = decodeRequestMessage(execParams.message, feeWallet);
      if (addr) return addr;
    }
  } catch {}
  // 3. Fallback: scan calldata for abi.encode(uint8(2), collectionId, rid, qty, phaseId, bytes32 to)
  const cidHex = collectionId.toLowerCase().replace(/^0x/, '');
  const needle = '0000000000000000000000000000000000000000000000000000000000000002' + cidHex;
  const low = input.toLowerCase().replace(/^0x/, '');
  const idx = low.indexOf(needle);
  if (idx !== -1 && idx + 64 * 6 <= low.length) {
    const slice = '0x' + low.slice(idx, idx + 64 * 6);
    const addr = decodeRequestMessage(slice, feeWallet);
    if (addr) return addr;
  }
  return null;
}

async function getLogsChunked(pub, address, fromBlock, toBlock, initialChunk) {
  const out = [];
  let cur = fromBlock;
  let step = initialChunk;
  while (cur <= toBlock) {
    const end = cur + step - 1n > toBlock ? toBlock : cur + step - 1n;
    try {
      const logs = await pub.getLogs({
        address,
        event: RECEIVED_EVENT,
        fromBlock: cur,
        toBlock: end,
      });
      out.push(...logs);
      cur = end + 1n;
      if (step < initialChunk) step = step * 2n > initialChunk ? initialChunk : step * 2n;
    } catch (e) {
      if (step <= 500n) throw e;
      step = step / 2n;
    }
  }
  return out;
}

async function mapBatched(items, concurrency, fn) {
  const results = new Array(items.length);
  let i = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      results[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return results;
}

async function runOnce(opts) {
  const pub = makeClient();
  const state = loadState(opts.statePath);
  const [latestBlock, totalRefunds, feeWallet, gasPrice] = await Promise.all([
    pub.getBlockNumber(),
    pub.readContract({ address: opts.escrow, abi: ESCROW_ABI, functionName: 'totalRefunds' }),
    pub.readContract({ address: opts.escrow, abi: ESCROW_ABI, functionName: 'feeWallet' }).catch(() => null),
    pub.getGasPrice(),
  ]);

  let fromBlock;
  if (opts.fromBlock != null) {
    fromBlock = opts.fromBlock;
  } else if (state.lastScannedBlock != null) {
    fromBlock = state.lastScannedBlock + 1n;
  } else {
    fromBlock = latestBlock > opts.lookback ? latestBlock - opts.lookback : 0n;
  }
  if (fromBlock > latestBlock) fromBlock = latestBlock;

  const logs = await getLogsChunked(pub, opts.escrow, fromBlock, latestBlock, opts.chunk);
  const reqLogs = logs.filter(l => Number(l.args?.kind) === KIND_REQUEST);

  // Deduplicate by txHash -> collectionId
  const txList = [];
  const seenTx = new Set();
  for (const l of reqLogs) {
    if (!l.transactionHash || seenTx.has(l.transactionHash)) continue;
    seenTx.add(l.transactionHash);
    txList.push({ hash: l.transactionHash, collectionId: l.args.collectionId });
  }

  const discovered = new Set([...state.knownAddresses, ...opts.addresses]);
  if (feeWallet && isAddress(feeWallet) && BigInt(feeWallet) !== 0n) {
    discovered.add(getAddress(feeWallet));
  }

  let decodeFailures = 0;
  await mapBatched(txList, 8, async ({ hash, collectionId }) => {
    try {
      const tx = await pub.getTransaction({ hash });
      const addr = extractRefundeeFromInput(tx.input, collectionId, feeWallet);
      if (addr) discovered.add(addr);
      else decodeFailures++;
    } catch {
      decodeFailures++;
    }
  });

  const candidates = [...discovered];
  const balances = await mapBatched(candidates, 8, async (addr) => {
    const amount = await pub.readContract({
      address: opts.escrow,
      abi: ESCROW_ABI,
      functionName: 'refundOf',
      args: [addr],
    });
    return { address: addr, amount };
  });

  const minWei = parseEther(opts.minEth);
  const maxGweiWei = parseGwei(opts.maxGwei);
  const nonZero = balances.filter(b => b.amount > 0n).sort((a, b) => (b.amount > a.amount ? 1 : -1));
  const claimable = nonZero.filter(b => b.amount >= minWei);
  const dust = nonZero.filter(b => b.amount < minWei);

  const discoveredSum = nonZero.reduce((s, b) => s + b.amount, 0n);
  const claimableSum = claimable.reduce((s, b) => s + b.amount, 0n);
  const unaccounted = totalRefunds > discoveredSum ? totalRefunds - discoveredSum : 0n;

  // Estimate gas per claimRefund call
  let estGasPerClaim = 45_000n;
  if (claimable.length > 0) {
    try {
      estGasPerClaim = await pub.estimateContractGas({
        address: opts.escrow,
        abi: ESCROW_ABI,
        functionName: 'claimRefund',
        args: [claimable[0].address],
        account: claimable[0].address,
      });
    } catch {}
  }
  const estCostPerClaim = estGasPerClaim * gasPrice;
  const estTotalGasCost = estCostPerClaim * BigInt(claimable.length);

  if (opts.statePath && opts.dryRun) {
    // Only persist state on dry-run if explicitly requested; otherwise keep state untouched in dry-run?
    // Actually don't mutate state in dry-run so a dry-run never advances the live keeper's cursor.
  }

  const report = {
    mode: opts.execute ? 'execute' : 'dry-run',
    escrow: opts.escrow,
    scannedBlocks: { from: fromBlock.toString(), to: latestBlock.toString() },
    receivedLogs: logs.length,
    requestTxs: txList.length,
    decodeFailures,
    candidateAddresses: candidates.length,
    onchainTotalRefundsWei: totalRefunds.toString(),
    onchainTotalRefundsEth: formatEther(totalRefunds),
    discoveredRefundsWei: discoveredSum.toString(),
    discoveredRefundsEth: formatEther(discoveredSum),
    unaccountedWei: unaccounted.toString(),
    minEthThreshold: opts.minEth,
    maxGweiCap: opts.maxGwei,
    baseGasPriceGwei: formatGwei(gasPrice),
    estGasPerClaim: estGasPerClaim.toString(),
    estCostPerClaimEth: formatEther(estCostPerClaim),
    estTotalGasCostEth: formatEther(estTotalGasCost),
    claimable: claimable.map(c => ({ address: c.address, wei: c.amount.toString(), eth: formatEther(c.amount) })),
    belowThreshold: dust.map(c => ({ address: c.address, wei: c.amount.toString(), eth: formatEther(c.amount) })),
    executed: [],
  };

  if (!opts.execute) {
    if (opts.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(`=== MultiSea Base Auto-Refund Keeper (DRY-RUN) ===`);
      console.log(`Escrow:          ${opts.escrow}`);
      console.log(`Blocks scanned:  ${fromBlock} .. ${latestBlock} (${logs.length} Received logs, ${txList.length} REQUEST txs, ${candidates.length} candidates)`);
      console.log(`Contract total:  ${formatEther(totalRefunds)} ETH (totalRefunds)`);
      console.log(`Discovered sum:  ${formatEther(discoveredSum)} ETH${unaccounted > 0n ? `  [WARNING: ${formatEther(unaccounted)} ETH from older blocks — pass wider --lookback or --from-block]` : '  [100% accounted for]'}`);
      console.log(`Base gas price:  ${Number(formatGwei(gasPrice)).toFixed(4)} gwei (cap: ${opts.maxGwei} gwei)`);
      console.log(`Est. gas/claim:  ${estGasPerClaim} gas (~ ${formatEther(estCostPerClaim)} ETH/claim, total ~ ${formatEther(estTotalGasCost)} ETH for ${claimable.length} claim(s))`);
      console.log('');
      if (claimable.length === 0) {
        console.log(`No wallets >= ${opts.minEth} ETH threshold.`);
      } else {
        console.log(`Claimable wallets (>= ${opts.minEth} ETH):`);
        console.log('  Address                                     | Refund (ETH)');
        console.log('  --------------------------------------------+----------------------');
        for (const c of claimable) {
          console.log(`  ${c.address}  | ${formatEther(c.amount)}`);
        }
        console.log(`  TOTAL (${claimable.length} wallet${claimable.length === 1 ? '' : 's'})                             | ${formatEther(claimableSum)} ETH`);
      }
      if (dust.length > 0) {
        console.log(`\nBelow threshold (< ${opts.minEth} ETH): ${dust.length} wallet(s):`);
        for (const c of dust) {
          console.log(`  ${c.address}  | ${formatEther(c.amount)} ETH`);
        }
      }
    }
    return report;
  }

  // ---- EXECUTE MODE ----
  const pk = process.env.REFUND_KEEPER_PRIVATE_KEY;
  if (!pk || !/^0x[0-9a-fA-F]{64}$/.test(pk.trim())) {
    throw new Error('REFUND_KEEPER_PRIVATE_KEY env var (0x + 64 hex chars) is required for --execute.');
  }
  if (gasPrice > maxGweiWei) {
    throw new Error(`Base gas price ${formatGwei(gasPrice)} gwei exceeds --max-gwei ${opts.maxGwei} cap. Aborting.`);
  }

  const account = privateKeyToAccount(pk.trim());
  const urls = process.env.BASE_RPC_URL
    ? [process.env.BASE_RPC_URL, ...DEFAULT_RPCS.filter(u => u !== process.env.BASE_RPC_URL)]
    : DEFAULT_RPCS;
  const walletClient = createWalletClient({
    account,
    chain: base,
    transport: fallback(urls.map(u => http(u, { timeout: 20_000, retryCount: 2 }))),
  });

  const keeperBal = await pub.getBalance({ address: account.address });
  if (keeperBal < estTotalGasCost * 2n) {
    throw new Error(`Keeper ${account.address} balance (${formatEther(keeperBal)} ETH) is too low for estimated gas (${formatEther(estTotalGasCost)} ETH).`);
  }

  console.log(`[execute] Keeper ${account.address} (bal ${formatEther(keeperBal)} ETH) | ${claimable.length} claim(s) | gas ${Number(formatGwei(gasPrice)).toFixed(4)} gwei`);
  let nonce = await pub.getTransactionCount({ address: account.address, blockTag: 'pending' });

  for (const c of claimable) {
    // Re-check right before sending in case already claimed
    const liveAmt = await pub.readContract({
      address: opts.escrow,
      abi: ESCROW_ABI,
      functionName: 'refundOf',
      args: [c.address],
    });
    if (liveAmt < minWei) {
      console.log(`  skip ${c.address}: live refundOf is now ${formatEther(liveAmt)} ETH`);
      continue;
    }
    const gas = await pub.estimateContractGas({
      address: opts.escrow,
      abi: ESCROW_ABI,
      functionName: 'claimRefund',
      args: [c.address],
      account: account.address,
    });
    const hash = await walletClient.writeContract({
      address: opts.escrow,
      abi: ESCROW_ABI,
      functionName: 'claimRefund',
      args: [c.address],
      gas: (gas * 125n) / 100n,
      nonce,
    });
    nonce++;
    const receipt = await pub.waitForTransactionReceipt({ hash });
    if (receipt.status !== 'success') {
      throw new Error(`claimRefund(${c.address}) reverted in tx ${hash}`);
    }
    const gasCost = receipt.gasUsed * (receipt.effectiveGasPrice ?? gasPrice);
    report.executed.push({
      address: c.address,
      refundedEth: formatEther(liveAmt),
      txHash: hash,
      gasUsed: receipt.gasUsed.toString(),
      gasCostEth: formatEther(gasCost),
    });
    console.log(`  ✓ refunded ${formatEther(liveAmt)} ETH -> ${c.address} | tx ${hash} | gas ${formatEther(gasCost)} ETH`);
  }

  // Persist cursor & still-active addresses (keep dust or any remaining)
  saveState(opts.statePath, latestBlock, [...discovered]);
  if (opts.json) console.log(JSON.stringify(report, null, 2));
  return report;
}

const opts = parseArgs(process.argv.slice(2));
if (opts.help) {
  console.log(`Usage: node scripts/omni-refund-keeper.mjs [options]
  --dry-run             Read-only scan and summary (default; no private key needed)
  --execute             Broadcast claimRefund(who) txs using REFUND_KEEPER_PRIVATE_KEY
  --escrow <0x...>      Base hub escrow address (default: ${DEFAULT_ESCROW})
  --lookback <blocks>   Blocks to look back if no --from-block or --state (default: 1500000)
  --from-block <n>      Explicit start block
  --chunk <blocks>      getLogs chunk size (default: 10000)
  --min-eth <num>       Minimum refund threshold in ETH (default: 0.0002)
  --max-gwei <num>      Max Base gas price in gwei for --execute (default: 1)
  --state <path>        JSON state file for cursor & known addresses
  --addresses <a,b,...> Extra candidate addresses to check
  --watch <seconds>     Repeat every N seconds
  --json                Output machine-readable JSON`);
  process.exit(0);
}

if (opts.watchSec > 0) {
  while (true) {
    try { await runOnce(opts); }
    catch (e) { console.error(`[keeper error] ${e?.shortMessage || e?.message || e}`); }
    await new Promise(r => setTimeout(r, opts.watchSec * 1000));
  }
} else {
  await runOnce(opts);
}
