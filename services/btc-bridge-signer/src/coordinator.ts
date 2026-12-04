import { createServer } from "node:http";
import { keccak256, toBytes, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import * as btc from "@scure/btc-signer";
import { hex } from "@scure/base";
import { log } from "../../ordinals-delivery/src/log.js";
import { buildInscription, serviceWallet } from "../../ordinals-delivery/src/btc/inscribe.js";
import type { Utxo } from "../../ordinals-delivery/src/btc/backend.js";
import { FACTORY_ABI, GATEWAY_ABI, LOCK_STATUS } from "./evm.js";
import { artFor, escrowOf, inscribeVsize, RELEASE_VSIZE, requiredWei, keysetOf, type Ctx } from "./verify.js";
import { buildRelease, finalizeRelease } from "./escrowtx.js";
import { depositPayment } from "./taproot.js";
import { Store } from "./store.js";

/**
 * Coordinator: drives every bridge to completion with no human approval. It holds NO escrow key; it only
 * collects 2-of-3 signer signatures, pays BTC fees from its own fee wallet (refilled from the holder-paid
 * lock fees that opsRecipient receives) and submits EVM txs with its own gas wallet. Anyone could run one.
 */
export function makeCoordinator(c: Ctx, o: { btcServiceKey: Uint8Array; submitterKey: Hex; signerUrls: string[]; peerToken?: string; statePath: string }) {
  const store = new Store(o.statePath, c.cfg.evm.startBlock);
  const wallet = serviceWallet(o.btcServiceKey, c.net);
  const submit = c.evm.wallet(o.submitterKey);
  const submitter = privateKeyToAccount(o.submitterKey).address;
  const minConfs = c.cfg.btc.minConfs;

  async function ask(path: string, body: any): Promise<any[]> {
    const rs = await Promise.all(o.signerUrls.map(async (u) => {
      try {
        const r = await fetch(`${u.replace(/\/$/, "")}${path}`, { method: "POST", headers: { "content-type": "application/json", ...(o.peerToken ? { authorization: `Bearer ${o.peerToken}` } : {}) },
          body: JSON.stringify(body, (_k, v) => (typeof v === "bigint" ? v.toString() : v)) });
        const j = await r.json(); if (!r.ok) throw new Error(j.error); return j;
      } catch (e: any) { log.debug("signer refused", { u, path, err: e.message }); return null; }
    }));
    return rs.filter(Boolean);
  }
  const sorted = (rs: any[]) => rs.sort((a, b) => (BigInt(a.signer) < BigInt(b.signer) ? -1 : 1)).slice(0, 2).map((r) => r.sig as Hex);

  async function send(gw: Hex, functionName: string, args: any[]) {
    const { request } = await c.evm.pub.simulateContract({ address: gw, abi: GATEWAY_ABI, functionName: functionName as any, args: args as any, account: submitter });
    const h = await submit.writeContract(request as any);
    const rc = await c.evm.pub.waitForTransactionReceipt({ hash: h });
    if (rc.status !== "success") throw new Error(`${functionName} reverted`);
    return h;
  }

  async function freeUtxos(): Promise<Utxo[]> {
    const us = await c.btc.utxos(wallet.address);
    return us.filter((u) => !store.s.reserved.includes(`${u.txid}:${u.vout}`));
  }

  // ---------------- ingest ----------------
  async function ingest() {
    const n = Number(await c.evm.pub.readContract({ address: c.cfg.evm.factory, abi: FACTORY_ABI, functionName: "gatewayCount" }));
    for (let i = store.s.gateways.length; i < n; i++)
      store.s.gateways.push((await c.evm.pub.readContract({ address: c.cfg.evm.factory, abi: FACTORY_ABI, functionName: "allGateways", args: [BigInt(i)] })) as string);
    store.save();
    if (!store.s.gateways.length) return;
    const head = (await c.evm.pub.getBlockNumber()) - c.cfg.evm.confirmations;
    let from = BigInt(store.s.lastBlock) + 1n;
    while (from <= head) {
      const to = from + c.cfg.evm.maxBlockRange - 1n < head ? from + c.cfg.evm.maxBlockRange - 1n : head;
      const logs = await c.evm.pub.getLogs({ address: store.s.gateways as Hex[], event: GATEWAY_ABI.find((x: any) => x.name === "Locked") as any, fromBlock: from, toBlock: to });
      for (const l of logs as any[]) {
        const key = `${l.address.toLowerCase()}:${l.args.lockId}`;
        if (!store.s.locks[key]) store.lock(key, { gateway: l.address, lockId: String(l.args.lockId), tokenId: String(l.args.tokenId), firstUse: l.args.firstUse, btcAddress: l.args.btcAddress, state: "new" });
      }
      store.s.lastBlock = to.toString(); store.save(); from = to + 1n;
    }
  }

  // ---------------- EVM -> BTC ----------------
  async function stepLock(key: string) {
    const j = store.s.locks[key]; const gw = j.gateway as Hex; const lockId = BigInt(j.lockId);
    const l: any = await c.evm.pub.readContract({ address: gw, abi: GATEWAY_ABI, functionName: "getLock", args: [lockId] });
    const st = LOCK_STATUS[Number(l.status)];
    if (st === "Done" || st === "Refunded") { if (j.state !== "closed") store.lock(key, { state: "closed" }); return; }
    if (st === "Locked") {
      const rs = await ask("/v1/releasing", { gateway: gw, lockId });
      if (rs.length < 2) return void store.lock(key, { state: "await-releasing-sigs" });
      await send(gw, "markReleasing", [lockId, sorted(rs)]);
      log.info("releasing", { key });
      return void store.lock(key, { state: "releasing" });
    }
    // Releasing
    if (j.firstUse) return stepInscribe(key, l);
    return stepEscrowRelease(key, l);
  }

  async function stepInscribe(key: string, l: any) {
    let j = store.s.locks[key]; const gw = j.gateway as Hex;
    if (!j.revealHex) {
      const art = await artFor(c, gw, BigInt(j.tokenId));
      const rate = Math.min(await c.btc.feeRate(), c.cfg.btc.maxFeeRate);
      const plan = buildInscription({ priv: o.btcServiceKey, net: c.net, utxos: await freeUtxos(), content: art.body, contentType: art.contentType,
        dest: j.btcAddress, feeRate: rate, postage: c.cfg.btc.postageSats });
      store.reserve(plan.spent);
      j = store.lock(key, { state: "inscription-built", commitHex: plan.commitHex, commitTxid: plan.commitTxid, revealHex: plan.revealHex,
        revealTxid: plan.revealTxid, inscriptionId: plan.inscriptionId });
      log.info("inscription built", { key, revealTxid: plan.revealTxid, bytes: art.body.length });
    }
    const rv = await c.btc.tx(j.revealTxid!);
    if (!rv) { // (re)broadcast the SAME saved pair: restart-safe, never double-inscribes
      if (!(await c.btc.tx(j.commitTxid!))) await c.btc.broadcast(j.commitHex!);
      await c.btc.broadcast(j.revealHex!);
      return void store.lock(key, { state: "inscription-sent" });
    }
    if (rv.confirmations < minConfs) return;
    return finalize(key, j.revealTxid!, j.inscriptionId!);
  }

  async function stepEscrowRelease(key: string, l: any) {
    let j = store.s.locks[key]; const gw = j.gateway as Hex;
    // adopt whichever broadcast version confirmed
    for (const r of j.releases ?? []) {
      const t = await c.btc.tx(r.txid);
      if (t && t.confirmations > 0) {
        if (t.confirmations < minConfs) return;
        const ins = (await c.evm.pub.readContract({ address: gw, abi: GATEWAY_ABI, functionName: "inscriptionOf", args: [BigInt(j.tokenId)] })) as string;
        return finalize(key, r.txid, ins);
      }
    }
    const last = j.releases?.[j.releases.length - 1];
    const market = Math.min(await c.btc.feeRate(), c.cfg.btc.maxFeeRate);
    const now = Date.now();
    if (last) {
      const inMempool = await c.btc.tx(last.txid);
      const stale = now - last.at > c.cfg.btc.bumpAfterSecs * 1000 && market >= last.feeRate + 1;
      if (inMempool && !stale) return;
      if (!inMempool && !stale) { await c.btc.broadcast(last.hex).catch(() => {}); return; }
    }
    // build (or RBF-bump with the same fee inputs) and collect 2 escrow signatures
    const t: any = await c.evm.pub.readContract({ address: gw, abi: GATEWAY_ABI, functionName: "tokenState", args: [BigInt(j.tokenId)] });
    const e = await escrowOf(c, gw, t);
    const budget = l.fee / (await c.weiPerSat());
    const rate = last ? Math.max(market, last.feeRate + 1) : market;
    const feeUtxos = j.feeInputs ? j.feeInputs.map((u) => ({ ...u, value: BigInt(u.value) })) : await freeUtxos();
    const b = buildRelease({ escrow: e, dest: j.btcAddress, feeUtxos, servicePriv: o.btcServiceKey, feeRate: rate, net: c.net, maxFeeSats: budget });
    const psbt = hex.encode(b.tx.toPSBT());
    const sigs = await ask("/v1/sign-release", { gateway: gw, lockId: j.lockId, psbt });
    if (sigs.length < 2) return void store.lock(key, { state: "await-escrow-sigs" });
    const tx = finalizeRelease(b.tx, e, sigs.map((s) => ({ pubKey: s.pubKey, sig: s.sig })), c.net);
    if (!j.feeInputs) store.reserve(b.inputs.map((u) => `${u.txid}:${u.vout}`));
    j = store.lock(key, { state: "release-sent", feeInputs: b.inputs.map((u) => ({ ...u, value: u.value.toString() })),
      releases: [...(j.releases ?? []), { txid: tx.id, hex: tx.hex, feeRate: rate, at: now }] });
    await c.btc.broadcast(tx.hex);
    log.info(last ? "release fee-bumped (RBF)" : "release broadcast", { key, txid: tx.id, feeRate: rate });
  }

  async function finalize(key: string, btcTxid: string, inscriptionId: string) {
    const j = store.s.locks[key]; const gw = j.gateway as Hex;
    const rs = await ask("/v1/released", { gateway: gw, lockId: j.lockId, btcTxid, inscriptionId });
    if (rs.length < 2) return void store.lock(key, { state: "await-released-sigs" });
    const proof = await c.btc.spvProof(btcTxid, minConfs);
    await send(gw, "finalizeRelease", [BigInt(j.lockId), proof, inscriptionId, sorted(rs)]);
    log.info("released", { key, btcTxid, inscriptionId });
    store.lock(key, { state: "closed", finalTxid: btcTxid });
  }

  // ---------------- BTC -> EVM ----------------
  async function stepDeposit(key: string) {
    const d = store.s.deposits[key]; const gw = d.gateway as Hex;
    const tx = await c.btc.rawTx(d.txid);
    if (!tx || tx.confirmations < minConfs) return;
    const n = Number(await c.evm.pub.readContract({ address: c.cfg.evm.factory, abi: FACTORY_ABI, functionName: "keysetCount" }));
    let keysetId = -1;
    for (let k = n - 1; k >= 0; k--) {
      const p = depositPayment(await keysetOf(c, BigInt(k)), c.evm.chainId, gw, d.wallet, c.net);
      if (tx.vout[0].scriptPubKey.hex === hex.encode(p.pay.script)) { keysetId = k; break; }
    }
    if (keysetId < 0) return void store.dep(key, { state: "not-a-deposit", lastError: "output 0 is not this wallet's deposit address" });
    const rs = await ask("/v1/deposit", { gateway: gw, wallet: d.wallet, keysetId, btcTxid: d.txid });
    if (rs.length < 2) return void store.dep(key, { state: "await-deposit-sigs" });
    if (rs.some((r) => r.tokenId !== rs[0].tokenId || r.inscriptionId !== rs[0].inscriptionId)) throw new Error("signers disagree on the token");
    const proof = await c.btc.spvProof(d.txid, minConfs);
    await send(gw, "claimDeposit", [{ tokenId: BigInt(rs[0].tokenId), wallet: d.wallet, keysetId: BigInt(keysetId), inscriptionId: rs[0].inscriptionId },
      proof, rs[0].merkleProof, sorted(rs)]);
    log.info("deposit claimed", { key, tokenId: rs[0].tokenId, wallet: d.wallet });
    store.dep(key, { state: "closed", tokenId: rs[0].tokenId });
  }

  function notifyDeposit(gateway: string, wallet: string, txid: string) {
    if (!/^0x[0-9a-fA-F]{40}$/.test(gateway) || !/^0x[0-9a-fA-F]{40}$/.test(wallet) || !/^[0-9a-f]{64}$/.test(txid)) throw new Error("bad params");
    if (!store.s.gateways.some((g) => g.toLowerCase() === gateway.toLowerCase())) throw new Error("unknown gateway");
    const key = `${gateway.toLowerCase()}:${txid}`;
    if (!store.s.deposits[key]) store.dep(key, { gateway, wallet, txid, state: "new" });
    return key;
  }

  async function tick() {
    await ingest();
    for (const k of Object.keys(store.s.locks)) if (store.s.locks[k].state !== "closed")
      await stepLock(k).catch((e) => { log.warn("lock step failed", { k, err: e?.shortMessage ?? e?.message }); store.lock(k, { lastError: String(e?.shortMessage ?? e?.message) }); });
    for (const k of Object.keys(store.s.deposits)) if (!["closed", "not-a-deposit"].includes(store.s.deposits[k].state))
      await stepDeposit(k).catch((e) => { log.warn("deposit step failed", { k, err: e?.shortMessage ?? e?.message }); store.dep(k, { lastError: String(e?.shortMessage ?? e?.message) }); });
  }

  /** Public API for the site: deposit notifications and fee quotes. No keys, no approvals. */
  function serve(port: number) {
    return createServer(async (req, res) => {
      res.setHeader("access-control-allow-origin", "*"); res.setHeader("access-control-allow-headers", "content-type");
      const send = (code: number, x: unknown) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(x)); };
      if (req.method === "OPTIONS") return send(204, {});
      const u = new URL(req.url ?? "/", "http://x");
      try {
        if (req.method === "POST" && u.pathname === "/v1/notify-deposit") {
          let b = ""; for await (const ch of req) { b += ch; if (b.length > 10_000) throw new Error("too large"); }
          const j = JSON.parse(b); return send(200, { key: notifyDeposit(j.gateway, j.wallet, String(j.txid).toLowerCase()) });
        }
        if (req.method === "GET" && u.pathname === "/v1/quote") {
          const gw = u.searchParams.get("gateway") as Hex; const id = BigInt(u.searchParams.get("tokenId") ?? "0");
          const t: any = await c.evm.pub.readContract({ address: gw, abi: GATEWAY_ABI, functionName: "tokenState", args: [id] });
          const vsize = Number(t.loc) === 0 ? inscribeVsize((await artFor(c, gw, id)).body.length) : RELEASE_VSIZE;
          const rate = Math.min(await c.btc.feeRate(), c.cfg.btc.maxFeeRate);
          const sats = BigInt(Math.ceil(vsize * rate * 1.5)) + c.cfg.btc.postageSats; // 50% headroom for fee bumps
          return send(200, { wei: (await requiredWei(c, sats)).toString(), sats: sats.toString(), feeRate: rate });
        }
        if (req.method === "GET" && u.pathname === "/v1/status") return send(200, { locks: store.s.locks, deposits: store.s.deposits });
        send(404, { error: "not found" });
      } catch (e: any) { send(400, { error: e?.message ?? String(e) }); }
    }).listen(port);
  }

  return { tick, serve, notifyDeposit, store, serviceAddress: wallet.address, init: () => c.btc.init?.(wallet.address) };
}
