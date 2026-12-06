// Local end-to-end for bridge mirrors (MultiSeaFactoryV5 + MultiSeaEscrowV3 + MultiSeaSolanaGateway on anvil <-> the MultiSea
// Solana program on solana-test-validator with the real LayerZero Solana endpoint, simple message lib and Metaplex Core).
// The relayer plays DVN + executor (Solana: the executor's LzReceiveTypesV2 plan from LayerZero's SDK).
// Covers: creator registers the Solana side (lister's EVM signature, creator pays), EVM -> Solana mint, Solana -> EVM lock,
// EVM -> Solana re-release of the same NFT (no new mint), transfer to a second Solana wallet then back, token id 0.
// Run: NO_RUN=1 solana/e2e/run.sh && npx tsx solana/e2e/mirror.ts   (or E2E=mirror.ts solana/e2e/run.sh)
import { Connection, Keypair, PublicKey, Transaction, TransactionInstruction, ComputeBudgetProgram, sendAndConfirmTransaction, LAMPORTS_PER_SOL } from "@solana/web3.js";
import { EndpointProgram, SimpleMessageLibProgram, extractSentPacketEventByTxHash } from "@layerzerolabs/lz-solana-sdk-v2";
import { PacketV1Codec } from "@layerzerolabs/lz-v2-utilities";
import { ethers } from "ethers";
import { readFileSync } from "node:fs";
import * as O from "../../src/solanaomni.ts";
import { v2Plan } from "./lzv2";

const OUT = new URL("../../contracts/out/", import.meta.url).pathname;
const art = (f: string, c: string) => JSON.parse(readFileSync(`${OUT}${f}/${c}.json`, "utf8"));
const EVM_EID = 40245, SOL_EID = 40168;
const SIMPLE = new PublicKey("6GsmxMTHAAiFKfemuM4zBjumTjNSX5CAiw4xSSXM2Toy");
const FEE_EVM = "0x25411039F77529A543344603bD8acdd65fABA4d0";
const conn = new Connection("http://127.0.0.1:8899", "confirmed");
const evm = new ethers.JsonRpcProvider("http://127.0.0.1:8545");
// anvil's public, deterministic test accounts (local chain only)
const ANVIL = ["0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80", "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
  "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6", "0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a"];
const [deployer, alice, bob, mallory] = ANVIL.map((k) => new ethers.NonceManager(new ethers.Wallet(k, evm)));
const aliceKey = new ethers.SigningKey(ANVIL[1]), malloryKey = new ethers.SigningKey(ANVIL[3]);
const aliceAddr = new ethers.Wallet(ANVIL[1]).address, bobAddr = new ethers.Wallet(ANVIL[2]).address;

const admin = Keypair.generate(), creator = Keypair.generate(), solA = Keypair.generate(), solB = Keypair.generate(), solC = Keypair.generate(), solFee = Keypair.generate(), executor = Keypair.generate();
const endpoint = new EndpointProgram.Endpoint(O.LZ_ENDPOINT_ID);
const simple = new SimpleMessageLibProgram.SimpleMessageLib(SIMPLE);
const store = O.storePda();
const results: [string, boolean, string][] = [];
const check = (name: string, ok: boolean, detail = "") => { results.push([name, ok, detail]); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  (" + detail + ")" : ""}`); };
const sol = async (ixs: any[], signers: Keypair[], cu = 400_000) => sendAndConfirmTransaction(conn, new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: cu }), ...ixs), signers, { commitment: "confirmed" });
const fails = async (f: () => Promise<any>) => { try { await f(); return false; } catch { return true; } };
async function deploy(f: string, c: string, ...args: any[]) {
  const a = art(f, c); const k = await new ethers.ContractFactory(a.abi, a.bytecode.object, deployer).deploy(...args); await k.waitForDeployment(); return k as any;
}
const b32 = (pk: PublicKey) => ethers.hexlify(pk.toBytes());
const ownerOf = async (cid: string, id: number) => O.coreAssetOwner((await conn.getAccountInfo(O.assetPda(cid, id)))!.data)!;
/** Core CollectionV1: key | update_authority | name | uri | num_minted u32 | current_size u32 */
async function collectionCounts(cid: string) {
  const d = (await conn.getAccountInfo(O.collectionPda(cid)))!.data; let o = 33;
  const n = d.readUInt32LE(o); o += 4 + n; const u = d.readUInt32LE(o); o += 4 + u;
  return { minted: d.readUInt32LE(o), size: d.readUInt32LE(o + 4) };
}
function TransferV1(asset: PublicKey, col: PublicKey, owner: PublicKey, to: PublicKey) {
  const k = (pubkey: PublicKey, w = false, s = false) => ({ pubkey, isWritable: w, isSigner: s });
  return new TransactionInstruction({ programId: O.MPL_CORE_ID, keys: [k(asset, true), k(col), k(owner, true, true), k(owner, false, true), k(to), k(O.MPL_CORE_ID), k(O.MPL_CORE_ID)], data: Buffer.from([14, 0]) });
}

