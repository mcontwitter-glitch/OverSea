// Writes config/bridgev4-artifact.json for the V4 section of /deploy-bridge-v3-fix from forge output (run `forge build` in contracts/ first).
// MultiSeaFactoryV4 = V3 whose wire() writes 2 REQUIRED DVNs (LayerZero Labs + Horizen, ascending) on both sides. The escrow and mirror
// deployers are the same contracts as V3 (EscrowDeployer / MultiSeaMirrorDeployer), deployed again bound to the new factory.
// Per-chain route, confirmations and the factory to copy gas costs from come from config/bridgev3-fix-artifact.json; DVN addresses
// from config/dvnsetup.json (LayerZero metadata, cross-checked on-chain). No keys; nothing is sent.
import fs from 'node:fs'; import cp from 'node:child_process';
const out = n => JSON.parse(fs.readFileSync(`contracts/out/${n}.sol/${n}.json`, 'utf8')).bytecode.object;
const V3 = JSON.parse(fs.readFileSync('config/bridgev3-fix-artifact.json', 'utf8'));
const DVN = JSON.parse(fs.readFileSync('config/dvnsetup.json', 'utf8'));
const chains = {};
for (const [k, c] of Object.entries(V3.chains)) {
  const d = DVN.chains[k]; if (!d) throw new Error('no DVN data for ' + k);
  if (d.endpoint.toLowerCase() !== c.endpoint.toLowerCase()) throw new Error('endpoint mismatch ' + k);
  if (d.dvns.labs.toLowerCase() !== c.route.dvn.toLowerCase()) throw new Error('labs DVN mismatch ' + k);
  const dvns = [d.dvns.labs, d.dvns.horizen].sort((a, b) => (a.toLowerCase() < b.toLowerCase() ? -1 : 1));
  const { dvn, ...route } = c.route;
  chains[k] = { eid: c.eid, endpoint: c.endpoint, liveFactory: c.liveFactory, route: { ...route, dvns }, remoteEids: c.remoteEids, remoteConfirmations: c.remoteConfirmations };
}
// inbound confirmations on Y from X must equal X's outbound confirmations, or messages could never verify
for (const [k, c] of Object.entries(chains)) c.remoteEids.forEach((eid, i) => { const src = Object.values(chains).find(x => x.eid === eid);
  if (src && src.route.confirmations !== c.remoteConfirmations[i]) throw new Error(`confirmations mismatch: ${k} expects ${c.remoteConfirmations[i]} from eid ${eid}, which sends ${src.route.confirmations}`); });
const j = { note: 'MultiSeaFactoryV4 + EscrowDeployer + MultiSeaMirrorDeployer. wire() writes LayerZero Labs + Horizen as 2 required DVNs (optional none) on send and receive. Deployed by the admin wallet from /deploy-bridge-v3-fix (no server key).',
  source: cp.execSync('git rev-parse HEAD', { encoding: 'utf8' }).trim(), admin: V3.admin, feeWallet: V3.feeWallet, supportedChains: V3.supportedChains, operator: V3.operator,
  factory: out('MultiSeaFactoryV4'), escrowDeployer: out('EscrowDeployer'), mirrorDeployer: out('MultiSeaMirrorDeployer'), chains };
fs.writeFileSync('config/bridgev4-artifact.json', JSON.stringify(j, null, 1) + '\n'); console.log('wrote config/bridgev4-artifact.json', Object.keys(chains).join(','));
