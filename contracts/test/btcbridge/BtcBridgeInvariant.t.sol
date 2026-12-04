// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "./BtcBridgeBase.sol";

/// Random sequences of every bridge action by two holders over 4 tokens.
contract BridgeHandler is BtcBridgeBase {
    uint256 constant T = 4;
    bool[5] public ordinalFreeOnBtc;  // ghost: ordinal with a holder on Bitcoin (outside escrow)
    bytes32[5] public ordinalAt;      // ghost: txid whose output 0 holds the ordinal
    string[5] public insOf;
    uint256 public calls;

    constructor() { setUp(); for (uint256 i = 1; i <= T; i++) nft.mint(i % 2 == 0 ? BOB : ALICE, i); }

    function _id(uint256 s) internal pure returns (uint256) { return (s % T) + 1; }
    function _holderIdx(address a) internal pure returns (uint256) { return a == ALICE ? 0 : 1; }

    function lock(uint256 s, uint256 h) external {
        uint256 id = _id(s); address o = nft.ownerOf(id);
        if (o != ALICE && o != BOB) return;
        MultiSeaBtcGateway.Token memory t = gw.tokenState(id);
        if (t.loc != MultiSeaBtcGateway.Loc.NONE && t.loc != MultiSeaBtcGateway.Loc.IN_ESCROW) return;
        vm.startPrank(o); nft.approve(address(gw), id);
        gw.lock{value: 0.002 ether}(id, holderAddr[h % 3]);
        vm.stopPrank(); calls++;
    }

    function release(uint256 s) external {
        uint256 id = _id(s);
        MultiSeaBtcGateway.Token memory t = gw.tokenState(id);
        if (t.loc != MultiSeaBtcGateway.Loc.LOCKED) return;
        uint256 lockId = t.activeLock;
        MultiSeaBtcGateway.Lock memory l = gw.getLock(lockId);
        if (l.status == MultiSeaBtcGateway.LockStatus.Locked) {
            if (block.timestamp > l.deadline) return;
            gw.markReleasing(lockId, _releasingSigs(gw, lockId));
        }
        bytes memory rtx = _tx(l.firstUse ? keccak256(abi.encode(lockId)) : t.escrowTxid, 0, l.program);
        bytes32 txid = _txidDisplay(rtx);
        string memory ins = l.firstUse ? string.concat(_hex(txid), "i0") : insOf[id];
        gw.finalizeRelease(lockId, _proof(rtx, uint32(block.timestamp)), ins, _releasedSigs(gw, lockId, txid, ins));
        insOf[id] = ins; ordinalFreeOnBtc[id] = true; ordinalAt[id] = txid; calls++;
    }

    function refund(uint256 s) external {
        uint256 id = _id(s);
        MultiSeaBtcGateway.Token memory t = gw.tokenState(id);
        if (t.loc != MultiSeaBtcGateway.Loc.LOCKED) return;
        if (gw.getLock(t.activeLock).status != MultiSeaBtcGateway.LockStatus.Locked) return;
        vm.warp(block.timestamp + 3 days + 1);
        gw.refundLock(t.activeLock); calls++;
    }

    function deposit(uint256 s, uint256 w) external {
        uint256 id = _id(s);
        if (!ordinalFreeOnBtc[id]) return;
        vm.warp(block.timestamp + 10 minutes);
        _deposit(id, w % 2, ordinalAt[id], insOf[id]);
        ordinalFreeOnBtc[id] = false; calls++;
    }

    function transfer(uint256 s) external {
        uint256 id = _id(s); address o = nft.ownerOf(id);
        if (o != ALICE && o != BOB) return;
        vm.prank(o); nft.transferFrom(o, o == ALICE ? BOB : ALICE, id); calls++;
    }

    function warp(uint32 dt) external { vm.warp(block.timestamp + (dt % 2 days)); }
}

contract BtcBridgeInvariantTest is Test {
    BridgeHandler hd;
    function setUp() public {
        hd = new BridgeHandler();
        vm.deal(address(hd), 1 ether);
        targetContract(address(hd));
        bytes4[] memory sel = new bytes4[](6);
        sel[0] = hd.lock.selector; sel[1] = hd.release.selector; sel[2] = hd.refund.selector;
        sel[3] = hd.deposit.selector; sel[4] = hd.transfer.selector; sel[5] = hd.warp.selector;
        targetSelector(FuzzSelector(address(hd), sel));
    }

    /// Each token is outside an escrow on one chain only: the NFT is free on EVM xor the ordinal is free on BTC.
    function invariant_oneChainAtATime() public view {
        MultiSeaBtcGateway g = MultiSeaBtcGateway(0xABaBaBaBABabABabAbAbABAbABabababaBaBABaB);
        IERC721Like n = IERC721Like(address(g.nft()));
        for (uint256 id = 1; id <= 4; id++) {
            bool nftInGw = n.ownerOf(id) == address(g);
            MultiSeaBtcGateway.Loc loc = g.tokenState(id).loc;
            assertEq(nftInGw, loc == MultiSeaBtcGateway.Loc.LOCKED || loc == MultiSeaBtcGateway.Loc.ON_BTC);
            if (hd.ordinalFreeOnBtc(id)) assertTrue(nftInGw);
            assertEq(hd.ordinalFreeOnBtc(id), loc == MultiSeaBtcGateway.Loc.ON_BTC);
        }
    }

    function afterInvariant() public view { console.log("handler successful actions", hd.calls()); }

    /// Gateway holds exactly the fees of open (Locked/Releasing) locks.
    function invariant_feesBackedByOpenLocks() public view {
        MultiSeaBtcGateway g = MultiSeaBtcGateway(0xABaBaBaBABabABabAbAbABAbABabababaBaBABaB);
        uint256 open;
        for (uint256 i = 1; i < g.nextLockId(); i++) {
            MultiSeaBtcGateway.Lock memory l = g.getLock(i);
            if (l.status == MultiSeaBtcGateway.LockStatus.Locked || l.status == MultiSeaBtcGateway.LockStatus.Releasing) open += l.fee;
        }
        assertEq(address(g).balance, open); // handler actors are EOAs, so refundOwed stays 0
    }
}

interface IERC721Like { function ownerOf(uint256) external view returns (address); }
