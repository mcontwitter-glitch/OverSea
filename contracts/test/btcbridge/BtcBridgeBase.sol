// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "forge-std/Test.sol";
import {ERC721} from "@openzeppelin/contracts/token/ERC721/ERC721.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {MultiSeaBtcBridgeFactory} from "../../src/btcbridge/MultiSeaBtcBridgeFactory.sol";
import {MultiSeaBtcGateway} from "../../src/btcbridge/MultiSeaBtcGateway.sol";

contract OwnedNft is ERC721, Ownable {
    constructor(address o) ERC721("Foot", "FOOT") Ownable(o) {}
    function mint(address to, uint256 id) external { _mint(to, id); }
}

/// Shared helpers: regtest-PoW headers, minimal BTC txs, EIP-712 attestations from 3 local attester keys.
/// The gateway under test is placed at the fixture address 0xabab..ab (chainId 31337) so its deposit
/// addresses equal the ones computed (scure btc-signer) in test/fixtures/btcbridge-taproot-vectors.json.
abstract contract BtcBridgeBase is Test {
    MultiSeaBtcBridgeFactory factory;
    MultiSeaBtcGateway gw;
    OwnedNft nft;
    address founder = address(0xF0);
    address mc = address(0x3C);
    address gasW = address(0x6A5);
    address ops = address(0x0B5);
    uint256[3] attPk = [uint256(0xA11CE1), uint256(0xA11CE2), uint256(0xA11CE3)];
    address[3] att;
    bytes32[3] btcKeys;
    bytes32 backup;
    address constant ALICE = 0x1111111111111111111111111111111111111111;
    address constant BOB = 0x2222222222222222222222222222222222222222;
    address constant GW_AT = 0xABaBaBaBABabABabAbAbABAbABabababaBaBABaB;
    bytes32[3] depositProgram; // ALICE, BOB, 0xdead
    string[3] holderAddr; bytes32[3] holderProgram;
    uint256 nonceSalt;

    function setUp() public virtual {
        vm.warp(1_800_000_000);
        string memory j = vm.readFile("test/fixtures/btcbridge-taproot-vectors.json");
        for (uint256 i; i < 3; i++) {
            btcKeys[i] = vm.parseJsonBytes32(j, string.concat(".keys[", vm.toString(i), "]"));
            depositProgram[i] = vm.parseJsonBytes32(j, string.concat(".vectors[", vm.toString(i), "].program"));
            holderAddr[i] = vm.parseJsonString(j, string.concat(".holders[", vm.toString(i), "].address"));
            holderProgram[i] = vm.parseJsonBytes32(j, string.concat(".holders[", vm.toString(i), "].program"));
            att[i] = vm.addr(attPk[i]);
        }
        backup = vm.parseJsonBytes32(j, ".backup");
        factory = new MultiSeaBtcBridgeFactory(mc, 2, _ks(), gasW, ops, 0.001 ether, 0.01 ether);
        nft = new OwnedNft(founder);
        vm.deal(founder, 10 ether);
        vm.prank(founder);
        address real = factory.createGateway{value: 0.01 ether}(address(nft), bytes32(0), 50, 50);
        // relocate the clone to the fixture address (same code; storage initialised by the factory)
        vm.etch(GW_AT, real.code);
        vm.prank(address(factory));
        MultiSeaBtcGateway(GW_AT).initialize(address(nft), founder, _root(), 50, 50);
        gw = MultiSeaBtcGateway(GW_AT);
        vm.deal(ALICE, 10 ether); vm.deal(BOB, 10 ether);
    }

    function _root() internal view virtual returns (bytes32) { return bytes32(0); }

    function _ks() internal view returns (MultiSeaBtcBridgeFactory.Keyset memory k) {
        k.btcKeys = btcKeys; k.attesters = att; k.backupKey = backup; k.recoveryDelay = 26280;
    }

    function _gateway(bytes32 root) internal returns (MultiSeaBtcGateway g, OwnedNft n) {
        n = new OwnedNft(founder);
        vm.prank(founder);
        g = MultiSeaBtcGateway(factory.createGateway{value: 0.01 ether}(address(n), root, 50, 50));
    }

    // ---------------- BTC primitives ----------------
    function _le32(uint256 v) internal pure returns (bytes memory) { return abi.encodePacked(uint8(v), uint8(v >> 8), uint8(v >> 16), uint8(v >> 24)); }
    function _rev(bytes32 x) internal pure returns (bytes32 r) { uint256 v = uint256(x); uint256 o; for (uint256 i; i < 32; i++) { o = (o << 8) | (v & 0xff); v >>= 8; } r = bytes32(o); }
    function _h256(bytes memory b) internal pure returns (bytes32) { return sha256(abi.encodePacked(sha256(b))); }

    /// 1-in / 1-out legacy tx: input0 spends prevTxidDisplay:prevVout, output0 is P2TR(program).
    function _tx(bytes32 prevTxidDisplay, uint32 prevVout, bytes32 program) internal returns (bytes memory) {
        nonceSalt++;
        return abi.encodePacked(_le32(2), hex"01", _rev(prevTxidDisplay), _le32(prevVout), hex"00", _le32(0xfffffffd - (nonceSalt % 7)),
            hex"01", abi.encodePacked(uint64(0x2202000000000000)), hex"225120", program, _le32(nonceSalt));
    }

    function _header(bytes32 prev, bytes32 root, uint32 time) internal pure returns (bytes memory h) {
        for (uint32 n; ; n++) {
            h = abi.encodePacked(_le32(0x20000000), prev, root, _le32(time), _le32(0x207fffff), _le32(n));
            if (uint256(_rev(_h256(h))) <= 0x7fffff0000000000000000000000000000000000000000000000000000000000) return h;
        }
    }

    /// SPV proof for a single-tx block mined at `time`, with 2 more headers on top (3 confs).
    function _proof(bytes memory rawTx, uint32 time) internal pure returns (MultiSeaBtcGateway.SpvProof memory p) {
        bytes32 txid = _h256(rawTx);
        bytes memory h0 = _header(bytes32(uint256(1)), txid, time);
        bytes memory h1 = _header(_h256(h0), bytes32(uint256(2)), time + 600);
        bytes memory h2 = _header(_h256(h1), bytes32(uint256(3)), time + 1200);
        p = MultiSeaBtcGateway.SpvProof(rawTx, 0, "", abi.encodePacked(h0, h1, h2));
    }

    function _txidDisplay(bytes memory rawTx) internal pure returns (bytes32) { return _rev(_h256(rawTx)); }

    function _hex(bytes32 x) internal pure returns (string memory) {
        bytes memory s = new bytes(64); bytes16 H = "0123456789abcdef";
        for (uint256 i; i < 32; i++) { s[2 * i] = H[uint8(x[i]) >> 4]; s[2 * i + 1] = H[uint8(x[i]) & 15]; }
        return string(s);
    }

    // ---------------- attestations ----------------
    function _sigs(MultiSeaBtcGateway g, bytes32 structHash, uint256 a, uint256 b) internal view returns (bytes[] memory s) {
        bytes32 d = keccak256(abi.encodePacked("\x19\x01", g.domainSeparator(), structHash));
        (uint256 p1, uint256 p2) = vm.addr(attPk[a]) < vm.addr(attPk[b]) ? (attPk[a], attPk[b]) : (attPk[b], attPk[a]);
        s = new bytes[](2);
        (uint8 v, bytes32 r, bytes32 ss) = vm.sign(p1, d); s[0] = abi.encodePacked(r, ss, v);
        (v, r, ss) = vm.sign(p2, d); s[1] = abi.encodePacked(r, ss, v);
    }

    function _releasingSigs(MultiSeaBtcGateway g, uint256 lockId) internal view returns (bytes[] memory) {
        MultiSeaBtcGateway.Lock memory l = g.getLock(lockId);
        return _sigs(g, keccak256(abi.encode(g.RELEASING_TYPEHASH(), lockId, l.tokenId, l.program)), 0, 1);
    }
    function _releasedSigs(MultiSeaBtcGateway g, uint256 lockId, bytes32 txid, string memory ins) internal view returns (bytes[] memory) {
        return _sigs(g, keccak256(abi.encode(g.RELEASED_TYPEHASH(), lockId, txid, keccak256(bytes(ins)))), 1, 2);
    }
    function _depositSigs(MultiSeaBtcGateway g, uint256 tokenId, address w, uint256 ks, bytes32 txid, string memory ins)
        internal view returns (bytes[] memory)
    {
        return _sigs(g, keccak256(abi.encode(g.DEPOSIT_TYPEHASH(), tokenId, w, ks, txid, keccak256(bytes(ins)))), 0, 2);
    }

    // ---------------- flows ----------------
    /// First-use EVM->BTC for `id` held by `holder`, delivered to holderAddr[h]. Returns the inscription id.
    function _firstRelease(uint256 id, address holder, uint256 h) internal returns (string memory ins, bytes32 revealTxid) {
        vm.prank(holder);
        uint256 lockId = gw.lock{value: 0.002 ether}(id, holderAddr[h]);
        gw.markReleasing(lockId, _releasingSigs(gw, lockId));
        bytes memory rtx = _tx(keccak256(abi.encode("commit", id, lockId)), 0, holderProgram[h]);
        revealTxid = _txidDisplay(rtx);
        ins = string.concat(_hex(revealTxid), "i0");
        gw.finalizeRelease(lockId, _proof(rtx, uint32(block.timestamp)), ins, _releasedSigs(gw, lockId, revealTxid, ins));
    }

    /// Holder sends the ordinal (sitting at prevTxid:0) to the deposit address of wallet index `w` (0 ALICE, 1 BOB).
    function _deposit(uint256 id, uint256 w, bytes32 prevTxid, string memory ins) internal returns (bytes32 txid) {
        address wallet = w == 0 ? ALICE : BOB;
        bytes memory dtx = _tx(prevTxid, 0, depositProgram[w]);
        txid = _txidDisplay(dtx);
        gw.claimDeposit(MultiSeaBtcGateway.Deposit(id, wallet, 0, ins), _proof(dtx, uint32(block.timestamp)), new bytes32[](0),
            _depositSigs(gw, id, wallet, 0, txid, ins));
    }
}
