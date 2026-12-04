import { keccak256, toBytes, type Hex } from "viem";
import { hex } from "@scure/base";
import { readFileSync, existsSync } from "node:fs";
import { decodeReveal, type Net } from "../../ordinals-delivery/src/btc/inscribe.js";
import { FACTORY_ABI, GATEWAY_ABI, NFT_ABI, type Evm } from "./evm.js";
import type { Btc } from "./btc.js";
import type { Ord } from "./indexer.js";
import type { Config } from "./config.js";
import { tokenArt } from "./content.js";
import { depositPayment, type Keyset } from "./taproot.js";
import { buildTree } from "./merkle.js";
import type { Escrow } from "./escrowtx.js";

export type Ctx = { cfg: Config; evm: Evm; btc: Btc; ord: Ord; net: Net; now?: () => number; weiPerSat: () => Promise<bigint> };

const strip = (h: string) => h.replace(/^0x/, "").toLowerCase();

/** Reads are taken `confirmations` blocks behind head so a reorged lock never gets signed. */
async function safeBlock(c: Ctx) { const h = await c.evm.pub.getBlockNumber(); return h > c.cfg.evm.confirmations ? h - c.cfg.evm.confirmations : 0n; }

async function read<T = any>(c: Ctx, address: Hex, abi: any, functionName: string, args: any[] = [], blockNumber?: bigint): Promise<T> {
  return c.evm.pub.readContract({ address, abi, functionName, args, ...(blockNumber !== undefined ? { blockNumber } : {}) }) as Promise<T>;
}

export async function assertGateway(c: Ctx, gw: Hex) {
  if (!(await read<boolean>(c, c.cfg.evm.factory, FACTORY_ABI, "isGateway", [gw]))) throw new Error("not a MultiSea BTC gateway");
}

export async function keysetOf(c: Ctx, id: bigint): Promise<Keyset> {
  const k = await read<any>(c, c.cfg.evm.factory, FACTORY_ABI, "keyset", [id]);
  return { btcKeys: k.btcKeys.map(strip), attesters: k.attesters, backupKey: strip(k.backupKey), recoveryDelay: Number(k.recoveryDelay) };
}

export async function lockAndToken(c: Ctx, gw: Hex, lockId: bigint, blockNumber?: bigint) {
  const l = await read<any>(c, gw, GATEWAY_ABI, "getLock", [lockId], blockNumber);
  const t = await read<any>(c, gw, GATEWAY_ABI, "tokenState", [l.tokenId], blockNumber);
  return { l, t };
}

export async function artFor(c: Ctx, gw: Hex, tokenId: bigint) {
  const nft = await read<Hex>(c, gw, GATEWAY_ABI, "nft");
  const uri = await read<string>(c, nft, NFT_ABI, "tokenURI", [tokenId]);
  return tokenArt(uri, { ipfsGateway: c.cfg.signer.ipfsGateway, maxBytes: c.cfg.signer.maxContentBytes });
}

/** Rough vsizes: inscription commit+reveal (content/4 + overhead) or escrow release. */
export const inscribeVsize = (bytes: number) => 160 + 140 + Math.ceil(bytes / 4) + 40;
export const RELEASE_VSIZE = 270;

export async function requiredWei(c: Ctx, sats: bigint) { return sats * (await c.weiPerSat()); }

async function assertFeeCovers(c: Ctx, paidWei: bigint, vsize: number) {
  const rate = Math.min(await c.btc.feeRate(), c.cfg.btc.maxFeeRate);
  const sats = BigInt(Math.ceil(vsize * rate)) + c.cfg.btc.postageSats;
  const need = await requiredWei(c, sats);
  if (paidWei * 100n < need * BigInt(100 - c.cfg.price.feeTolerancePct)) throw new Error(`lock fee ${paidWei} wei below BTC cost ${need} wei (${sats} sats at ${rate} sat/vB)`);
}

