import { mkdirSync, writeFileSync, existsSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { hex } from "@scure/base";
import * as btc from "@scure/btc-signer";
import { privateKeyToAccount } from "viem/accounts";
import type { Hex } from "viem";
import { log } from "../../ordinals-delivery/src/log.js";
import { btcNet, CONTRACT_BTC_NETWORK } from "../../ordinals-delivery/src/btc/networks.js";
import { serviceWallet } from "../../ordinals-delivery/src/btc/inscribe.js";
import { loadDotEnv, loadConfig, secret, type Config } from "./config.js";
import { makeEvm, FACTORY_ABI } from "./evm.js";
import { Btc } from "./btc.js";
import { Ord } from "./indexer.js";
import { startSigner } from "./signer.js";
import { makeCoordinator } from "./coordinator.js";
import type { Ctx } from "./verify.js";

const hexKey = (s: string) => { const b = hex.decode(s.replace(/^0x/, "")); if (b.length !== 32) throw new Error("key must be 32 bytes hex"); return b; };

async function ctx(cfg: Config): Promise<Ctx> {
  const evm = await makeEvm(cfg.evm.rpcUrl);
  const onchain = await evm.pub.readContract({ address: cfg.evm.factory, abi: FACTORY_ABI, functionName: "btcNetwork" });
  if (Number(onchain) !== CONTRACT_BTC_NETWORK[cfg.network]) throw new Error(`factory btcNetwork=${onchain} != BTC_NETWORK=${cfg.network}`);
  const confs = Number(await evm.pub.readContract({ address: cfg.evm.factory, abi: FACTORY_ABI, functionName: "minBtcConfs" }));
  cfg.btc.minConfs = Math.max(cfg.btc.minConfs, confs);
  const b = new Btc(cfg.btc.rpcUrl, cfg.btc.rpcUser, cfg.btc.rpcPass, cfg.btc.watchWallet, cfg.btc.feeRateFallback);
  let cache: { v: bigint; at: number } | null = null;
  const weiPerSat = async () => {
    if (cfg.price.fixedWeiPerSat !== undefined) return cfg.price.fixedWeiPerSat;
    if (cache && Date.now() - cache.at < 300_000) return cache.v;
    const j: any = await (await fetch(cfg.price.priceApi)).json();
    const perBtc = Number(j?.data?.rates?.[cfg.price.nativeSymbol]);
    if (!(perBtc > 0)) throw new Error("no BTC price");
    cache = { v: BigInt(Math.ceil(perBtc * 1e10)), at: Date.now() };
    return cache.v;
  };
  return { cfg, evm, btc: b, ord: new Ord(cfg.btc.ordUrl), net: btcNet(cfg.network), weiPerSat };
}

async function main() {
  loadDotEnv();
  const cmd = process.argv[2];
  if (cmd === "keygen") {
    // Run on EACH signer host. Writes keys to ./secrets (0600) and prints PUBLIC values only.
    const dir = process.argv[3] ?? "./secrets";
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    for (const f of ["attester_key", "btc_escrow_key"]) if (existsSync(`${dir}/${f}`)) throw new Error(`${dir}/${f} exists; refusing to overwrite`);
    const att = ("0x" + randomBytes(32).toString("hex")) as Hex; const esc = randomBytes(32);
    writeFileSync(`${dir}/attester_key`, att, { mode: 0o600 }); writeFileSync(`${dir}/btc_escrow_key`, hex.encode(esc), { mode: 0o600 });
    console.log(JSON.stringify({ attester: privateKeyToAccount(att).address, btcKey: "0x" + hex.encode(btc.utils.pubSchnorr(esc)) }, null, 2));
    return;
  }
  const cfg = loadConfig();
  if (cmd === "address") { console.log(serviceWallet(hexKey(secret("BTC_SERVICE_PRIVKEY")!), btcNet(cfg.network)).address); return; }
  const c = await ctx(cfg);
  if (cmd === "deposit-address") { // public helper: the escrow deposit address that pays out to <wallet> on this chain
    const { depositPayment } = await import("./taproot.js"); const { keysetOf } = await import("./verify.js");
    const ks = await c.evm.pub.readContract({ address: cfg.evm.factory, abi: FACTORY_ABI, functionName: "activeKeyset" });
    console.log(depositPayment(await keysetOf(c, ks as bigint), c.evm.chainId, process.argv[3], process.argv[4], c.net).address); return;
  }
  if (cmd === "signer") {
    startSigner(c, { attester: secret("ATTESTER_PRIVATE_KEY")! as Hex, btcEscrow: hexKey(secret("BTC_ESCROW_PRIVKEY")!) }, cfg.signer.port, cfg.signer.peerToken);
    return;
  }
  const co = makeCoordinator(c, { btcServiceKey: hexKey(secret("BTC_SERVICE_PRIVKEY")!), submitterKey: secret("SUBMITTER_PRIVATE_KEY")! as Hex,
    signerUrls: cfg.coordinator.signerUrls, peerToken: cfg.signer.peerToken, statePath: cfg.coordinator.statePath });
  await co.init();
  if (cmd === "once") {
    if (process.argv[3] === "notify") co.notifyDeposit(process.argv[4], process.argv[5], process.argv[6]);
    await co.tick(); return;
  }
  if (cmd === "coordinator") {
    co.serve(cfg.coordinator.port);
    log.info("coordinator up", { port: cfg.coordinator.port, feeWallet: co.serviceAddress, signers: cfg.coordinator.signerUrls.length });
    for (;;) { await co.tick().catch((e) => log.error("tick", { err: e?.message })); await new Promise((r) => setTimeout(r, cfg.coordinator.pollMs)); }
  }
  throw new Error("usage: signer | coordinator | deposit-address <gateway> <wallet> | once [notify <gateway> <wallet> <txid>] | keygen [dir] | address");
}
main().catch((e) => { log.error("fatal", { err: e?.message ?? String(e) }); process.exit(1); });
