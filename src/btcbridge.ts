// MultiSea Bitcoin (Ordinals) bridge, browser side. UNAUDITED. Everything here stays hidden until config/btcbridge.json
// has factories.<chain> AND coordinatorApi.<chain> set (empty = no button, no tab, no chip change). See contracts/src/btcbridge.
import { createWalletClient, custom, parseAbi, keccak256, encodeAbiParameters, toBytes, sha256, type Hex } from 'viem';
import CFG from '../config/btcbridge.json';
import { wallet, readClient, vchain, ensureChain } from './wallet';

export const FACTORY_ABI = parseAbi([
  'function gatewayOf(address) view returns (address)',
  'function setupFeeWei() view returns (uint256)',
  'function minLockFeeWei() view returns (uint256)',
  'function activeKeyset() view returns (uint256)',
  'struct Keyset { bytes32[3] btcKeys; address[3] attesters; bytes32 backupKey; uint16 recoveryDelay; uint64 activeAt; bool revoked; }',
  'function keyset(uint256) view returns (Keyset)',
  'function createGateway(address nft, bytes32 inscriptionRoot, uint32 capOut, uint32 capIn) payable returns (address)',
]);
export const GATEWAY_ABI = parseAbi([
  'struct Token { uint8 loc; uint8 prevLoc; uint64 since; uint32 escrowKeyset; address escrowWallet; bytes32 escrowTxid; uint256 activeLock; bytes32 inscriptionHash; }',
  'function tokenState(uint256) view returns (Token)',
  'function inscriptionOf(uint256) view returns (string)',
  'function inscriptionRoot() view returns (bytes32)',
  'function pausedOut() view returns (bool)',
  'function pausedIn() view returns (bool)',
  'function lock(uint256 tokenId, string btcAddress) payable returns (uint256)',
  'function isDepositProgram(uint256 keysetId, address wallet, bytes32 program) view returns (bool)',
]);
const NFT_ABI = parseAbi(['function approve(address,uint256)', 'function getApproved(uint256) view returns (address)', 'function isApprovedForAll(address,address) view returns (bool)']);

export const BTC_CHAINS = ['ethereum', 'base', 'bnb', 'robinhood', 'apechain'] as const; // Abstract excluded; keep in sync with btcbridgeflag.ts
export const factoryOf = (chain: string): Hex | '' => ((CFG.factories as Record<string, string>)[chain] || '') as Hex | '';
export const apiBase = (chain: string) => (((CFG.coordinatorApi as Record<string, string>)[chain]) || '').replace(/\/$/, '');
export const btcBridgeConfigured = (chain: string) => !!factoryOf(chain) && !!apiBase(chain) && (BTC_CHAINS as readonly string[]).includes(chain);
export const homeDep = <D extends { chain: string; address: string; original?: boolean }>(deps: D[]) => deps.find(d => d.original) || deps[0];
export const LOC = ['On this chain', 'Locked, waiting for Bitcoin', 'On Bitcoin', 'On this chain (ordinal in escrow)'] as const;
const ZERO = '0x0000000000000000000000000000000000000000';

export async function gatewayFor(chain: string, nft: string): Promise<Hex | null> {
  const f = factoryOf(chain); if (!f) return null;
  try { const g = await readClient(chain).readContract({ address: f, abi: FACTORY_ABI, functionName: 'gatewayOf', args: [nft as Hex] }) as Hex; return g && g !== ZERO ? g : null; }
  catch { return null; }
}

function wc(chain: string) { return createWalletClient({ chain: vchain(chain), transport: custom(wallet.provider) }); }
function me(): Hex { if (!wallet.address || !wallet.provider) throw new Error('Connect your wallet first.'); return wallet.address as Hex; }

/** Founder: one signature deploys this collection's gateway on its home chain; the founder pays the setup fee + gas. */
export async function enableGateway(chain: string, nft: string): Promise<Hex> {
  const f = factoryOf(chain); if (!f) throw new Error('Bitcoin bridge is not live on this chain yet.');
  const a = me(); await ensureChain(chain);
  const pc = readClient(chain);
  const fee = await pc.readContract({ address: f, abi: FACTORY_ABI, functionName: 'setupFeeWei' }) as bigint;
  const h = await wc(chain).writeContract({ account: a, address: f, abi: FACTORY_ABI, functionName: 'createGateway', args: [nft as Hex, `0x${'00'.repeat(32)}`, 50, 50], value: fee, chain: vchain(chain) });
  const rc = await pc.waitForTransactionReceipt({ hash: h, timeout: 180_000 });
  if (rc.status !== 'success') throw new Error('Enable transaction reverted.');
  const g = await gatewayFor(chain, nft); if (!g) throw new Error('Gateway not found after the transaction. Check the explorer.');
  return g;
}

