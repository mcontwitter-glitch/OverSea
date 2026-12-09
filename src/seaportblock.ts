// Creator transfer rules (Limit Break ERC721-C): some collections' transfer validator refuses Seaport as the caller,
// so a MultiSea (Seaport 1.6, no zone, no conduit) sale can never be filled. Read-only checks; fail open on RPC errors.
import { encodeFunctionData, parseAbi, type Hex } from 'viem';
import { readClient } from './wallet';
import { esc } from './shell';

export const SEAPORT = '0x0000000000000068F116a894984e2DB1123eB395';
const ABI = parseAbi([
  'function getTransferValidator() view returns (address)',
  'function validateTransfer(address caller,address from,address to,uint256 tokenId)',
  'function getCollectionSecurityPolicy(address) view returns (uint8,uint120,uint120)',
]);
const PROBE_FROM = '0x00000000000000000000000000000000000a11ce' as Hex, PROBE_TO = '0x00000000000000000000000000000000000b0b01' as Hex;
export type SeaBlock = { chain: string; validator: string; listId: number | null };
const memo = new Map<string, Promise<SeaBlock | null>>();

const revertData = (e: any): string | null => {
  const hit = e?.walk?.((x: any) => typeof x?.data === 'string' && x.data.startsWith('0x') && x.data.length >= 10);
  return hit?.data ?? null;
};

/** Validator info when it blocks Seaport on `chain`, else null (no validator, Seaport allowed, or RPC trouble). */
export function seaportBlock(chain: string, token: string): Promise<SeaBlock | null> {
  const key = `${chain}:${token.toLowerCase()}`;
  let p = memo.get(key);
  if (!p) {
    p = (async () => {
      const pc = readClient(chain);
      const validator = await pc.readContract({ address: token as Hex, abi: ABI, functionName: 'getTransferValidator' }).catch(() => null) as string | null;
      if (!validator || /^0x0{40}$/.test(validator)) return null;
      try {
        await pc.call({ account: token as Hex, to: validator as Hex, data: encodeFunctionData({ abi: ABI, functionName: 'validateTransfer', args: [SEAPORT, PROBE_FROM, PROBE_TO, 0n] }) });
        return null;
      } catch (e: any) {
        if (!revertData(e)) return null; // network error, not a contract revert
        const pol = await pc.readContract({ address: validator as Hex, abi: ABI, functionName: 'getCollectionSecurityPolicy', args: [token as Hex] }).catch(() => null) as readonly [number, bigint, bigint] | null;
        const id = pol && pol[1] > 0n ? Number(pol[1]) : null;
        return { chain, validator, listId: id };
      }
    })().catch(() => null);
    memo.set(key, p);
    setTimeout(() => memo.delete(key), 10 * 60_000);
  }
  return p;
}

export const SEAPORT_BLOCK_MSG = "This collection's transfer rules block MultiSea (Seaport) sales. Nothing was signed or sent.";

export async function seaportBlocksFor(deps: { chain: string; address: string }[], names: Record<string, string>): Promise<{ b: SeaBlock; chainName: string }[]> {
  const rows = await Promise.all((deps || []).filter(d => d?.address && names[d.chain]).map(async d => ({ b: await seaportBlock(d.chain, d.address), chainName: names[d.chain] })));
  return rows.filter((r): r is { b: SeaBlock; chainName: string } => !!r.b);
}

export function seaportBlockHtml(rows: { b: SeaBlock; chainName: string }[]): string {
  if (!rows.length) return '';
  const addr = (a: string) => `<div class="ba-addr"><span class="mono" title="${esc(a)}">${esc(a)}</span><button type="button" class="obtn sm" data-copy="${esc(a)}">Copy</button></div>`;
  return `<div class="fcard ba-note" data-bridge-activate data-seaport-note>
    <h4>Enable MultiSea sales</h4>
    ${rows.map(({ b, chainName }) => `<p>MultiSea sales of this collection on ${esc(chainName)} are blocked by its transfer validator (<span class="mono">${esc(b.validator)}</span>). To enable them, the collection owner adds Seaport 1.6 to the collection's allowlist${b.listId ? ` (list id ${b.listId})` : ''} on that validator, or lowers the security level.</p>`).join('')}
    <p class="mut small">Seaport 1.6 address:</p>
    ${addr(SEAPORT.toLowerCase())}
    <p class="mut small">Until then, blocked listings are hidden on MultiSea.</p>
  </div>`;
}
