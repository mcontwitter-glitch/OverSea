// Mainnet launchpad on-chain actions (config/launchpad.json). Every transaction is signed by the visitor's own wallet:
//  - approver (/admin): signs EIP-712 deploy approvals only (eth_signTypedData_v4, no transaction, no nonce change)
//  - creator (/launchpad/<slug>): createDrop / createOmniDrop with the approver's signature, then reports the address
//  - collectors: mint (single chain: price × qty; multichain: quoteMint, incl. hub value from a non-hub chain)
import LPC from '../config/launchpad.json';
import CFG from '../config/collections.json';
import ABI from './lpabi.json';
import { createWalletClient, custom, decodeEventLog, getContractAddress, formatUnits, pad, parseAbi, type Address, type Abi } from 'viem';
import { wallet, ensureChain, readClient, vchain } from './wallet';
import { api } from './auth';

const LP = LPC as any;
export const LP_LIVE: boolean = !!LP.mainnet?.deployed && !!LP.mainnet?.dropApprovals;
export const factoryOn = (k: string): Address | null => LP.factories?.[k] || null;
export const onchainFactoryOn = (k: string): Address | null => LP.onchainDrops?.factories?.[k] || null;
export const factoryForDrop = (d: { metadataHost?: string; storage?: string; onchainArt?: unknown }, k: string): Address | null => (d.metadataHost === 'onchain' || d.storage === 'onchain' || d.onchainArt) ? onchainFactoryOn(k) : factoryOn(k);
export const escrowOn = (k: string): Address | null => LP.omniEscrows?.[k] || null;
export const HUB: string = LP.hubChain;
const F = ABI.factory as Abi, D = ABI.drop as Abi, O = ABI.omni as Abi;
const ESC = [{ type: 'function', name: 'quoteHubValue', stateMutability: 'view', inputs: [{ type: 'bytes32' }, { type: 'uint32' }, { type: 'uint256' }], outputs: [{ type: 'uint256' }] }] as const;
const FX = [{ type: 'function', name: 'usedSalt', stateMutability: 'view', inputs: [{ type: 'bytes32' }], outputs: [{ type: 'bool' }] }, { type: 'function', name: 'omniImplementation', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] }, { type: 'function', name: 'isDrop', stateMutability: 'view', inputs: [{ type: 'address' }], outputs: [{ type: 'bool' }] }] as const;
const OMNI_ESC = [{ type: 'function', name: 'escrow', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] }] as const;
const OMNI_CID = [{ type: 'function', name: 'collectionId', stateMutability: 'view', inputs: [], outputs: [{ type: 'bytes32' }] }] as const;

async function walletOn(k: string) {
  if (!wallet.address || !wallet.provider) throw new Error('Connect your wallet first.');
  try { await ensureChain(k); }
  catch (e: any) { // e.g. Coinbase smart wallets (Base app) cannot add ApeChain or Robinhood
    if (e?.code === 4001 || /reject|denied|cancel/i.test(e?.message || '') || e?.kind === 'wrong-chain') throw e;
    const n = (CFG.chains as any)[k]?.name || k; throw new Error(`Your wallet can't switch to ${n}. Pick another chain to mint on (Base works in every wallet).`);
  }
  return createWalletClient({ chain: vchain(k), transport: custom(wallet.provider), account: wallet.address as Address });
}
// Worker JSON has bigints as decimal strings: rebuild them from the ABI types.
function fromAbi(t: any, v: any): any {
  if (t.type.endsWith('[]')) return (v as any[]).map(x => fromAbi({ ...t, type: t.type.slice(0, -2) }, x));
  if (t.type === 'tuple') return Object.fromEntries(t.components.map((c: any) => [c.name, fromAbi(c, v[c.name])]));
  if (/^u?int/.test(t.type)) return BigInt(v);
  return v;
}

