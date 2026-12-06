// Copies the built Solana program (solana/target/deploy/multisea_omni.so) to public/sol/ and updates only its size + sha256 in
// src/solartifacts.json (what /deploy-solana's Upgrade uses). Unlike gen-sol-artifacts.mjs it leaves the EVM bytecode and the
// CREATE2 addresses in config/launchpad.json alone (those contracts are live).
import fs from 'node:fs'; import crypto from 'node:crypto';
const so = fs.readFileSync('solana/target/deploy/multisea_omni.so');
fs.copyFileSync('solana/target/deploy/multisea_omni.so', 'public/sol/multisea_omni.so');
const A = JSON.parse(fs.readFileSync('src/solartifacts.json', 'utf8'));
A.so = { path: '/sol/multisea_omni.so', size: so.length, sha256: crypto.createHash('sha256').update(so).digest('hex') };
fs.writeFileSync('src/solartifacts.json', JSON.stringify(A) + '\n'); console.log('so', A.so);
