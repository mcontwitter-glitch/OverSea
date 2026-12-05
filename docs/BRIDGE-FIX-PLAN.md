# Bridge fix (GB-34 / GB-35) — as built

Status: built and verified on local forks of the live chains (Dec 5, 2026). **Nothing has been sent on-chain.** Every transaction below is signed by MC (`0xb19F…96b1`) from his own wallet on the pages listed; no server key signs any of it.

MC's decisions (GB-35): #152 delivered on Base · #505 and #48 returned on Robinhood · admin-forced returns OK · Lil Foots twins minted on Base · build everything together · **no stuck-bridge alert**.

## Why messages get stuck
Every MultiSea listing route used **1 required DVN = LayerZero Labs**. Since Apr 19, 2026 Labs refuses to sign 1/1 setups, so those messages are never verified. The fix is **2 required DVNs (LayerZero Labs + Horizen)** on every route, both directions, no optional DVNs, confirmations unchanged.

## What was built
1. **/dvn-setup** (`src/dvnsetup.ts`, `src/dvnsetupsteps.ts`, `src/bridgefixsteps.ts`, data in `config/bridgefix.json`)
   - **Ohmies Base card — deliver #152** (stuck RH → Base, nonce 1) to `0xfc3f…c23c`, after take-ownership/delegate and before convert: temporary receive config (MC = only verifier, same confirmations) → MC `verify`s the real stuck packet → `commitVerification` → `lzReceive` (mirror mints #152) → original receive config restored. Uses the real packet, so it cannot be delivered twice.
   - **Ohmies Robinhood card — return #505 → `0x51a0…1100` and #48 → `0x4967…809C`** (stuck RH → Ape): temporary peer (ApeChain id → MC) → temporary receive config → per token verify / commit / release → original receive config restored → original peer restored. The release messages use a lane nobody else uses (source = ApeChain id, sender = MC), so real ApeChain traffic (sender = Ape escrow) is unaffected.
   - **Hard read-back gates:** after each restore step the page re-reads the chain; if the config (or peer) differs from the recorded original in any field, it stops and sends nothing more on that escrow. Before starting, if the live config/peer is neither the recorded original nor the temporary one, the rescue is blocked. It is also blocked if a token is no longer in the escrow, the collection would block the release, a lane nonce is already used, or the packet does not match the escrow/lane.
   - **Every step reads the chain first** and is skipped if already done (delivered, committed, verified, temp config set, restored…), so MC can stop and resume.
   - **Refuel section:** cancel (`endpoint.skip`) the two stuck RH → Ethereum Refuel messages (nonces 1, 2) on Ethereum first; every Refuel conversion is locked until that is done. Then per chain: send config, then receive config (after the other chains' send).
   - **ApeChain lock:** the first ApeChain action is on the Ohmies Ape card: take ownership, delegate, then `skip` RH → Ape Ohmies nonces 1 and 2 (whose tokens were returned on Robinhood). Every other ApeChain conversion stays blocked until both skips show on-chain. ApeChain stays blocked while it is halted (bridge.json `pausedChains` **or** no block for 30+ minutes).
   - Escrows converted earlier (MC still the delegate) only need the config steps; no ownership round-trip.
2. **/lilfoots-twins** (`src/lilfootstwins.ts`, `src/lilfootstwinsteps.ts`, `config/lilfoots-twins.json`): only for MC's wallet. Grant MINTER_ROLE on the Base twin `0x1Ec0…508e` → `mintWithURI` each missing ID to the **payload recipient** of the original bridge (the wallet the sender chose) with the payload URI → revoke MINTER_ROLE. Already-minted IDs are skipped. Optional Arbitrum skips: not built (not requested).

   | Token | Recipient |
   |---|---|
   | #3973 | 0x4c9532Cf47089F4b24bf7B14F7B52440b215c619 |
   | #575 | 0xC8584C2e978e6b38c96717C9E0549a31195Bdad7 |
   | #2619 | 0x81c1Fa324BD24d8315AEbB66772E407e8747F211 |
   | #3817 | 0x5BA5433cdfD0160A638595f3bE829fF4d3468753 |
   | #215 | 0xF048f299b264Cf7f8C69Cc08a01fBBbF0556a5eF |
3. **MultiSeaFactoryV4** (`contracts/src/MultiSeaFactoryV4.sol`, tests `contracts/test/FactoryV4.t.sol`): V3 plus a route with `address[] dvns`. `setLzRoute` rejects anything but 2–10 sorted, unique, non-zero DVNs; `wire()` refuses without a route and writes `required = dvns` (Labs + Horizen per chain), optional none, on send and receive. New EscrowDeployer + MirrorDeployer instances (same code as V3). Deployed by MC on **/deploy-bridge-v3-fix** (V4 section, 7 signatures per chain; ApeChain listed last). Artifact: `config/bridgev4-artifact.json` (`scripts/export-bridgev4-artifact.mjs`). Runtime size 12,800 bytes.
4. **Worker** (`worker/src/bridgeauto.js`, `worker/src/dvncheck.js`, `worker/src/partner.js`)
   - Factory is config-driven: `factoryV4` per chain in bridge.json. Recorded Dec 5, 2026 (4:46 PM ET) after on-chain verification, so new listings, prepays, mirrors and wiring now use V4 on Ethereum, Base, BNB and Robinhood. ApeChain stays `null` until it restarts and V4 is deployed there. Jobs pin their factory per chain; a prepay made on V3 still lists on V3.

     | Chain | MultiSeaFactoryV4 |
     |---|---|
     | Ethereum | `0xc7157A51731e1C3EC2f1a050B48135981C2201A6` |
     | Base | `0x9211aab7dABf516ec22F37Ab03880A8460f9A0A3` |
     | BNB | `0xAe2Eab70eB18E7eE72D043d8257157b89F0d2B35` |
     | Robinhood | `0x9211aab7dABf516ec22F37Ab03880A8460f9A0A3` (same CREATE address as Base; verified, different endpoint bytecode) |
   - New `dvncheck` step after `wire`, before `publish`: every direction between the listing's escrows must require 2+ DVNs including Labs + Horizen on the sending and the receiving side, or the job is **held** (`holdKind: 'dvn'`) and not published.
   - The `refuel` step checks each Refuel route the same way before sending gas; a 1/1 route holds the job and nothing is sent.
5. **Bridge page** (`src/bridgekit.ts` `routeDvnBlock`): before quoting and before any wallet prompt, reads the source escrow's send config and the destination escrow's receive config; fewer than 2 required DVNs (or a failed read) blocks the bridge with "This route is paused…". **Effect today:** existing-collection routes (Ohmies, Winnie, Claymons) are 1/1, so their bridges show as paused until /dvn-setup converts them (a bridge sent now would get stuck anyway).
6. **No stuck-bridge alert** (MC: no alert).

## Not changed
- **Solana settings (not pinned, not asked):** Islands omni V1 send to Solana uses LayerZero's default (RH → Solana default is a dead DVN), and SolanaMover receive from Solana uses the default. Neither is live (Solana program not deployed). Pin both to 2-of-2 before Solana launches.
- Live launchpad factories (OmniEscrowV2) and Islands EVM routes were already 2-of-2.
- No contract outside the new V4 files was changed; no new escrow ownership model.

## Signatures MC signs, in signing order
**Now (ApeChain halted): 120**

| Chain | dvn-setup (3 escrows) | Rescue | Refuel | Lil Foots | V4 deploy | Total |
|---|---|---|---|---|---|---|
| Robinhood | 15 | 10 (#505, #48) | 2 | – | 7 | **34** |
| Base | 15 | 5 (#152) | 2 | 7 | 7 | **36** |
| BNB | 15 | – | 2 | – | 7 | **24** |
| Ethereum | 15 | – | 4 (2 skips first) | – | 7 | **26** |

Order used on the forks (/dvn-setup first, round-robin, so every send step lands before any receive step; V4 and Lil Foots are independent and can go any time):
1. **Robinhood, round 1 (16):** Claymons take ownership, delegate, send · Ohmies take ownership, delegate, temp peer, temp config, verify #505, commit, release, verify #48, commit, release, restore config (gate), restore peer (gate), send.
2. **Base, round 1 (11):** Claymons ownership, delegate, send · Ohmies ownership, delegate, temp config, verify #152, commit, deliver, restore config (gate), send.
   Then Winnie on RH and Base: ownership, delegate, send (3 each).
3. **BNB (15):** ownership, delegate, send for each escrow (9); after Ethereum's send steps, receive + give back for each (6).
4. **Ethereum (19):** per escrow ownership, delegate, send, receive, give back (15) · Refuel skip n1, skip n2, send, receive.
5. **Robinhood, Base round 2:** each escrow receive + give back (6 each) · Refuel send, receive (2 each). BNB Refuel send, receive (2).
6. **V4 deploy (7 per chain):** deploy factory, deploy EscrowDeployer, deploy MirrorDeployer, link escrow deployer, link mirror deployer, set route (Labs + Horizen), set gas costs. Then send the JSON from the page so MultiSea records `factoryV4`.
7. **Lil Foots (Base, 7):** grant minter, mint #3973, #575, #2619, #3817, #215, revoke minter.

**Later, once ApeChain produces blocks again: 58**

| Chain | What | Sigs |
|---|---|---|
| ApeChain | Ohmies: ownership, delegate, **skip n1, skip n2 (first)**, send, receive, give back (7) · Claymons, Winnie 5 each (10) · Refuel send, receive (2) | 19 |
| ApeChain | V4 deploy | 7 |
| Robinhood, Base, BNB, Ethereum | per chain: 3 escrows send + receive for the Ape route via delegate (6) · Refuel send + receive (2) | 8 each = 32 |

## Verified on forks (Dec 5, 2026, impersonating MC; nothing real sent)
- Full /dvn-setup page logic (same planners, replan rules, confirm checks and gates) on RH, Base, BNB, ETH: #152 owned by `0xfc3f…c23c` on Base; #505 → `0x51a0…1100` and #48 → `0x4967…809C` on Robinhood; RH config and peer for the ApeChain id restored exactly; all 12 escrows 2-of-2 on every live route and back with their factory; Refuel skips (ETH lane nonce 2) and Refuel 2-of-2 on all 4 chains; send-before-receive order never violated. Re-running is idempotent (only remaining steps run).
- ApeChain: blocked while halted; with the halt overridden on the fork, the lock keeps Claymons/Winnie blocked until the Ohmies skips land; then the whole Ape phase converts everything (all 15 escrows × 4 routes and all 5 Refuels 2-of-2).
- Lil Foots: 7 signatures; stopping after 3 and resuming skips what is done; all 5 owned by the payload recipients with the payload URIs; minter role removed.
- V4: deploy via the page steps on Base, RH, BNB, ETH (7 each, read-back clean); a new listing through the real worker pipeline (`makeBridgeAuto`) used V4 on every chain and produced escrows that require Labs + Horizen on all 12 directions, send and receive; a bridge Base → RH could not commit with only Labs and delivered after Labs + Horizen verified.
- Worker: a V3-wired (1/1) job is held at `dvncheck` and not published; a 1/1 Refuel route (real fork state) holds before any gas is sent.
- Bridge page: `routeDvnBlock` blocks Ohmies RH → Base, Ohmies RH → Ape and a V3 listing; passes V4 listing routes.
- Tests: forge 311/311 (incl. 7 FactoryV4). Worker 103/108; the same 5 failed before this change (btc, flood edgeTtl, growth quests, holderchat ×2).

## Unverified
- That Horizen actually signs live messages on RH/Ape routes (no live message tested).
- When or if ApeChain restarts.
- Base/RH L1 data fees (gas measured on forks only).
- Live wallet UX of the new pages (driven on forks by script, not in a browser wallet).
