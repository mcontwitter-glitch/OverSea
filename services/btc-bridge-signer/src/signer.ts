import { createServer, type IncomingMessage } from "node:http";
import { privateKeyToAccount } from "viem/accounts";
import { hex } from "@scure/base";
import * as btc from "@scure/btc-signer";
import type { Hex } from "viem";
import { log } from "../../ordinals-delivery/src/log.js";
import { domain, TYPES } from "./evm.js";
import { checkReleasing, checkSignRelease, checkReleased, checkDeposit, type Ctx } from "./verify.js";
import { checkReleasePsbt, signEscrowInput } from "./escrowtx.js";

/**
 * One MultiSea signer. Runs on its own host with its own EVM RPC, its own bitcoind and its own ord index.
 * It re-verifies everything itself and signs only what the chain state allows; it never trusts the coordinator.
 * Keys: ATTESTER_PRIVATE_KEY (EVM, EIP-712) and BTC_ESCROW_PRIVKEY (x-only escrow key). Both from *_FILE.
 */
export function startSigner(c: Ctx, keys: { attester: Hex; btcEscrow: Uint8Array }, port: number, token?: string) {
  const acct = privateKeyToAccount(keys.attester);
  const btcPub = hex.encode(btc.utils.pubSchnorr(keys.btcEscrow));
  const sign = (gw: Hex, r: { primaryType: "Releasing" | "Released" | "Deposit"; message: any }) =>
    acct.signTypedData({ domain: domain(c.evm.chainId, gw), types: { [r.primaryType]: TYPES[r.primaryType] } as any, primaryType: r.primaryType, message: r.message });

  const routes: Record<string, (b: any) => Promise<any>> = {
    "/v1/releasing": async (b) => { const r = await checkReleasing(c, b.gateway, BigInt(b.lockId)); return { sig: await sign(b.gateway, r) }; },
    "/v1/released": async (b) => { const r = await checkReleased(c, b.gateway, BigInt(b.lockId), b.btcTxid, b.inscriptionId); return { sig: await sign(b.gateway, r) }; },
    "/v1/deposit": async (b) => {
      const r = await checkDeposit(c, b.gateway, b.wallet, BigInt(b.keysetId), b.btcTxid);
      return { sig: await sign(b.gateway, r), tokenId: r.message.tokenId.toString(), inscriptionId: r.inscriptionId, merkleProof: r.merkleProof };
    },
    "/v1/sign-release": async (b) => {
      const { e, dest } = await checkSignRelease(c, b.gateway, BigInt(b.lockId));
      if (!e.ks.btcKeys.includes(btcPub)) throw new Error("this signer's BTC key is not in the escrow keyset");
      checkReleasePsbt(b.psbt, e, dest, c.net);
      return signEscrowInput(b.psbt, keys.btcEscrow);
    },
  };

  const body = (req: IncomingMessage) => new Promise<any>((res, rej) => {
    let d = ""; req.on("data", (x) => { d += x; if (d.length > 2_000_000) rej(new Error("too large")); });
    req.on("end", () => { try { res(JSON.parse(d || "{}")); } catch (e) { rej(e); } });
  });
  const srv = createServer(async (req, res) => {
    const send = (code: number, o: unknown) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
    if (req.method === "GET" && req.url === "/v1/health") return send(200, { attester: acct.address, btcKey: btcPub });
    const h = routes[req.url ?? ""];
    if (req.method !== "POST" || !h) return send(404, { error: "not found" });
    if (token && req.headers.authorization !== `Bearer ${token}`) return send(401, { error: "unauthorized" });
    try {
      const b = await body(req);
      const out = await h(b);
      log.info("signed", { route: req.url, gateway: b.gateway, lockId: b.lockId, btcTxid: b.btcTxid });
      send(200, { signer: acct.address, ...out });
    } catch (e: any) { log.warn("refused", { route: req.url, err: e?.message ?? String(e) }); send(409, { error: e?.message ?? String(e) }); }
  });
  srv.listen(port);
  log.info("signer up", { port, attester: acct.address, btcKey: btcPub });
  return srv;
}