// ------------------------------------------------------------------ relay (DVN + executor)
let epEvm: any, libEvm: any, lastCu = 0, lastExecCost = 0;
async function evmToSol(rcpt: any) {
  const topic = epEvm.interface.getEvent("PacketSent").topicHash; let n = 0;
  for (const l of rcpt.logs.filter((l: any) => l.topics[0] === topic)) {
    const ev = epEvm.interface.parseLog(l); const enc = ethers.getBytes(ev.args.encodedPayload); const p = PacketV1Codec.fromBytes(enc);
    if (p.dstEid() !== SOL_EID) continue;
    const init = await endpoint.initVerify(conn, admin.publicKey, new PublicKey(ethers.getBytes(p.sender())), store, p.srcEid(), p.nonce().toString());
    await sol([init, simple.validatePacket(conn, O.LZ_ENDPOINT_ID, admin.publicKey, enc)], [admin]);
    const v2 = await v2Plan(conn.rpcEndpoint, executor.publicKey, store, O.OMNI_PROGRAM_ID, { srcEid: p.srcEid(), sender: ethers.getBytes(p.sender()), nonce: BigInt(p.nonce()), guid: ethers.getBytes(p.guid()), message: ethers.getBytes(p.message()) });
    const before = await conn.getBalance(executor.publicKey);
    const sig = await sol(v2.ixs, [executor], 1_400_000);
    lastExecCost = before - (await conn.getBalance(executor.publicKey));
    lastCu = (await conn.getTransaction(sig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 }))?.meta?.computeUnitsConsumed || 0;
    n++;
  }
  return n;
}
async function solToEvm(sig: string) {
  const evs = (await extractSentPacketEventByTxHash(conn, O.LZ_ENDPOINT_ID, sig, "confirmed")) || []; const out: any[] = [];
  for (const e of evs) {
    const p = PacketV1Codec.fromBytes(e.encodedPacket);
    await (await libEvm.validatePacket(e.encodedPacket)).wait();
    out.push({ p, r: await (await epEvm.lzReceive({ srcEid: p.srcEid(), sender: p.sender(), nonce: BigInt(p.nonce()) }, ethers.getAddress("0x" + p.receiver().slice(-40)), p.guid(), p.message(), "0x", { gasLimit: 8_000_000 })).wait() });
  }
  return out;
}