/** BTC network fee the holder pays with the lock (quoted by the coordinator, never below the on-chain floor). */
export async function quoteWei(chain: string, gw: Hex, tokenId: bigint): Promise<bigint> {
  const f = factoryOf(chain) as Hex;
  const floor = await readClient(chain).readContract({ address: f, abi: FACTORY_ABI, functionName: 'minLockFeeWei' }) as bigint;
  const r = await fetch(`${apiBase(chain)}/v1/quote?gateway=${gw}&tokenId=${tokenId}`).then(x => x.ok ? x.json() : null).catch(() => null);
  const q = r?.wei ? BigInt(r.wei) : 0n;
  if (!q) throw new Error("Couldn't get a Bitcoin fee quote right now. Try again in a minute.");
  return q > floor ? q : floor;
}

export function isTaproot(addr: string) { return /^(bc1p[02-9ac-hj-np-z]{58})$/.test(addr.trim().toLowerCase()); }

/** Holder: lock the NFT and receive its ordinal at a taproot (bc1p…) address. */
export async function lockToBtc(chain: string, gw: Hex, nft: string, tokenId: bigint, btcAddress: string, feeWei: bigint) {
  const a = me(); await ensureChain(chain);
  if (!isTaproot(btcAddress)) throw new Error('Use a Bitcoin taproot address (starts with bc1p).');
  const pc = readClient(chain);
  const [ap, all] = await Promise.all([
    pc.readContract({ address: nft as Hex, abi: NFT_ABI, functionName: 'getApproved', args: [tokenId] }).catch(() => ZERO),
    pc.readContract({ address: nft as Hex, abi: NFT_ABI, functionName: 'isApprovedForAll', args: [a, gw] }).catch(() => false),
  ]);
  if (String(ap).toLowerCase() !== gw.toLowerCase() && !all) {
    const h = await wc(chain).writeContract({ account: a, address: nft as Hex, abi: NFT_ABI, functionName: 'approve', args: [gw, tokenId], chain: vchain(chain) });
    await pc.waitForTransactionReceipt({ hash: h, timeout: 180_000 });
  }
  const h = await wc(chain).writeContract({ account: a, address: gw, abi: GATEWAY_ABI, functionName: 'lock', args: [tokenId, btcAddress.trim()], value: feeWei, chain: vchain(chain) });
  const rc = await pc.waitForTransactionReceipt({ hash: h, timeout: 180_000 });
  if (rc.status !== 'success') throw new Error('Lock transaction reverted.');
  return h;
}

// ---- deposit address (BTC -> EVM): computed in the browser from the on-chain signer keys, then checked by the gateway ----
const NUMS = '50929b74c1a04954b78b4b6035e97a5e078a5a0f28ec96d547bfee9ace803ac0';
const DEPOSIT_TAG = keccak256(toBytes('MultiSea BTC bridge deposit v1'));
const hx = (h: string) => h.replace(/^0x/, '');

// BIP-341 tagged hash / tap tree, plus a small bech32m encoder (BIP-350), so no Buffer polyfill is needed in the browser.
const B = (h: string) => Uint8Array.from(hx(h).toLowerCase().match(/../g)!.map(b => parseInt(b, 16)));
const H = (u: Uint8Array) => Array.from(u, b => b.toString(16).padStart(2, '0')).join('');
const cat = (...a: Uint8Array[]) => { const o = new Uint8Array(a.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of a) { o.set(x, i); i += x.length; } return o; };
const tagged = (tag: string, m: Uint8Array) => { const t = B(sha256(toBytes(tag))); return B(sha256(cat(t, t, m))); };
const leafHash = (script: Uint8Array) => tagged('TapLeaf', cat(Uint8Array.of(0xc0, script.length), script)); // both leaves < 253 bytes
function bech32m(hrp: string, program: Uint8Array) {
  const CH = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
  const poly = (v: number[]) => { let c = 1; for (const x of v) { const b = c >> 25; c = ((c & 0x1ffffff) << 5) ^ x; for (let i = 0; i < 5; i++) if ((b >> i) & 1) c ^= [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3][i]; } return c; };
  const d = [1]; let acc = 0, bits = 0; for (const x of program) { acc = (acc << 8) | x; bits += 8; while (bits >= 5) { bits -= 5; d.push((acc >> bits) & 31); } } if (bits) d.push((acc << (5 - bits)) & 31);
  const hv = [...hrp].map(c => c.charCodeAt(0) >> 5).concat([0], [...hrp].map(c => c.charCodeAt(0) & 31));
  const m = poly([...hv, ...d, 0, 0, 0, 0, 0, 0]) ^ 0x2bc830a3;
  return hrp + '1' + [...d, ...[0, 1, 2, 3, 4, 5].map(i => (m >> (5 * (5 - i))) & 31)].map(x => CH[x]).join('');
}

