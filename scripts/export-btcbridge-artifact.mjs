#!/usr/bin/env node
// Rebuild config/btcbridge-artifact.json from forge out/ (run `forge build` in contracts/ first).
import fs from 'node:fs';
const EIP170 = 24_576, EIP3860 = 49_152;
const load = n => JSON.parse(fs.readFileSync(`contracts/out/${n}.sol/${n}.json`, 'utf8'));
const hb = h => (String(h).length - 2) / 2;
const f = load('MultiSeaBtcBridgeFactory'), g = load('MultiSeaBtcGateway');
const sizes = { factory: { init: hb(f.bytecode.object), runtime: hb(f.deployedBytecode.object) }, gateway: { init: hb(g.bytecode.object), runtime: hb(g.deployedBytecode.object) } };
for (const [k, s] of Object.entries(sizes)) if (s.init > EIP3860 || s.runtime > EIP170) throw new Error(`${k} exceeds size limit ${JSON.stringify(s)}`);
const art = {
  note: 'MultiSeaBtcBridgeFactory (deploys the MultiSeaBtcGateway implementation in its constructor). UNAUDITED. MC deploys it per EVM chain from /deploy-btc-bridge or contracts/script/btcbridge/DeployBtcBridge.s.sol; founders then create one EIP-1167 gateway per collection. No keys.',
  factoryBytecode: f.bytecode.object, factoryAbi: f.abi, gatewayAbi: g.abi, sizes,
};
fs.writeFileSync('config/btcbridge-artifact.json', JSON.stringify(art, null, 2) + '\n');
console.log('wrote config/btcbridge-artifact.json', sizes);
