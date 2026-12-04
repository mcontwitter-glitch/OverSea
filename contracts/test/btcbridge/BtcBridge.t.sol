// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "./BtcBridgeBase.sol";
import {MerkleProof} from "@openzeppelin/contracts/utils/cryptography/MerkleProof.sol";

contract BtcBridgeTest is BtcBridgeBase {
    // ---------- taproot derivation matches @scure/btc-signer ----------
    function test_depositAddressesMatchScureVectors() public view {
        assertTrue(gw.isDepositProgram(0, ALICE, depositProgram[0]));
        assertTrue(gw.isDepositProgram(0, BOB, depositProgram[1]));
        assertTrue(gw.isDepositProgram(0, address(0xdEaD), depositProgram[2]));
        assertFalse(gw.isDepositProgram(0, BOB, depositProgram[0]));
        assertFalse(gw.isDepositProgram(0, ALICE, holderProgram[0]));
    }

    function test_factoryGatewaySetupFeePaidAndRefund() public {
        OwnedNft n = new OwnedNft(founder);
        uint256 before = founder.balance;
        vm.prank(founder);
        address g = factory.createGateway{value: 0.05 ether}(address(n), bytes32(0), 10, 20);
        assertEq(gasW.balance, 0.02 ether); // two gateways so far (setUp + this)
        assertEq(before - founder.balance, 0.01 ether);
        assertEq(factory.gatewayOf(address(n)), g);
        assertEq(factory.predictGateway(address(n)), g);
        assertEq(MultiSeaBtcGateway(g).founder(), founder);
        vm.prank(founder);
        vm.expectRevert(MultiSeaBtcBridgeFactory.Exists.selector);
        factory.createGateway{value: 0.01 ether}(address(n), bytes32(0), 10, 20);
    }

    function test_onlyCollectionOwnerCanEnable() public {
        OwnedNft n = new OwnedNft(founder);
        vm.deal(ALICE, 1 ether);
        vm.prank(ALICE);
        vm.expectRevert(MultiSeaBtcBridgeFactory.NotCollectionOwner.selector);
        factory.createGateway{value: 0.01 ether}(address(n), bytes32(0), 10, 10);
        vm.prank(mc); // not even MultiSea's owner can enable it for someone else's collection
        vm.expectRevert(MultiSeaBtcBridgeFactory.NotCollectionOwner.selector);
        factory.createGateway(address(n), bytes32(0), 10, 10);
        vm.prank(founder);
        vm.expectRevert(abi.encodeWithSelector(MultiSeaBtcBridgeFactory.WrongFee.selector, 0.01 ether));
        factory.createGateway{value: 0.001 ether}(address(n), bytes32(0), 10, 10);
    }

    function test_cloneCannotBeReinitialized() public {
        vm.expectRevert(MultiSeaBtcGateway.AlreadyInit.selector);
        gw.initialize(address(nft), ALICE, bytes32(0), 1, 1);
        MultiSeaBtcGateway impl = MultiSeaBtcGateway(factory.implementation());
        vm.expectRevert(MultiSeaBtcGateway.AlreadyInit.selector);
        impl.initialize(address(nft), ALICE, bytes32(0), 1, 1);
    }

    // ---------- EVM -> BTC first use ----------
    function test_firstUseInscribesToHolder() public {
        nft.mint(ALICE, 7);
        vm.prank(ALICE); nft.approve(address(gw), 7);
        (string memory ins, bytes32 reveal) = _firstRelease(7, ALICE, 0);
        MultiSeaBtcGateway.Token memory t = gw.tokenState(7);
        assertEq(uint8(t.loc), uint8(MultiSeaBtcGateway.Loc.ON_BTC));
        assertEq(nft.ownerOf(7), address(gw));
        assertEq(gw.inscriptionOf(7), ins);
        assertEq(gw.tokenOfInscription(keccak256(bytes(ins))), 8);
        assertEq(ops.balance, 0.002 ether);
        assertTrue(gw.usedBtcTx(reveal));
    }

    function test_lockRejectsNonTaprootAndWrongNetwork() public {
        nft.mint(ALICE, 1);
        vm.startPrank(ALICE); nft.approve(address(gw), 1);
        vm.expectRevert();
        gw.lock{value: 0.002 ether}(1, "bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080");
        vm.expectRevert(); // mainnet hrp on a regtest factory
        gw.lock{value: 0.002 ether}(1, "bc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqzk5jj0");
        vm.expectRevert(MultiSeaBtcGateway.LowFee.selector);
        gw.lock{value: 0.0001 ether}(1, holderAddr[0]);
        vm.stopPrank();
    }

    function test_onlyHolderCanLock() public {
        nft.mint(ALICE, 2);
        vm.prank(ALICE); nft.setApprovalForAll(BOB, true);
        vm.prank(BOB);
        vm.expectRevert(MultiSeaBtcGateway.NotHolder.selector);
        gw.lock{value: 0.002 ether}(2, holderAddr[1]);
    }

    function test_refundAfterDeadlineOnlyIfSignersNeverCommitted() public {
        nft.mint(ALICE, 3);
        vm.startPrank(ALICE); nft.approve(address(gw), 3);
        uint256 id = gw.lock{value: 0.002 ether}(3, holderAddr[0]);
        vm.expectRevert(MultiSeaBtcGateway.TooEarly.selector);
        gw.refundLock(id);
        vm.stopPrank();
        vm.warp(block.timestamp + 3 days + 1);
        bytes[] memory s = _releasingSigs(gw, id);
        vm.expectRevert(MultiSeaBtcGateway.TooLate.selector);
        gw.markReleasing(id, s);
        uint256 bal = ALICE.balance;
        gw.refundLock(id); // anyone can trigger; NFT + fee go to the locker
        assertEq(nft.ownerOf(3), ALICE);
        assertEq(ALICE.balance - bal, 0.002 ether);
        assertEq(uint8(gw.tokenState(3).loc), uint8(MultiSeaBtcGateway.Loc.NONE));
    }

    function test_refundToEthRejectingWalletFallsBackToPull() public {
        Rejecter r = new Rejecter();
        nft.mint(address(r), 70);
        vm.deal(address(r), 1 ether);
        vm.startPrank(address(r)); nft.approve(address(gw), 70);
        uint256 id = gw.lock{value: 0.002 ether}(70, holderAddr[0]);
        vm.stopPrank();
        vm.warp(block.timestamp + 3 days + 1);
        gw.refundLock(id);
        assertEq(nft.ownerOf(70), address(r));
        assertEq(gw.refundOwed(address(r)), 0.002 ether);
        r.setAccept(true);
        vm.prank(address(r)); gw.withdrawRefund();
        assertEq(gw.refundOwed(address(r)), 0);
    }

    function test_noRefundOnceReleasing() public {
        nft.mint(ALICE, 4);
        vm.startPrank(ALICE); nft.approve(address(gw), 4);
        uint256 id = gw.lock{value: 0.002 ether}(4, holderAddr[0]);
        vm.stopPrank();
        gw.markReleasing(id, _releasingSigs(gw, id));
        vm.warp(block.timestamp + 30 days);
        vm.expectRevert(MultiSeaBtcGateway.BadState.selector);
        gw.refundLock(id);
    }

    function test_releaseNeedsTwoDistinctAttesters() public {
        nft.mint(ALICE, 5);
        vm.startPrank(ALICE); nft.approve(address(gw), 5);
        uint256 id = gw.lock{value: 0.002 ether}(5, holderAddr[0]);
        vm.stopPrank();
        MultiSeaBtcGateway.Lock memory l = gw.getLock(id);
        bytes32 sh = keccak256(abi.encode(gw.RELEASING_TYPEHASH(), id, l.tokenId, l.program));
        bytes[] memory two = _sigs(gw, sh, 0, 1);
        bytes[] memory one = new bytes[](1); one[0] = two[0];
        vm.expectRevert(MultiSeaBtcGateway.BadSigs.selector);
        gw.markReleasing(id, one);
        bytes[] memory dup = new bytes[](2); dup[0] = two[0]; dup[1] = two[0];
        vm.expectRevert(MultiSeaBtcGateway.BadSigs.selector);
        gw.markReleasing(id, dup);
        // an outsider key
        bytes32 d = keccak256(abi.encodePacked("\x19\x01", gw.domainSeparator(), sh));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(0xBAD, d);
        bytes[] memory bad = new bytes[](2);
        (bad[0], bad[1]) = vm.addr(0xBAD) < att[0] ? (abi.encodePacked(r, s, v), two[0]) : (two[0], abi.encodePacked(r, s, v));
        vm.expectRevert(MultiSeaBtcGateway.BadSigs.selector);
        gw.markReleasing(id, bad);
        gw.markReleasing(id, two);
    }

    function test_finalizeRejectsWrongDestinationAndBadInscriptionId() public {
        nft.mint(ALICE, 6);
        vm.startPrank(ALICE); nft.approve(address(gw), 6);
        uint256 id = gw.lock{value: 0.002 ether}(6, holderAddr[0]);
        vm.stopPrank();
        gw.markReleasing(id, _releasingSigs(gw, id));
        bytes memory wrong = _tx(bytes32(uint256(9)), 0, holderProgram[1]);
        string memory ins = string.concat(_hex(_txidDisplay(wrong)), "i0");
        MultiSeaBtcGateway.SpvProof memory p = _proof(wrong, uint32(block.timestamp));
        bytes[] memory s = _releasedSigs(gw, id, _txidDisplay(wrong), ins);
        vm.expectRevert(MultiSeaBtcGateway.SpvBadProgram.selector);
        gw.finalizeRelease(id, p, ins, s);
        bytes memory good = _tx(bytes32(uint256(9)), 0, holderProgram[0]);
        string memory other = string.concat(_hex(bytes32(uint256(1))), "i0");
        p = _proof(good, uint32(block.timestamp));
        s = _releasedSigs(gw, id, _txidDisplay(good), other);
        vm.expectRevert(MultiSeaBtcGateway.BadInscription.selector);
        gw.finalizeRelease(id, p, other, s);
        // a BTC tx mined long before the lock is refused
        p = _proof(good, uint32(block.timestamp - 3 hours));
        ins = string.concat(_hex(_txidDisplay(good)), "i0");
        s = _releasedSigs(gw, id, _txidDisplay(good), ins);
        vm.expectRevert(MultiSeaBtcGateway.SpvTooOld.selector);
        gw.finalizeRelease(id, p, ins, s);
    }

    // ---------- BTC -> EVM and back ----------
    function test_depositPaysOnlyTheCommittedWallet() public {
        nft.mint(ALICE, 8);
        vm.prank(ALICE); nft.approve(address(gw), 8);
        (string memory ins, bytes32 reveal) = _firstRelease(8, ALICE, 0);
        // ordinal sent to ALICE's deposit address; a claim naming BOB fails (program mismatch)
        bytes memory dtx = _tx(reveal, 0, depositProgram[0]);
        bytes32 txid = _txidDisplay(dtx);
        MultiSeaBtcGateway.SpvProof memory p = _proof(dtx, uint32(block.timestamp));
        bytes[] memory sb = _depositSigs(gw, 8, BOB, 0, txid, ins);
        vm.expectRevert(MultiSeaBtcGateway.SpvBadProgram.selector);
        gw.claimDeposit(MultiSeaBtcGateway.Deposit(8, BOB, 0, ins), p, new bytes32[](0), sb);
        bytes[] memory sa = _depositSigs(gw, 8, ALICE, 0, txid, ins);
        vm.prank(address(0x5EED)); // anyone may submit
        gw.claimDeposit(MultiSeaBtcGateway.Deposit(8, ALICE, 0, ins), p, new bytes32[](0), sa);
        assertEq(nft.ownerOf(8), ALICE);
        MultiSeaBtcGateway.Token memory t = gw.tokenState(8);
        assertEq(uint8(t.loc), uint8(MultiSeaBtcGateway.Loc.IN_ESCROW));
        assertEq(t.escrowTxid, txid);
        // replay of the same BTC tx is refused
        vm.expectRevert(MultiSeaBtcGateway.TxUsed.selector);
        gw.claimDeposit(MultiSeaBtcGateway.Deposit(8, ALICE, 0, ins), p, new bytes32[](0), sa);
    }

    function test_depositWrongInscriptionRejected() public {
        nft.mint(ALICE, 9);
        vm.prank(ALICE); nft.approve(address(gw), 9);
        (, bytes32 reveal) = _firstRelease(9, ALICE, 0);
        bytes memory dtx = _tx(reveal, 0, depositProgram[0]);
        string memory fake = string.concat(_hex(bytes32(uint256(77))), "i0");
        bytes[] memory s = _depositSigs(gw, 9, ALICE, 0, _txidDisplay(dtx), fake);
        MultiSeaBtcGateway.SpvProof memory p = _proof(dtx, uint32(block.timestamp));
        vm.expectRevert(MultiSeaBtcGateway.BadInscription.selector);
        gw.claimDeposit(MultiSeaBtcGateway.Deposit(9, ALICE, 0, fake), p, new bytes32[](0), s);
    }

    function _expectNonEscrowReleaseFails(uint256 lockId, string memory ins) internal {
        bytes memory notEscrow = _tx(bytes32(uint256(123)), 0, holderProgram[1]);
        MultiSeaBtcGateway.SpvProof memory pne = _proof(notEscrow, uint32(block.timestamp));
        bytes[] memory sne = _releasedSigs(gw, lockId, _txidDisplay(notEscrow), ins);
        vm.expectRevert(MultiSeaBtcGateway.BadEscrowInput.selector);
        gw.finalizeRelease(lockId, pne, ins, sne);
    }

    function _releaseFromEscrow(uint256 lockId, bytes32 escrowTx, uint256 h, string memory ins) internal returns (bytes32 relId) {
        bytes memory rel = _tx(escrowTx, 0, holderProgram[h]);
        relId = _txidDisplay(rel);
        gw.finalizeRelease(lockId, _proof(rel, uint32(block.timestamp)), ins, _releasedSigs(gw, lockId, relId, ins));
    }

    /// MC's case: Alice deposits the ordinal and gets the NFT, sells it to Bob, Bob locks it and receives the SAME ordinal
    /// from Alice-labelled escrow; the deposit label gives Alice no claim on it.
    function test_aliceDepositsBobBuysBobLocksAndReceivesOrdinal() public {
        nft.mint(ALICE, 42);
        vm.prank(ALICE); nft.approve(address(gw), 42);
        (string memory ins, bytes32 reveal) = _firstRelease(42, ALICE, 0);
        bytes32 escrowTx = _deposit(42, 0, reveal, ins);
        assertEq(nft.ownerOf(42), ALICE);
        vm.prank(ALICE); nft.transferFrom(ALICE, BOB, 42);
        // Alice can no longer lock (not the holder)
        vm.prank(ALICE);
        vm.expectRevert(MultiSeaBtcGateway.NotHolder.selector);
        gw.lock{value: 0.002 ether}(42, holderAddr[0]);
        // Bob locks to his own BTC address
        vm.startPrank(BOB); nft.approve(address(gw), 42);
        uint256 lockId = gw.lock{value: 0.002 ether}(42, holderAddr[1]);
        vm.stopPrank();
        MultiSeaBtcGateway.Lock memory l = gw.getLock(lockId);
        assertFalse(l.firstUse); // no new inscription: the existing one moves out of escrow
        gw.markReleasing(lockId, _releasingSigs(gw, lockId));
        // a release tx that does not spend the escrow UTXO is refused
        _expectNonEscrowReleaseFails(lockId, ins);
        // the real release spends escrowTx:0 and pays Bob's taproot address
        bytes32 relId = _releaseFromEscrow(lockId, escrowTx, 1, ins);
        MultiSeaBtcGateway.Token memory t = gw.tokenState(42);
        assertEq(uint8(t.loc), uint8(MultiSeaBtcGateway.Loc.ON_BTC));
        assertEq(nft.ownerOf(42), address(gw));
        assertEq(gw.inscriptionOf(42), ins); // same ordinal, one per token
        // and Bob can bring it back to his own wallet later
        vm.warp(block.timestamp + 1 hours);
        _deposit(42, 1, relId, ins);
        assertEq(nft.ownerOf(42), BOB);
    }

    // ---------- caps / pause ----------
    function test_dailyCapAndPause() public {
        vm.prank(founder); gw.setCaps(2, 2);
        for (uint256 i = 100; i < 103; i++) { nft.mint(ALICE, i); }
        vm.startPrank(ALICE); nft.setApprovalForAll(address(gw), true);
        gw.lock{value: 0.002 ether}(100, holderAddr[0]);
        gw.lock{value: 0.002 ether}(101, holderAddr[0]);
        vm.expectRevert(MultiSeaBtcGateway.CapReached.selector);
        gw.lock{value: 0.002 ether}(102, holderAddr[0]);
        vm.stopPrank();
        vm.warp(block.timestamp + 1 days);
        vm.prank(founder); gw.setPaused(true, false);
        vm.prank(ALICE);
        vm.expectRevert(MultiSeaBtcGateway.Paused.selector);
        gw.lock{value: 0.002 ether}(102, holderAddr[0]);
        vm.prank(founder); gw.setPaused(false, false);
        vm.prank(ALICE); gw.lock{value: 0.002 ether}(102, holderAddr[0]);
        // pause never blocks refunds
        vm.prank(founder); gw.setPaused(true, true);
        vm.warp(block.timestamp + 4 days);
        gw.refundLock(1);
        assertEq(nft.ownerOf(100), ALICE);
    }

    function test_pauseInBlocksClaimsAndCapIn() public {
        nft.mint(ALICE, 50);
        vm.prank(ALICE); nft.approve(address(gw), 50);
        (string memory ins, bytes32 reveal) = _firstRelease(50, ALICE, 0);
        vm.prank(founder); gw.setPaused(false, true);
        bytes memory dtx = _tx(reveal, 0, depositProgram[0]);
        bytes32 txid = _txidDisplay(dtx);
        MultiSeaBtcGateway.SpvProof memory p = _proof(dtx, uint32(block.timestamp));
        bytes[] memory s = _depositSigs(gw, 50, ALICE, 0, txid, ins);
        vm.expectRevert(MultiSeaBtcGateway.Paused.selector);
        gw.claimDeposit(MultiSeaBtcGateway.Deposit(50, ALICE, 0, ins), p, new bytes32[](0), s);
        vm.prank(founder); gw.setPaused(false, false); // ordinal simply waits in escrow until unpaused
        gw.claimDeposit(MultiSeaBtcGateway.Deposit(50, ALICE, 0, ins), p, new bytes32[](0), s);
        assertEq(nft.ownerOf(50), ALICE);
    }

    function test_onlyFounderOrGuardianPause() public {
        vm.prank(ALICE);
        vm.expectRevert(MultiSeaBtcGateway.NotFounder.selector);
        gw.setPaused(true, true);
        vm.prank(ALICE);
        vm.expectRevert(MultiSeaBtcGateway.NotFounder.selector);
        gw.setCaps(1000, 1000);
        vm.expectRevert(MultiSeaBtcGateway.BadCap.selector);
        vm.prank(founder); gw.setCaps(1001, 1);
        vm.prank(ALICE);
        vm.expectRevert();
        factory.guardianPause(address(gw), true, true);
        vm.prank(mc); factory.guardianPause(address(gw), true, true);
        assertTrue(gw.pausedOut() && gw.pausedIn());
    }

    // ---------- keyset rotation ----------
    function test_keysetRotationDelayedAndOldAddressesStillAccepted() public {
        MultiSeaBtcBridgeFactory.Keyset memory k = _ks();
        uint256[3] memory npk = [uint256(0xB0B1), uint256(0xB0B2), uint256(0xB0B3)];
        for (uint256 i; i < 3; i++) k.attesters[i] = vm.addr(npk[i]);
        k.btcKeys[2] = bytes32(uint256(btcKeys[2]) + 1); // keep ascending
        vm.prank(ALICE);
        vm.expectRevert();
        factory.proposeKeyset(k);
        vm.prank(mc); factory.proposeKeyset(k);
        assertEq(factory.activeKeyset(), 0);
        vm.expectRevert(MultiSeaBtcBridgeFactory.NotReady.selector);
        factory.activateKeyset();
        assertFalse(factory.keysetAcceptsDeposits(1));
        vm.warp(block.timestamp + 2 days);
        assertEq(factory.activeKeyset(), 1);
        factory.activateKeyset();
        assertEq(factory.currentKeyset(), 1);
        assertTrue(factory.keysetAcceptsDeposits(0)); // deposits to old addresses still land
        // old attesters no longer count
        nft.mint(ALICE, 60);
        vm.startPrank(ALICE); nft.approve(address(gw), 60);
        uint256 id = gw.lock{value: 0.002 ether}(60, holderAddr[0]);
        vm.stopPrank();
        bytes[] memory old = _releasingSigs(gw, id);
        vm.expectRevert(MultiSeaBtcGateway.BadSigs.selector);
        gw.markReleasing(id, old);
        vm.prank(mc); factory.revokeKeyset(0);
        assertFalse(factory.keysetAcceptsDeposits(0));
        vm.prank(mc);
        vm.expectRevert(MultiSeaBtcBridgeFactory.BadKeyset.selector);
        factory.revokeKeyset(1);
    }

    function test_badKeysetsRejected() public {
        MultiSeaBtcBridgeFactory.Keyset memory k = _ks();
        k.btcKeys[1] = k.btcKeys[0];
        vm.prank(mc); vm.expectRevert(MultiSeaBtcBridgeFactory.BadKeyset.selector); factory.proposeKeyset(k);
        k = _ks(); k.attesters[2] = k.attesters[0];
        vm.prank(mc); vm.expectRevert(MultiSeaBtcBridgeFactory.BadKeyset.selector); factory.proposeKeyset(k);
        k = _ks(); k.recoveryDelay = 100;
        vm.prank(mc); vm.expectRevert(MultiSeaBtcBridgeFactory.BadKeyset.selector); factory.proposeKeyset(k);
    }

    function test_paramsBounds() public {
        vm.startPrank(mc);
        vm.expectRevert(MultiSeaBtcBridgeFactory.BadParam.selector);
        factory.setParams(2, 1, 0, 0);
        factory.setParams(6, 1 << 200, 1, 1);
        assertEq(factory.minBtcConfs(), 6);
        vm.stopPrank();
        // 3 headers no longer enough
        nft.mint(ALICE, 61);
        vm.startPrank(ALICE); nft.approve(address(gw), 61);
        uint256 id = gw.lock{value: 1}(61, holderAddr[0]);
        vm.stopPrank();
        gw.markReleasing(id, _releasingSigs(gw, id));
        bytes memory rtx = _tx(bytes32(uint256(5)), 0, holderProgram[0]);
        string memory ins = string.concat(_hex(_txidDisplay(rtx)), "i0");
        MultiSeaBtcGateway.SpvProof memory p = _proof(rtx, uint32(block.timestamp));
        bytes[] memory s = _releasedSigs(gw, id, _txidDisplay(rtx), ins);
        vm.expectRevert();
        gw.finalizeRelease(id, p, ins, s);
    }
}

