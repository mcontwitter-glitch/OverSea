// /lilfoots-twins — pure logic: read the Base Lil Foots twin and decide the admin transactions
// (grant MINTER_ROLE to the admin → mint each missing twin to its payload recipient → revoke MINTER_ROLE). Already-minted IDs are skipped.
import { encodeFunctionData, getAddress, keccak256, parseAbi, toHex, type Address, type Hex } from 'viem';
export type TwinItem = { tokenId: number; to: Address; uri: string; abstractTx: Hex; lockId: Hex };
export type TwinCfg = { admin: Address; chain: string; twin: Address; collection: Address; originEid: number; adminWasMinter: boolean; items: TwinItem[] };
export const MINTER_ROLE = keccak256(toHex('MINTER_ROLE'));
export const ADMIN_ROLE = ('0x' + '0'.repeat(64)) as Hex;
export const TWIN_ABI = parseAbi(['function hasRole(bytes32,address) view returns (bool)', 'function grantRole(bytes32,address)', 'function revokeRole(bytes32,address)',
  'function mintWithURI(address to,uint256 tokenId,string uri)', 'function ownerOf(uint256) view returns (address)', 'function name() view returns (string)', 'error ERC721NonexistentToken(uint256 tokenId)']);
const missingTok = (e: any) => /ERC721NonexistentToken|0x7e273289/.test(String(e?.message || e) + String(e?.cause?.data?.errorName || '') + String(e?.cause?.signature || ''));
export type TwinLive = { isAdmin: boolean; isMinter: boolean; owners: (Address | null)[] };
type Pub = { readContract: (a: any) => Promise<any> };
export async function readTwin(pub: Pub, c: TwinCfg): Promise<TwinLive> {
  const rd = (functionName: string, args: any[]) => pub.readContract({ address: c.twin, abi: TWIN_ABI, functionName, args } as any);
  const [isAdmin, isMinter, ...owners] = await Promise.all([rd('hasRole', [ADMIN_ROLE, c.admin]), rd('hasRole', [MINTER_ROLE, c.admin]),
    ...c.items.map(i => rd('ownerOf', [BigInt(i.tokenId)]).then((o: string) => getAddress(o)).catch((e: any) => (missingTok(e) ? null : Promise.reject(e))))]);
  return { isAdmin, isMinter, owners };
}
export type TwinStep = { id: string; label: string; to: Address; data: Hex; needed: boolean; ready: boolean; done: (l: TwinLive) => boolean };
export function planTwins(c: TwinCfg, l: TwinLive): { blocked?: string; steps: TwinStep[]; next?: TwinStep; left: number } {
  const missing = c.items.filter((_, i) => !l.owners[i]);
  const blocked = !l.isAdmin && (missing.length > 0 || (l.isMinter && !c.adminWasMinter)) ? 'the admin wallet does not hold DEFAULT_ADMIN_ROLE on the twin; nothing can be done' : undefined;
  const steps: TwinStep[] = [];
  steps.push({ id: 'grant', label: 'Give your wallet the minter role (temporary)', to: c.twin, data: encodeFunctionData({ abi: TWIN_ABI, functionName: 'grantRole', args: [MINTER_ROLE, c.admin] }),
    needed: missing.length > 0 && !l.isMinter, ready: true, done: x => x.isMinter || x.owners.every(Boolean) });
  c.items.forEach((it, i) => steps.push({ id: `mint-${it.tokenId}`, label: `Mint Lil Foots #${it.tokenId} to ${it.to.slice(0, 8)}…${it.to.slice(-4)}`, to: c.twin,
    data: encodeFunctionData({ abi: TWIN_ABI, functionName: 'mintWithURI', args: [it.to, BigInt(it.tokenId), it.uri] }), needed: !l.owners[i], ready: l.isMinter, done: x => !!x.owners[i] }));
  steps.push({ id: 'revoke', label: 'Remove the minter role from your wallet', to: c.twin, data: encodeFunctionData({ abi: TWIN_ABI, functionName: 'revokeRole', args: [MINTER_ROLE, c.admin] }),
    needed: !c.adminWasMinter && (l.isMinter || missing.length > 0), ready: l.isMinter && missing.length === 0, done: x => !x.isMinter });
  const next = blocked ? undefined : steps.find(s => s.needed && s.ready);
  return { blocked, steps, next, left: blocked ? 0 : steps.filter(s => s.needed).length };
}