export async function escrowOf(c: Ctx, gw: Hex, t: any): Promise<Escrow> {
  const txid = strip(t.escrowTxid);
  const out = await c.btc.txOut(txid, 0);
  if (!out) throw new Error(`escrow UTXO ${txid}:0 is spent or unknown`);
  return { txid, value: out.value, ks: await keysetOf(c, BigInt(t.escrowKeyset)), chainId: c.evm.chainId, gateway: gw, wallet: t.escrowWallet };
}

// ---------------------------------------------------------------------------------------------------------------
/** 1) Commit to a release (Locked -> Releasing). After this the holder cannot refund, so be strict. */
export async function checkReleasing(c: Ctx, gw: Hex, lockId: bigint) {
  await assertGateway(c, gw);
  const bn = await safeBlock(c);
  const { l, t } = await lockAndToken(c, gw, lockId, bn);
  if (Number(l.status) !== 1) throw new Error(`lock ${lockId} not Locked`);
  if (Number(t.loc) !== 1 || BigInt(t.activeLock) !== lockId) throw new Error("token not locked by this lock");
  const now = c.now?.() ?? Math.floor(Date.now() / 1000);
  if (Number(l.deadline) - now < c.cfg.signer.releaseSafetySecs) throw new Error("too close to the lock deadline; let the holder refund");
  if (l.firstUse) {
    const art = await artFor(c, gw, l.tokenId);
    await assertFeeCovers(c, l.fee, inscribeVsize(art.body.length));
  } else {
    const e = await escrowOf(c, gw, t);
    const ins = await read<string>(c, gw, GATEWAY_ABI, "inscriptionOf", [l.tokenId]);
    const at = await c.ord.inscriptionsAt(e.txid, 0);
    if (at.length !== 1 || at[0] !== ins) throw new Error(`escrow output holds ${JSON.stringify(at)}, expected ${ins}`);
    await assertFeeCovers(c, l.fee, RELEASE_VSIZE);
  }
  return { message: { lockId, tokenId: BigInt(l.tokenId), program: l.program as Hex }, primaryType: "Releasing" as const };
}

/** 2) Co-sign the BTC release of an escrowed ordinal (only after the lock is Releasing on-chain). */
export async function checkSignRelease(c: Ctx, gw: Hex, lockId: bigint) {
  await assertGateway(c, gw);
  const { l, t } = await lockAndToken(c, gw, lockId, await safeBlock(c));
  if (Number(l.status) !== 2 || l.firstUse) throw new Error("lock is not an escrow release in Releasing");
  return { e: await escrowOf(c, gw, t), dest: l.btcAddress as string };
}

/** 3) Attest the BTC tx that delivered the ordinal to the locker. */
export async function checkReleased(c: Ctx, gw: Hex, lockId: bigint, btcTxid: string, inscriptionId: string) {
  await assertGateway(c, gw);
  const { l, t } = await lockAndToken(c, gw, lockId, await safeBlock(c));
  if (Number(l.status) !== 2) throw new Error("lock not Releasing");
  const tx = await c.btc.rawTx(btcTxid);
  if (!tx) throw new Error("tx not found");
  if (tx.confirmations < c.cfg.btc.minConfs) throw new Error(`only ${tx.confirmations}/${c.cfg.btc.minConfs} confirmations`);
  if (strip(tx.vout[0].scriptPubKey.hex) !== "5120" + strip(l.program)) throw new Error("output 0 does not pay the locker");
  await c.ord.waitHeight((await c.btc.call("getblockcount")) as number);
  const at = await c.ord.inscriptionsAt(btcTxid, 0);
  if (l.firstUse) {
    if (inscriptionId !== `${btcTxid}i0`) throw new Error("first inscription id must be <revealTxid>i0");
    const d = decodeReveal(tx.hex, c.net);
    const art = await artFor(c, gw, l.tokenId);
    const ins = d.inscriptions[0];
    if (d.inscriptions.length !== 1 || ins.tags.contentType !== art.contentType || hex.encode(ins.body) !== hex.encode(art.body))
      throw new Error("inscription content is not this token's art");
    if (!at.includes(inscriptionId)) throw new Error("ord does not see the inscription in output 0");
  } else {
    const ins = await read<string>(c, gw, GATEWAY_ABI, "inscriptionOf", [l.tokenId]);
    if (ins !== inscriptionId) throw new Error("inscription mismatch");
    if (tx.vin[0].txid !== strip(t.escrowTxid) || tx.vin[0].vout !== 0) throw new Error("tx does not spend the escrow UTXO");
    if (!at.includes(inscriptionId)) throw new Error("ord: ordinal did not land in output 0");
  }
  return { message: { lockId, btcTxid: ("0x" + btcTxid) as Hex, inscriptionIdHash: keccak256(toBytes(inscriptionId)) }, primaryType: "Released" as const };
}