/** Pure derivation (same as BtcTaproot.sol / services/btc-bridge-signer/src/taproot.ts). Returns address + 32-byte program. */
export async function buildDepositAddress(k: { btcKeys: readonly string[]; backupKey: string; recoveryDelay: number }, chainId: number, gw: string, owner: string, regtest = false) {
  const ecc = await import('@bitcoinerlab/secp256k1');
  const commitment = keccak256(encodeAbiParameters([{ type: 'bytes32' }, { type: 'uint256' }, { type: 'address' }, { type: 'address' }],
    [DEPOSIT_TAG, BigInt(chainId), gw as Hex, owner as Hex]));
  const ms = `20${hx(commitment)}75` + `20${hx(k.btcKeys[0])}ac` + `20${hx(k.btcKeys[1])}ba` + `20${hx(k.btcKeys[2])}ba` + '529c';
  const d = Number(k.recoveryDelay);
  const rec = `02${(d & 0xff).toString(16).padStart(2, '0')}${(d >> 8).toString(16).padStart(2, '0')}b275` + `20${hx(k.backupKey)}ac`;
  const [la, lb] = [leafHash(B(ms)), leafHash(B(rec))];
  const root = H(la) < H(lb) ? tagged('TapBranch', cat(la, lb)) : tagged('TapBranch', cat(lb, la));
  const internal = B(NUMS);
  const tw = ecc.xOnlyPointAddTweak(internal, tagged('TapTweak', cat(internal, root)));
  if (!tw) throw new Error('taproot tweak failed');
  const program = ('0x' + H(tw.xOnlyPubkey)) as Hex;
  return { address: bech32m(regtest ? 'bcrt' : 'bc', tw.xOnlyPubkey), program };
}

/** The escrow address (2-of-3 MultiSea signers) whose deposits pay out to `owner` on this chain. Any later holder of the
 *  NFT can bring the same ordinal back out; the address only decides who receives the NFT on the way in. */
export async function depositAddress(chain: string, gw: Hex, owner: string): Promise<string> {
  const f = factoryOf(chain) as Hex; const pc = readClient(chain);
  const ks = await pc.readContract({ address: f, abi: FACTORY_ABI, functionName: 'activeKeyset' }) as bigint;
  const k = await pc.readContract({ address: f, abi: FACTORY_ABI, functionName: 'keyset', args: [ks] }) as any;
  const { address, program } = await buildDepositAddress(k, vchain(chain).id, gw, owner);
  const ok = await pc.readContract({ address: gw, abi: GATEWAY_ABI, functionName: 'isDepositProgram', args: [ks, owner as Hex, program] });
  if (!ok) throw new Error('Deposit address check failed on-chain. Do not send anything; contact MultiSea.');
  return address;
}

/** After the holder sent the ordinal, tell the coordinator to watch the tx (it claims after 3 Bitcoin confirmations). */
export async function notifyDeposit(chain: string, gw: Hex, owner: string, txid: string) {
  if (!/^[0-9a-f]{64}$/i.test(txid.trim())) throw new Error('Paste the Bitcoin transaction id (64 hex characters).');
  const r = await fetch(`${apiBase(chain)}/v1/notify-deposit`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ gateway: gw, wallet: owner, txid: txid.trim().toLowerCase() }) });
  if (!r.ok) throw new Error((await r.json().catch(() => ({})))?.error || 'Could not register the deposit.');
}
