// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title BtcTaproot: on-chain derivation check for MultiSea BTC bridge escrow addresses (UNAUDITED).
/// @notice Every escrow/deposit address is a P2TR output with an unspendable NUMS internal key and a 2-leaf tree:
///   leaf A (normal path, 2-of-3 MultiSea signers):
///     <32B commitment> OP_DROP <k1> OP_CHECKSIG <k2> OP_CHECKSIGADD <k3> OP_CHECKSIGADD OP_2 OP_NUMEQUAL
///   leaf B (recovery, MC's offline backup key after a relative timelock):
///     <delay> OP_CHECKSEQUENCEVERIFY OP_DROP <backup> OP_CHECKSIG
/// The commitment only labels the address (gateway + EVM recipient); it never gives the depositor any spend power.
/// Output-key check Q == P + t*G uses the ecrecover trick (no EC library): ecrecover(h=-t*Px, v=27, r=Px, s=Px)
/// returns address(R + t*G) where R is the even-y point with x = Px.
library BtcTaproot {
    error BadKey();

    uint256 internal constant P = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEFFFFFC2F;
    uint256 internal constant N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;
    /// BIP-341 "H" NUMS point (x-only, even y): nobody knows its discrete log, so the key path is unspendable.
    uint256 internal constant NUMS_X = 0x50929b74c1a04954b78b4b6035e97a5e078a5a0f28ec96d547bfee9ace803ac0;
    uint16 internal constant MIN_DELAY = 256;
    uint16 internal constant MAX_DELAY = 32767;

    function taggedHash(string memory tag, bytes memory data) internal pure returns (bytes32) {
        bytes32 t = sha256(bytes(tag));
        return sha256(abi.encodePacked(t, t, data));
    }

    function multisigLeaf(bytes32 commitment, bytes32 k1, bytes32 k2, bytes32 k3) internal pure returns (bytes memory) {
        return abi.encodePacked(
            hex"20", commitment, hex"75",
            hex"20", k1, hex"ac",
            hex"20", k2, hex"ba",
            hex"20", k3, hex"ba",
            hex"529c"
        );
    }

    /// @dev delay in [256, 32767] so it is always a minimal 2-byte script number.
    function recoveryLeaf(uint16 delay, bytes32 backup) internal pure returns (bytes memory) {
        if (delay < MIN_DELAY || delay > MAX_DELAY) revert BadKey();
        return abi.encodePacked(hex"02", bytes1(uint8(delay & 0xff)), bytes1(uint8(delay >> 8)), hex"b275", hex"20", backup, hex"ac");
    }

    function tapLeaf(bytes memory script) internal pure returns (bytes32) {
        if (script.length >= 0xfd) revert BadKey(); // both leaves are < 253 bytes (single-byte CompactSize)
        return taggedHash("TapLeaf", abi.encodePacked(hex"c0", bytes1(uint8(script.length)), script));
    }

    function tapBranch(bytes32 a, bytes32 b) internal pure returns (bytes32) {
        return a < b ? taggedHash("TapBranch", abi.encodePacked(a, b)) : taggedHash("TapBranch", abi.encodePacked(b, a));
    }

    function merkleRoot(bytes32 commitment, bytes32[3] memory keys, bytes32 backup, uint16 delay) internal pure returns (bytes32) {
        return tapBranch(tapLeaf(multisigLeaf(commitment, keys[0], keys[1], keys[2])), tapLeaf(recoveryLeaf(delay, backup)));
    }

    function _modexp(uint256 b, uint256 e, uint256 m) private view returns (uint256 r) {
        (bool ok, bytes memory out) = address(5).staticcall(abi.encodePacked(uint256(32), uint256(32), uint256(32), b, e, m));
        if (!ok || out.length != 32) revert BadKey();
        r = abi.decode(out, (uint256));
    }

    /// @notice True iff `program` (32-byte x-only output key) == NUMS + TapTweak(NUMS||root)*G.
    function outputKeyMatches(bytes32 root, bytes32 program) internal view returns (bool) {
        uint256 qx = uint256(program);
        if (qx == 0 || qx >= P) return false;
        uint256 t = uint256(taggedHash("TapTweak", abi.encodePacked(bytes32(NUMS_X), root)));
        if (t == 0 || t >= N) return false; // BIP-341: tweak must be < n
        address q = ecrecover(bytes32(N - mulmod(t, NUMS_X, N)), 27, bytes32(NUMS_X), bytes32(NUMS_X));
        if (q == address(0)) return false;
        uint256 y2 = addmod(mulmod(mulmod(qx, qx, P), qx, P), 7, P);
        uint256 y = _modexp(y2, (P + 1) / 4, P);
        if (mulmod(y, y, P) != y2) return false; // not on curve
        return q == _addr(qx, y) || q == _addr(qx, P - y);
    }

    function _addr(uint256 x, uint256 y) private pure returns (address) {
        return address(uint160(uint256(keccak256(abi.encodePacked(x, y)))));
    }

    /// @notice Input 0's previous outpoint (txid in display order, vout) of a legacy-serialized tx already validated by BtcSpv.
    function input0Prevout(bytes calldata rtx) internal pure returns (bytes32 txidDisplay, uint32 vout) {
        if (rtx.length < 41) revert BadKey();
        uint8 nIn = uint8(rtx[4]);
        if (nIn == 0 || nIn >= 0xfd) revert BadKey();
        bytes32 internalTxid = bytes32(rtx[5:37]);
        // reverse to display order
        uint256 v = uint256(internalTxid); uint256 r;
        for (uint256 i; i < 32; i++) { r = (r << 8) | (v & 0xff); v >>= 8; }
        txidDisplay = bytes32(r);
        vout = uint32(uint8(rtx[37])) | (uint32(uint8(rtx[38])) << 8) | (uint32(uint8(rtx[39])) << 16) | (uint32(uint8(rtx[40])) << 24);
    }
}
