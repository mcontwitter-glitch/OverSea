import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as btc from "@scure/btc-signer";
import { hex } from "@scure/base";
import { randomBytes } from "node:crypto";
import { REGTEST } from "../../ordinals-delivery/src/btc/networks.js";
import { depositPayment, multisigLeaf, recoveryLeaf } from "../src/taproot.js";
import { buildRelease, signEscrowInput, finalizeRelease, checkReleasePsbt, type Escrow } from "../src/escrowtx.js";
import { buildTree, leafOf } from "../src/merkle.js";
import { tokenArt } from "../src/content.js";
import { keccak256, concat, type Hex } from "viem";

const V = JSON.parse(readFileSync(new URL("../../../contracts/test/fixtures/btcbridge-taproot-vectors.json", import.meta.url), "utf8"));
const ks = { btcKeys: V.keys, attesters: ["0x1", "0x2", "0x3"], backupKey: V.backup, recoveryDelay: V.delay } as any;

test("deposit addresses are deterministic and match the Solidity fixture", () => {
  for (const v of V.vectors) assert.equal("0x" + depositPayment(ks, V.chainId, V.gateway, v.wallet, REGTEST).program, v.program.toLowerCase());
  const a = depositPayment(ks, V.chainId, V.gateway, V.vectors[0].wallet, REGTEST).address;
  assert.notEqual(a, depositPayment(ks, V.chainId, V.gateway, V.vectors[1].wallet, REGTEST).address);
  assert.notEqual(a, depositPayment(ks, 1, V.gateway, V.vectors[0].wallet, REGTEST).address, "chain id is committed");
});

test("leaf scripts: multisig is 138 bytes, recovery rejects out-of-range delays", () => {
  assert.equal(multisigLeaf(new Uint8Array(32), V.keys).length, 138);
  assert.throws(() => recoveryLeaf(255, V.backup.slice(2)));
  assert.throws(() => recoveryLeaf(32768, V.backup.slice(2)));
  assert.deepEqual([...recoveryLeaf(26280, V.backup.slice(2)).slice(0, 5)], [0x02, 26280 & 0xff, 26280 >> 8, 0xb2, 0x75]);
});

function setup() {
  const privs = [0, 1, 2].map(() => randomBytes(32));
  const pubs = privs.map((p) => hex.encode(btc.utils.pubSchnorr(p)));
  const order = pubs.map((p, i) => [p, i] as const).sort((a, b) => (a[0] < b[0] ? -1 : 1));
  const k = { btcKeys: order.map((o) => o[0]), attesters: ["0x1", "0x2", "0x3"], backupKey: hex.encode(btc.utils.pubSchnorr(randomBytes(32))), recoveryDelay: 26280 } as any;
  const sorted = order.map((o) => privs[o[1]]);
  const e: Escrow = { txid: "aa".repeat(32), value: 546n, ks: k, chainId: 31337, gateway: "0x" + "ab".repeat(20), wallet: "0x" + "11".repeat(20) };
  const svc = randomBytes(32);
  const dest = btc.p2tr(btc.utils.pubSchnorr(randomBytes(32)), undefined, REGTEST).address!;
  const b = buildRelease({ escrow: e, dest, feeUtxos: [{ txid: "bb".repeat(32), vout: 1, value: 50_000n, confirmed: true }], servicePriv: svc, feeRate: 3, net: REGTEST, maxFeeSats: 10_000n });
  return { sorted, e, dest, b, svc };
}

test("release tx: in[0] escrow, out[0] holder with full value; 2-of-3 witness in reverse key order", () => {
  const { sorted, e, dest, b } = setup();
  const psbt = hex.encode(b.tx.toPSBT());
  checkReleasePsbt(psbt, e, dest, REGTEST);
  const s0 = signEscrowInput(psbt, sorted[0]); const s2 = signEscrowInput(psbt, sorted[2]);
  const tx = finalizeRelease(b.tx, e, [s0, s2], REGTEST);
  const w = tx.getInput(0).finalScriptWitness!;
  assert.equal(w.length, 5);
  assert.equal(hex.encode(w[0]), s2.sig, "k3 sig deepest");
  assert.equal(w[1].length, 0, "k2 empty");
  assert.equal(hex.encode(w[2]), s0.sig, "k1 sig on top");
  assert.ok(b.fee > 0n && b.fee <= 10_000n);
  assert.throws(() => finalizeRelease(b.tx, e, [s0], REGTEST), /2 escrow signatures/);
});

test("signers refuse release PSBTs that change the holder, the amount or the escrow input", () => {
  const { e, dest } = setup();
  const other = btc.p2tr(btc.utils.pubSchnorr(randomBytes(32)), undefined, REGTEST).address!;
  const mk = (over: Partial<Escrow>, d = dest) => hex.encode(buildRelease({ escrow: { ...e, ...over }, dest: d,
    feeUtxos: [{ txid: "bb".repeat(32), vout: 1, value: 50_000n, confirmed: true }], servicePriv: randomBytes(32), feeRate: 3, net: REGTEST, maxFeeSats: 10_000n }).tx.toPSBT());
  assert.throws(() => checkReleasePsbt(mk({}, other), e, dest, REGTEST), /locker/);
  assert.throws(() => checkReleasePsbt(mk({ value: 600n }), e, dest, REGTEST), /amount/);
  assert.throws(() => checkReleasePsbt(mk({ txid: "cc".repeat(32) }), e, dest, REGTEST), /escrow UTXO/);
  assert.throws(() => checkReleasePsbt(mk({ wallet: "0x" + "22".repeat(20) }), e, dest, REGTEST), /escrow address/);
});

test("release fee is capped by the holder-paid budget", () => {
  const { e, dest } = setup();
  assert.throws(() => buildRelease({ escrow: e, dest, feeUtxos: [{ txid: "bb".repeat(32), vout: 1, value: 50_000n, confirmed: true }],
    servicePriv: randomBytes(32), feeRate: 50, net: REGTEST, maxFeeSats: 1000n }), /exceeds budget/);
});

test("inscription list merkle tree: proofs verify with OZ sorted-pair hashing", () => {
  const items = Array.from({ length: 7 }, (_, i) => ({ tokenId: BigInt(i * 13 + 1), inscriptionId: hex.encode(randomBytes(32)) + "i0" }));
  const t = buildTree(items);
  for (let i = 0; i < items.length; i++) {
    let h = leafOf(items[i].tokenId, items[i].inscriptionId);
    for (const p of t.proof(i)) h = keccak256(h.toLowerCase() < p.toLowerCase() ? concat([h, p]) : concat([p, h]));
    assert.equal(h, t.root);
  }
});

test("token art from data: URIs (JSON metadata -> image)", async () => {
  const svg = "<svg xmlns='http://www.w3.org/2000/svg'/>";
  const uri = "data:application/json," + JSON.stringify({ image: "data:image/svg+xml," + encodeURIComponent(svg) });
  const a = await tokenArt(uri, { ipfsGateway: "https://ipfs.io/ipfs/", maxBytes: 1000 });
  assert.equal(a.contentType, "image/svg+xml");
  assert.equal(new TextDecoder().decode(a.body), svg);
  await assert.rejects(tokenArt(uri, { ipfsGateway: "", maxBytes: 5 }), /too large/);
  await assert.rejects(tokenArt("http://example.com/x.json", { ipfsGateway: "", maxBytes: 5 }), /non-https/);
});