/** Approver (/admin): sign every unsigned chain of one drop. Switches the wallet to each chain first (EIP-712 domain chainId). */
export async function signApprovals(slug: string, log: (s: string) => void) {
  const g = await api('/admin/launchpad/approvals/' + slug, { auth: true });
  if (wallet.address?.toLowerCase() !== String(g.approver).toLowerCase()) throw new Error(`Connect the factory approver wallet ${g.approver} to sign.`);
  for (const a of g.approvals) {
    if (a.signed || a.deployed) { log(`${a.chain}: ${a.deployed ? 'already deployed' : 'already signed'}`); continue; }
    if (a.chain === 'solana') { // EIP-191 message over the program's digest; no chain switch needed
      const w = await walletOn(g.approvals.find((x: any) => x.chain !== 'solana')?.chain || 'base');
      const sig = await w.signMessage({ account: wallet.address as Address, message: { raw: a.raw } });
      await api('/admin/launchpad/approvals/' + slug, { auth: true, body: { chain: 'solana', signature: sig, deadline: a.deadlineNew } });
      log('solana: signed ✓'); continue;
    }
    const w = await walletOn(a.chain); const t = a.typed;
    const sig = await w.signTypedData({ account: wallet.address as Address, domain: t.domain, types: t.types, primaryType: t.primaryType, message: { ...t.message, deadline: BigInt(t.message.deadline) } });
    await api('/admin/launchpad/approvals/' + slug, { auth: true, body: { chain: a.chain, signature: sig, deadline: t.message.deadline } });
    log(`${a.chain}: signed ✓`);
  }
}

/** Creator: deploy the drop contract on one chain. Returns the new drop address (already reported to the Worker). */
const ONCHAIN_EXTRA = [{ name: 'storeLocal', type: 'bool' }, { name: 'rendererBase', type: 'string' }];
function factoryAbi(onchain: boolean, multi: boolean): Abi {
  if (!onchain) return F;
  const fn = multi ? 'createOmniDrop' : 'createDrop';
  const item = structuredClone((F as any[]).find(x => x.name === fn));
  item.inputs[0].components = [...item.inputs[0].components, ...ONCHAIN_EXTRA];
  const ev = (F as any[]).filter(x => x.type === 'event');
  return [item, ...ev] as Abi;
}

export async function deployOn(slug: string, k: string, onTx: (h: string) => void): Promise<Address> {
  const a = await api('/launchpad/approval/' + slug, { auth: true, savedSession: true, body: { chain: k } });
  if (a.kind === 'packs' || a.mode === 'packs') return deployPackOn(slug, k, a, onTx);
  const onchain = a.kind === 'onchain';
  const multi = a.mode === 'multichain'; const fn = multi ? 'createOmniDrop' : 'createDrop';
  const abi = factoryAbi(onchain, multi);
  const item = (abi as any[]).find(x => x.name === fn); const params = fromAbi(item.inputs[0], a.params);
  const args = [params, multi ? a.collectionId : a.salt, BigInt(a.deadline), a.signature] as const;
  const pub = readClient(k);
  if (multi && (await pub.readContract({ address: a.factory, abi: FX, functionName: 'usedSalt', args: [a.collectionId] }))) { // already created (e.g. an earlier tap landed but was not recorded)
    const impl = await pub.readContract({ address: a.factory, abi: FX, functionName: 'omniImplementation' }) as Address;
    const drop = getContractAddress({ opcode: 'CREATE2', from: a.factory, salt: a.collectionId, bytecode: `0x3d602d80600a3d3981f3363d3d373d3d3d363d73${impl.slice(2).toLowerCase()}5af43d82803e903d91602b57fd5bf3` });
    if (!(await pub.readContract({ address: a.factory, abi: FX, functionName: 'isDrop', args: [drop] }))) throw new Error('this collection ID is already used on ' + k);
    await api('/launchpad/deployed/' + slug, { auth: true, savedSession: true, body: { chain: k, address: drop } });
    return drop;
  }
  const w = await walletOn(k);
  const sim = await pub.simulateContract({ address: a.factory, abi, functionName: fn, args, account: wallet.address as Address });
  const gas = await pub.estimateContractGas({ address: a.factory, abi, functionName: fn, args, account: wallet.address as Address });
  const hash = await w.writeContract({ ...sim.request, gas: (gas * 125n) / 100n, chain: vchain(k), account: wallet.address as Address });
  onTx(hash);
  const r = await pub.waitForTransactionReceipt({ hash });
  if (r.status !== 'success') throw new Error('deploy transaction reverted');
  let drop: Address | null = null;
  for (const l of r.logs) { if (l.address.toLowerCase() !== a.factory.toLowerCase()) continue; try { const e: any = decodeEventLog({ abi, data: l.data, topics: l.topics }); if (e.eventName === 'DropCreated' || e.eventName === 'OmniDropCreated') drop = e.args.drop; } catch {} }
  if (!drop) throw new Error('no DropCreated event in the receipt');
  await api('/launchpad/deployed/' + slug, { auth: true, savedSession: true, body: { chain: k, address: drop } });
  return drop;
}