contract Rejecter {
    bool accept;
    function setAccept(bool a) external { accept = a; }
    function onERC721Received(address, address, uint256, bytes calldata) external pure returns (bytes4) { return this.onERC721Received.selector; }
    receive() external payable { require(accept, "no eth"); }
}

contract BtcBridgeMerkleTest is BtcBridgeBase {
    function _tree() internal pure returns (string memory insA, string memory insB, bytes32 la, bytes32 lb, bytes32 root) {
        insA = string.concat(_hex(bytes32(uint256(0xAAA))), "i0");
        insB = string.concat(_hex(bytes32(uint256(0xBBB))), "i0");
        la = keccak256(bytes.concat(keccak256(abi.encode(uint256(215), insA))));
        lb = keccak256(bytes.concat(keccak256(abi.encode(uint256(575), insB))));
        root = la < lb ? keccak256(abi.encodePacked(la, lb)) : keccak256(abi.encodePacked(lb, la));
    }
    function _root() internal pure override returns (bytes32 r) { (,,,, r) = _tree(); }

    function test_alreadyInscribedCollectionViaMerkleRoot() public {
        (,,,, bytes32 root) = _tree();
        nft.mint(GW_AT, 215); // the matching NFT sits in the gateway while its ordinal is on Bitcoin
        assertEq(gw.inscriptionRoot(), root);
        // NFT holders cannot "first-use" lock a pre-inscribed collection
        nft.mint(ALICE, 575);
        vm.prank(ALICE);
        vm.expectRevert(MultiSeaBtcGateway.BadState.selector);
        gw.lock{value: 0.002 ether}(575, holderAddr[0]);
        _wrongIdFails();
        _claimRegistered();
        assertEq(nft.ownerOf(215), ALICE);
        (string memory insA,,,,) = _tree();
        assertEq(gw.inscriptionOf(215), insA);
    }

    function _wrongIdFails() internal {
        (string memory insA,,, bytes32 lb,) = _tree();
        bytes32[] memory proof = new bytes32[](1); proof[0] = lb;
        bytes memory dtx = _tx(bytes32(uint256(0xAAA)), 0, depositProgram[0]);
        bytes[] memory sw = _depositSigs(gw, 216, ALICE, 0, _txidDisplay(dtx), insA);
        MultiSeaBtcGateway.SpvProof memory p = _proof(dtx, uint32(block.timestamp));
        vm.expectRevert(MultiSeaBtcGateway.BadInscription.selector);
        gw.claimDeposit(MultiSeaBtcGateway.Deposit(216, ALICE, 0, insA), p, proof, sw);
    }

    function _claimRegistered() internal {
        (string memory insA,,, bytes32 lb,) = _tree();
        bytes32[] memory proof = new bytes32[](1); proof[0] = lb;
        bytes memory dtx = _tx(bytes32(uint256(0xAAA)), 0, depositProgram[0]);
        bytes[] memory s = _depositSigs(gw, 215, ALICE, 0, _txidDisplay(dtx), insA);
        gw.claimDeposit(MultiSeaBtcGateway.Deposit(215, ALICE, 0, insA), _proof(dtx, uint32(block.timestamp)), proof, s);
    }

}
