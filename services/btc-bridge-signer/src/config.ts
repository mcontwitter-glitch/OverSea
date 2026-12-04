import { readFileSync, existsSync } from "node:fs";
import type { BtcNetworkName } from "../../ordinals-delivery/src/btc/networks.js";

export function loadDotEnv(path = process.env.DOTENV ?? ".env") {
  if (!existsSync(path)) return;
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
}

/** Secret from NAME_FILE (preferred) or NAME. Never logged. */
export function secret(name: string, optional = false): string | undefined {
  const f = process.env[`${name}_FILE`];
  if (f) return readFileSync(f, "utf8").trim();
  const v = process.env[name];
  if (!v && !optional) throw new Error(`missing secret ${name} (or ${name}_FILE)`);
  return v?.trim();
}

const num = (n: string, d: number) => (process.env[n] ? Number(process.env[n]) : d);
const req = (n: string) => { const v = process.env[n]; if (!v) throw new Error(`missing env ${n}`); return v; };

export type Config = ReturnType<typeof loadConfig>;
export function loadConfig() {
  const network = (process.env.BTC_NETWORK ?? "regtest") as BtcNetworkName;
  if (!["regtest", "signet", "testnet", "mainnet"].includes(network)) throw new Error("bad BTC_NETWORK");
  if (network === "mainnet" && process.env.I_UNDERSTAND_MAINNET !== "yes")
    throw new Error("BTC_NETWORK=mainnet requires I_UNDERSTAND_MAINNET=yes (unaudited software)");
  return {
    network,
    evm: {
      rpcUrl: process.env.EVM_RPC_URL ?? "http://127.0.0.1:8545",
      factory: req("FACTORY_ADDRESS") as `0x${string}`,
      startBlock: BigInt(process.env.START_BLOCK ?? "0"),
      confirmations: BigInt(process.env.EVM_CONFIRMATIONS ?? "3"),
      maxBlockRange: BigInt(process.env.EVM_MAX_BLOCK_RANGE ?? "2000"),
    },
    btc: {
      rpcUrl: process.env.BITCOIND_RPC_URL ?? "http://127.0.0.1:18443",
      rpcUser: process.env.BITCOIND_RPC_USER ?? "",
      rpcPass: secret("BITCOIND_RPC_PASS", true) ?? "",
      watchWallet: process.env.BITCOIND_WATCH_WALLET ?? "multisea-btcbridge-watch",
      ordUrl: process.env.ORD_URL ?? "http://127.0.0.1:80",
      minConfs: num("BTC_MIN_CONFS", 3),
      feeRateFallback: num("FEE_RATE_FALLBACK", 2),
      maxFeeRate: num("MAX_FEE_RATE", 100),
      postageSats: BigInt(process.env.POSTAGE_SATS ?? "546"),
      bumpAfterSecs: num("BUMP_AFTER_SECS", 1800),
    },
    /** sats -> wei of this chain's native coin: wei = sats * SATS_TO_WEI_NUM / SATS_TO_WEI_DEN (fixed in tests) or live price. */
    price: {
      fixedWeiPerSat: process.env.WEI_PER_SAT ? BigInt(process.env.WEI_PER_SAT) : undefined,
      nativeSymbol: process.env.NATIVE_SYMBOL ?? "ETH",
      priceApi: process.env.PRICE_API ?? "https://api.coinbase.com/v2/exchange-rates?currency=BTC",
      feeTolerancePct: num("FEE_TOLERANCE_PCT", 25),
    },
    signer: {
      port: num("SIGNER_PORT", 8790),
      peerToken: secret("PEER_AUTH_TOKEN", true),
      releaseSafetySecs: num("RELEASE_SAFETY_SECS", 36 * 3600), // never commit to a release with < 36h left on the lock
      inscriptionLists: process.env.INSCRIPTION_LISTS_DIR, // <dir>/<gateway>.json for pre-inscribed collections
      maxContentBytes: num("MAX_CONTENT_BYTES", 350_000),
      ipfsGateway: process.env.IPFS_GATEWAY ?? "https://ipfs.io/ipfs/",
    },
    coordinator: {
      signerUrls: (process.env.SIGNER_URLS ?? "").split(",").map((s) => s.trim()).filter(Boolean),
      port: num("COORDINATOR_PORT", 8789),
      pollMs: num("POLL_MS", 5000),
      statePath: process.env.STATE_PATH ?? "./data/btcbridge-state.json",
    },
  };
}
