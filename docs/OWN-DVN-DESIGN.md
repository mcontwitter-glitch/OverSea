# MultiSea own verifier (DVN) — fastest-delivery design

Status: DESIGN ONLY, for MC's approval. Nothing built, deployed, signed, committed or sent.

See also: `docs/MULTI-DVN-OPTION.md` — a faster-bridge option that does **not** run a MultiSea verifier. It adds existing LayerZero DVNs (Twinstake, Horizen, and others) as optional or required verifiers. Written after this design, still research only.
Written Fri Dec 4, 2026, ~7 PM ET. All on-chain reads below were taken live that evening (read-only `cast call`, public API GETs).
Labels: **[verified]** = read from chain / source code this session. **[estimate]** = my arithmetic or experience, needs a fork test. **[unverified]** = not checked.

---

## 0. Summary (plain)

- Today every MultiSea bridge message needs one signature from **LayerZero Labs' DVN** (the "verifier"), then LayerZero's executor delivers. Ohmies #152 (RH→Base, sent 6:30 PM ET) has been "waiting for DVN" for 19+ min [verified at 6:49 PM ET]. Block confirmations are not the delay: LayerZero marked it ready 2 s after the send [verified].
- Fix: MultiSea runs its **own DVN** (one small contract per chain + a signing/relay service). Our DVN becomes the **only required** DVN. Our service also does the last two steps itself (commit the verification, call `lzReceive`) **in the same transaction**, so nothing waits on LayerZero Labs' DVN or executor.
- Expected end-to-end time, **[estimate]**: **~4–8 s** between the fast chains (Robinhood, Base, BNB), **~10–20 s** into Ethereum, **~40 s** out of Ethereum (vs. unbounded today).
- It runs on **Cloudflare** (Durable Objects, not cron alone). Cron triggers fire at most once a minute, so cron alone cannot do seconds. Say so plainly: cron is only the heartbeat/backstop here.
- Gas for delivery is paid by the **bridging user** through our DVN's `getFee`. Cheaper than today for L2 routes [estimate: ~$0.04 vs ~$0.30 for RH→Base].
- The trade-off is real: **whoever controls our signer keys can forge a release of every NFT locked in a native escrow.** The design below shrinks that with 2-of-3 signers, per-chain rate limits, a circuit breaker, a pause-only guardian key, a watchtower, and a one-tx fallback to Labs.
- MC signs about **7 transactions per chain** (≈20 for the three fast chains), listed exactly in §7. Ethereum is expensive right now (~$500 of setup gas at today's ~91 gwei, and ~$50 per delivery) so I recommend doing Ethereum last.

---

## 1. What exists today [verified]

### 1.1 Contracts
Each chain has one **MultiSeaFactoryV3** (owner = MC `0xb19F00e095B1387061d73751C772bbA848D196b1`, not an operator). Escrows are `MultiSeaEscrowV2` (LayerZero OApp). Escrow `owner()` = the factory and the endpoint **delegate** = the factory, so only the factory can call `endpoint.setConfig` for its escrows.

| Chain | eid | Factory (current gen) | Endpoint |
|---|---|---|---|
| Ethereum | 30101 | `0x5151e5ff163ed2FBff96eDacC9b0e0277c411c8E` | `0x1a44076050125825900e736c501f859c50fE728c` |
| Base | 30184 | `0x2aef9B154958842a51dd30AD2BfA5C6406E7f850` | `0x1a44076050125825900e736c501f859c50fE728c` |
| BNB | 30102 | `0xBe7B8bEC388E405d13E97121ea1E5a22eFaD96A4` | `0x1a44076050125825900e736c501f859c50fE728c` |
| ApeChain (halted) | 30312 | `0x9759c90f4180bE3B502EA4D8E5d820CC888eF4E5` | `0x6F475642a6e85809B1c36Fa62763669b1b48DD5B` |
| Robinhood | 30416 | `0xd90243Fc292B19a11333C9A901e134518e869c3b` | `0x6F475642a6e85809B1c36Fa62763669b1b48DD5B` |

`factory.lzRoute()` (read live) = this chain's libraries, executor, DVN and outbound confirmations. Every escrow is wired with exactly this by `factory.wire()`:

| Chain | SendUln302 | ReceiveUln302 | Executor | Labs DVN (required, only one) | Outbound conf |
|---|---|---|---|---|---|
| Ethereum | `0xbB2Ea70C9E858123480642Cf96acbcCE1372dCe1` | `0xc02Ab410f0734EFa3F14628780e6e695156024C2` | `0x173272739Bd7Aa6e4e214714048a9fE699453059` | `0x589dEDbD617e0CBcB916A9223F4d1300c294236b` | 15 |
| Base | `0xB5320B0B3a13cC860893E2Bd79FCd7e13484Dda2` | `0xc70AB6f32772f59fBfc23889Caf4Ba3376C84bAf` | `0x2CCA08ae69E0C44b18a57Ab2A87644234dAebaE4` | `0x9e059a54699a285714207b43B055483E78FAac25` | 10 |
| BNB | `0x9F8C645f2D0b2159767Bd6E0839DE4BE49e823DE` | `0xB217266c3A98C8B2709Ee26836C98cf12f6cCEC1` | `0x3ebD570ed38B1b3b4BC886999fcF507e9D584859` | `0xfD6865c841c2d64565562fCc7e05e619A30615f0` | 20 |
| ApeChain | `0xC39161c743D0307EB9BCc9FEF03eeb9Dc4802de7` | `0xe1844c5D63a9543023008D332Bd3d2e6f1FE1043` | `0xcCE466a522984415bC91338c232d98869193D46e` | `0x6788f52439ACA6BFF597d3eeC2DC9a44B8FEE842` | 20 |
| Robinhood | `0xC39161c743D0307EB9BCc9FEF03eeb9Dc4802de7` | `0xe1844c5D63a9543023008D332Bd3d2e6f1FE1043` | `0x4208D6E27538189bB48E603D6123A94b8Abe0A0b` | `0xd01ae6905d48315f7bE10C7330aeCF8360Ef5b12` | 20 |

All five DVNs above are labelled "LayerZero Labs" in LayerZero's public metadata (`/workspace/lz-dvns.json`) for Base, Ethereum and Robinhood [verified]; Ape and BNB addresses I read from the factory only [verified on-chain, label not looked up].

Inbound confirmations (`factory.remoteConfirmations(srcEid)`, i.e. what the **receiving** chain demands of packets from each source) [verified]:

| receiving ↓ / from → | ETH | Base | BNB | Ape | RH |
|---|---|---|---|---|---|
| Ethereum | – | 10 | 20 | 20 | 20 |
| Base | 15 | – | 20 | 20 | 20 |
| BNB | 15 | 10 | – | 20 | 20 |
| Ape | 15 | 10 | 20 | – | 20 |
| Robinhood | 15 | 10 | 20 | 20 | – |

(Each equals the sender's outbound number.) Effective ULN config read straight from the libraries for Ohmies: e.g. RH→Base send = `(20 conf, 1 required DVN 0xd01a…, 0 optional)`, Base receive-from-RH = `(20, 1 required 0x9e05…, 0 optional)`; the other pairs I read (ETH/BNB/Ape→Base send, ETH/BNB/Ape→Base receive, Base→RH both sides) match the table. Executor config per route: `maxMessageSize 10000`, executor as above. Libraries are the LayerZero defaults (`isDefault = true`).

### 1.2 Collections on these factories
| Collection | Factory generation | Notes |
|---|---|---|
| Ohmies | current (table above) | live; escrows: RH `0xE3ebcb08697D6d8570F437D411aae4f66693DBBD`, ETH `0x483445b6004c2eaecab63fe6f8584a74a9702cdb`, Base `0x38697779d02b4508dce4549b8671599c9070462d`, Ape `0xcba393689f65e4b1291db8fd71d8cb9d39a2ee12`, BNB `0xfa8f5de14e6e161c97722d9938ce9785dbbd50d6` |
| Winnie-the-Pooh | **older** factories: RH+BNB `0x6a140fdBa6b79716FF607EA72cbCe09Df8ABd81D`, ETH+Base `0x7f93d0719d0896e1c51c66692cdB2309021381eb`, Ape `0x2063d7386975b97a55bB74669022F2eb0e36Ce5A` | escrows owned by those factories [verified]. RH factory and Base factory are owned by MC and expose the same `lzRoute()` [verified]; BNB/ETH/Ape ones assumed identical [unverified] |
| Claymons | same older factories | bridge currently disabled in `bridge.json` |
| Island's (omni) | not a factory escrow | escrows owned by MC directly; **out of scope here**, config not read |

### 1.3 The live example
Ohmies #152, RH→Base, tx `0x4e0ad3b9…762fca`, nonce 1 on that pathway [verified from LayerZero Scan, 6:49 PM ET]:
- Sent 6:30:44 PM ET (block 130211933). LayerZero "readiness" at +2 s. Status `INFLIGHT – Ready for DVNs to verify`, DVN `0x9e05…ac25` (Labs) = `WAITING`, executor not started.
- Robinhood blocks are ~0.1 s (11,295 blocks in 1,130 s measured), so 20 confirmations ≈ 2 s. Confirmations are fine; the wait is the single Labs DVN **[verified]**. Why the Labs DVN is slow on Robinhood is **[unverified]**.
- The LayerZero quote for this route right now: platform fee 0.0001345 ETH (≈$0.19) + LayerZero 0.000207 ETH (≈$0.30). Of that LayerZero part only 0.0000073 ETH (≈$0.01) is the Labs **DVN**; the rest is the Labs executor + LayerZero treasury [verified via `getFee`; split of the remainder not read].

### 1.4 What the repo already has
- `/workspace/BRIDGE` (Lil Foots Abstract bridge) already contains a custom DVN: `src/dvn/ExecutorDVN.sol` (deployed on Abstract, ETH, Base, BNB, Ape, RH; addresses in `BRIDGE/worker/sign-relay/src/config.js`) and a Cloudflare signer Worker (`worker/sign-relay`). It proves the LayerZero mechanics work (verify→commit→lzReceive in one tx; fork tests in `BRIDGE/test/fork`). It is **not** suitable as-is for MultiSea: single signer EOA; `getFee`/`assignJob` charge 0; any trust in "executor ADMIN_ROLE" is irrelevant to us; it hard-blocks ApeChain nonces 1–2 for **every** receiver (would break MultiSea escrows' first two messages into ApeChain); and its relay key/worker belong to the Lil Foots bridge, so reusing them would couple two products' blast radius. I reuse its structure, not its deployment or key.
- `MultiSeaFactoryV3.wire()` already builds exactly the config we need (required DVN = `lzRoute.dvn`); changing the DVN needs **no new factory**. Details §7.
- The worker already runs `*/5` and `*/15` cron and holds `BRIDGE_OPERATOR_PK`; no Durable Objects yet.

---

## 2. How LayerZero V2 delivery works (what we replace) [verified from the library source in `contracts/node_modules/@layerzerolabs`]

1. Send: the source escrow calls `endpoint.send` → `SendUln302` calls `assignJob` on **each configured DVN** and the executor, and credits their fees to `fees[dvn]`. Emits `PacketSent(encodedPacket, options, sendLibrary)`.
2. Verify: the DVN calls `ReceiveUln302.verify(header, payloadHash, confirmations)` on the destination. **Anyone can call it; the record is stored under `msg.sender`.** A "DVN" is just an address.
3. Commit: anyone calls `ReceiveUln302.commitVerification(header, payloadHash)`. It reads the **current** receive config at that moment, requires every required DVN (and the optional threshold) to have verified with at least the configured confirmations, then calls `endpoint.verify`.
4. Execute: anyone calls `endpoint.lzReceive(origin, receiver, guid, message, "")`. This succeeds only if all **earlier nonces on that same path are already committed or executed** (`_clearPayload` loops from the lazy nonce). The escrow ignores the executor argument.

Consequences that shape this design:
- **A receive-side config change takes effect for in-flight messages.** Once Base requires *our* DVN, a Labs-verified-only message is no longer committable. Not stranded, because we can verify it too (§8.2), but it must be planned.
- **In-flight #152 (nonce 1 on RH→Base for Ohmies) blocks every later message on that path from executing until nonce 1 is committed.** Either Labs finally verifies it or our DVN does after cutover. This directly conflicts with "don't touch in-flight messages" for that one path; see open question 2.
- The on-chain `confirmations` number is only compared against what the DVN *reports*. **The real confirmation depth is enforced by our service**; the config number just has to be ≤ what we report.
- `lzReceive` that reverts does not block later nonces (the payload hash stays). Only an uncommitted nonce blocks.
- The send library lets a DVN withdraw its accrued fee: `SendUln302.withdrawFee(to, amount)` called by the DVN contract itself.

---

## 3. Target architecture

```
 holder ──send──▶ source escrow ──endpoint.send──▶ SendUln302
                                                   ├─ DVN_src.assignJob()   records (header→payloadHash), credits fee
                                                   └─ Labs executor.assignJob() (still paid in phase 1)
                      │ PacketSent
                      ▼
   Cloudflare: Verifier DO (one per source chain)  ── waits N confs, re-reads source from ≥2 RPCs
        │  sign (EIP-712)                          ── 2nd independent verifier signs the same packet
        ▼
   Relay DO (one per destination chain, owns the relayer wallet + nonce)
        └─ tx: DVN_dst.verifyAndDeliver(packet, sigs)
                 ├─ ReceiveUln302.verify(...)           (as DVN_dst)
                 ├─ ReceiveUln302.commitVerification(...)
                 └─ endpoint.lzReceive(...)  ──▶ dest escrow mints / releases
```

### 3.1 Contracts: `MultiSeaDVN` (same code on every chain)
One contract per chain (5 total; ApeChain deferred while halted). Constructor: `endpoint, sendUln, receiveUln, owner, signers[], threshold, guardian, feeUpdater, trustedFactories[]`.

**Send side (called by SendUln302)**
- `assignJob(param, options)`: reverts unless `endpoint.isRegisteredLibrary(msg.sender)` **and** `endpoint.getSendLibrary(param.sender, param.dstEid) == msg.sender` (same guard as `ExecutorDVN`; stops spoofed records). Also reverts unless `param.sender` is a MultiSea escrow (`IOwnable(sender).owner()` ∈ `trustedFactories`). Records `packetHash[keccak256(header)] = payloadHash`, emits `JobAssigned`, returns `fee`.
- `getFee(dstEid, confirmations, sender, options)`: returns `feeTo[dstEid]` (a native-wei value in this chain's token) for trusted senders, **reverts for everyone else**, so an unrelated OApp cannot misconfigure us as its DVN and expect service.
- Autonomy: because trust = "escrow owned by a trusted factory", **new listings need no per-collection step** on the DVN.

**Receive side (called by our relayer; anyone may call, only valid signatures work)**
- `verifyAndDeliver(bytes encodedPacket, bytes[] sigs)` and a batch variant (packets in nonce order). Steps: parse the 81-byte header (version 1, `dstEid == endpoint.eid()`, receiver is a trusted-factory escrow, `srcEid` not paused); recompute `payloadHash`; recover `threshold` **distinct** signers from an EIP-712 `Attest(srcEid, dstEid, headerHash, payloadHash, confirmations)`; enforce rate limit/breaker (§6); read the receiver's ULN config to get the required `confirmations` and confirm this DVN is required; call `verify`, then `commitVerification`; then `lzReceive{gas: deliveryGas}` inside `try/catch` so a failing delivery still leaves the packet committed (emit `DeliveryFailed`), and retries are just a `lzReceive` call by anyone (including the Labs executor, which is a free fallback while it is still configured).
- No ApeChain nonce special-casing (see open question 11).

**Fees**
- `withdrawFees(sendLib, to, amount)`: calls `SendUln302.withdrawFee`. `to` must be in an owner-managed `payees` set (relayer wallets, treasury). `feeCollector` role (the relayer service) may only move fees to the relayer wallet on the same chain, so top-ups are autonomous but cannot be redirected.
- `setFee(dstEid, wei)`: `feeUpdater` role, bounded by owner-set `minFee/maxFee` and a max ±25% change per call. Updated every 5 min by the existing `*/5` cron (price + gas oracle, see §5.3). A compromised updater can only move fees inside the bounds.

**Admin (owner = MC)**: `setSigners`, `setThreshold`, `setBounds`, `setRateLimit`, `setPayee`, `setTrustedFactory`, `unpause`, `setBreakerDelay`. Guardian can only `pause`.
Size [estimate]: ~8–10 KB bytecode, ~2.5 M gas to deploy (the deployed `ExecutorDVN` is ~4.9 KB).

### 3.2 Signer set
- 3 keys, **threshold 2**, EIP-712 attestations (so the signed message is bound to chain + contract and cannot be replayed on another chain).
  - **S1** – Verifier A (Cloudflare secret `DVN_SIGNER_A`).
  - **S2** – Verifier B: a separate Worker with a **different secret and different RPC providers**. Ideally a different Cloudflare account (otherwise one account compromise yields both; see §9).
  - **S3** – MC's own wallet/hardware key. Not online. Can attest by hand in an emergency or if a verifier is down, and is the tiebreak.
- Signers never hold gas and never send transactions.
- Key hygiene: new keys generated for this (never the Lil Foots relay key, never `BRIDGE_OPERATOR_PK`, never `LAUNCHPAD_APPROVER_KEY`). They are stored only as Cloudflare secrets (S3 never leaves MC). No key is ever printed or committed.
- Rotation: `setSigners` by owner; one tx per chain.

### 3.3 Why a fee table instead of LayerZero's price feed
Labs' own DVN reads LayerZero's PriceFeed. I did not check whether a public read-only PriceFeed is exposed on all 5 chains **[unverified]**, so the default is our bounded table updated by cron. If a feed turns out readable on all chains it can replace the table later.

---

## 4. Off-chain service (Cloudflare)

### 4.1 Can the worker meet the latency?
- **Cron Triggers: no.** Minimum granularity is 1 minute (the worker's current crons are 5/15 min). Used only as heartbeat + backstop + fee updater.
- **Durable Object alarms: yes in principle.** A DO can re-arm `setAlarm(now + 1000)` and poll. One DO per source chain (watcher) and one per destination chain (relayer, which also gives us single-writer nonce management for the relayer wallet, important so two deliveries never collide on a nonce). Needs the Workers Paid plan [Free plan allows SQLite DOs but at 100k requests/day, which a 1 s poll exceeds]. **Whether alarms hold ~1 s cadence reliably is [unverified]; test before promising seconds.**
- **Nudge (fastest, no polling):** as soon as the holder's wallet sees the send receipt, the site POSTs `{srcChain, txHash}` to `api.multisea.io/dvn/nudge`. The watcher DO starts that packet immediately. The 1 s alarm poll then only catches un-nudged sends (direct contract calls) — it can run slower when idle.
- Cost [estimate, from Cloudflare's published DO pricing]: 5 chains × 1 alarm/s ≈ 13 M alarm-requests/month ≈ $1.8 above the 1 M included, plus duration ≈ 250k GB-s (inside the 400k included) + $5 plan ≈ **$7–10/month**. Adaptive polling (1 s only while something is in flight or recent, ~5 s idle) cuts that further.

### 4.2 Per-packet pipeline (state kept in DO SQLite, key = `guid`)
`SEEN → CONFIRMED → SIGNED → SUBMITTED(txHash) → DELIVERED | FAILED(reason)`
1. **Detect** `PacketSent` on the source endpoint (log filter on our escrows' sends: the escrow address is in the packet header; the DVN also emitted `JobAssigned`). Ignore anything whose sender is not a trusted-factory escrow or whose destination config does not name our DVN.
2. **Wait for depth** (table in §4.3), then **re-read**: fetch the tx receipt again by hash from ≥2 independent RPCs; require same `blockHash`, status success, and `DVN_src.packetHash(headerHash) == payloadHash` read at that depth. If the block hash changed, drop and restart (reorg).
3. **Second signer**: verifier B repeats steps 1–2 independently and returns its signature (over HTTPS/service binding, ~0.3–0.5 s).
4. **Relay**: the destination relay DO simulates (`eth_call` + `estimateGas`), then sends `verifyAndDeliver`. Gas limit = max(300k, option gas from the packet) + overhead.
5. **Idempotency**: before sending, read `endpoint.lazyInboundNonce` and `inboundPayloadHash`; if the nonce is already executed, mark DELIVERED and stop; if committed-not-executed, only call `lzReceive`. Duplicate nudges and polls collapse onto `guid`.
6. **Ordering**: per path (`srcEid, sender, receiver`) deliver in nonce order; if nonce N−1 is uncommitted, verify it first (this is also how pre-cutover Labs-assigned messages get rescued, §8.2). Batches use the batch entry point.
7. **Retries**: failed simulate → exponential retry (0.5 s, 1 s, 2 s, … cap 30 s) up to 15 min, then alarm. Underpriced/stuck tx → replace with +25% fee after 2 blocks on the same nonce. `DeliveryFailed` (committed but reverted) → retry `lzReceive` with higher gas, then alert.
8. **Manual fallback** (no service needed): the packet + signatures are in a public `GET /dvn/packet/<guid>`; any holder can submit `verifyAndDeliver` from their own wallet (same as the "finish a stuck mint" idea in the BRIDGE repo). Even without us, anyone can call `endpoint.lzReceive` once committed.

### 4.3 Confirmation depth per source chain (speed vs reorg risk)
Block times measured live [verified]: RH ~0.10 s, Base ~0.20 s, BNB ~0.45 s, Ape ~0.65 s, ETH ~12 s. Today's values are the "keep" column. The on-chain config number is set to the same value, but it is **our service that actually waits**.

| Source | Today | Proposed (fast) | Wait | Reasoning |
|---|---|---|---|---|
| Robinhood | 20 | **20** (10 = "turbo") | ~2 s (1 s) | Orbit chain with a central sequencer; extra blocks add little protection against a sequencer reorg, so going lower is cheap speed but keep 20 for zero added risk |
| Base | 10 | **10** (5) | ~2 s (1 s) | Same logic; 200 ms blocks |
| BNB | 20 | **10** | ~4.5 s (was 9 s) | Short reorgs have happened on BNB Chain; 10 blocks is cheap insurance **[reorg history unverified]** |
| ApeChain | 20 | **20** (when reopened) | ~13 s | Halted; keep as is until reopened |
| Ethereum | 15 | **3** (today 15 = 3 min) | ~36 s | Lower than today: 1–2 block reorgs occur on Ethereum, deeper is very rare. Trade-off for MC (question 10): 3 blocks (~36 s) vs keeping 15 (3 min) vs 32+ blocks (~6.4 min "safe") |

Residual risk of fast confirmations: a source tx reorged out **after** we delivered = the holder keeps the original and also gets the copy. Impact is bounded by the rate limits in §6.

### 4.4 Expected end-to-end time per route [estimate]
Total = source depth + detect (nudge ~0.2 s / poll ≤1.2 s) + RPC re-read (~0.3 s) + 2nd-signer round trip (~0.4 s) + destination inclusion (≈ one block of the destination + RPC).

| Route | Today (Labs DVN) | Proposed |
|---|---|---|
| RH → Base | unbounded (#152: 19+ min and counting) | **~4–6 s** |
| Base → RH | not measured | **~4–6 s** |
| RH ↔ BNB | not measured | **~5–7 s** (BNB→RH ~8–10 s with 10 conf) |
| any L2 → Ethereum | not measured | **~10–20 s** (ETH block wait dominates) |
| Ethereum → any L2 | ≥3 min by config | **~40 s** (3 conf) or ~3 min if we keep 15 |
| any ↔ ApeChain | halted | ~5 s into Ape, ~16 s out of Ape (when reopened) |

I have only one live sample of Labs' behaviour on this path (#152). I did not measure other routes **[unverified]**.

---

## 5. Gas, fees and who pays

### 5.1 Delivery cost (paid by our relayer wallet on the destination chain)
One `verifyAndDeliver` ≈ **~400k gas** [estimate: verify ≈ 50k, commit incl. endpoint.verify ≈ 100k, lzReceive ≈ 150–250k for a mirror mint or an ERC721-C release; measure on a fork]. At live gas prices and on-chain feed prices [verified inputs]:

| Destination | gas price now | cost/delivery [estimate] |
|---|---|---|
| Robinhood | 0.021 gwei | ~$0.012 |
| Base | 0.052 gwei | ~$0.03 |
| BNB | 0.05 gwei | ~$0.009 |
| ApeChain | 101.7 gwei | ~$0.004 (0.041 APE) |
| **Ethereum** | **90.8 gwei** | **~$52** (0.036 ETH) |

Ethereum gas is unusually high right now; today's LayerZero quote for RH→Ethereum is 0.0618 ETH (~$88) [verified], so Ethereum bridging is already expensive for users whichever DVN we use. Ethereum price/gas will move; recheck before rollout.
(The Robinhood price feed in `mainnet.json` reads ~$2,230 while ETH reads ~$1,425; RH's native token is ETH, so I used ETH's price **[feed mismatch unverified]**.)

### 5.2 Who funds it — user pays via `getFee`, creators pay setup (unchanged)
- The user already pays `quote(...)` at the source, which sums every worker's `getFee`. Our `feeTo[dst]` = `deliveryGas(≈450k) × dstGasPrice × dstUSD ÷ srcUSD × 1.3 margin`. Example RH→Base ≈ 0.00003 ETH (~$0.04). The fee accrues on the **source** chain inside `SendUln302.fees[DVN]` and is pulled by `withdrawFees`.
- **Cost lands on the destination chain, fees land on the source chain** (opposite native balances). Traffic is two-way, so it roughly nets out, but each relayer needs a standing float and occasional rebalancing. Proposed floats [estimate]: RH 0.005 ETH (~600 deliveries), Base 0.005 ETH (~240), BNB 0.02 BNB (~1,000). Ethereum float is large, see §10.
- Autonomy: the relayer service raises an alert when a wallet's balance falls under ~100 deliveries; `withdrawFees` auto-moves accrued fees to the relayer on the same chain. Cross-chain rebalancing (e.g. sending ETH from Base to RH) stays manual for MC, **I'm not asking MC to refill anything beyond the first float**; if fee income is too small the margin is raised instead.
- The existing `MultiSeaRefuel` cannot be relied on to move float because it also rides LayerZero's default (Labs) verification **[unverified whether it currently works]**.
- Current `0x9af3…faa` gas wallet balances today: ETH 0.00018, Base 0.00013, BNB 0.0004, Ape 0.79, RH 0.0088 [verified]; it should not double as the DVN relayer. A **separate relayer wallet** per chain (same address on all chains, new key, only able to send tx; useless without valid signatures).

### 5.3 Fee updater
The existing `*/5` cron reads dest gas prices (RPC) + native prices (the same Chainlink-style feeds the escrows use) and calls `setFee`. Phase 2 can also replace the Labs executor (below), which is where most of today's fee goes.

### 5.4 Phase 2 (optional): replace the Labs executor as well
Today's fee is ~96% executor/treasury (LZ part $0.30 vs DVN $0.01). `wire()` takes `executor` from `lzRoute`, so pointing it at a tiny `MultiSeaExecutor` stub (implements `assignJob`/`getFee`, returns our fee, ignores options) would drop RH→Base to roughly $0.19 platform + $0.04 ours. Not needed for speed. Risk: if our service is down nothing auto-delivers (anyone can still call `lzReceive` after commit, but commit is ours). Whether `SendUln302` accepts such a stub needs a fork test **[unverified]**.

---

## 6. Security of a sole DVN

### 6.1 The honest risk
With our DVN as the only required DVN, **anyone who can make 2 of our 3 signers sign can forge any inbound message**, e.g. "release Ohmies #n from the native escrow to my wallet", or mint mirror copies. Max loss = every original locked in native escrows + unbounded mirror copies. Today the same power sits with Labs' DVN (a third party); the change swaps a slow third party for us.

### 6.2 Mitigations (all in the design)
1. **2-of-3 EIP-712 signers** (§3.2), independent RPC providers, source re-checked on chain at depth (`packetHash` recorded by the *source* DVN through the real send library) — a signer cannot sign something the source chain never recorded without ignoring its own check.
2. **Per-path rate limit**: at most `R` deliveries per `W` seconds per (source, destination); default **[proposal]** 20 per 10 min per destination, 5 per 10 min per receiving escrow. Above the limit packets do not revert; they enter a **time-locked queue** (default 30 min) that guardian/owner can cancel. This is the **circuit breaker**: normal traffic is instant, a burst (an attack) becomes slow and visible.
3. **Pause-only guardian key** (Cloudflare secret): can `pause` a chain/source path instantly; cannot unpause or change anything else. Used automatically by the watchtower. Worst case of its compromise = denial of service, which falls back to Labs (§9).
4. **Watchtower** (separate small Worker, own RPCs): for every `PayloadVerified` our DVN emits on any chain, it checks the matching `PacketSent` exists on the source. Mismatch → guardian `pause` within seconds + alert. Also alerts on: relayer balance low, packet pending >30 s, nonce gap, signer set changed, fee updater out of band, queue non-empty.
5. **Native-escrow awareness**: deliveries *into native escrows* (release of locked originals, `isMirror == false`) get the lowest per-escrow cap. Mirror mints are bounded by `supply`.
6. **Keys**: signing keys only as Cloudflare secrets, different secrets per verifier; S3 offline; relayer key separate and gas-only; nothing printed or committed. Deploy/admin only by MC's wallet.
7. **Per-chain isolation**: each chain has its own DVN, relayer, caps and pause flag; ApeChain stays off.
8. **Ownership**: owner = MC's wallet (or a Safe if MC prefers, question 5); signer/threshold changes are owner-only, one tx per chain.

### 6.3 Residual risks I am not able to remove
- **Cloudflare account compromise** gives an attacker both verifier secrets if A and B live in one account. Mitigation options: second Cloudflare account for B; or make S3 (MC cold) the second signer for deliveries into native escrows above a rate (slower but safer).
- **Operator key already has this power today** [verified from code]: `setLzRoute` and `wire` are `onlyOperator`, and the worker holds `BRIDGE_OPERATOR_PK`; a thief with that key can already point any escrow at a DVN of their own. The own-DVN plan does not make that worse but does make it matter more. Suggested follow-up (not part of this build): a factory V4 where the route setter is owner-only. I am not proposing to change the operator model now.
- **RPC lies / fast-confirmation reorgs**: mitigated by quorum RPC + depth; not eliminated.
- **Contract bugs**: new unaudited contract. Plan includes an independent review and a fork test against real endpoints (§10).

---

## 7. Exact on-chain changes MC signs

All by MC's wallet `0xb19F…96b1`. I sign/send nothing. Direction is covered by doing both ends (each chain's `wire` configures its **4 outgoing sends and 4 incoming receives**).

### 7.1 Why the factory works for this
- `endpoint.setConfig(escrow, lib, params)` requires the caller to be the OApp or its delegate; delegate = factory [verified]. So the only path is `factory.wire`.
- `wire` and `setLzRoute` are `onlyOperator`. MC is the factory owner but **not** an operator [verified: `operators(MC) = false` on all 5 chains]. MC adds himself with `setOperator(MC, true)` and removes himself afterwards. No outside party gets any role.
- `wire(escrow, eids, peers)` re-sets the same peers and then writes, for each listed `eid`:
  - send lib: executor config `(eid, type 1, abi.encode(10000, executor))` and ULN `(eid, type 2, abi.encode(UlnConfig(outboundConf, 1, 0, 0, [DVN], [])))`
  - receive lib: ULN `(eid, type 2, abi.encode(UlnConfig(remoteConfirmations[eid], 1, 0, 0, [DVN], [])))`
  That is `endpoint.setConfig(escrow, sendLib, …)` and `endpoint.setConfig(escrow, receiveLib, …)`; it covers **send + receive, both directions** per chain.
- Side effect to avoid: `setLzRoute` is **global per factory** and every future `wire` (the worker's automatic wiring of new listings) uses it. If MC leaves a route on our DVN on some chains but Labs on others, a new listing would wire a half-switched mesh and its messages would stick. So: pilot with a **temporary** route (set route → wire → set route back), and make the route permanent only when all chains in scope are cut over. Also pause the worker's auto-wire job during the pilot window (no listing is pending now; Ohmies, Winnie, Claymons are all wired).

### 7.2 Per chain, Phase 1 (Robinhood, Base, BNB; Ohmies), about 7 tx each
Values are those read today; use the §1.1 table for each chain.
1. **Deploy `MultiSeaDVN`** (constructor args: endpoint, sendUln, receiveUln, owner = MC, signers S1/S2/S3, threshold 2, guardian, feeUpdater, trustedFactories = that chain's current + older factory addresses).
2. `MultiSeaDVN.setFee(dstEid, wei)` for each destination (or let the updater do it after deploy).
3. `factory.setOperator(0xb19F…96b1, true)`.
4. `factory.setLzRoute((sendLib, receiveLib, executor, **NEW_DVN**, outboundConf), eids[], inboundConfs[])`. Example, Base: `((0xB532…, 0xc70A…, 0x2CCA…, NEW_DVN_BASE, 10), [30416, 30102], [20, 20])` (inbound confs = the *source* chain's outbound value, per §1.1 and §4.3; if §4.3's BNB change to 10 is adopted, BNB's own outbound becomes 10 and Base's inbound-from-BNB becomes 10).
5. `factory.wire(ohmiesEscrow, [30416, 30102], [bytes32 peer RH escrow, bytes32 peer BNB escrow])` — peers are the existing values (`escrow.peers(eid)`; left-padded escrow addresses from §1.2).
6. `factory.setLzRoute(<old route with Labs DVN>)` (only during the pilot; skip once permanent).
7. Fund the relayer wallet (a plain transfer) and, at the end, `factory.setOperator(MC, false)`.

Gas [estimate]: deploy ~2.5 M, setOperator ~50k, setLzRoute ~250k, wire with 2 eids ~500k (the measured 4-eid wire is 960k, `gas-units.json`). Cost at today's prices: **RH ≈ $0.10, Base ≈ $0.25, BNB ≈ $0.07 per chain in total** [estimate]. Ethereum (all four eids, one collection) ≈ **$490**, three collections ≈ **$740** at 91 gwei, hence last.

### 7.3 Ordering across chains (no message strands)
Do RH, Base, BNB in any order, one chain after another within a few minutes. In between, the mesh is mixed, and that is safe because: sends from a switched chain are assigned to our DVN only; the not-yet-switched destination requires Labs, so those packets simply wait until that destination switches (then our service verifies them, §8.2); and Labs-assigned packets heading to an already-switched destination are rescued the same way.

### 7.4 Later phases
- Ethereum (+ Ape when it reopens): same 7 steps.
- Winnie-the-Pooh/Claymons: the same on the **older factories** (RH+BNB `0x6a14…`, ETH+Base `0x7f93…`, Ape `0x2063…`), three escrows × 5 chains; only run after the Ohmies canary is clean.
- After everything is on: leave the route permanently on our DVN so new listings and launches are automatically fast.

---

## 8. Not touching / not stranding messages

### 8.1 Rule
Switching changes only configs. It does not call anything on in-flight messages. Pathway state is per (source eid, sender, receiver).

### 8.2 The in-flight problem and the answer
- Because the receive config is read at commit time (§2), after a destination cuts over, a packet whose only verification is Labs' cannot commit. And nonce N+1 cannot execute until nonce N is committed. So any Labs-assigned in-flight packet must be handled.
- Default plan: our service runs a **legacy sweep** at cutover: for every path into a switched destination it reads `lazyInboundNonce`, finds packets with higher nonces from the source's `PacketSent` history, and verifies them like any other. It is the same code path, and it is why nothing can strand.
- If MC wants **zero** involvement with an in-flight packet: do the cutover for that path only after Labs delivers it, or run the pilot first on a test collection (§10). For #152 specifically (nonce 1, Ohmies RH→Base), delivering it ourselves would also complete the holder's transfer to `0xfc3f…c23c` (the message pays out to the original sender) [verified from the packet payload]. That is MC's call, question 2.

### 8.3 Rollback does not strand either
Packets sent while only our DVN was assigned are never verified by Labs. So a rollback must be: (1) guardian `pause` — the UI disables new sends on the route; (2) wait for our in-flight to drain (seconds); (3) then switch the route back. Same txs as §7.2 (steps 4–5 with the old route values). The saved old values are in the §1.1 tables (Labs DVN, confirmations, libs, executors).

---

## 9. Failure modes and fallback to Labs

| Failure | Detection | Response |
|---|---|---|
| Our relayer/DO down | watchtower: packet pending >30 s | the 5-min cron re-arms the DOs; users can finish manually (§4.2.8); worst case MC rolls back |
| One verifier down | 2nd signer missing | S3 (MC) can sign by hand; or lower threshold temporarily (owner tx) |
| Key compromise suspected | watchtower mismatch / any alert | guardian `pause` (seconds) → owner `setSigners` rotate → `unpause` |
| Burst of deliveries | rate limit | breaker queues and delays; guardian/owner cancels |
| Relayer out of gas | balance alert | top up / `withdrawFees` auto top-up; users can self-submit |
| Total rollback to Labs | MC decision | §8.3, 1 + N txs per chain, 1–2 minutes of signing per chain |

**Alternative config ("B") for MC to consider:** instead of "ours required", set each receive config to *no required DVN, optional = [ours, Labs], threshold 1*. Then either one suffices: ours is fast, and if ours dies Labs delivers on its own with **no** config change. Cost: an attacker needs to break *either* ours or Labs, a weaker lock than "ours required". `wire()` can't write this shape (it always writes required-only), so it needs a small factory/config helper. MC chose "ours as the sole required DVN", so A is the design; B is listed as an option (question 14).

---

## 10. Rollout plan

0. **MC approves this design + answers §11.**
1. **Build** (no deploys): `MultiSeaDVN` + tests (Foundry; **fork tests against real RH and Base endpoints** to prove verify→commit→lzReceive for a real escrow, measure gas, test the `SendUln302` fee withdrawal and the optional executor stub); Cloudflare DO service + unit tests with mocked RPC; separate watchtower Worker.
2. **Independent review** of the contract (~400 lines) before it holds any trust. 2–3 days [estimate].
3. **Canary on a test collection** (MC's own test NFT, e.g. `LilFootsTest.sol`, listed through the factory so it costs MC only gas): deploy DVNs on RH + Base + BNB, run ≥20 bridges in both directions, measure p50/p95 and failure/retry behaviour, rehearse pause, rate-limit and rollback.
4. **Cut over Ohmies** per §7 (decision on #152 first), then bridge 1 real token and verify end to end. Watch 48 h.
5. **Make the route permanent** for new listings (after Ethereum decision), then Winnie/Claymons, then Ethereum, then ApeChain when it reopens.
6. **Phase 2 (optional)**: executor stub to cut fees.

Cost summary, all [estimate]: Cloudflare ~$7–10/mo; setup gas for the three L2/fast chains <$1 total; relayer floats ≈ $25 total; Ethereum setup ≈ $500–740 + delivery float large (50 deliveries ≈ $2,600 at today's gas), so do Ethereum when its gas is far lower or accept that Ethereum-bound transfers will cost the user ≥$50 under any DVN.

---

## 11. Open questions for MC

1. **Scope and order:** Phase 1 = Robinhood, Base, BNB (Ohmies), Ethereum and Ape later? (Ethereum is ~$500 of setup and ~$50/delivery at today's gas.)
2. **Ohmies #152 (and any in-flight):** may the cutover's legacy sweep deliver it ourselves, or must it wait for Labs / be left alone? (The endpoint cannot execute later nonces on that path until nonce 1 is committed.)
3. **Signers:** 2-of-3 with two Cloudflare verifiers + MC cold key OK? Should verifier B live in a **second Cloudflare account**?
4. **Guardian:** OK with a pause-only hot key stored as a Cloudflare secret (can only pause)?
5. **DVN owner:** MC's EOA, or a Safe?
6. **Fee:** OK that users pay our DVN fee (cost + ~30%)? Do phase 2 (replace Labs executor) afterwards?
7. **Float:** who seeds the first relayer float (RH 0.005 ETH, Base 0.005 ETH, BNB 0.02 BNB, ~ $25 total) and may fee income cover refills thereafter? Alert channel for low balance (admin panel only, or also a Grok Bot chat message)?
8. **Limits:** rate limit and breaker delay numbers (default 20/10 min per destination, 5/10 min per escrow, 30 min queue)?
9. **Include Winnie-the-Pooh and Claymons** (older factories) after Ohmies? Claymons is disabled today.
10. **Ethereum confirmations:** 3 (~36 s) vs 15 (keep, 3 min) vs 32+ (more final)?
11. **ApeChain:** the Lil Foots bridge skips inbound nonces 1–2 on ApeChain. Does that rule apply to MultiSea paths into ApeChain (I assumed no)?
12. **Cloudflare plan/account:** is the account on Workers Paid (needed for DOs)? Which account hosts the verifier(s)?
13. **Operator model:** want a follow-up factory V4 (owner-only route setter, per-eid routes)? Not needed to ship this.
14. **Fallback shape:** A (ours sole required, as chosen) or B (either ours or Labs)?
15. **Execution of the plan:** shall I build step 1 once approved? I will not build, deploy, commit or push before your go-ahead.

---

## 12. Unverified / to confirm during build
- Per-delivery gas (~400k), DVN bytecode size and deploy gas: estimates, to measure on a fork.
- Durable Object alarm cadence ~1 s in production, and Cloudflare costs: from public pricing, not measured.
- Why Labs' DVN is slow on Robinhood; behaviour of Labs on other routes (one sample: #152).
- Reorg/finality characteristics of BNB, Base, Ape, Robinhood (general knowledge, not measured).
- Older-gen factories on ETH, BNB and Ape have the same `lzRoute/wire/setOperator` interface (checked RH and Base only).
- `SendUln302` accepting an executor stub; a public LayerZero PriceFeed on all chains; Refuel working under current Labs config.
- Island's omni escrows (owned by MC directly) are not covered.
- Spot gas prices and native prices change; the Robinhood price-feed reading ($2,230) vs ETH ($1,425) is unexplained.
