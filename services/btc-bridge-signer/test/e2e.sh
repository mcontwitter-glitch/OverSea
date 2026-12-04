#!/usr/bin/env bash
# LOCAL end-to-end for the MultiSea BTC bridge: bitcoind regtest + 3 independent ord indexes + anvil + 3 signers + coordinator.
# Scenario (MC's case): Alice locks token 1 -> first inscription to Alice; Alice deposits the ordinal back -> NFT to Alice;
# Alice sells the NFT to Bob; Bob locks it -> the SAME ordinal is released from escrow to Bob (with an RBF fee bump on the way).
# Nothing touches a public chain or a real wallet. Requires bitcoind/bitcoin-cli, ord, foundry, node 20+.
set -euo pipefail
export PATH="$HOME/.local/bin:$HOME/.foundry/bin:$PATH"
HERE="$(cd "$(dirname "$0")/.." && pwd)"; ROOT="$(cd "$HERE/../../contracts" && pwd)"
W="$(mktemp -d)"; BTC_PORT=${BTC_PORT:-18743}; EVM_PORT=${EVM_PORT:-8646}; ORD_PORT=${ORD_PORT:-18780}; SIG_PORT=${SIG_PORT:-18790}
RPCPASS="$(openssl rand -hex 16)"; TOKEN="$(openssl rand -hex 16)"
PIDS=()
cleanup() { for p in "${PIDS[@]:-}"; do kill -- -"$p" 2>/dev/null || kill "$p" 2>/dev/null || true; done; sleep 1; for p in "${PIDS[@]:-}"; do kill -9 "$p" 2>/dev/null || true; done; kill ${ANVIL_PID:-} 2>/dev/null || true
  bitcoin-cli -regtest -datadir="$W/btc" -rpcport=$BTC_PORT -rpcuser=u -rpcpassword="$RPCPASS" stop >/dev/null 2>&1 || true
  if [ "${PASSED:-0}" = 1 ] && [ "${E2E_KEEP:-0}" != 1 ]; then sleep 2; rm -rf "$W"; fi; }
trap cleanup EXIT
mkdir -p "$W/btc" "$W/keys"; umask 077; echo "workdir $W"
BCLI() { bitcoin-cli -regtest -datadir="$W/btc" -rpcport=$BTC_PORT -rpcuser=u -rpcpassword="$RPCPASS" "$@"; }
J() { node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{const j=JSON.parse(d);console.log($1)})"; }
fail() { echo "FAIL: $*"; echo "--- coord.log"; tail -40 "$W/coord.log" 2>/dev/null; for i in 1 2 3; do echo "--- signer$i.log"; tail -8 "$W/signer$i.log"; done; exit 1; }

echo "== bitcoind regtest"
bitcoind -regtest -daemon -datadir="$W/btc" -rpcport=$BTC_PORT -port=$((BTC_PORT+1)) -rpcuser=u -rpcpassword="$RPCPASS" \
  -txindex=1 -fallbackfee=0.0001 -listen=0 >/dev/null
for i in $(seq 50); do BCLI getblockchaininfo >/dev/null 2>&1 && break; sleep 0.3; done
for w in miner alice bob; do BCLI createwallet $w >/dev/null; done
MINER=$(BCLI -rpcwallet=miner getnewaddress)
BCLI generatetoaddress 110 "$MINER" >/dev/null
MINE() { BCLI generatetoaddress "${1:-1}" "$MINER" >/dev/null; }
ALICE_BTC=$(BCLI -rpcwallet=alice getnewaddress "" bech32m); BOB_BTC=$(BCLI -rpcwallet=bob getnewaddress "" bech32m)
BCLI -rpcwallet=miner sendtoaddress "$(BCLI -rpcwallet=alice getnewaddress "" bech32m)" 0.01 >/dev/null; MINE

