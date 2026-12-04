# MultiSea Bitcoin (Ordinals) bridge: signers + coordinator

**UNAUDITED.** Regtest by default; mainnet refuses to start unless `I_UNDERSTAND_MAINNET=yes`.
Contracts: `contracts/src/btcbridge/`. Security notes: `contracts/SECURITY-BTCBRIDGE.md`.

## What runs where

| Process | Count | Holds | Does |
|---|---|---|---|
| `signer` | 3 (on 3 separate hosts/operators) | its own BTC escrow key + EVM attester key | Verifies every request independently against **its own** bitcoind + ord and the EVM chain, then co-signs. Rejects unknown tokens, wrong inscriptions, wrong amounts, wrong addresses. |
| `bitcoind` + `ord` | 1 pair per signer | nothing secret | Each signer's own view of Bitcoin. Never share these between signers in production. |
| `coordinator` | 1 per EVM chain | BTC fee wallet key + EVM gas key (no escrow key) | Watches `Locked` events and deposit notices, asks the signers, broadcasts, bumps fees (RBF), submits SPV proofs. Anyone can do its EVM submissions; it can't move an ordinal alone. Public API: `GET /v1/quote`, `POST /v1/notify-deposit`, `GET /v1/status`. |

Any 2 of the 3 signers can release an ordinal from escrow or attest a deposit; 1 signer alone can do nothing. MC's offline
backup key can spend an escrow output only after `recoveryDelay` blocks (default 26,280, about 6 months) and on the EVM side
only owns the factory (rotate signers with a 2-day delay, revoke, pause). There are no MC or founder approvals per transfer.

The same 3 signer keys can serve every chain. Run one `signer` process per signer per chain (point `EVM_RPC_URL` /
`FACTORY_ADDRESS` at that chain) and one `coordinator` per chain, each with its **own** BTC fee wallet.

## 1. Generate keys (on each signer host, locally)

```sh
cd services/btc-bridge-signer && npm ci
npm run keygen -- ./secrets      # writes ./secrets/attester_key and ./secrets/btc_escrow_key (0600)
```

It prints only public values: `{ "attester": "0x…", "btcKey": "0x…" }`. Send those two lines to MC. Back up `./secrets`
offline; never paste the files anywhere. Do this on each of the 3 hosts; MultiSea never generates or sees the private keys.

MC also needs an **offline** backup x-only key (any taproot-capable cold wallet or `npm run keygen` on an air-gapped box;
use only its `btcKey`).

Fill `config/btcbridge.json`: `signers.btcKeys` (the 3 btcKeys, **sorted ascending**), `signers.attesters` (the 3
attester addresses), `signers.backupKey`, and `owner` (MC's factory owner wallet). Then MC deploys from `/deploy-btc-bridge`
(or `forge script script/btcbridge/DeployBtcBridge.s.sol --rpc-url <rpc> --ledger --broadcast`).

## 2. Run a signer

```sh
BTC_NETWORK=mainnet I_UNDERSTAND_MAINNET=yes \
EVM_RPC_URL=https://… FACTORY_ADDRESS=0x… START_BLOCK=<factory deploy block> \
BITCOIND_RPC_URL=http://127.0.0.1:8332 BITCOIND_RPC_USER=… BITCOIND_RPC_PASS_FILE=/path/rpcpass \
ORD_URL=http://127.0.0.1:80 \
ATTESTER_PRIVATE_KEY_FILE=./secrets/attester_key BTC_ESCROW_PRIVKEY_FILE=./secrets/btc_escrow_key \
PEER_AUTH_TOKEN_FILE=./secrets/peer_token SIGNER_PORT=8790 \
npm run signer
```

- `ord` 0.29.x JSON API, fully synced (`ord --bitcoin-rpc-url … server --http-port 80`; tested with 0.29.1).
- `bitcoind` with `txindex=1` and a descriptor watch wallet (`BITCOIND_WATCH_WALLET`, created automatically).
- Put the signer behind TLS; `PEER_AUTH_TOKEN` is a bearer token shared only with the coordinator.
- Optional: `INSCRIPTION_LISTS_DIR=<dir>` with `<gateway>.json` (`{"<inscriptionId>": tokenId}`) for collections that
  were already inscribed and committed a Merkle root on their gateway.
- `RELEASE_SAFETY_SECS` (default 36h): a signer won't commit to a release with less time left on the lock.

## 3. Run the coordinator (one per EVM chain)

```sh
BTC_NETWORK=mainnet I_UNDERSTAND_MAINNET=yes EVM_RPC_URL=… FACTORY_ADDRESS=0x… START_BLOCK=… \
BITCOIND_RPC_URL=… BITCOIND_RPC_USER=… BITCOIND_RPC_PASS_FILE=… ORD_URL=… \
BTC_SERVICE_PRIVKEY_FILE=./secrets/btc_fee_key SUBMITTER_PRIVATE_KEY_FILE=./secrets/submitter_key \
SIGNER_URLS=https://signer1…,https://signer2…,https://signer3… PEER_AUTH_TOKEN_FILE=… \
NATIVE_SYMBOL=ETH COORDINATOR_PORT=8789 STATE_PATH=./data/state.json \
npm run coordinator
```

- `npm run address` prints the BTC fee wallet address. Keep it funded with a little BTC: it pays inscription and release
  fees up front; holders reimburse them in the chain's native coin with each lock (the gateway forwards those fees to
  `opsRecipient` once a release is final). Refill from `opsRecipient` as needed.
- The submitter key only pays EVM gas for `markReleasing`/`finalizeRelease`/`claimDeposit`; keep a small balance.
- `NATIVE_SYMBOL` (ETH, BNB, APE) picks the BTC price used for quotes (`PRICE_API`, Coinbase by default).
- Publish the coordinator URL in `config/btcbridge.json` → `coordinatorApi.<chain>` and rebuild the site.
- `MAX_FEE_RATE` (sat/vB, default 100) caps fee bumps; `BUMP_AFTER_SECS` (default 1800) is the RBF interval.

## Flows

- **EVM → BTC.** Holder calls `lock(tokenId, bc1p…)` with the quoted fee. Signers check the lock, sign `Releasing`
  (lock can no longer be refunded), then either inscribe the token (first time; content from the token's metadata/image)
  or co-sign a release of the escrowed ordinal to the holder. The coordinator broadcasts, bumps fees, and after confirmations
  submits an SPV proof + 2-of-3 `Released` signatures; the NFT stays in the gateway (`ON_BTC`).
- **BTC → EVM.** `deposit-address <gateway> <wallet>` (or the site) gives the 2-of-3 escrow address labelled for that
  wallet. The holder sends the ordinal there; after 3 confirmations anyone submits the SPV proof + 2-of-3 `Deposit`
  attestations and the gateway sends the NFT to that wallet. The ordinal stays in escrow; whoever holds the NFT later can
  lock it and get the same ordinal released.
- If signers never committed within 3 days, the holder calls `refundLock` and gets the NFT and fee back.

## Tests

```sh
npm test            # unit (taproot vectors shared with Forge, PSBT checks)
npm run test:e2e    # bitcoind regtest + 3 ord + anvil + 3 signers + coordinator (needs bitcoind, ord, anvil on PATH)
```
