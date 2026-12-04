import { createPublicClient, createWalletClient, http, parseAbi, defineChain, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

export const FACTORY_ABI = parseAbi([
  "event GatewayCreated(address indexed nft, address indexed gateway, address indexed founder, bytes32 inscriptionRoot, uint256 fee)",
  "struct Keyset { bytes32[3] btcKeys; address[3] attesters; bytes32 backupKey; uint16 recoveryDelay; uint64 activeAt; bool revoked; }",
  "function keyset(uint256) view returns (Keyset)",
  "function activeKeyset() view returns (uint256)",
  "function keysetAcceptsDeposits(uint256) view returns (bool)",
  "function btcNetwork() view returns (uint8)",
  "function minBtcConfs() view returns (uint256)",
  "function isGateway(address) view returns (bool)",
  "function gatewayCount() view returns (uint256)",
  "function keysetCount() view returns (uint256)",
  "function allGateways(uint256) view returns (address)",
]);

export const GATEWAY_ABI = parseAbi([
  "event Locked(uint256 indexed lockId, uint256 indexed tokenId, address indexed locker, string btcAddress, bytes32 program, uint256 fee, bool firstUse, bytes32 escrowTxid, uint64 deadline)",
  "struct Token { uint8 loc; uint8 prevLoc; uint64 since; uint32 escrowKeyset; address escrowWallet; bytes32 escrowTxid; uint256 activeLock; bytes32 inscriptionHash; }",
  "struct Lock { address locker; uint64 createdAt; uint64 deadline; uint8 status; bool firstUse; uint256 tokenId; uint256 fee; bytes32 program; string btcAddress; }",
  "struct SpvProof { bytes rawTx; uint256 index; bytes siblings; bytes headers; }",
  "struct Deposit { uint256 tokenId; address wallet; uint256 keysetId; string inscriptionId; }",
  "function tokenState(uint256) view returns (Token)",
  "function getLock(uint256) view returns (Lock)",
  "function nextLockId() view returns (uint256)",
  "function inscriptionOf(uint256) view returns (string)",
  "function tokenOfInscription(bytes32) view returns (uint256)",
  "function inscriptionRoot() view returns (bytes32)",
  "function nft() view returns (address)",
  "function usedBtcTx(bytes32) view returns (bool)",
  "function markReleasing(uint256 lockId, bytes[] sigs)",
  "function finalizeRelease(uint256 lockId, SpvProof p, string inscriptionId, bytes[] sigs)",
  "function claimDeposit(Deposit d, SpvProof p, bytes32[] merkleProof, bytes[] sigs)",
]);
export const NFT_ABI = parseAbi(["function tokenURI(uint256) view returns (string)", "function ownerOf(uint256) view returns (address)"]);

export const LOC = ["NONE", "LOCKED", "ON_BTC", "IN_ESCROW"] as const;
export const LOCK_STATUS = ["None", "Locked", "Releasing", "Done", "Refunded"] as const;

export async function makeEvm(rpcUrl: string) {
  const probe = createPublicClient({ transport: http(rpcUrl) });
  const chainId = await probe.getChainId();
  const chain = defineChain({ id: chainId, name: `evm-${chainId}`, nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [rpcUrl] } } });
  const pub = createPublicClient({ chain, transport: http(rpcUrl) });
  return { chainId, chain, pub, wallet: (pk: Hex) => createWalletClient({ chain, transport: http(rpcUrl), account: privateKeyToAccount(pk) }) };
}
export type Evm = Awaited<ReturnType<typeof makeEvm>>;

/** EIP-712 domain/types exactly as MultiSeaBtcGateway. */
export const domain = (chainId: number, gateway: Hex) => ({ name: "MultiSeaBtcGateway", version: "1", chainId, verifyingContract: gateway });
export const TYPES = {
  Releasing: [{ name: "lockId", type: "uint256" }, { name: "tokenId", type: "uint256" }, { name: "program", type: "bytes32" }],
  Released: [{ name: "lockId", type: "uint256" }, { name: "btcTxid", type: "bytes32" }, { name: "inscriptionIdHash", type: "bytes32" }],
  Deposit: [{ name: "tokenId", type: "uint256" }, { name: "wallet", type: "address" }, { name: "keysetId", type: "uint256" },
            { name: "btcTxid", type: "bytes32" }, { name: "inscriptionIdHash", type: "bytes32" }],
} as const;