echo "== 3 independent ord indexes (one per signer)"
ORD_URLS=()
for i in 1 2 3; do
  P=$((ORD_PORT+i)); ord --regtest --bitcoin-rpc-url http://127.0.0.1:$BTC_PORT --bitcoin-rpc-username u --bitcoin-rpc-password "$RPCPASS" \
    --data-dir "$W/ord$i" server --http-port $P > "$W/ord$i.log" 2>&1 & PIDS+=($!); ORD_URLS+=(http://127.0.0.1:$P)
done
for u in "${ORD_URLS[@]}"; do for i in $(seq 100); do curl -sf "$u/blockcount" >/dev/null && break; sleep 0.3; done; done

echo "== anvil"
anvil --port $EVM_PORT --silent & ANVIL_PID=$!
for i in $(seq 50); do cast chain-id --rpc-url http://127.0.0.1:$EVM_PORT >/dev/null 2>&1 && break; sleep 0.2; done
EVM=http://127.0.0.1:$EVM_PORT
# anvil's PUBLIC well-known dev keys (local only)
K=(0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80 0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d
   0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca120fc212f4e3d8f4b2b16 0x7c852118294e51e1f45fc9ac17ad5c5b52b6e7efc81e1b1b0b3ad6b4c3e0e6c6
   0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a 0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba
   0x92db14e403b83dfe3df233f83dfa3a0d7096f21ca9b0d6d6b8d88b2b4ec1564e)
ADDR() { cast wallet address --private-key "$1"; }
ALICE=$(ADDR ${K[4]}); BOB=$(ADDR ${K[5]}); OPS=0x0000000000000000000000000000000000000B75

echo "== signer keys (generated locally per run; npm run keygen)"
cd "$HERE"
DUMMY=(BTC_NETWORK=regtest DOTENV=/nonexistent)
declare -a BTCK ATTA
for i in 1 2 3; do
  OUT=$(env "${DUMMY[@]}" npx tsx src/index.ts keygen "$W/keys/s$i")
  ATTA[$i]=$(echo "$OUT" | J j.attester); BTCK[$i]=$(echo "$OUT" | J j.btcKey)
done
read -r B1 B2 B3 <<<"$(printf '%s\n' "${BTCK[1]}" "${BTCK[2]}" "${BTCK[3]}" | sort | tr '\n' ' ')"
BACKUP=0x$(node --import tsx -e 'import("@scure/btc-signer").then(b=>{const {randomBytes}=require("node:crypto");console.log(Buffer.from(b.utils.pubSchnorr(randomBytes(32))).toString("hex"))})')

echo "== forge script DeployBtcBridgeLocal -> anvil"
cd "$ROOT"
OUT=$(DEPLOYER_PK=${K[0]} BTC_KEY1=$B1 BTC_KEY2=$B2 BTC_KEY3=$B3 ATT1=${ATTA[1]} ATT2=${ATTA[2]} ATT3=${ATTA[3]} BACKUP_KEY=$BACKUP OPS=$OPS ALICE=$ALICE \
  forge script script/btcbridge/DeployBtcBridgeLocal.s.sol:DeployBtcBridgeLocal --rpc-url $EVM --broadcast 2>&1) || { echo "$OUT"; exit 1; }
FACTORY=$(echo "$OUT" | awk '/FACTORY 0x/{print $2}'); NFT=$(echo "$OUT" | awk '/NFT 0x/{print $2}'); GW=$(echo "$OUT" | awk '/GATEWAY 0x/{print $2}')
echo "FACTORY=$FACTORY NFT=$NFT GATEWAY=$GW"
cd "$HERE"

COMMON=(BTC_NETWORK=regtest BITCOIND_RPC_URL=http://127.0.0.1:$BTC_PORT BITCOIND_RPC_USER=u BITCOIND_RPC_PASS=$RPCPASS EVM_RPC_URL=$EVM
  FACTORY_ADDRESS=$FACTORY START_BLOCK=0 EVM_CONFIRMATIONS=1 BTC_MIN_CONFS=3 WEI_PER_SAT=10000000000 PEER_AUTH_TOKEN=$TOKEN DOTENV=/nonexistent)
echo "== 3 signers (each with its own ord index)"
for i in 1 2 3; do
  setsid env "${COMMON[@]}" ORD_URL=${ORD_URLS[$((i-1))]} SIGNER_PORT=$((SIG_PORT+i)) BITCOIND_WATCH_WALLET=w$i \
    ATTESTER_PRIVATE_KEY_FILE=$W/keys/s$i/attester_key BTC_ESCROW_PRIVKEY_FILE=$W/keys/s$i/btc_escrow_key \
    npx tsx src/index.ts signer > "$W/signer$i.log" 2>&1 & PIDS+=($!)
done
for i in 1 2 3; do for k in $(seq 60); do curl -sf http://127.0.0.1:$((SIG_PORT+i))/v1/health >/dev/null && break; sleep 0.5; done; done

echo "== coordinator fee wallet"
openssl rand -hex 32 > "$W/keys/btc_service"; printf '%s' "${K[6]}" > "$W/keys/submitter"
CO=(env "${COMMON[@]}" ORD_URL=${ORD_URLS[0]} BTC_SERVICE_PRIVKEY_FILE=$W/keys/btc_service SUBMITTER_PRIVATE_KEY_FILE=$W/keys/submitter
  SIGNER_URLS=http://127.0.0.1:$((SIG_PORT+1)),http://127.0.0.1:$((SIG_PORT+2)),http://127.0.0.1:$((SIG_PORT+3)) STATE_PATH=$W/state.json)
SVC=$("${CO[@]}" npx tsx src/index.ts address)
BCLI -rpcwallet=miner sendtoaddress "$SVC" 0.003 >/dev/null; BCLI -rpcwallet=miner sendtoaddress "$SVC" 0.002 >/dev/null; MINE

ONCE() { "${CO[@]}" FEE_RATE_FALLBACK=${RATE:-2} BUMP_AFTER_SECS=${BUMP:-1800} npx tsx src/index.ts once "$@" >> "$W/coord.log" 2>&1 || true; }
LOC() { cast call --rpc-url $EVM $GW "tokenState(uint256)((uint8,uint8,uint64,uint32,address,bytes32,uint256,bytes32))" "$1" | sed 's/[()]//g' | cut -d, -f1; }
LSTAT() { cast call --rpc-url $EVM $GW "getLock(uint256)((address,uint64,uint64,uint8,bool,uint256,uint256,bytes32,string))" "$1" | sed 's/[()]//g' | cut -d, -f4 | tr -d ' '; }
RUN_UNTIL() { # $1 = shell condition; loops coordinator + mining
  for i in $(seq 25); do ONCE "${@:2}"; cast rpc --rpc-url $EVM anvil_mine 2 >/dev/null; eval "$1" && return 0; MINE; sleep 0.3; done; return 1; }

echo "== 1) Alice locks token 1 -> first inscription to Alice ($ALICE_BTC)"
cast send --rpc-url $EVM --private-key ${K[4]} $NFT "approve(address,uint256)" $GW 1 >/dev/null
if cast send --rpc-url $EVM --private-key ${K[4]} $GW "lock(uint256,string)" 1 "bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080" --value 0.001ether >/dev/null 2>&1; then fail "non-taproot accepted"; fi
cast send --rpc-url $EVM --private-key ${K[4]} $GW "lock(uint256,string)" 1 "$ALICE_BTC" --value 0.001ether >/dev/null
cast rpc --rpc-url $EVM anvil_mine 2 >/dev/null
RUN_UNTIL '[ "$(LSTAT 1)" = 3 ]' || fail "lock 1 not released"
INS=$(cast call --rpc-url $EVM $GW "inscriptionOf(uint256)(string)" 1 | tr -d '"')
REVEAL=${INS%i0}
[ "$(LOC 1)" = 2 ] || fail "token 1 not ON_BTC"
[ "$(cast call --rpc-url $EVM $NFT 'ownerOf(uint256)(address)' 1)" = "$GW" ] || fail "NFT 1 not held by gateway"
DEST=$(BCLI getrawtransaction "$REVEAL" true | J 'j.vout[0].scriptPubKey.address'); [ "$DEST" = "$ALICE_BTC" ] || fail "inscription went to $DEST"
OPSBAL=$(cast balance --rpc-url $EVM $OPS); [ "$OPSBAL" = 1000000000000000 ] || fail "ops fee $OPSBAL"
echo "   inscription $INS -> Alice; NFT in gateway; ops got the holder-paid fee"

echo "== 2) Alice deposits the ordinal back -> NFT to Alice"
DEP_A=$(env "${COMMON[@]}" ORD_URL=${ORD_URLS[0]} npx tsx src/index.ts deposit-address $GW $ALICE)
FUND=$(BCLI -rpcwallet=alice listunspent 1 | J 'j.find(u=>u.amount>0.001).txid+":"+j.find(u=>u.amount>0.001).vout+":"+j.find(u=>u.amount>0.001).amount')
IFS=: read -r FT FV FA <<<"$FUND"
CHG=$(BCLI -rpcwallet=alice getrawchangeaddress bech32m)
CHGAMT=$(node -e "console.log(((Math.round($FA*1e8)-3000)/1e8).toFixed(8))")
RAW=$(BCLI createrawtransaction "[{\"txid\":\"$REVEAL\",\"vout\":0},{\"txid\":\"$FT\",\"vout\":$FV}]" "[{\"$DEP_A\":0.00000546},{\"$CHG\":$CHGAMT}]")
SIGNED=$(BCLI -rpcwallet=alice signrawtransactionwithwallet "$RAW" | J j.hex)
DTX=$(BCLI sendrawtransaction "$SIGNED")
echo "   deposit tx $DTX -> $DEP_A (escrow script, 2-of-3 MultiSea signers; labelled for Alice)"
RUN_UNTIL '[ "$(LOC 1)" = 3 ]' notify $GW $ALICE $DTX || fail "deposit not claimed"
[ "$(cast call --rpc-url $EVM $NFT 'ownerOf(uint256)(address)' 1)" = "$ALICE" ] || fail "NFT 1 not with Alice"

echo "== 3) Alice sells the NFT to Bob; Bob locks it -> the same ordinal is released from escrow to Bob ($BOB_BTC)"
cast send --rpc-url $EVM --private-key ${K[4]} $NFT "transferFrom(address,address,uint256)" $ALICE $BOB 1 >/dev/null
cast send --rpc-url $EVM --private-key ${K[5]} $NFT "approve(address,uint256)" $GW 1 >/dev/null
cast send --rpc-url $EVM --private-key ${K[5]} $GW "lock(uint256,string)" 1 "$BOB_BTC" --value 0.001ether >/dev/null
cast rpc --rpc-url $EVM anvil_mine 2 >/dev/null
# get it signed + broadcast at 2 sat/vB without mining, then bump: market 6 sat/vB and BUMP_AFTER_SECS=0 -> RBF replacement
for i in $(seq 6); do ONCE; cast rpc --rpc-url $EVM anvil_mine 2 >/dev/null; [ "$(node -e 'const s=require(process.argv[1]);const l=Object.values(s.locks).find(l=>l.lockId==="2");console.log(l?.releases?.length??0)' "$W/state.json")" -ge 1 ] && break; sleep 0.5; done
RATE=6 BUMP=0 ONCE
NREL=$(node -e 'const s=require(process.argv[1]);console.log(Object.values(s.locks).find(l=>l.lockId==="2")?.releases?.length??0)' "$W/state.json")
[ "$NREL" -ge 2 ] || fail "release was not fee-bumped (versions=$NREL)"
BUMPED=$(node -e 'const s=require(process.argv[1]);const r=Object.values(s.locks).find(l=>l.lockId==="2").releases;console.log(r[r.length-1].txid)' "$W/state.json")
BCLI getmempoolentry "$BUMPED" >/dev/null || fail "bumped release not in mempool"
RUN_UNTIL '[ "$(LSTAT 2)" = 3 ]' || fail "lock 2 not released"
FINAL=$(node -e 'const s=require(process.argv[1]);console.log(Object.values(s.locks).find(l=>l.lockId==="2").finalTxid)' "$W/state.json")
[ "$FINAL" = "$BUMPED" ] || fail "final release $FINAL is not the bumped version $BUMPED"
DEST=$(BCLI getrawtransaction "$FINAL" true | J 'j.vout[0].scriptPubKey.address'); [ "$DEST" = "$BOB_BTC" ] || fail "release paid $DEST"
VIN0=$(BCLI getrawtransaction "$FINAL" true | J 'j.vin[0].txid+":"+j.vin[0].vout'); [ "$VIN0" = "$DTX:0" ] || fail "release did not spend escrow"
for u in "${ORD_URLS[@]}"; do
  for k in $(seq 30); do AT=$(curl -s -H 'Accept: application/json' "$u/inscription/$INS" | J 'j.satpoint'); [ "${AT%%:*}" = "$FINAL" ] && break; sleep 0.5; done
  [ "${AT%%:*}" = "$FINAL" ] || fail "ord $u: inscription at $AT, expected $FINAL"
done
INS2=$(cast call --rpc-url $EVM $GW "inscriptionOf(uint256)(string)" 1 | tr -d '"'); [ "$INS2" = "$INS" ] || fail "inscription changed"
[ "$(LOC 1)" = 2 ] || fail "token 1 not ON_BTC after Bob's release"

echo "== 4) safety checks"
if cast send --rpc-url $EVM --private-key ${K[4]} $GW "lock(uint256,string)" 1 "$ALICE_BTC" --value 0.001ether >/dev/null 2>&1; then fail "lock while on BTC"; fi
grep -q '"msg":"refused"' "$W/signer1.log" "$W/signer2.log" "$W/signer3.log" && echo "   (signers refused premature requests as expected)" || true
SECRETS="$RPCPASS|$TOKEN|$(cat "$W/keys/btc_service")|${K[6]#0x}"
for i in 1 2 3; do SECRETS="$SECRETS|$(cat "$W/keys/s$i/btc_escrow_key")|$(cat "$W/keys/s$i/attester_key" | sed 's/^0x//')"; done
if grep -Eiq "$SECRETS" "$W"/coord.log "$W"/signer*.log; then fail "secret leaked into logs"; fi
echo "inscription $INS: Alice (first use) -> escrow (Alice label) -> Bob, one ordinal, RBF-bumped release $FINAL"
PASSED=1
echo "E2E PASS"
