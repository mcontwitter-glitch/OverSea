import { keccak256, encodeAbiParameters, concat, type Hex } from "viem";

/** Inscription list for an already-inscribed collection; root must equal MultiSeaBtcGateway.inscriptionRoot. */
export const leafOf = (tokenId: bigint, inscriptionId: string) =>
  keccak256(keccak256(encodeAbiParameters([{ type: "uint256" }, { type: "string" }], [tokenId, inscriptionId])));
const pair = (a: Hex, b: Hex) => keccak256(a.toLowerCase() < b.toLowerCase() ? concat([a, b]) : concat([b, a]));

export function buildTree(items: { tokenId: bigint; inscriptionId: string }[]) {
  const leaves = items.map((i) => leafOf(i.tokenId, i.inscriptionId));
  const layers: Hex[][] = [leaves];
  while (layers[layers.length - 1].length > 1) {
    const l = layers[layers.length - 1]; const n: Hex[] = [];
    for (let i = 0; i < l.length; i += 2) n.push(i + 1 < l.length ? pair(l[i], l[i + 1]) : l[i]);
    layers.push(n);
  }
  const root = layers[layers.length - 1][0] ?? ("0x" + "00".repeat(32)) as Hex;
  const proof = (idx: number) => {
    const p: Hex[] = [];
    for (let k = 0; k < layers.length - 1; k++) { const sib = idx ^ 1; if (sib < layers[k].length) p.push(layers[k][sib]); idx >>= 1; }
    return p;
  };
  return { root, leaves, proof, find: (inscriptionId: string) => items.findIndex((i) => i.inscriptionId === inscriptionId) };
}
