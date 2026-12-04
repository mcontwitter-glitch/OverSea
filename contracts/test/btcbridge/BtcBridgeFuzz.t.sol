// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "./BtcBridgeBase.sol";
import {BtcTaproot} from "../../src/btcbridge/BtcTaproot.sol";

contract TaprootHarness {
    function prevout(bytes calldata rtx) external pure returns (bytes32, uint32) { return BtcTaproot.input0Prevout(rtx); }
}

contract BtcBridgeFuzzTest is BtcBridgeBase {
    TaprootHarness h;
    function setUp() public override { super.setUp(); h = new TaprootHarness(); }

    /// 27 wallets: on-chain derivation == scure btc-signer, and no wallet's address validates for another wallet.
    function test_allVectorsMatchAndAreUnique() public view {
        string memory j = vm.readFile("test/fixtures/btcbridge-taproot-vectors.json");
        uint256 n = 27;
        for (uint256 i; i < n; i++) {
            address w = vm.parseJsonAddress(j, string.concat(".vectors[", vm.toString(i), "].wallet"));
            bytes32 p = vm.parseJsonBytes32(j, string.concat(".vectors[", vm.toString(i), "].program"));
            assertTrue(gw.isDepositProgram(0, w, p));
            bytes32 other = vm.parseJsonBytes32(j, string.concat(".vectors[", vm.toString((i + 1) % n), "].program"));
            assertFalse(gw.isDepositProgram(0, w, other));
        }
    }

    function testFuzz_randomProgramNeverAccepted(address w, bytes32 program) public view {
        vm.assume(program != depositProgram[0] && program != depositProgram[1] && program != depositProgram[2]);
        assertFalse(gw.isDepositProgram(0, w, program));
    }

    function testFuzz_depositToOneWalletCannotBeClaimedForAnother(address other) public {
        vm.assume(other != ALICE && other != address(0));
        nft.mint(ALICE, 1);
        vm.prank(ALICE); nft.approve(address(gw), 1);
        (string memory ins, bytes32 reveal) = _firstRelease(1, ALICE, 0);
        bytes memory dtx = _tx(reveal, 0, depositProgram[0]);
        bytes[] memory s = _depositSigs(gw, 1, other, 0, _txidDisplay(dtx), ins);
        MultiSeaBtcGateway.SpvProof memory p = _proof(dtx, uint32(block.timestamp));
        vm.expectRevert(MultiSeaBtcGateway.SpvBadProgram.selector);
        gw.claimDeposit(MultiSeaBtcGateway.Deposit(1, other, 0, ins), p, new bytes32[](0), s);
    }

    function testFuzz_prevoutParse(bytes32 txid, uint32 vout) public {
        bytes memory rtx = _tx(txid, vout, holderProgram[0]);
        (bytes32 t, uint32 v) = h.prevout(rtx);
        assertEq(t, txid); assertEq(v, vout);
    }

    function testFuzz_outsiderSigsRejected(uint256 pk1, uint256 pk2) public {
        pk1 = bound(pk1, 1, 2 ** 200); pk2 = bound(pk2, 1, 2 ** 200);
        vm.assume(pk1 != pk2 && pk1 != attPk[0] && pk1 != attPk[1] && pk1 != attPk[2]);
        nft.mint(ALICE, 2);
        vm.startPrank(ALICE); nft.approve(address(gw), 2);
        uint256 id = gw.lock{value: 0.002 ether}(2, holderAddr[0]);
        vm.stopPrank();
        MultiSeaBtcGateway.Lock memory l = gw.getLock(id);
        bytes32 d = keccak256(abi.encodePacked("\x19\x01", gw.domainSeparator(), keccak256(abi.encode(gw.RELEASING_TYPEHASH(), id, l.tokenId, l.program))));
        (uint256 a, uint256 b) = vm.addr(pk1) < vm.addr(pk2) ? (pk1, pk2) : (pk2, pk1);
        bytes[] memory s = new bytes[](2);
        (uint8 v, bytes32 r, bytes32 ss) = vm.sign(a, d); s[0] = abi.encodePacked(r, ss, v);
        (v, r, ss) = vm.sign(b, d); s[1] = abi.encodePacked(r, ss, v);
        vm.expectRevert(MultiSeaBtcGateway.BadSigs.selector);
        gw.markReleasing(id, s);
    }

    function testFuzz_capOut(uint8 cap, uint8 tries) public {
        cap = uint8(bound(cap, 1, 20)); tries = uint8(bound(tries, 1, 30));
        vm.prank(founder); gw.setCaps(cap, cap);
        vm.startPrank(ALICE);
        nft.setApprovalForAll(address(gw), true);
        uint256 ok;
        for (uint256 i; i < tries; i++) {
            nft.mint(ALICE, 1000 + i);
            try gw.lock{value: 0.002 ether}(1000 + i, holderAddr[0]) { ok++; } catch {}
        }
        vm.stopPrank();
        assertEq(ok, tries < cap ? tries : cap);
    }

    function testFuzz_badBtcAddressReverts(string calldata a) public {
        nft.mint(ALICE, 3);
        vm.startPrank(ALICE); nft.approve(address(gw), 3);
        vm.expectRevert();
        gw.lock{value: 0.002 ether}(3, a);
        vm.stopPrank();
    }

    function testFuzz_refundTiming(uint32 dt) public {
        nft.mint(ALICE, 4);
        vm.startPrank(ALICE); nft.approve(address(gw), 4);
        uint256 id = gw.lock{value: 0.002 ether}(4, holderAddr[0]);
        vm.stopPrank();
        vm.warp(block.timestamp + dt);
        if (dt <= 3 days) { vm.expectRevert(MultiSeaBtcGateway.TooEarly.selector); gw.refundLock(id); }
        else { gw.refundLock(id); assertEq(nft.ownerOf(4), ALICE); }
    }
}