/** Collector: quote one mint. Multichain non-hub chains add the hub's CONFIRM budget (+30% buffer, unspent part claimable). */
export async function quote(multi: boolean, k: string, drop: Address, phaseId: number, qty: number, unitWei: bigint, to: Address) {
  if (!multi) return { value: unitWei * BigInt(qty), price: unitWei * BigInt(qty), lz: 0n, hubValue: 0n };
  let hubValue = 0n;
  if (k !== HUB) {
    const [cid, esc] = await Promise.all([readClient(k).readContract({ address: drop, abi: OMNI_CID, functionName: 'collectionId' }), readClient(k).readContract({ address: drop, abi: OMNI_ESC, functionName: 'escrow' }) as Promise<Address>]);
    // V1 drops (created before factory.setOmni(V2)) use the V1 escrows; V2 drops the V2 escrows (config solana.v2).
    const hubEsc = esc.toLowerCase() === String(escrowOn(k) || '').toLowerCase() ? escrowOn(HUB)! : (LP.solana?.v2?.escrows?.[HUB] as Address);
    const eid = LP.mainnet.chains[k].eid ?? LP.eids?.[k];
    hubValue = ((await readClient(HUB).readContract({ address: hubEsc, abi: ESC, functionName: 'quoteHubValue', args: [cid, eid, BigInt(qty)] })) as bigint) * 13n / 10n;
  }
  const [price, lz] = (await readClient(k).readContract({ address: drop, abi: O, functionName: 'quoteMint', args: [BigInt(phaseId), BigInt(qty), to, hubValue] })) as [bigint, bigint];
  return { value: price + lz, price, lz, hubValue };
}
// Contract errors, so a revert reads as a reason instead of a raw selector.
const MINT_ERR = parseAbi(['error IsPaused()', 'error PhaseNotActive()', 'error NotAllowlisted()', 'error WalletLimit()', 'error PhaseSoldOut()', 'error PhaseSoldOut(uint256 left)', 'error SoldOut()', 'error SoldOut(uint256 left)', 'error WrongPayment(uint256 required)', 'error BadParams()', 'error NotFinalized()']);
function mintError(e: any, qty: number): Error {
  const r = e?.walk?.((x: any) => x?.data?.errorName) || e?.cause; const n = r?.data?.errorName; const a = r?.data?.args;
  const msg: Record<string, string> = {
    WalletLimit: `That is over this wallet's mint limit for the phase (it counts mints on every chain). Lower the quantity.`,
    SoldOut: a?.[0] ? `Only ${a[0]} left. Lower the quantity.` : 'Sold out.', PhaseSoldOut: a?.[0] ? `Only ${a[0]} left in this phase. Lower the quantity.` : 'This phase is sold out.',
    PhaseNotActive: "This mint phase isn't open right now.", NotAllowlisted: 'This wallet is not on the allowlist.', IsPaused: 'Minting is paused.',
    WrongPayment: 'The price changed. Refresh the page and try again.', NotFinalized: 'The creator has not finished uploading on-chain art yet.', BadParams: qty > 50 ? 'At most 50 per transaction.' : 'The mint was rejected. Refresh the page and try again.',
  };
  return n && msg[n] ? new Error(msg[n]) : e;
}
/** Collector: price, gas and balance for one mint. Gas is estimated with the wallet's balance topped up (state override), so a
 *  short balance shows as a clear message here instead of an RPC error, and smart wallets (Coinbase) estimate like any EOA. */
