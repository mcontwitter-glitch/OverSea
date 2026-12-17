// ERC-6551 NFT wallets for any collection that turned them on (Launchpad "ERC-6551 Token-Bound Accounts" drops, or a
// founder's toggle in the Founder tab). Same Tokenbound V3 setup as Island's wallets and the founder airdrop: canonical
// registry, AccountProxy, salt 0, bound to each chain's own token contract and chain id. No UI here.
import { concat, encodeAbiParameters, getContractAddress, type Hex } from 'viem';
import CFG from '../config/collections.json';

export const TBA = {
  registry: '0x000000006551c19487814612e58FE06813775758' as Hex,
  proxy: '0x55266d75D1a14E4572138116aF39863Ed6596E7F' as Hex, // Tokenbound V3 AccountProxy (registry implementation argument)
  impl: '0x41C8f39463A868d3A88af00cd0fe7102F30E44eC' as Hex, // AccountV3Upgradable (initialize(impl) on first use)
  salt: ('0x' + '0'.repeat(64)) as Hex,
};
/** Chains with the registry, AccountProxy and AccountV3 verified on-chain (eth_getCode, 2026-12-17). Abstract has the
 *  registry too but uses ZK-stack CREATE2 rules, so it is not offered; Solana has no ERC-6551 (EVM only). */
export const TBA_CHAINS = ['base', 'ethereum', 'apechain', 'bnb', 'robinhood'] as const;
export type TbaChain = (typeof TBA_CHAINS)[number];
/** These collections have their own token wallet pages already (/w/<id>, /w/multi-islands/<id>). */
export const OWN_WALLETS = new Set(['lil-foots', 'multi-islands']);
export type TbaRec = { enabled: boolean; source?: string; updatedAt?: string; updatedBy?: string | null };

export const isTbaChain = (k: string): k is TbaChain => (TBA_CHAINS as readonly string[]).includes(k);
/** True when the collection record (col:<slug> / ovr:<slug> from the Worker) has ERC-6551 wallets on. */
export const tbaOn = (slug: string, rec: any) => !OWN_WALLETS.has(slug) && !!rec?.erc6551?.enabled;
export const tbaUrl = (slug: string, id: number | string, k?: string) => `/w/${slug}/${id}${k ? '?chain=' + k : ''}`;
export const chainIdOf = (k: string) => BigInt((CFG.chains as Record<string, { chainId: number }>)[k].chainId);
/** registry.account(proxy, 0, chainId, token, id): the CREATE2 address (checked against the registry on load). */
export function tbaAddress(k: string, token: Hex, id: number | bigint): Hex {
  return getContractAddress({ opcode: 'CREATE2', from: TBA.registry, salt: TBA.salt, bytecode: concat(['0x3d60ad80600a3d3981f3363d3d373d3d3d363d73', TBA.proxy, '0x5af43d82803e903d91602b57fd5bf3', encodeAbiParameters([{ type: 'bytes32' }, { type: 'uint256' }, { type: 'address' }, { type: 'uint256' }], [TBA.salt, chainIdOf(k), token, BigInt(id)])]) });
}
const WALLET_IC = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="6" width="18" height="14" rx="3"/><path d="M3 10h18M16 15h2"/></svg>';
/** Item modal row: link to the token's ERC-6551 wallet (on the chain where the token is now). */
export const tbaModalRow = (slug: string, id: number, k?: string) =>
  `<div class="fwmrow"><a class="obtn sm fwwbtn" href="${tbaUrl(slug, id, k && isTbaChain(k) ? k : undefined)}">${WALLET_IC} Wallet</a><span class="mut small">This NFT's own ERC-6551 wallet: holds coins, tokens and NFTs</span></div>`;
export const tbaTag = (title = 'Every NFT has its own ERC-6551 token-bound wallet') => `<span class="ldtag mc tbatag" title="${title}">ERC-6551 wallets</span>`;
