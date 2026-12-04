import { BitcoindRpcBackend } from "../../ordinals-delivery/src/btc/backend.js";

/** bitcoind JSON-RPC (each signer runs its own node, -txindex=1). Adds raw-tx / UTXO helpers to the delivery backend. */
export class Btc extends BitcoindRpcBackend {
  async rawTx(txid: string): Promise<{ hex: string; confirmations: number; vout: any[]; vin: any[] } | null> {
    try { const t = await this.call("getrawtransaction", [txid, true]); return { hex: t.hex, confirmations: t.confirmations ?? 0, vout: t.vout, vin: t.vin }; }
    catch (e: any) { if (/No such mempool|not found/i.test(e.message)) return null; throw e; }
  }
  /** Unspent output in the CONFIRMED UTXO set (ignores mempool spends, so a pending release can be RBF-bumped). */
  async txOut(txid: string, vout: number): Promise<{ value: bigint; script: string; confirmations: number } | null> {
    const r = await this.call("gettxout", [txid, vout, false]);
    if (!r) return null;
    return { value: BigInt(Math.round(r.value * 1e8)), script: r.scriptPubKey.hex, confirmations: r.confirmations };
  }
}