export async function mintPlan(multi: boolean, k: string, drop: Address, phaseId: number, qty: number, proof: `0x${string}`[], unitWei: bigint) {
  const to = wallet.address as Address; const q = await quote(multi, k, drop, phaseId, qty, unitWei, to);
  const args: any = multi ? [to, BigInt(phaseId), BigInt(qty), proof, q.hubValue] : [to, BigInt(phaseId), BigInt(qty), proof];
  const pub = readClient(k); const abi = [...(multi ? O : D), ...MINT_ERR] as Abi;
  let est: bigint;
  try { est = await pub.estimateContractGas({ address: drop, abi, functionName: 'mint', args, value: q.value, account: to, stateOverride: [{ address: to, balance: q.value + 10n ** 21n }] }); }
  catch (e: any) { throw mintError(e, qty); }
  const [bal, gp] = await Promise.all([pub.getBalance({ address: to }), pub.getGasPrice().catch(() => 0n)]) as [bigint, bigint];
  const gas = (est * 125n) / 100n;
  return { q, args, abi, gas, bal, need: q.value + gas * gp };
}
export async function mint(multi: boolean, k: string, drop: Address, phaseId: number, qty: number, proof: `0x${string}`[], unitWei: bigint, onTx: (h: string) => void) {
  const to = wallet.address as Address; const p = await mintPlan(multi, k, drop, phaseId, qty, proof, unitWei);
  if (p.bal < p.need) { const c = (CFG.chains as any)[k]; const nat = c?.native || 'ETH'; const f = (w: bigint) => (+formatUnits(w, 18)).toLocaleString(undefined, { maximumFractionDigits: 6 });
    throw Object.assign(new Error(`Not enough ${nat} on ${c?.name || k}: this mint needs about ${f(p.need)} ${nat} (price + gas) and the wallet has ${f(p.bal)}.`), { kind: 'funds', plan: p }); }
  const pub = readClient(k); const w = await walletOn(k);
  const hash = await w.writeContract({ address: drop, abi: p.abi, functionName: 'mint', args: p.args, value: p.q.value, gas: p.gas, chain: vchain(k), account: to });
  onTx(hash); const r = await pub.waitForTransactionReceipt({ hash }); if (r.status !== 'success') throw new Error('mint reverted');
  return { hash, ...p.q };
}

// Delayed reveal (MultiSeaDrop and MultiSeaOmniDrop share these): owner-only reveal(baseURI), one tx per chain's contract.
const REV = [{ type: 'function', name: 'revealed', stateMutability: 'view', inputs: [], outputs: [{ type: 'bool' }] }, { type: 'function', name: 'metadataFrozen', stateMutability: 'view', inputs: [], outputs: [{ type: 'bool' }] },
  { type: 'function', name: 'owner', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] }, { type: 'function', name: 'reveal', stateMutability: 'nonpayable', inputs: [{ type: 'string' }], outputs: [] }] as const;
export async function revealState(k: string, addr: Address) {
  const pub = readClient(k); const [revealed, frozen, owner] = await Promise.all(['revealed', 'metadataFrozen', 'owner'].map(fn => pub.readContract({ address: addr, abi: REV, functionName: fn as any })));
  return { revealed: !!revealed, frozen: !!frozen, owner: String(owner).toLowerCase() };
}
export const storedRevealURI = (slug: string): Promise<string> => api('/launchpad/reveal-uri/' + slug, { auth: true }).then((j: any) => j.baseURI || '');
export async function revealOn(k: string, addr: Address, uri: string, onTx: (h: string) => void) {
  const pub = readClient(k); const w = await walletOn(k);
  const sim = await pub.simulateContract({ address: addr, abi: REV, functionName: 'reveal', args: [uri], account: wallet.address as Address });
  const hash = await w.writeContract({ ...sim.request, chain: vchain(k), account: wallet.address as Address }); onTx(hash);
  const r = await pub.waitForTransactionReceipt({ hash }); if (r.status !== 'success') throw new Error('reveal transaction reverted');
}

export async function setPhasesOn(k: string, addr: Address, data: `0x${string}`, onTx: (h: string) => void) {
  const pub = readClient(k); const w = await walletOn(k);
  const hash = await w.sendTransaction({ to: addr, data, chain: vchain(k), account: wallet.address as Address }); onTx(hash);
  const r = await pub.waitForTransactionReceipt({ hash }); if (r.status !== 'success') throw new Error('setPhases transaction reverted');
}

