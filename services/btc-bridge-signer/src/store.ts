import { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync, openSync, fsyncSync, closeSync } from "node:fs";
import { dirname } from "node:path";

export type LockJob = {
  gateway: string; lockId: string; tokenId: string; firstUse: boolean; btcAddress: string; state: string; lastError?: string;
  // first use (inscription)
  commitHex?: string; commitTxid?: string; revealHex?: string; revealTxid?: string; inscriptionId?: string;
  // escrow release (every version ever broadcast; whichever confirms is adopted)
  releases?: { txid: string; hex: string; feeRate: number; at: number }[]; feeInputs?: { txid: string; vout: number; value: string; confirmed: boolean }[];
  finalTxid?: string; updatedAt: number;
};
export type DepositJob = { gateway: string; wallet: string; txid: string; state: string; lastError?: string; tokenId?: string; updatedAt: number };
type S = { lastBlock: string; gateways: string[]; locks: Record<string, LockJob>; deposits: Record<string, DepositJob>; reserved: string[] };

/** Atomic JSON store (tmp + fsync + rename); every signed BTC tx is saved BEFORE broadcast. */
export class Store {
  s: S;
  constructor(private path: string, start: bigint) {
    mkdirSync(dirname(path), { recursive: true });
    this.s = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : { lastBlock: (start - 1n).toString(), gateways: [], locks: {}, deposits: {}, reserved: [] };
  }
  save() { const t = `${this.path}.tmp`; writeFileSync(t, JSON.stringify(this.s, null, 2)); const fd = openSync(t, "r"); fsyncSync(fd); closeSync(fd); renameSync(t, this.path); }
  lock(key: string, patch: Partial<LockJob>) { this.s.locks[key] = { ...(this.s.locks[key] as LockJob), ...patch, updatedAt: Date.now() }; this.save(); return this.s.locks[key]; }
  dep(key: string, patch: Partial<DepositJob>) { this.s.deposits[key] = { ...(this.s.deposits[key] as DepositJob), ...patch, updatedAt: Date.now() }; this.save(); return this.s.deposits[key]; }
  reserve(ops: string[]) { this.s.reserved = [...new Set([...this.s.reserved, ...ops])]; this.save(); }
}
