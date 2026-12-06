// Writes config/bridgev5-artifact.json for the V5 (Solana bridge mirrors) section of /deploy-bridge-v3-fix from forge output
// (run `forge build` in contracts/ first). Per chain: MultiSeaFactoryV5 + EscrowDeployerV3 + MultiSeaMirrorDeployer (same 7 steps as
// V4, Labs + Horizen wiring) + MultiSeaSolanaGateway (peer = the Solana Store, Labs + Horizen as the 2 required DVNs both ways) +
// factory.setSolanaGateway. Routes/DVNs come from config/bridgev4-artifact.json. Gateway confirmations match the live Solana Store's
// ULN config for each chain (scripts/sol-dvn-audit.mts): EVM -> Solana = the Store's receive confirmations, Solana -> EVM = 32.
// Abstract is not offered. No keys; nothing is sent.
import fs from 'node:fs'; import cp from 'node:child_process';
const out = n => JSON.parse(fs.readFileSync(`contracts/out/${n}.sol/${n}.json`, 'utf8')).bytecode.object;
const V4 = JSON.parse(fs.readFileSync('config/bridgev4-artifact.json', 'utf8'));
const SOL = { eid: 30168, programId: 'ELFn27BHnJV5MxtpwsZSebgfjRqFwfHEf2Ar3gzGD2LH', store: '3QrDPzgECtVhH3Lh8BPhgUXceLoZUakbVLkAeJ8nEMUY', store32: '0x' + Buffer.from(bs58('3QrDPzgECtVhH3Lh8BPhgUXceLoZUakbVLkAeJ8nEMUY')).toString('hex'), sendConfirmations: 32 };
// the Solana Store's receive confirmations per EVM chain (live, Dec 5 2026)
const SOL_RECV_CONF = { robinhood: 5, base: 10, bnb: 20, ethereum: 15, apechain: 20 };
function bs58(s) { const A = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'; let n = 0n; for (const c of s) n = n * 58n + BigInt(A.indexOf(c)); const b = []; while (n > 0n) { b.unshift(Number(n & 255n)); n >>= 8n; } while (b.length < 32) b.unshift(0); return Uint8Array.from(b); }
const chains = {};
for (const [k, c] of Object.entries(V4.chains)) {
  if (k === 'abstract') continue;
  if (!SOL_RECV_CONF[k]) throw new Error('no Solana confirmations for ' + k);
  chains[k] = { ...c, gateway: { sendConfirmations: SOL_RECV_CONF[k], receiveConfirmations: SOL.sendConfirmations } };
}
const j = { note: 'MultiSeaFactoryV5 + EscrowDeployerV3 + MultiSeaMirrorDeployer + MultiSeaSolanaGateway. Labs + Horizen as 2 required DVNs on every route (EVM mesh and Solana gateway). Deployed by the admin wallet from /deploy-bridge-v3-fix (no server key).',
  source: cp.execSync('git rev-parse HEAD', { encoding: 'utf8' }).trim(), admin: V4.admin, feeWallet: V4.feeWallet, supportedChains: V4.supportedChains, operator: V4.operator, solana: SOL,
  factory: out('MultiSeaFactoryV5'), escrowDeployer: out('EscrowDeployerV3'), mirrorDeployer: out('MultiSeaMirrorDeployer'), gateway: out('MultiSeaSolanaGateway'), chains };
fs.writeFileSync('config/bridgev5-artifact.json', JSON.stringify(j, null, 1) + '\n'); console.log('wrote config/bridgev5-artifact.json', Object.keys(chains).join(','), SOL.store32);