async function deployPackOn(slug: string, k: string, a: any, onTx: (h: string) => void): Promise<Address> {
  const { decodeEventLog, parseAbi } = await import('viem');
  const abi = parseAbi([
    'function createPackDrop((string name,string symbol,string packName,string packSymbol,address owner,address payout,address feeWallet,uint16 platformFeeBps,address royaltyReceiver,uint96 royaltyBps,string cardBaseURI,string packBaseURI,(string name,uint32 weight,uint32 cap)[] rarities,(uint8 rarityId,uint32 weight)[] cards,(string name,uint8 cardsPerPack,uint8 guaranteedRarity,uint32 maxPacks,uint128 price)[] tiers,(uint64 start,uint64 end,uint128 price,uint32 maxPerWallet,uint32 maxSupply,bytes32 merkleRoot)[] phases,uint32[] eids,uint32 hubEid,uint128[] prices) p, bytes32 cid, uint256 deadline, bytes sig) returns (address packs, address cards)',
    'function usedSalt(bytes32) view returns (bool)',
    'function predictPacks(bytes32) view returns (address)',
    'event PackDropCreated(address indexed packs, address indexed cards, address indexed creator, bytes32 collectionId, uint16 feeBps)',
  ]);
  const pub = readClient(k);
  if (await pub.readContract({ address: a.factory, abi, functionName: 'usedSalt', args: [a.collectionId] })) {
    const drop = await pub.readContract({ address: a.factory, abi, functionName: 'predictPacks', args: [a.collectionId] }) as Address;
    await api('/launchpad/deployed/' + slug, { auth: true, savedSession: true, body: { chain: k, address: drop } });
    return drop;
  }
  const w = await walletOn(k);
  const args = [a.params, a.collectionId, BigInt(a.deadline), a.signature] as const;
  const sim = await pub.simulateContract({ address: a.factory, abi, functionName: 'createPackDrop', args, account: wallet.address as Address });
  const gas = await pub.estimateContractGas({ address: a.factory, abi, functionName: 'createPackDrop', args, account: wallet.address as Address });
  const hash = await w.writeContract({ ...sim.request, gas: (gas * 125n) / 100n, chain: vchain(k), account: wallet.address as Address });
  onTx(hash);
  const r = await pub.waitForTransactionReceipt({ hash });
  if (r.status !== 'success') throw new Error('deploy transaction reverted');
  let drop: Address | null = null, cards: Address | null = null;
  for (const l of r.logs) {
    if (l.address.toLowerCase() !== String(a.factory).toLowerCase()) continue;
    try {
      const e: any = decodeEventLog({ abi, data: l.data, topics: l.topics });
      if (e.eventName === 'PackDropCreated') { drop = e.args.packs; cards = e.args.cards; }
    } catch {}
  }
  if (!drop) throw new Error('no PackDropCreated event in the receipt');
  await api('/launchpad/deployed/' + slug, { auth: true, savedSession: true, body: { chain: k, address: drop, cards } });
  return drop;
}


export const hubEscrowV2 = (): Address | null => (LP.solana?.v2?.escrows?.[HUB] as Address) || null;

const ESC_REFUND = parseAbi([
  'function refundOf(address who) view returns (uint256)',
  'function claimRefund(address who) external',
]);
const DROP_LIMIT_V2 = parseAbi([
  'function mintedInPhase(uint256 phaseId, bytes32 who) view returns (uint256)',
]);
const DROP_LIMIT_V1 = parseAbi([
  'function mintedInPhase(uint256 phaseId, address who) view returns (uint256)',
]);
const SPOKE_REQ = parseAbi([
  'function nextRid() view returns (uint256)',
  'function requests(uint256 rid) view returns (address to, address payer, uint32 qty, uint32 start, uint8 status, uint128 paid)',
]);

export type WalletLimitState = {
  minted: number;
  pending: number;
  pendingChains: string[];
  hubEscrow: Address | null;
};

/** Resolve which Base hub escrow (V1 or V2) a multichain drop uses. */
export async function resolveHubEscrow(chainKey: string, dropAddr: Address): Promise<{ hubEscrow: Address | null; isV1: boolean }> {
  const v1Local = String(escrowOn(chainKey) || '').toLowerCase();
  const v1Hub = escrowOn(HUB);
  const v2Hub = hubEscrowV2();
  try {
    const esc = (await readClient(chainKey).readContract({ address: dropAddr, abi: OMNI_ESC, functionName: 'escrow' })) as Address;
    if (v1Local && esc.toLowerCase() === v1Local) return { hubEscrow: v1Hub, isV1: true };
    return { hubEscrow: v2Hub || v1Hub, isV1: false };
  } catch {
    return { hubEscrow: v2Hub || v1Hub, isV1: false };
  }
}

