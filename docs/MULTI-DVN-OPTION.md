# MultiSea faster bridge — use existing LayerZero DVNs (no MultiSea verifier)

Status: RESEARCH ONLY, for MC. Nothing built, deployed, signed, committed or sent.
Written Fri Dec 4, 2026, ~7:20 PM ET. On-chain reads and Scan API pulls were live that evening.
Labels: **[verified]** = read from official metadata, chain, source, or the Scan API this session. **[estimate]** = arithmetic or extrapolation. **[unverified]** = not checked, or a third-party claim.

This is an alternative to `docs/OWN-DVN-DESIGN.md`. It does **not** deploy a MultiSea DVN, signer, or relayer. It only changes each escrow's LayerZero security stack so other already-deployed verifiers can attest, and (optionally) so the site can finish delivery itself once someone has verified.

---

## 0. Summary (plain)

- Today's setup is **one required verifier: LayerZero Labs**. Ohmies #152 (RH→Base, nonce 1, sent 6:30 PM ET) was still waiting on Labs at 7:10 PM ET **[verified]**. Two earlier Ohmies messages, RH→ApeChain nonces 1 and 2, have been waiting on Labs since Dec 2 **[verified]**.
- Labs is not generally down. On Bankr's Robinhood↔Base route, which requires **Labs + Twinstake**, Labs verified in a median **7 s** and the NFT/token arrived in a median **12 s** (RH→Base) / **16 s** (Base→RH) over 200 delivered messages **[verified, official Scan API]**.
- A third-party note claims Labs **ignores 1-of-1 (single required DVN) configs**, which would explain why MultiSea is stuck while Bankr is fast. I cannot prove a Labs policy, but the contrast is stark **[unverified as a policy; verified as a contrast]**.
- **Seven v2 DVNs** are listed in LayerZero's official metadata on **all five** MultiSea chains, have contract code, and answer `getFee`. The ones with clear live traffic on Robinhood are **Labs, Twinstake, Horizen, P2P, and Nansen**. Twinstake is the obvious partner (Bankr already uses it on this exact route).
- Recommended configs, in order of speed vs safety:
  1. **Fast (your request):** no required DVN, optional `[Labs, Twinstake, Horizen]`, threshold **1**. First of the three to sign is enough. Expected **[estimate, from Bankr first-verify + lzscan PANGEA samples]**: about **5–15 s** on RH↔Base / RH↔BNB. Security: any one of those three can release a locked NFT.
  2. **Balanced:** same three as optional, threshold **2** (2-of-3). Expected a few seconds slower than (1), much safer.
  3. **Bankr-style:** required `[Labs, Twinstake]` (2-of-2). Measured **12 s / 16 s** median on RH↔Base. Safer than (1). **Do not** switch an in-flight Labs-only path (like #152) onto this until that message is done, or you can strand it.
- `factory.wire()` can only write "one required DVN". It cannot set optional lists or a threshold. For existing escrows, MC temporarily takes ownership, calls `setConfig` himself, then hands ownership back. New listings would get the old Labs-only wire unless we later change the factory or re-wire after each listing.
- `commitVerification` and `lzReceive` are already permissionless **[verified from LayerZero source]**. A site/worker call would mainly cut the occasional slow executor tail (often 0–10 s, sometimes ~1 min in a Bankr sample), not the #152-style stall. The stall is verification, not execution.
- This does not need a MultiSea signer or a gas float beyond a little worker ETH if we submit those two calls ourselves. Users already pay each DVN's `getFee` at send time. Adding Twinstake + Horizen is about **+$0.01** on RH→Base **[estimate]**, vs Canary at about **+$1**.

---

## 1. Official sources

- DVN registry: `https://metadata.layerzero-api.com/v1/metadata/dvns` (fetched live). Same data also sits under each chain in `https://metadata.layerzero-api.com/v1/metadata`.
- Docs page `https://docs.layerzero.network/v2/deployments/dvn-addresses` is a JS shell; addresses below come from the metadata API, not that page's HTML.
- Per-chain docs (e.g. Robinhood) likewise had no useful table in the fetched HTML.
- Liveness and timing: official `https://scan.layerzero-api.com/v1/messages/...`, plus the public Robinhood dashboard on `https://lzscan.com/chains/robinhood` (p50s and recent PANGEA/Bankr rows).
- On-chain: `cast code` and `getFee(dstEid, confirmations, sender, 0x)` against each address, using the current confirmations (ETH 15, Base 10, BNB/Ape/RH 20) and the Ohmies escrow as `sender`. Destination eid used for the quote: Base (30184), except from Base, which quoted Robinhood (30416).

---

## 2. Who is deployed where

LayerZero metadata keys: `ethereum`, `base`, `bsc`, `ape`, `robinhood`. I used the **v2, non-deprecated, non-lzRead** address for each provider (lzRead is a different product). Every address below has bytecode and a working `getFee` **[verified]**.

### 2.1 On all five chains

| Provider (metadata id) | Ethereum | Base | BNB | ApeChain | Robinhood |
|---|---|---|---|---|---|
| LayerZero Labs (`layerzero-labs`) | `0x589dEDbD617e0CBcB916A9223F4d1300c294236b` | `0x9e059a54699a285714207b43B055483E78FAac25` | `0xfD6865c841c2d64565562fCc7e05e619A30615f0` | `0x6788f52439ACA6BFF597d3eeC2DC9a44B8FEE842` | `0xd01ae6905d48315f7bE10C7330aeCF8360Ef5b12` |
| Twinstake (`nethermind`) | `0xa59ba433ac34d2927232918ef5b2eaafcf130ba5` | `0xcd37CA043f8479064e10635020c65FfC005d36f6` | `0x31F748a368a893BDB5abb67ec95F232507601A73` | `0x07653d28b0F53D4C54b70eb1f9025795B23a9d6E` | `0x0ffe02df012299a370d5dd69298a5826eacafdf8` |
| Horizen (`horizen-labs`) | `0x380275805876ff19055ea900cdb2b46a94ecf20d` | `0xa7b5189bca84cd304d8553977c7c614329750d99` | `0x247624e2143504730aec22912ed41f092498bef2` | `0xDd7B5E1dB4AaFd5C8Ec3B764Efb8Ed265AA5445B` | `0x1258A278519c7f4bd997A9c3Bfd4AA802A028d89` |
| Canary (`canary`) | `0xa4fe5A5B9A846458A70cD0748228AED3Bf65c2cd` | `0x554833698ae0fb22ecc90b01222903fd62ca4b47` | `0xfA9BA83c102283958B997ADc8B44ED3a3Cdb5DDA` | `0x9BB011796fC3604d3A4FAa5863f587A33f6224af` | `0x8d77d35604a9f37f488e41d1d916b2a0088f82dd` |
| Canary Sponsored (`canary-sponsored`) | `0xf9d2c0915cac4c75b7ae359089333c8ac258e12c` | `0xd752c8dbb10158d66c91518437349002d6542986` | `0x97e19088d0c9d490a99b57fb52ad3636d7c3612c` | `0x99efcb223bad7523411c8a7abd0ed250e23dad83` | `0xa03bb092b990c24fc0f2c7c8147a742dd70ca4d7` |
| Blockaid (`blockaid`) | `0xc9ec2e72e8265868beccee5c8696c981898eedf0` | `0xa0b19a90b6fd5856cf4d08dde416edf6b15614de` | `0x68dd7cceca7d2738728185bca3db0c9199ed567a` | `0x55f454fd45246cfd65d72a56e63516650f81dd6e` | `0xe09a64787431d4c70dddf36cdb6cf5fc1536c04a` |
| ApeDVN (`apedvn`) | `0xc3d74be06eedd78b540ee5df73bac13dc6ca338a` | `0xb4001056811f032f6224140af2ada6118e33080b` | `0x68389e9d2a1a015f25850d13fd7b2df59bd40a87` | `0x19eed8719d84396ff54cf7d159fda82d61a57812` | `0x43b4a08ec8dbbfdfb1c8d7d453a0c57ed75a9ac1` |

`LZDeadDVN` is also listed on all five but is **deprecated** and must not be used. Note: ApeChain's Labs address `0x6788…e842` is the **Dead DVN address on Robinhood**. They are different contracts on different chains **[verified: Ape `0x6788` has Labs-sized bytecode and a working `getFee`; metadata names it Labs]**. Our Ape factory already points at this Labs address, not at Ape's Dead DVN `0x9c06…4bdd`.

### 2.2 On Robinhood + ETH + Base + BNB, but **not** ApeChain

Useful while ApeChain is halted, or if Ape stays off the mesh: P2P, Nansen, Luganodes, Deutsche Telekom, Fidelity, Frax, FurtherFP, Superform, StablecoinX, Blockaid Bridge Sentinel, Canary Subsidized. Paxos is on Robinhood + ETH + Base, but **deprecated on BNB**, so I would not use it.

Google Cloud's DVN is common on ETH/Base/BNB and is cheap, but it is **not** in the Robinhood or Ape metadata, so it cannot cover RH routes.

### 2.3 Fees (`getFee`, native wei → USD at ETH $1,425, BNB $430, APE $0.1065) **[verified fee, estimate USD]**

Most public DVNs quote almost the same as Labs (price-feed style). Canary (the unsponsored one) and Canary Subsidized quote ~**$1 per send**, about 200× Labs. Skip those unless we have a reason.

| From → dest used | Labs | Twinstake | Canary (avoid) |
|---|---|---|---|
| Robinhood → Base | $0.004 | $0.004 | $0.99 |
| Base → Robinhood | $0.003 | $0.003 | $1.05 |
| BNB → Base | $0.004 | $0.004 | $1.01 |
| Ethereum → Base | $0.023 | $0.023 | $0.99 |
| ApeChain → Base | $0.002 | $0.002 | $1.76 |

Horizen, P2P, Nansen, Deutsche Telekom, Fidelity, etc. were within a few percent of Labs/Twinstake on every chain I probed. The user pays **every** configured DVN at send time, including optional ones that never end up attesting. So a 1-of-3 optional set of Labs+Twinstake+Horizen adds about **two Labs-sized fees** (RH→Base ≈ +$0.008) on top of today's Labs DVN fee (~$0.004). Today's full LayerZero quote on that route is still ~$0.30, mostly the executor **[verified earlier]**.

`getFee` only proves the contract will quote. It does **not** prove that provider will actually verify a MultiSea escrow. See §3.

---

## 3. Liveness and speed

### 3.1 MultiSea right now (Labs only, required count 1)

From `GET /v1/messages/oapp/30416/0xe3ebcb…dbbd` **[verified, ~7:10 PM ET]**:

| When (UTC) | Route | Nonce | Status |
|---|---|---|---|
| 2026-12-04 23:30:44 | RH→Base (#152, tx `0x4e0ad3b9…`) | 1 | INFLIGHT, Labs `0x9e05…` WAITING (ready since +2 s) |
| 2026-12-02 23:31:27 | RH→Ape, tx `0x9c74b343…` | 2 | INFLIGHT, Labs `0x6788…` WAITING |
| 2026-12-02 20:35:57 | RH→Ape, tx `0x448dd9d7…` | 1 | INFLIGHT, Labs `0x6788…` WAITING |

No delivered MultiSea messages showed up on that OApp. ApeChain is halted on the site, which may explain why those two never finished even if Labs had signed; I did not check whether a verification tx exists on Ape **[unverified]**. #152 is going to a live chain (Base), and Labs on Base was signing Bankr messages the same evening.

### 3.2 Bankr, official Scan API (required 2: Labs + Twinstake, 20 confirmations)

OApp Base `0xe4BBB2D00aaC984CccA26ac5AbaFd7de3Afab8Bf`, Robinhood `0x178e54df3d091ee4d0b2534742ef9e3692b76526`. 200 recent messages, all DELIVERED **[verified]**:

| | First DVN verify after source block | End-to-end (source block → dest block) |
|---|---|---|
| RH→Base (n=95) | p50 **7 s**, p90 11 s (combined) | p50 **12 s**, p90 **20 s**, min 5 s, max 149 s |
| Base→RH (n=105) | same first-verify distribution | p50 **16 s**, p90 **30 s**, min 6 s, max 213 s |
| Labs verify delay | p50 7 s, p90 11 s, max 140 s | — |
| Twinstake verify delay | p50 7 s, p90 11 s, max 121 s | — |

Labs and Twinstake were effectively as fast as each other. Commit and `lzReceive` were the same destination tx in 67/200 messages, and separate in 133/200. On a 20-message subsample, the seal→execute gap was often 0–10 s, with a few at 25–50 s; first-verify→execute once reached ~97 s. So the executor is usually fine; it is not why #152 is stuck.

### 3.3 Other Robinhood traffic (lzscan.com public page, last 24 h, ~7:08 PM ET)

Not as rigorous as the Scan API pull (I did not re-fetch each row's tx):

- Network-wide: Robinhood→Base p50 **30 s**, Base→Robinhood p50 **7 s**, Robinhood→BNB p50 **8 s**, Robinhood→Ethereum p50 **21 s**, Ethereum→Robinhood p50 **3 m 16 s** (ETH confirmations dominate).
- Live examples on the same page: Bankr RH→Base delivered in **8–19 s** (2 DVNs). PANGEA routes with **no required DVN**, optional Twinstake + Pangea (their own) + Labs, delivered in **3–5 s** (RH→BNB, Base→RH, etc.).
- Other providers seen on Robinhood pathways: Horizen, P2P, Nansen, plus app-specific ones (Pangea is not in the official public DVN list and is not a candidate for us).

### 3.4 What I would actually trust

| Provider | On all 5? | Live on Robinhood routes? | Notes |
|---|---|---|---|
| LayerZero Labs | yes | yes, **fast when not 1-of-1** | Stuck on MultiSea's 1-of-1 |
| Twinstake | yes | yes, measured | Best second DVN |
| Horizen | yes | yes, many RH apps on lzscan | Good third; fee ≈ Labs |
| P2P, Nansen | no Ape | yes, on Arc↔RH etc. | Fine if Ape stays off |
| Canary / Canary Sponsored / Blockaid / ApeDVN | yes | Canary appears on non-RH routes; Sponsored/Blockaid/ApeDVN **may be app-specific** | `getFee` works; whether they will verify MultiSea is **[unverified]**. Unsponsored Canary is expensive |
| The rest in §2.2 | no Ape | not measured on RH this session | Don't lead with them |

---

## 4. Config shapes (send and receive must match)

LayerZero reads **the receive-side config at commit time** and **the send-side config at quote/assign time**. For each direction (e.g. RH→Base):

- Source (RH) **send** ULN for eid 30184 names the DVNs (RH addresses) that are paid and assigned the job, plus confirmations (today: 20).
- Dest (Base) **receive** ULN for eid 30416 names the DVNs (Base addresses) that must / may attest, plus the same confirmation count.

Those two lists must be the **same providers**. If send assigns only Labs but receive requires Labs+Twinstake, a new message can strand (Twinstake may never be assigned, and commit would wait for it). If receive lists a provider the send side didn't pay, they may still choose to attest, but I would not count on it **[unverified]**.

Executor config (type 1, on the **send** library only) stays as it is today: `maxMessageSize = 10000`, executor = that chain's Labs executor from the factory `lzRoute` (see `OWN-DVN-DESIGN.md` §1.1).

### 4.1 The `requiredDVNCount = 0` trap **[verified from UlnBase.sol]**

In a custom ULN config, `requiredDVNCount = 0` means **"use the default"** (usually Labs required), **not** "no required DVN". To clear required DVNs you must set:

- `requiredDVNCount = 255` (`type(uint8).max`, `NIL_DVN_COUNT`)
- `requiredDVNs = []`

Optional lists use a real count (not 255) and a threshold in `[1, optionalDVNCount]`. Addresses in each array must be **strictly ascending**. `_assertAtLeastOneDVN` requires the merged config to have either a required DVN or `optionalDVNThreshold > 0`.

### 4.2 Option Fast (requested): 1-of-3 optional

```
UlnConfig({
  confirmations: <same as today for that source: RH 20, Base 10, BNB 20, ETH 15, Ape 20>,
  requiredDVNCount: 255,          // NONE, not 0
  optionalDVNCount: 3,
  optionalDVNThreshold: 1,
  requiredDVNs: [],
  optionalDVNs: [addrA, addrB, addrC]  // sorted ascending, this chain's Labs + Twinstake + Horizen
})
```

First of the three to attest can be committed. Fastest and self-healing if Labs is ignoring 1-of-1. **Security: any one of those three can authorize a release.**

### 4.3 Option Balanced: 2-of-3 optional

Same as §4.2 with `optionalDVNThreshold: 2`. Safer. A bit slower (waits for two of the three). Still fine if Labs ignores a lone required seat, because they are optional peers here.

### 4.4 Option Bankr: required 2-of-2

```
UlnConfig({
  confirmations: <as today>,
  requiredDVNCount: 2,
  optionalDVNCount: 255,          // NONE (or 0 only if you also want default optionals — don't)
  optionalDVNThreshold: 0,
  requiredDVNs: [addrLabs, addrTwinstake],  // sorted
  optionalDVNs: []
})
```

Measured 12/16 s median on RH↔Base. Safer than 1-of-3. If one of the two is down, traffic waits. **Unsafe to apply to a receive path that still has a Labs-only in-flight message** (§7).

### 4.5 What not to do

- Required Labs (count 1) + optional others, threshold 1: still depends on Labs. If Labs is skipping 1-required configs, this does **not** fix #152.
- Adding a **new required** DVN on the receive side of a live path before in-flight messages on the old set are committed.
- Passing `requiredDVNCount: 0` and thinking it means "none".

---

## 5. Exact calls MC signs (existing escrows)

The factory is the escrow owner and the endpoint **delegate** **[verified]**. `endpoint.setConfig` is only callable by the OApp or its delegate. `factory.wire()` always writes `requiredDVNCount = 1`, `optional = []`, single `lzRoute.dvn`. `setLzRoute` is global per factory and cannot store a list. There is no generic `setConfig` passthrough.

So for **Ohmies** (and later Winnie / Claymons), MC does this **per chain**. No outside party gets a role. I sign nothing.

On each of Robinhood, Base, BNB (Ape later; Ethereum last because gas is high):

1. `factory.setOperator(0xb19F…96b1, true)` — MC is owner but not currently an operator **[verified]**.
2. `factory.transferEscrowOwnership(ohmiesEscrow, 0xb19F…96b1)`.
3. `escrow.setDelegate(0xb19F…96b1)` — `onlyOwner` on the OApp; this is what lets MC call `endpoint.setConfig`. Transfer of ownership does **not** move the delegate by itself **[verified from OAppCore]**.
4. `endpoint.setConfig(escrow, sendLib, params)` where `params` is, for **each remote eid** in scope:
   - `SetConfigParam(eid, 1, abi.encode(ExecutorConfig(10000, executor)))` — keep today's executor
   - `SetConfigParam(eid, 2, abi.encode(ulnConfig))` — §4.2 / 4.3 / 4.4, **this chain's** DVN addresses, confirmations = this chain's outbound number
5. `endpoint.setConfig(escrow, receiveLib, params)` where `params` is, for each remote eid:
   - `SetConfigParam(eid, 2, abi.encode(ulnConfig))` — same shape, confirmations = **that source's** outbound number (today: from ETH 15, Base 10, BNB/Ape/RH 20)
6. `escrow.setDelegate(factory)` so the factory can still `wire` later if we want.
7. `escrow.transferOwnership(factory)`.
8. `factory.setOperator(0xb19F…96b1, false)`.

Libraries, executors, factories, and Ohmies escrow addresses are in `OWN-DVN-DESIGN.md` §1.1–1.2. Remote eid lists: four counterparts on a full mesh, or two (RH and BNB) if Phase 1 is only the fast chains — but then ETH/Ape directions stay on Labs-only until those chains are done.

Worked example, **Base send+receive toward Robinhood and BNB**, Option Fast, addresses already sorted:

- Labs Base `0x9e059a54699a285714207b43B055483E78FAac25`
- Twinstake Base `0xcd37CA043f8479064e10635020c65FfC005d36f6`
- Horizen Base `0xa7b5189bca84cd304d8553977c7c614329750d99`

Sorted: Labs `0x9e05…` < Horizen `0xa7b5…` < Twinstake `0xcd37…`.

```
// send library 0xB5320B0B3a13cC860893E2Bd79FCd7e13484Dda2
// receive library 0xc70AB6f32772f59fBfc23889Caf4Ba3376C84bAf
// executor 0x2CCA08ae69E0C44b18a57Ab2A87644234dAebaE4
// escrow 0x38697779d02b4508dce4549b8671599c9070462d
// endpoint 0x1a44076050125825900e736c501f859c50fE728c

ulnToRH = UlnConfig(20, 255, 3, 1, [], [0x9e05…ac25, 0xa7b5…0d99, 0xcd37…36f6])  // conf 20 = RH outbound
ulnToBNB = UlnConfig(20, 255, 3, 1, [], [same three])                              // conf 20 = BNB outbound
// send also needs outbound conf for Base's own sends: 10
ulnSendToRH = UlnConfig(10, 255, 3, 1, [], [same three])
ulnSendToBNB = UlnConfig(10, 255, 3, 1, [], [same three])

setConfig(escrow, sendLib, [
  (30416, 1, abi.encode(ExecutorConfig(10000, 0x2CCA…e4))),
  (30416, 2, abi.encode(ulnSendToRH)),
  (30102, 1, abi.encode(ExecutorConfig(10000, 0x2CCA…e4))),
  (30102, 2, abi.encode(ulnSendToBNB)),
])
setConfig(escrow, receiveLib, [
  (30416, 2, abi.encode(ulnToRH)),
  (30102, 2, abi.encode(ulnToBNB)),
])
```

On Robinhood the same three providers, **Robinhood addresses**, must be encoded (sorted): Twinstake `0x0ffe…adf8`, Horizen `0x1258…8d89`, Labs `0xd01a…5b12`.

**About 8 transactions per chain**, three chains for Phase 1 ≈ **24 signatures**. Gas on RH/Base/BNB is small **[estimate: well under $1 total]**. Ethereum setup is the expensive one (see the own-DVN note: setConfig/wire-scale txs at ~91 gwei).

`setLzRoute` should be left on Labs during this, so a mistaken `wire()` of a **new** listing does not write a half-optional config. After cutover, **do not call `wire()` on a converted escrow** — it would overwrite the new stack back to Labs-only. New listings and launchpad wires need a later factory change (or a manual re-wire after each listing, same ownership dance). I would not do a factory V4 until this is proven on Ohmies.

Winnie-the-Pooh and Claymons sit on the **older** factories (`0x6a14…` on RH/BNB, `0x7f93…` on ETH/Base, `0x2063…` on Ape). Same steps, those factory addresses. Claymons is disabled today.

---

## 6. Permissionless `commitVerification` + `lzReceive`

Both calls are unauthenticated **[verified]**:

- `ReceiveUln302.commitVerification(header, payloadHash)` — any caller; it checks the **current** receive ULN config and that the required / threshold attestations are already in `hashLookup`.
- `EndpointV2.lzReceive(origin, receiver, guid, message, "")` — any caller, once the payload hash is verified and earlier nonces on that path are committed or executed. The escrow only cares that `msg.sender` is the endpoint.

The Labs executor already does these (often in one tx, sometimes a few seconds later). Our site or the Cloudflare worker can:

1. Watch `PacketSent` / Scan API / `PayloadVerified`.
2. Once `ReceiveUln302.verifiable(config, headerHash, payloadHash)` is true, send `commitVerification` and `lzReceive` (same tx is fine, as `ExecutorDVN` in the BRIDGE repo does).

**Time saved [estimate, from Bankr]:** usually **0–10 s**, sometimes up to ~1 min when the executor lags. It will **not** move #152, because nothing has verified it yet. It is a cheap tail-latency / stuck-executor safety net, not a replacement for adding DVNs.

Gas would be paid by a worker wallet (the existing operator is already almost empty on ETH/Base; use a tiny dedicated float, or prompt the holder's wallet, "finish delivery," like the Lil Foots stuck-mint panel). No MultiSea DVN fee machinery is required.

ApeChain inbound nonces 1–2 are **not** special-cased in MultiSea escrows (unlike the Lil Foots bridge). Anyone calling `lzReceive` for those would still be subject to whatever is actually on the Ape endpoint **[the two Ohmies Ape messages are still uncommitted, so this does not arise yet]**.

---

## 7. Effect on in-flight #152 (and the two Ape messages)

Pathway state is per `(srcEid, sender, receiver)`. RH→Base Ohmies is nonce **1**. Nothing later on that path can execute until nonce 1 is committed. The two RH→Ape messages are nonces **1 and 2** on **that** path; they do not block Base.

Receive-side config is what `commitVerification` reads **now**, not what was configured at send.

| Receive-side change | Effect on #152 |
|---|---|
| Stay Labs required | No change; still waits on Labs |
| Optional `[Labs, Twinstake, Horizen]`, threshold 1 | **Cannot strand it**: Labs alone is still enough. If Twinstake or Horizen also attest messages they were not assigned, it might **unblock** #152. Whether they do that is **[unverified]**. This is the safest cutover for a live path. |
| Optional same three, threshold 2 | Labs alone is **no longer** enough. Needs a second attestation. If the others ignore unassigned jobs, #152 waits even longer (or forever). **Don't** until #152 is delivered or you have evidence those DVNs will pick it up. |
| Required `[Labs, Twinstake]` | Same risk, sharper: Twinstake becomes mandatory. **Don't** apply this to Base-receive-from-RH until #152 is committed. |

Recommended order:

1. Change **receive** configs first, and only to **Option Fast (threshold 1) including Labs**, on destinations that still have Labs-only in-flight (Base for #152; Ape later).
2. Change **send** configs to the same provider set (so new messages assign all three).
3. After #152 is delivered, optionally tighten Base-receive-from-RH to threshold 2 or to Bankr-style required 2.
4. Leave the Ape path alone while it is halted; those two nonces are already blocking it.

Rollback: the same ownership dance, write back today's Labs-only ULN (`requiredDVNCount = 1`, `requiredDVNs = [Labs]`, `optional = []`, confirmations unchanged). Save those values from `OWN-DVN-DESIGN.md` §1.1. In-flight messages assigned to Labs+Twinstake+Horizen can still complete after rollback **if Labs is in the required set**, but only after Labs signs; better to drain first, as in the own-DVN rollback note.

---

## 8. Trade-offs vs running our own verifier

| | Existing DVNs (this doc) | Own MultiSea DVN (other doc) |
|---|---|---|
| Expected RH↔Base time | **~5–15 s** (1-of-3, estimate) or **~12/16 s median** (Bankr 2-of-2, measured) | **~4–8 s** (estimate, if we also execute) |
| Who can steal a locked NFT | Any one (1-of-3) or both (2-of-2) of the chosen providers | Whoever controls 2 of our 3 signer keys |
| New contracts / keys / float | None, except optional worker gas for commit/execute | DVN contract on each chain, 3 signer keys, relayer wallets |
| What MC signs | ~8 txs/chain to setConfig (ownership dance) | ~7 txs/chain plus deploys |
| New listings | Today's `wire()` would overwrite or still write Labs-only; needs a later factory change | Same factory issue unless `lzRoute` is pointed at our DVN on every chain |
| In-flight #152 | Threshold-1 including Labs will not strand it; may even unblock it | Our DVN can verify it after cutover (legacy sweep) |
| If Labs is slow again | The other optional DVNs still deliver (threshold 1) | We don't depend on Labs at all |
| Executor lag | Optional worker/site call, saves the tail | We already call `lzReceive` ourselves |

---

## 9. Open questions for MC

1. Which shape: **1-of-3 optional** (fastest, weaker), **2-of-3 optional** (balanced), or **Bankr 2-of-2** after #152 clears?
2. Providers: Labs + Twinstake + Horizen on all five, or add P2P/Nansen once Ape is out of scope?
3. Phase 1 = Robinhood, Base, BNB (Ohmies only) first?
4. May we switch Base's receive config for RH to threshold 1 *before* #152 is delivered (recommended, will not strand it)?
5. After Ohmies is clean, include Winnie-the-Pooh? Claymons is disabled.
6. Should the site/worker also permissionlessly commit + `lzReceive` (small extra gas, helps only the tail)?
7. Later: a factory change so new listings and launches get this stack automatically? Not needed to try Ohmies.
8. Go-ahead to write the exact calldata / a signing checklist for Phase 1 (still no broadcast until you say so)?

---

## 10. Unverified / leftovers

- Labs "refuses 1-of-1 configs" as a policy is a third-party claim (Bankr notes, 2026-07-12). I only verified the contrast: MultiSea 1-of-1 stuck, Bankr 2-of-2 fast, including Labs itself at 7 s median.
- Whether Twinstake or Horizen will attest a message they were **not** assigned (the #152 hope under threshold 1).
- Whether Canary Sponsored, Blockaid, ApeDVN, Superform, etc. will verify a third-party OApp.
- Why the two RH→Ape messages have been waiting since Dec 2 (halt vs Labs-on-Ape vs 1-of-1).
- PANGEA 3–5 s figures are from the lzscan public page, not a raw Scan API sample I computed.
- Older-gen factories on ETH, BNB, and Ape were not re-read this session (RH and Base older factories were, earlier).
- USD fee figures move with gas and prices; ETH was ~$1,425 at probe time.

---

## 10. Signing page `/dvn-setup`, first version: 1-of-3 optional (built Dec 4, 2026) — SUPERSEDED by §11

> Superseded the same day: the 1-of-3 target below is no longer what the page writes. See §11 (Labs + Horizen, 2 required). The mechanics (5 transactions, resume/skip, safety checks, `wire()` caveat) are unchanged.

**What it is.** `https://multisea.io/dvn-setup`. Admin-only actions (wallet `0xb19F…96b1`); everyone else sees a read-only status. It signs and sends nothing itself. Files: `src/dvnsetup.ts` (page), `src/dvnsetupsteps.ts` (pure read/plan/calldata logic), `config/dvnsetup.json` (verified endpoints, libraries, factories, DVN trios, escrows).

**Target config (both sides, every live route):** `confirmations` unchanged, `requiredDVNCount = 255` (none required), `optionalDVNCount = 3`, `optionalDVNThreshold = 1`, optional = LayerZero Labs, Twinstake, Horizen (sorted ascending per chain). Executor config is not touched.

**Five transactions per escrow** (the factory is the escrow owner and the LayerZero delegate, and `factory.wire()` can only write the Labs-only shape, so the admin takes the escrow, configures it directly, and gives it back):
1. `factory.transferEscrowOwnership(escrow, admin)` (factory owner only)
2. `escrow.setDelegate(admin)`
3. `endpoint.setConfig(escrow, SendUln302, [one ULN param per live route])`
4. `endpoint.setConfig(escrow, ReceiveUln302, [one ULN param per live route])`
5. `escrow.transferOwnership(factory)`. The delegate stays on the admin wallet on purpose.

**Scope.** 12 escrows on Robinhood, Base, BNB, Ethereum (Ohmies, Winnie-the-Pooh, Claymons) = 60 transactions, each with 3 live routes (ApeChain routes skipped while `bridge.json` `pausedChains` lists ApeChain). The 3 ApeChain escrows are shown as blocked. When ApeChain resumes, re-open the page: it will convert the remaining Ape routes and the 3 Ape escrows (5 tx each, ≈ 1.06M gas each).

**Resume and skip.** Nothing is stored for progress except which factory an escrow was taken from. Every step re-reads owner, delegate and the effective ULN config of every route, so it resumes from chain state and skips routes that already match. After each tx it re-reads and refuses to continue if the result is not as expected.

**Safety checks before anything is written:** each DVN has code on the chain and `getFee` succeeds for every live route; the send/receive libraries are the standard SendUln302/ReceiveUln302; the escrow's owner is a known MultiSea factory; send confirmations equal the other end's receive confirmations (otherwise the route is skipped and shown).

**Simulation (anvil forks of all five chains, impersonated admin on the local fork only; nothing sent anywhere):** all 15 escrows ran the 5 steps through the same code the page uses. Result **ALL OK**: every live route reads back exactly 1-of-3 on both sides, confirmations unchanged, skipped routes unchanged, libs and peers unchanged, owner returned to the factory, delegate = admin, a second plan has 0 transactions left. Gas for the 5 steps ≈ 0.834M per escrow on Robinhood/Base/BNB/Ethereum (about 0.37M for each of the two setConfig calls with 3 routes), ≈ 1.06M on ApeChain with 4 routes. `escrow.quote` still works on every route; the LayerZero part of the fee rises because the sender now pays all three DVNs (e.g. Base→RH +2.2%, Base→ETH +33%, RH→ETH +34%, BNB→ETH +33%; ETH-destination verifier fees are the high ones).

**In-flight check.** On a Base fork with Ohmies converted, the real RH→Base message #152 (nonce 1, still waiting for Labs) was replayed: Labs `verify` → `commitVerification` → `lzReceive` all succeed and the nonce advances to 1. Twinstake alone and Horizen alone also succeed; a stranger address cannot commit. A half-converted route works in both directions (send side old/receive side new, and the reverse), because Labs is in both. LayerZero Scan shows the only in-flight messages on these escrows are #152 and the two RH→Ape messages (nonces 1 and 2, Dec 2); RH→Ape is untouched because ApeChain routes are skipped on both ends.

**`factory.wire()` caveat.** `wire()` runs only for new listings and writes Labs-only config for the new escrow, so new collections need this page. On the converted escrows, `wire()` (and the operator) now reverts with `LZ_Unauthorized` at the endpoint, because the delegate is the admin wallet. That blocks silent overwrites; reverse it with another take-ownership/`setDelegate(factory)` round if ever needed. The factory was not redesigned.

**Unverified.** That Twinstake and Horizen's off-chain workers will actually sign messages for these OApps and how fast (assignment on-chain is verified; live timing is from the Bankr data in §3). Public DVN allow-lists, if any, are not visible on-chain.

---

## 11. Why 1-of-3 was replaced: LayerZero Labs refuses 1/1 since Apr 19, 2026; the page now writes Labs + Horizen (Dec 4, 2026)

**Cause of the stuck bridges.** Since Apr 19, 2026 the LayerZero Labs DVN's signing service reads the destination channel's `UlnConfig` and refuses to sign when Labs is the only required DVN (1/1) (LayerZero statements: https://layerzero.network/blog/kelpdao-incident-statement, Apr 19, 2026, and https://layerzero.network/blog/an-overdue-apology, May 8, 2026; LayerZero support confirmed it to MC). Every MultiSea escrow was wired Labs-only (required count 1), so Labs no longer attests those messages (RH→Base #152, two RH→Ape packets). Labs still signs when another DVN is also required: the Islands omni escrows (2 required: Labs + Horizen) deliver fine. The 1-of-3 optional design in §10 also leaves Labs as one signer among optional ones, so it was not the setup LayerZero asked for.

**New target (both sides, every live route; `config/dvnsetup.json` + `src/dvnsetupsteps.ts`):** `confirmations` unchanged (identical on both ends), `requiredDVNCount = 2` = {LayerZero Labs, Horizen} (sorted ascending per chain), `optionalDVNCount = 255` (NIL, so no optional DVN can be inherited from a default; reads back as 0 optional), threshold 0. This is the Islands setup. Per-chain Labs/Horizen addresses match LayerZero metadata, `config/launchpad.json` `requiredDVNs` and the live Islands escrows' on-chain ULN config on all five chains; Horizen exists on ApeChain (`0xDd7B…445B`, has code, `getFee` works), so Ape is ready for when it resumes.

**Order rule (why each chain is visited twice).** Send config is read at send time (every required DVN is assigned and paid); receive config is read at `commitVerification` time. If a receiver is switched to "Labs + Horizen" before the sender, new messages are assigned to Labs only and can never be committed. So per route the sending side is converted before the receiving side; between the two, Labs still refuses (old 1/1), after both it verifies with both DVNs. The page runs steps 1–3 of each escrow first and its step 4 (receive) only once every other chain's send config for the same collection is converted; the plan reports "waiting for the send step on X first".

**Fork results** (fresh anvil forks of all five chains, impersonated admin, nothing real sent): 60 transactions for the 12 live escrows (15 per chain on Robinhood, Base, BNB, Ethereum) with ApeChain skipped; 75 with ApeChain's 15 when it resumes. Order invariant never violated; every route reads back exactly Labs + Horizen / 0 optional on both sides; confirmations, libs, peers unchanged; owner returned to the factory; delegate = admin. Gas ≈ 0.50M per escrow (3 routes), ≈ 0.61M (4 routes). LayerZero fee change (`escrow.quote`): +0.3 to +1.3% on most routes, +10.6 to +11.1% on routes into Ethereum from Robinhood/Base/BNB, +0.03 to +0.2% on routes into ApeChain. On all five chains a new packet commits only with both Labs and Horizen; Labs alone, Horizen alone and a stranger all revert.

**In-flight messages.** Not fixed by this change. #152 and the two RH→Ape packets were assigned to Labs only at send time. Once the receive side requires both, they need Horizen's `verify` as well as Labs' (fork: Labs only, Horizen only: commit reverts; both: commit and `lzReceive` succeed; RH→Ape n1 then n2 deliver in order). Whether Horizen will sign a packet it was never asked to verify is **unverified**: `verify` can only be called by the DVN itself (`commitVerification` and `lzReceive` are permissionless), so this needs LayerZero Labs and Horizen to act. No ordering of the conversion rescues them (the old Labs-only receive config is exactly what Labs refuses).
