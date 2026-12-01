// Two-way check before a creator pays to list a collection on the bridge. ERC721-C collections (Limit Break transfer
// validator) can block contract-initiated transfers; then a MultiSea escrow could take NFTs in but never send them back.
// Classic CreatorTokenTransferValidator is asked via validateTransferSim, with the factory standing in for the future
// escrow. StrictAuthorizedTransferSecurityRegistry (Ohmies) does not implement that function (reverts NotImplemented);
// we then read getCollectionSecurityPolicy and apply the same rules the escrow uses: OTC/direct-on levels can send back,
// OTC-off levels cannot unless the probe is already a whitelisted operator. Refused -> don't charge.
// MultiSeaFactoryV3 enforces the same rule on-chain (OneWayCollection) via MultiSeaEscrowV2.releaseBlocked.
import { parseAbi, type Address } from 'viem';
const HAS = parseAbi(['function getTransferValidator() view returns (address)']);
const SIM = parseAbi(['function validateTransferSim(address collection, address caller, address from, address to, uint256 tokenId) view returns (bool, bytes4)']);
const POLICY = parseAbi([
  'function getCollectionSecurityPolicy(address collection) view returns (uint8 transferSecurityLevel, uint120 operatorWhitelistId, uint120 permittedContractReceiversId)',
  'function isAccountWhitelistedByCollection(address collection, address account) view returns (bool)',
  'function isVerifiedEOA(address account) view returns (bool)',
]);

function reason(v: string) {
  return `This collection's creator transfer rules (validator ${v.slice(0, 6)}…${v.slice(-4)}) block contracts from sending NFTs, so a MultiSea escrow could take NFTs in but never send them back. Nothing was charged. To bridge it, the contract owner has to allow MultiSea's escrow on the collection's transfer whitelist (or allow OTC transfers for smart wallets) first.`;
}

/** True when this escrow/probe can send a token it holds back to `to`, according to the strict registry policy. */
async function releaseAllowedByPolicy(pub: any, v: Address, nft: Address, probe: Address, to: Address): Promise<boolean> {
  try {
    const pol = await pub.readContract({ address: v, abi: POLICY, functionName: 'getCollectionSecurityPolicy', args: [nft] }) as any;
    let level = Number(pol.transferSecurityLevel ?? pol[0]);
    if (level === 0) level = 3; // Recommended is stored as Three
    if (level === 1) return true; // policy bypassed
    if (!(level >= 2 && level <= 8)) return false;
    const directOff = level === 4 || level === 7 || level === 8;
    if (directOff) {
      const wl = await pub.readContract({ address: v, abi: POLICY, functionName: 'isAccountWhitelistedByCollection', args: [nft, probe] }).catch(() => false);
      if (!wl) return false;
    }
    if (level === 5 || level === 7) {
      const code = await pub.getCode({ address: to }).catch(() => '0x');
      if (code && code !== '0x') return false;
    }
    if (level === 6 || level === 8) {
      const eoa = await pub.readContract({ address: v, abi: POLICY, functionName: 'isVerifiedEOA', args: [to] }).catch(() => false);
      if (!eoa) return false;
    }
    return true;
  } catch {
    return false;
  }
}

export async function oneWayReason(pub: any, nft: Address, owner: Address, probe: Address): Promise<string> {
  const v = await pub.readContract({ address: nft, abi: HAS, functionName: 'getTransferValidator' }).catch(() => null) as Address | null;
  if (!v || /^0x0{40}$/i.test(v)) return '';
  try {
    const [ok] = await pub.readContract({ address: v, abi: SIM, functionName: 'validateTransferSim', args: [nft, probe, probe, owner, 0n] }) as [boolean, string];
    if (ok) return '';
    return reason(v);
  } catch {
    if (await releaseAllowedByPolicy(pub, v, nft, probe, owner)) return '';
    return reason(v);
  }
}