/** 4) Attest a BTC -> EVM deposit: the ordinal of `tokenId` sits alone in output 0, which pays `wallet`'s escrow address. */
export async function checkDeposit(c: Ctx, gw: Hex, wallet: Hex, keysetId: bigint, btcTxid: string) {
  await assertGateway(c, gw);
  if (!(await read<boolean>(c, c.cfg.evm.factory, FACTORY_ABI, "keysetAcceptsDeposits", [keysetId]))) throw new Error("keyset closed for deposits");
  if (await read<boolean>(c, gw, GATEWAY_ABI, "usedBtcTx", ["0x" + btcTxid])) throw new Error("deposit already claimed");
  const tx = await c.btc.rawTx(btcTxid);
  if (!tx) throw new Error("tx not found");
  if (tx.confirmations < c.cfg.btc.minConfs) throw new Error(`only ${tx.confirmations}/${c.cfg.btc.minConfs} confirmations`);
  const ks = await keysetOf(c, keysetId);
  const d = depositPayment(ks, c.evm.chainId, gw, wallet, c.net);
  if (strip(tx.vout[0].scriptPubKey.hex) !== hex.encode(d.pay.script)) throw new Error("output 0 is not this wallet's deposit address");
  await c.ord.waitHeight((await c.btc.call("getblockcount")) as number);
  const at = await c.ord.inscriptionsAt(btcTxid, 0);
  if (at.length !== 1) throw new Error(`deposit output must hold exactly one inscription, has ${at.length}`);
  const inscriptionId = at[0];
  const ih = keccak256(toBytes(inscriptionId));
  let tokenId: bigint; let merkleProof: Hex[] = [];
  const t1 = BigInt(await read<bigint>(c, gw, GATEWAY_ABI, "tokenOfInscription", [ih]));
  if (t1 > 0n) {
    tokenId = t1 - 1n;
    const t = await read<any>(c, gw, GATEWAY_ABI, "tokenState", [tokenId]);
    if (Number(t.loc) !== 2) throw new Error("token is not on Bitcoin");
  } else {
    const root = await read<Hex>(c, gw, GATEWAY_ABI, "inscriptionRoot");
    const file = `${c.cfg.signer.inscriptionLists}/${gw.toLowerCase()}.json`;
    if (/^0x0+$/.test(root) || !c.cfg.signer.inscriptionLists || !existsSync(file)) throw new Error("unknown inscription for this collection");
    const items = (JSON.parse(readFileSync(file, "utf8")) as { tokenId: string; inscriptionId: string }[]).map((i) => ({ tokenId: BigInt(i.tokenId), inscriptionId: i.inscriptionId }));
    const tree = buildTree(items);
    if (tree.root.toLowerCase() !== root.toLowerCase()) throw new Error("local inscription list does not match the on-chain root");
    const idx = tree.find(inscriptionId);
    if (idx < 0) throw new Error("inscription not in this collection's list");
    tokenId = items[idx].tokenId; merkleProof = tree.proof(idx);
    const t = await read<any>(c, gw, GATEWAY_ABI, "tokenState", [tokenId]);
    if (Number(t.loc) !== 0) throw new Error("token already registered");
  }
  return { message: { tokenId, wallet, keysetId, btcTxid: ("0x" + btcTxid) as Hex, inscriptionIdHash: ih }, primaryType: "Deposit" as const,
           inscriptionId, merkleProof };
}
