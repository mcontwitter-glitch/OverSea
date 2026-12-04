# MultiSea Bitcoin (Ordinals) bridge: security notes

**Status: UNAUDITED.** Built and tested locally (Forge unit/fuzz/invariant, bitcoind regtest + ord + anvil e2e). Not deployed.
Get an external audit of `src/btcbridge/*` and `services/btc-bridge-signer/` before real value moves through it.

## Components

- `src/btcbridge/MultiSeaBtcBridgeFactory.sol`: one per EVM chain (Ethereum, Base, BNB, Robinhood, ApeChain). Owns the
  shared 2-of-3 signer keyset, SPV params and fee floors. Deploys one EIP-1167 `MultiSeaBtcGateway` per collection;
  only the collection's `owner()` can create it.
- `src/btcbridge/MultiSeaBtcGateway.sol`: per-collection escrow of the EVM NFTs and the ledger of where each token is
  (`NONE`, `LOCKED`, `ON_BTC`, `IN_ESCROW`). Daily caps and a pause switch per direction.
- `src/btcbridge/BtcTaproot.sol`: on-chain taproot (BIP-341) address derivation for the escrow / deposit addresses.
- Reused unchanged: `src/launchpad/ordinals/BtcSpv.sol` (header chain + Merkle inclusion + PoW) and `Bech32m.sol`.
  `src/island/*` is untouched.

## Trust model

| Actor | Can | Cannot |
|---|---|---|
| 3 signers (2-of-3) | Release an escrowed ordinal; attest a deposit; commit a lock to release | Act with 1 key. Release an NFT on EVM without an SPV-proven Bitcoin tx (deposits) or mark a lock done without an SPV-proven release tx. |
| Coordinator | Relay, broadcast, bump fees, submit proofs | Sign escrow spends; change any destination (signers rebuild and check the PSBT themselves) |
| Factory owner (MC's offline wallet) | Propose a new keyset (2-day delay), revoke a keyset for deposits, set confs (3-24) / PoW floor / fee floors / wallets, emergency-pause any gateway | Move NFTs or ordinals directly; skip the 2-day rotation delay |
| MC backup BTC key | Spend an escrow output alone after `recoveryDelay` blocks (default 26,280, about 6 months) | Spend before the CSV delay |
| Founder | Pause either direction, change caps (max 1000/day), hand over founder role | Release or seize anything |
| Anyone | Submit `claimDeposit` / `finalizeRelease` with valid proofs + signatures; `refundLock` after 3 days if never committed | Pass a forged proof without ~3 blocks of real mainnet PoW above the floor plus 2-of-3 signatures |

Deposit addresses: every deposit address is the collection's 2-of-3 escrow (`NUMS` internal key; leaf A = 32-byte label
`keccak(tag, chainId, gateway, wallet)` + 2-of-3 `CHECKSIGADD`; leaf B = backup key after CSV). The label only selects
who receives the NFT on the way in. The ordinal is not tied to the depositor: whoever owns the NFT later can lock it and
gets the same ordinal released (`test_aliceDepositsBobBuysBobLocksAndReceivesOrdinal`, and the e2e).

Invariant tested: each token is out of escrow on at most one chain at a time (`invariant_oneChainAtATime`), and the
gateway's ETH always covers open-lock fees plus pull refunds (`invariant_feesBackedByOpenLocks`).

## Slither (0.11.6) triage

Command: `slither src/btcbridge/MultiSeaBtcBridgeFactory.sol --filter-paths "lib/|node_modules/|src/island/" --exclude-informational --exclude-optimization`.
Aderyn: not available on this machine (no install); not run.

| Detector | Impact | Count | Verdict |
|---|---|---|---|
| arbitrary-send-eth (`Gateway._pay`) | High | 1 | False positive. Destinations are fixed: `factory.opsRecipient()` on finalize, or `msg.sender`'s own `refundOwed` in `withdrawRefund`. Refunds to a contract that rejects ETH fall back to `refundOwed` (pull), tested by `Rejecter`. |
| incorrect-equality (`revokeKeyset`, `activateKeyset`) | Medium | 2 | False positive. Comparisons against ids / `type(uint256).max` sentinel, not balances. |
| reentrancy-no-eth (`createGateway`) | Medium | 1 | Accepted. The only external call before state writes is `initialize` on our own fresh clone; `createGateway` is `nonReentrant` and `Clones.cloneDeterministic` reverts on a second create for the same NFT. |
| uninitialized-local | Medium | 10 | False positive. Zero defaults are intended (loop accumulators, `firstUse`, `last`/`ok` in signature check; 6 of them in the reused `Bech32m`/`BtcSpv`). |
| reentrancy-benign | Low | 2 | Accepted (same `createGateway` path; events after external call). |
| missing-zero-check (`initialize founder_`) | Low | 1 | Guarded by the factory: founder is the NFT's `owner()`, and `initialize` is only callable once by the factory. |
| timestamp | Low | 6 | Intended: 3-day lock window, 2-day keyset delay, 2h BTC header time tolerance, daily caps. Miner skew of seconds is irrelevant at these scales. |

## Open risks (read before going live)

1. **Bitcoin-side rules are enforced by the signers, not by a contract.** A colluding 2-of-3 can steal escrowed ordinals
   or mint false deposits (deposits still need a real SPV-proven BTC tx paying the escrow, but which token it is comes from
   the 2-of-3 indexer attestation). Use 3 independent operators, hosts and ord/bitcoind nodes.
2. **Owner key.** The factory owner can rotate signers (after 2 days, visible on-chain) and so ultimately controls the
   bridge. Keep it offline / hardware; watch `KeysetProposed` events. The backup BTC key can sweep escrow after ~6 months
   of no movement per UTXO; protect it the same way.
3. **Stuck `Releasing` lock.** After 2-of-3 sign `Releasing` the lock is no longer refundable (to prevent getting both the
   NFT back and the ordinal). If the signers then never release, the NFT stays in the gateway until a rotated keyset
   finishes it. Signers only commit with >= 36h left, and the coordinator re-broadcasts / RBF-bumps.
4. **SPV security** relies on the PoW floor (`powMaxTarget`) and 3 confirmations by default; a reorg/fork with that much
   work could forge a deposit (still needs 2-of-3 signatures). Raise `minBtcConfs` for high-value collections.
5. **Fee quotes.** Holders pay a coordinator quote (50% headroom, floored by `minLockFeeWei`). Each signer recomputes the
   BTC cost at the current fee rate and refuses to commit if the lock paid less than that minus 25% (`FEE_TOLERANCE_PCT`).
   Fee bumps after commit are paid from the coordinator's BTC fee wallet and capped by `MAX_FEE_RATE`. The per-chain
   floors in `config/btcbridge.json` are estimates; review them.
6. **Inscription content** for first-use is built from the token's metadata/image (on-chain SVG, data URI or IPFS) and
   capped at 350 KB; large images are expensive for holders.
7. **Testing gaps.** The e2e uses one bitcoind shared by the 3 ord indexes (separate per signer in production), regtest
   PoW, and anvil. No mainnet/testnet run, no fuzzing of the TypeScript PSBT builder beyond unit tests.
8. Pre-inscribed collections (Merkle root mode) must have their NFTs seeded into the gateway (`IN_ESCROW`) by the
   current holders depositing the ordinal; the root is fixed at gateway creation.