async function main() {
  for (const k of [admin, creator, solA, solB, solC, executor]) await conn.confirmTransaction(await conn.requestAirdrop(k.publicKey, 20 * LAMPORTS_PER_SOL));
  await conn.confirmTransaction(await conn.requestAirdrop(solFee.publicKey, LAMPORTS_PER_SOL));

  // ---------------- EVM (anvil, eid 40245): endpoint + ULN-like lib, FactoryV5 + deployers + gateway
  epEvm = await deploy("E2eMessageLib.sol", "E2eEndpoint", EVM_EID, await deployer.getAddress());
  libEvm = await deploy("E2eUlnLib.sol", "E2eUlnLib", await epEvm.getAddress());
  const lib = await libEvm.getAddress();
  for (const t of [() => epEvm.registerLibrary(lib), () => epEvm.setDefaultSendLibrary(SOL_EID, lib), () => epEvm.setDefaultReceiveLibrary(SOL_EID, lib, 0)]) await (await t()).wait();
  const feed = await deploy("SolanaGateway.t.sol", "FeedG");
  const fac = await deploy("MultiSeaFactoryV5.sol", "MultiSeaFactoryV5", await epEvm.getAddress(), await deployer.getAddress(), ethers.ZeroAddress, FEE_EVM, await feed.getAddress(), 3600, 6);
  const facA = await fac.getAddress();
  const gw = await deploy("MultiSeaSolanaGateway.sol", "MultiSeaSolanaGateway", await epEvm.getAddress(), await deployer.getAddress(), SOL_EID, facA);
  const gwA = await gw.getAddress();
  const dvns = [ethers.Wallet.createRandom().address, ethers.Wallet.createRandom().address].sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1));
  for (const t of [() => fac.setEscrowDeployer(deploy("EscrowDeployerV3.sol", "EscrowDeployerV3", facA).then((d) => d.getAddress())),
    () => fac.setMirrorDeployer(deploy("MultiSeaMirrorDeployer.sol", "MultiSeaMirrorDeployer", facA).then((d) => d.getAddress())),
    () => fac.setGasCosts([0, SOL_EID], [ethers.parseEther("0.001"), 1n]), // local Solana eid 40168 (mainnet 30168 is free in listingFee)
    () => gw.wire(b32(store), lib, lib, FEE_EVM, dvns, 1, 1), () => fac.setSolanaGateway(gwA)]) await (await t()).wait();
  check("gateway wired: 2 required DVNs both ways (read back from the endpoint)", (await gw.routeDvns(true)) === 2n && (await gw.routeDvns(false)) === 2n);

  // ---------------- Solana (local validator, eid 40168): endpoint + simple lib + store + gateway path
  await sol([endpoint.initEndpoint(SOL_EID, admin.publicKey, admin.publicKey), endpoint.registerLibrary(admin.publicKey, SIMPLE),
    simple.initSimpleMessageLib(O.LZ_ENDPOINT_ID, admin.publicKey, admin.publicKey, SOL_EID, 5000)], [admin]);
  await sol([simple.setWhitelistCaller(admin.publicKey, admin.publicKey), await endpoint.setDefaultSendLibrary(conn, admin.publicKey, SIMPLE, EVM_EID),
    await endpoint.setDefaultReceiveLibrary(conn, admin.publicKey, SIMPLE, EVM_EID)], [admin]);
  await sol([O.initStoreIx({ payer: admin.publicKey, admin: admin.publicKey, localEid: SOL_EID, approver: ethers.ZeroAddress, feeRecipient: solFee.publicKey,
    feeBps: 50, moveFee: 1_000_000n, registerAccounts: endpoint.getRegisterOappIxAccountMetaForCPI(admin.publicKey, store) })], [admin]);
  const gw32 = ethers.getBytes(ethers.zeroPadValue(gwA, 32));
  const dummyEscrow = ethers.getBytes(ethers.zeroPadValue("0x000000000000000000000000000000000000e5c0", 32));
  await sol([O.setPeerIx(admin.publicKey, EVM_EID, dummyEscrow), O.setGatewayIx(admin.publicKey, EVM_EID, gw32), endpoint.initSendLibrary(admin.publicKey, store, EVM_EID),
    endpoint.initReceiveLibrary(admin.publicKey, store, EVM_EID), endpoint.initOAppNonce(admin.publicKey, EVM_EID, store, gw32), endpoint.initOAppConfig(admin.publicKey, simple as any, admin.publicKey, store, EVM_EID)], [admin]);
  const g = O.decodeGateway((await conn.getAccountInfo(O.gatewayPda(EVM_EID)))!.data);
  check("set_gateway: the chain's gateway recorded (admin only)", g.eid === EVM_EID && ethers.hexlify(g.address) === ethers.hexlify(gw32)
    && await fails(() => sol([O.setGatewayIx(creator.publicKey, EVM_EID, gw32)], [creator])));

  // ---------------- listing on EVM with Solana as a mirror chain
  const nft = await new ethers.ContractFactory(art("SolanaGateway.t.sol", "NftG").abi, art("SolanaGateway.t.sol", "NftG").bytecode.object, alice).deploy(); await nft.waitForDeployment();
  const nftA = await nft.getAddress();
  for (const id of [1, 2, 0]) await (await (nft as any).mint(aliceAddr, id)).wait();
  const eids = [EVM_EID, SOL_EID];
  const fee = await fac.listingFee(eids);
  await (await (fac.connect(alice) as any).list(nftA, eids, { value: fee })).wait();
  const cid = O.mirrorCid(EVM_EID, nftA, aliceAddr);
  const esc = new ethers.Contract(await fac.escrowByCid(cid), art("MultiSeaEscrowV3.sol", "MultiSeaEscrowV3").abi, alice) as any;
  check("EVM listing (FactoryV5): escrow answers for cid = keccak(nativeEid, nft, lister) (same cid in the Solana client)", (await fac.cidOf(EVM_EID, nftA, aliceAddr)) === cid && (await esc.cid()) === cid && (await esc.gateway()) === gwA);

  // ---------------- creator registers the Solana side (lister signs, creator's Solana wallet pays)
  const mp: O.MirrorParams = { nativeEid: EVM_EID, nft: nftA, lister: aliceAddr, name: "Plain", collectionUri: "https://api.multisea.io/x/collection.json", baseUri: "ipfs://bafyMIRROR/", json: true, payout: creator.publicKey, royaltyBps: 500, eids: [EVM_EID, SOL_EID] };
  const sign = (k: ethers.SigningKey, payer: PublicKey, p: O.MirrorParams) => O.signDropApproval(k, O.mirrorDigest(payer, p));
  const good = sign(aliceKey, creator.publicKey, mp);
  check("register_mirror rejects a signature from someone other than the lister", await fails(() => sol([O.registerMirrorIx({ payer: creator.publicKey, params: mp, ...sign(malloryKey, creator.publicKey, mp) })], [creator])));
  check("register_mirror rejects parameters the lister did not sign", await fails(() => sol([O.registerMirrorIx({ payer: creator.publicKey, params: { ...mp, royaltyBps: 1000 }, ...good })], [creator])));
  check("register_mirror rejects another payer reusing the lister's signature", await fails(() => sol([O.registerMirrorIx({ payer: solA.publicKey, params: mp, ...good })], [solA])));
  check("register_mirror: a non-admin can't skip the signature", await fails(() => sol([O.registerMirrorIx({ payer: creator.publicKey, params: mp, sig: new Uint8Array(), recoveryId: 255 })], [creator])));
  const c0 = await conn.getBalance(creator.publicKey);
  await sol([O.registerMirrorIx({ payer: creator.publicKey, params: mp, ...good })], [creator]);
  const regCost = c0 - (await conn.getBalance(creator.publicKey));
  const dd = O.decodeDrop((await conn.getAccountInfo(O.dropPda(cid)))!.data);
  check("register_mirror: Solana collection created for the listing's cid, creator paid", dd.mirror && dd.cid === cid && dd.owner.equals(creator.publicKey) && (await collectionCounts(cid)).minted === 0,
    `creator paid ${(regCost / LAMPORTS_PER_SOL).toFixed(6)} SOL (rent + fee), no NFTs created up front`);
  check("register_mirror can't be repeated for the same cid", await fails(() => sol([O.registerMirrorIx({ payer: creator.publicKey, params: mp, ...good })], [creator])));

  // ---------------- 1. EVM -> Solana: lock on EVM, mint on Solana
  const q1 = await esc.quoteSolana(1, b32(solA.publicKey));
  await (await (nft as any).approve(await esc.getAddress(), 1)).wait();
  const r1 = await (await esc.bridgeToSolana(1, b32(solA.publicKey), { value: q1[0] + q1[1] })).wait();
  const n1 = await evmToSol(r1);
  const cnt1 = await collectionCounts(cid);
  check("EVM -> Solana: #1 locked in the EVM escrow, minted on Solana to the recipient", n1 === 1 && (await (nft as any).ownerOf(1)) === (await esc.getAddress()) && (await ownerOf(cid, 1)).equals(solA.publicKey) && cnt1.minted === 1,
    `${lastCu} CU, executor paid ${(lastExecCost / LAMPORTS_PER_SOL).toFixed(6)} SOL incl. the Core asset rent`);
  const asset1 = O.assetPda(cid, 1).toBase58();

  // ---------------- 2. Solana -> EVM: lock on Solana (not burned), release on EVM
  const sendTo = async (holder: Keypair, id: number, to: string) => {
    const accts = await endpoint.getSendIXAccountMetaForCPI(conn, holder.publicKey, { sender: store.toBytes(), dstEid: EVM_EID, receiver: gwA }, simple as any);
    return sol([O.moveOutIx({ holder: holder.publicKey, cid, tokenId: id, dstEid: EVM_EID, to: O.evmTo32(to), nativeFee: 5000n, feeRecipient: solFee.publicKey, sendAccounts: accts, mirror: true })], [holder]);
  };
  const wrongAcct = await fails(async () => {
    const accts = await endpoint.getSendIXAccountMetaForCPI(conn, solA.publicKey, { sender: store.toBytes(), dstEid: EVM_EID, receiver: gwA }, simple as any);
    return sol([O.moveOutIx({ holder: solA.publicKey, cid, tokenId: 1, dstEid: EVM_EID, to: O.evmTo32(bobAddr), nativeFee: 5000n, feeRecipient: solFee.publicKey, sendAccounts: accts })], [solA]);
  });
  check("move_out of a mirror must go to the gateway (escrow peer refused)", wrongAcct);
  const f0 = await conn.getBalance(solFee.publicKey);
  const out2 = await solToEvm(await sendTo(solA, 1, bobAddr));
  const m2 = O.decodeMsg(ethers.getBytes(out2[0].p.message()));
  check("Solana -> EVM: #1 locked in the Solana program's vault (Store), not burned; released to bob on EVM",
    (await ownerOf(cid, 1)).equals(store) && (await conn.getAccountInfo(O.assetPda(cid, 1))) !== null && (await (nft as any).ownerOf(1)) === bobAddr && out2.length === 1 && m2.b === 1n,
    `move fee ${(await conn.getBalance(solFee.publicKey)) - f0} lamports; message says the NFT exists on Solana`);
  check("gateway remembers the NFT exists on Solana (no rent charged next time)", await gw.onSolana(cid, 1));

  // ---------------- 3. EVM -> Solana again: same NFT released from the vault, no new mint
  const escB = esc.connect(bob);
  const q3 = await escB.quoteSolana(1, b32(solB.publicKey));
  await (await (nft.connect(bob) as any).approve(await esc.getAddress(), 1)).wait();
  const r3 = await (await escB.bridgeToSolana(1, b32(solB.publicKey), { value: q3[0] + q3[1] })).wait();
  const before3 = await collectionCounts(cid);
  await evmToSol(r3);
  const after3 = await collectionCounts(cid);
  check("EVM -> Solana re-release: the SAME locked asset goes to the new wallet, no new mint", O.assetPda(cid, 1).toBase58() === asset1 && (await ownerOf(cid, 1)).equals(solB.publicKey)
    && after3.minted === before3.minted && after3.minted === 1 && lastExecCost < 100_000, `num_minted ${after3.minted}, executor paid ${lastExecCost} lamports (fees only, no rent)`);

  // ---------------- 4. transfer to a second Solana wallet, then bridge back
  await sol([TransferV1(O.assetPda(cid, 1), O.collectionPda(cid), solB.publicKey, solC.publicKey)], [solB]);
  check("transfer on Solana to a second wallet (plain Core transfer, royalties plugin allows wallets)", (await ownerOf(cid, 1)).equals(solC.publicKey));
  check("the previous holder can no longer bridge it", await fails(() => sendTo(solB, 1, bobAddr)));
  await solToEvm(await sendTo(solC, 1, aliceAddr));
  check("second wallet bridges back: locked on Solana again, released to alice on EVM", (await ownerOf(cid, 1)).equals(store) && (await (nft as any).ownerOf(1)) === aliceAddr);

  // ---------------- 5. token id 0
  const q0 = await esc.quoteSolana(0, b32(solA.publicKey));
  await (await (nft as any).approve(await esc.getAddress(), 0)).wait();
  await evmToSol(await (await esc.bridgeToSolana(0, b32(solA.publicKey), { value: q0[0] + q0[1] })).wait());
  check("token id 0: minted on Solana", (await ownerOf(cid, 0)).equals(solA.publicKey));
  await solToEvm(await sendTo(solA, 0, aliceAddr));
  check("token id 0: back on EVM, locked on Solana", (await ownerOf(cid, 0)).equals(store) && (await (nft as any).ownerOf(0)) === aliceAddr);

  // ---------------- guards
  const notGw = await fails(async () => esc.releaseFromGateway(aliceAddr, 2));
  check("only the gateway can release from the escrow", notGw);
  check("Solana token uri = base_uri + id + .json", O.coreAssetUri((await conn.getAccountInfo(O.assetPda(cid, 1)))!.data) === "ipfs://bafyMIRROR/1.json");

  const failed = results.filter((r) => !r[1]).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
