import * as btc from "@scure/btc-signer";
import { hex } from "@scure/base";
import { serviceWallet, RBF_SEQUENCE, P2TR_DUST, type Net } from "../../ordinals-delivery/src/btc/inscribe.js";
import type { Utxo } from "../../ordinals-delivery/src/btc/backend.js";
import { depositPayment, type Keyset } from "./taproot.js";

/**
 * Release tx (EVM -> BTC for a token whose ordinal sits in escrow):
 *   in[0]  escrow UTXO (txid:0) via the 2-of-3 multisig leaf  -> carries the ordinal
 *   in[1+] coordinator fee wallet (key path)                   -> pays the network fee (holder-paid on EVM)
 *   out[0] holder taproot address, value == escrow UTXO value  -> ordinal lands on the holder's first sat
 *   out[1] change -> fee wallet (also enables CPFP)
 * All inputs signal RBF; a fee bump is a re-signed replacement with the SAME in[0] and out[0].
 */
export type Escrow = { txid: string; value: bigint; ks: Keyset; chainId: number; gateway: string; wallet: string };

const feeAt = (vsize: number, rate: number) => (BigInt(vsize) * BigInt(Math.ceil(rate * 1000)) + 999n) / 1000n;

export function escrowLeaf(e: Escrow, net: Net) {
  const d = depositPayment(e.ks, e.chainId, e.gateway, e.wallet, net);
  const leaf = d.pay.tapLeafScript!.find(([, s]) => hex.encode(s.subarray(0, -1)) === hex.encode(d.multisigScript))!;
  return { d, leaf };
}

export function buildRelease(p: { escrow: Escrow; dest: string; feeUtxos: Utxo[]; servicePriv: Uint8Array; feeRate: number; net: Net; maxFeeSats: bigint }) {
  const { d, leaf } = escrowLeaf(p.escrow, p.net);
  const w = serviceWallet(p.servicePriv, p.net);
  const make = (ins: Utxo[], change: bigint | null) => {
    const tx = new btc.Transaction({ allowUnknownInputs: true });
    tx.addInput({ txid: p.escrow.txid, index: 0, sequence: RBF_SEQUENCE, witnessUtxo: { script: d.pay.script, amount: p.escrow.value }, tapLeafScript: [leaf] });
    for (const u of ins) tx.addInput({ txid: u.txid, index: u.vout, sequence: RBF_SEQUENCE, witnessUtxo: { script: w.script, amount: u.value }, tapInternalKey: w.pub });
    tx.addOutputAddress(p.dest, p.escrow.value, p.net);
    if (change !== null) tx.addOutputAddress(w.address, change, p.net);
    return tx;
  };
  // size in[0] with a dummy 2-of-3 witness (2 x 64B sigs + empty + script + control block)
  const cb = btc.TaprootControlBlock.encode(leaf[0]); const script = leaf[1].subarray(0, -1);
  const dummyWitness = [new Uint8Array(), new Uint8Array(64), new Uint8Array(64), script, cb];
  const pool = [...p.feeUtxos].sort((a, b) => Number(b.value - a.value));
  const chosen: Utxo[] = []; let sum = 0n;
  for (const u of pool) {
    chosen.push(u); sum += u.value;
    const probe = make(chosen, P2TR_DUST);
    for (let i = 1; i < probe.inputsLength; i++) { probe.signIdx(p.servicePriv, i); probe.finalizeIdx(i); }
    probe.updateInput(0, { finalScriptWitness: dummyWitness }, true);
    const vsize = probe.vsize;
    const fee = feeAt(vsize, p.feeRate);
    if (fee > p.maxFeeSats) throw new Error(`release fee ${fee} sats exceeds budget ${p.maxFeeSats}`);
    let change: bigint | null = sum - fee;
    if (change < 0n) continue;
    if (change < 546n) change = null;
    const tx = make(chosen, change);
    for (let i = 1; i < tx.inputsLength; i++) tx.signIdx(p.servicePriv, i);
    return { tx, fee: sum - (change ?? 0n), vsize, inputs: chosen.map((u) => ({ ...u })) };
  }
  throw new Error(`fee wallet ${w.address} cannot fund release (have ${sum} sats)`);
}

/** Signer side: sign ONLY input 0 with this signer's escrow key (multisig leaf). Returns [xonly pubkey, sig]. */
export function signEscrowInput(psbtHex: string, priv: Uint8Array) {
  const tx = btc.Transaction.fromPSBT(hex.decode(psbtHex), { allowUnknownInputs: true });
  tx.signIdx(priv, 0);
  const s = tx.getInput(0).tapScriptSig!.find(([k]) => hex.encode(k.pubKey) === hex.encode(btc.utils.pubSchnorr(priv)))!;
  return { pubKey: hex.encode(s[0].pubKey), sig: hex.encode(s[1]) };
}

/** Coordinator: put 2 escrow sigs into in[0]'s witness: [sig k3|"", sig k2|"", sig k1|"", script, controlBlock]. */
export function finalizeRelease(tx: btc.Transaction, e: Escrow, sigs: { pubKey: string; sig: string }[], net: Net) {
  const { leaf } = escrowLeaf(e, net);
  const keys = e.ks.btcKeys.map((k) => k.replace(/^0x/, "").toLowerCase());
  const slot = keys.map((k) => sigs.find((s) => s.pubKey === k)?.sig);
  if (slot.filter(Boolean).length < 2) throw new Error("need 2 escrow signatures");
  let used = 0;
  const stack = slot.map((s) => (s && used < 2 ? (used++, hex.decode(s)) : new Uint8Array()));
  const cb = btc.TaprootControlBlock.encode(leaf[0]);
  const script = leaf[1].subarray(0, -1);
  tx.updateInput(0, { finalScriptWitness: [stack[2], stack[1], stack[0], script, cb] }, true);
  for (let i = 1; i < tx.inputsLength; i++) tx.finalizeIdx(i);
  return tx;
}

/** Signer-side structural check of a release PSBT before signing. */
export function checkReleasePsbt(psbtHex: string, e: Escrow, dest: string, net: Net) {
  const tx = btc.Transaction.fromPSBT(hex.decode(psbtHex), { allowUnknownInputs: true });
  const in0 = tx.getInput(0);
  if (hex.encode(in0.txid!) !== e.txid || in0.index !== 0) throw new Error("input 0 is not the escrow UTXO");
  const { d } = escrowLeaf(e, net);
  if (hex.encode(in0.witnessUtxo!.script) !== hex.encode(d.pay.script)) throw new Error("input 0 script is not this escrow address");
  if (in0.witnessUtxo!.amount !== e.value) throw new Error("input 0 amount mismatch");
  const out0 = tx.getOutput(0);
  if (btc.Address(net).encode(btc.OutScript.decode(out0.script!)) !== dest) throw new Error("output 0 does not pay the locker's BTC address");
  if (out0.amount !== e.value) throw new Error("output 0 must carry the full escrow value (ordinal + postage)");
  for (let i = 1; i < tx.inputsLength; i++) if (tx.getInput(i).tapLeafScript?.length) throw new Error("extra script-path input");
  return tx;
}