/** Read the connected wallet's minted count (from the Base hub for omnichain drops) + in-flight Pending spoke requests. */
export async function walletMintLimitState(
  multi: boolean,
  addresses: Record<string, string>,
  phaseId: number,
  walletAddr: Address,
  selectedChain: string,
): Promise<WalletLimitState> {
  if (!multi) {
    const drop = addresses[selectedChain] as Address | undefined;
    if (!drop) return { minted: 0, pending: 0, pendingChains: [], hubEscrow: null };
    const m = (await readClient(selectedChain).readContract({
      address: drop,
      abi: DROP_LIMIT_V1,
      functionName: 'mintedInPhase',
      args: [BigInt(phaseId), walletAddr],
    })) as bigint;
    return { minted: Number(m), pending: 0, pendingChains: [], hubEscrow: null };
  }

  const hubDrop = addresses[HUB] as Address | undefined;
  const probeChain = hubDrop ? HUB : selectedChain;
  const probeDrop = (hubDrop || addresses[selectedChain]) as Address | undefined;
  const { hubEscrow, isV1 } = probeDrop
    ? await resolveHubEscrow(probeChain, probeDrop)
    : { hubEscrow: hubEscrowV2() || escrowOn(HUB), isV1: false };

  let minted = 0;
  if (hubDrop) {
    const pubHub = readClient(HUB);
    if (isV1) {
      const m = (await pubHub.readContract({
        address: hubDrop,
        abi: DROP_LIMIT_V1,
        functionName: 'mintedInPhase',
        args: [BigInt(phaseId), walletAddr],
      })) as bigint;
      minted = Number(m);
    } else {
      try {
        const m = (await pubHub.readContract({
          address: hubDrop,
          abi: DROP_LIMIT_V2,
          functionName: 'mintedInPhase',
          args: [BigInt(phaseId), pad(walletAddr, { size: 32 })],
        })) as bigint;
        minted = Number(m);
      } catch {
        const m = (await pubHub.readContract({
          address: hubDrop,
          abi: DROP_LIMIT_V1,
          functionName: 'mintedInPhase',
          args: [BigInt(phaseId), walletAddr],
        })) as bigint;
        minted = Number(m);
      }
    }
  }

  // Scan recent spoke requests (up to last 50 per deployed spoke chain) for Pending (status === 1) requests belonging to walletAddr.
  const spokes = Object.entries(addresses).filter(([k, a]) => k !== HUB && !!a) as [string, Address][];
  let pending = 0;
  const pendingChains: string[] = [];
  const whoLow = walletAddr.toLowerCase();

  await Promise.all(spokes.map(async ([k, dropAddr]) => {
    try {
      const pub = readClient(k);
      const next = (await pub.readContract({ address: dropAddr, abi: SPOKE_REQ, functionName: 'nextRid' })) as bigint;
      if (next <= 0n) return;
      const start = next > 50n ? next - 49n : 1n;
      const rids: bigint[] = [];
      for (let r = next; r >= start; r--) rids.push(r);
      let spokePending = 0;
      for (let i = 0; i < rids.length; i += 10) {
        const batch = rids.slice(i, i + 10);
        const res = await Promise.all(batch.map(rid =>
          pub.readContract({ address: dropAddr, abi: SPOKE_REQ, functionName: 'requests', args: [rid] }).catch(() => null)
        ));
        for (const row of res) {
          if (!row) continue;
          const [to, , reqQty, , status] = row as [Address, Address, number, number, number, bigint];
          if (Number(status) === 1 && String(to).toLowerCase() === whoLow) {
            spokePending += Number(reqQty);
          }
        }
      }
      if (spokePending > 0) {
        pending += spokePending;
        pendingChains.push(k);
      }
    } catch {}
  }));

  return { minted, pending, pendingChains, hubEscrow };
}

/** Read unclaimed Base hub escrow refund balance (in wei) for a wallet. */
export async function readHubRefund(escrowAddr: Address, walletAddr: Address): Promise<bigint> {
  return (await readClient(HUB).readContract({
    address: escrowAddr,
    abi: ESC_REFUND,
    functionName: 'refundOf',
    args: [walletAddr],
  })) as bigint;
}

/** Claim unclaimed Base hub escrow refund for the connected wallet (switches to Base if needed). */
export async function claimHubRefund(escrowAddr: Address, walletAddr: Address, onTx?: (h: `0x${string}`) => void): Promise<`0x${string}`> {
  const pub = readClient(HUB);
  const bal = await readHubRefund(escrowAddr, walletAddr);
  if (bal <= 0n) throw new Error('No unclaimed refund remaining on Base.');
  const w = await walletOn(HUB);
  const sim = await pub.simulateContract({
    address: escrowAddr,
    abi: ESC_REFUND,
    functionName: 'claimRefund',
    args: [walletAddr],
    account: walletAddr,
  });
  const est = await pub.estimateContractGas({
    address: escrowAddr,
    abi: ESC_REFUND,
    functionName: 'claimRefund',
    args: [walletAddr],
    account: walletAddr,
  });
  const hash = await w.writeContract({
    ...sim.request,
    gas: (est * 125n) / 100n,
    chain: vchain(HUB),
    account: walletAddr,
  });
  onTx?.(hash);
  const r = await pub.waitForTransactionReceipt({ hash });
  if (r.status !== 'success') throw new Error('Refund claim transaction reverted.');
  return hash;
}
