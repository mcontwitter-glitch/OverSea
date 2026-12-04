import * as btc from "@scure/btc-signer";
import { hex } from "@scure/base";
import { keccak256, encodeAbiParameters, type Hex } from "viem";

/** Must match contracts/src/btcbridge/BtcTaproot.sol + MultiSeaBtcGateway.depositCommitment exactly. */
export const NUMS_X = hex.decode("50929b74c1a04954b78b4b6035e97a5e078a5a0f28ec96d547bfee9ace803ac0");
export const DEPOSIT_TAG = keccak256(new TextEncoder().encode("MultiSea BTC bridge deposit v1"));

export type Keyset = { btcKeys: [string, string, string]; attesters: [string, string, string]; backupKey: string; recoveryDelay: number };

const x32 = (h: string) => { const b = hex.decode(h.replace(/^0x/, "")); if (b.length !== 32) throw new Error("expected 32-byte x-only key"); return b; };

export function depositCommitment(chainId: number | bigint, gateway: string, wallet: string): Uint8Array {
  return hex.decode(keccak256(encodeAbiParameters(
    [{ type: "bytes32" }, { type: "uint256" }, { type: "address" }, { type: "address" }],
    [DEPOSIT_TAG, BigInt(chainId), gateway as Hex, wallet as Hex])).slice(2));
}

export function multisigLeaf(commitment: Uint8Array, keys: string[]): Uint8Array {
  const [k1, k2, k3] = keys.map(x32);
  return new Uint8Array([0x20, ...commitment, 0x75, 0x20, ...k1, 0xac, 0x20, ...k2, 0xba, 0x20, ...k3, 0xba, 0x52, 0x9c]);
}

export function recoveryLeaf(delay: number, backup: string): Uint8Array {
  if (delay < 256 || delay > 32767) throw new Error("recovery delay must be 256..32767");
  return new Uint8Array([0x02, delay & 0xff, delay >> 8, 0xb2, 0x75, 0x20, ...x32(backup), 0xac]);
}

/** Escrow/deposit P2TR for (keyset, wallet): NUMS internal key, leaves [2-of-3 multisig, CSV backup]. */
export function depositPayment(ks: Keyset, chainId: number | bigint, gateway: string, wallet: string, net: any) {
  const c = depositCommitment(chainId, gateway, wallet);
  const ms = multisigLeaf(c, ks.btcKeys);
  const rec = recoveryLeaf(ks.recoveryDelay, ks.backupKey);
  const pay = btc.p2tr(NUMS_X, [{ script: ms, leafVersion: 0xc0 }, { script: rec, leafVersion: 0xc0 }], net, true);
  return { pay, multisigScript: ms, recoveryScript: rec, address: pay.address!, program: hex.encode(pay.script.slice(2)) };
}
