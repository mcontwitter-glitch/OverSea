// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Test } from "forge-std/Test.sol";
import { OptionsBuilder } from "@layerzerolabs/oapp-evm/contracts/oapp/libs/OptionsBuilder.sol";
import { Origin } from "@layerzerolabs/oapp-evm/contracts/oapp/OApp.sol";
import { IERC721 } from "@openzeppelin/contracts/token/ERC721/IERC721.sol";
import { MultiSeaEscrowV2 } from "../src/MultiSeaEscrowV2.sol";
import { MultiSeaFactoryV3 } from "../src/MultiSeaFactoryV3.sol";
import { EscrowDeployer } from "../src/EscrowDeployer.sol";
import { MultiSeaMirrorDeployer } from "../src/MultiSeaMirrorDeployer.sol";

interface IMirrorExists {
    function exists(uint256 id) external view returns (bool);
    function VERSION() external view returns (uint256);
}

/// @notice Proves a new Robinhood MultiSeaFactoryV3 can list Ohmies and talk to a
///         mirror deployed by today's *live* Base factory (no new Base factory).
///         Outbound _lzSend hits the real forked endpoints; inbound delivery is
///         simulated by pranking each chain's LayerZero endpoint (a real message
///         cannot cross two independent forks).
///
///         FORK_RH=1 forge test --match-contract MixedFactoryBridgeFork -vv
contract MixedFactoryBridgeForkTest is Test {
    using OptionsBuilder for bytes;

    string constant RH_RPC = "https://rpc.mainnet.chain.robinhood.com";
    string constant BASE_RPC = "https://mainnet.base.org";

    address constant RH_ENDPOINT = 0x6F475642a6e85809B1c36Fa62763669b1b48DD5B;
    address constant BASE_ENDPOINT = 0x1a44076050125825900e736c501f859c50fE728c;
    address constant ADMIN = 0xb19F00e095B1387061d73751C772bbA848D196b1;
    address constant OPERATOR = 0x9af3dD330923a0d5d8567a85456C773cD6C98faa;
    address constant FEE = 0x25411039F77529A543344603bD8acdd65fABA4d0;
    address constant RH_FEED = 0x697e794251316B02c16b7Be66bae6c98aB702bE5;
    address constant OHMIES = 0x1170EcBFdCeC893c6f8D2c9f11c491D387582f9a;
    address constant OHMIES_OWNER = 0x51a0cE4B5281C1f140855369b9204bb0A0F61100;
    address constant LIVE_BASE_FACTORY = 0x2aef9B154958842a51dd30AD2BfA5C6406E7f850;

    uint32 constant RH = 30416;
    uint32 constant BASE = 30184;
    uint256 constant TOKEN = 1;
    uint256 constant SUPPLY = 528;

    uint256 rhFork;
    uint256 baseFork;
    bytes opts;
    bool on;

    function setUp() public {
        on = vm.envOr("FORK_RH", false) || vm.envOr("FORK_MIXED", false);
        if (!on) return;
        rhFork = vm.createFork(RH_RPC);
        baseFork = vm.createFork(BASE_RPC);
        opts = OptionsBuilder.newOptions().addExecutorLzReceiveOption(300_000, 0);
    }

    function _peer(address a) internal pure returns (bytes32) {
        return bytes32(uint256(uint160(a)));
    }

    function _deliver(address endpoint, address escrow, uint32 srcEid, address srcEscrow, address to, uint256 id, bytes32 guid)
        internal
    {
        vm.prank(endpoint);
        MultiSeaEscrowV2(escrow).lzReceive(
            Origin({ srcEid: srcEid, sender: _peer(srcEscrow), nonce: 1 }),
            guid,
            abi.encode(to, id),
            address(0),
            ""
        );
    }

    /// @dev Same 7 steps as /deploy-bridge-v3-fix, using today's live RH factory settings.
    function _deployNewRhFactory() internal returns (MultiSeaFactoryV3 factory) {
        vm.selectFork(rhFork);
        vm.deal(ADMIN, 10 ether);
        vm.startPrank(ADMIN);
        factory = new MultiSeaFactoryV3(RH_ENDPOINT, ADMIN, OPERATOR, FEE, RH_FEED, 31536000, 5);
        EscrowDeployer ed = new EscrowDeployer(address(factory));
        MultiSeaMirrorDeployer md = new MultiSeaMirrorDeployer(address(factory));
        factory.setEscrowDeployer(address(ed));
        factory.setMirrorDeployer(address(md));
        uint32[] memory eids = new uint32[](1);
        eids[0] = BASE;
        uint64[] memory confs = new uint64[](1);
        confs[0] = 10;
        factory.setLzRoute(
            MultiSeaFactoryV3.LzRoute({
                sendLib: 0xC39161c743D0307EB9BCc9FEF03eeb9Dc4802de7,
                receiveLib: 0xe1844c5D63a9543023008D332Bd3d2e6f1FE1043,
                executor: 0x4208D6E27538189bB48E603D6123A94b8Abe0A0b,
                dvn: 0xd01ae6905d48315f7bE10C7330aeCF8360Ef5b12,
                confirmations: 20
            }),
            eids,
            confs
        );
        uint32[] memory ge = new uint32[](2);
        ge[0] = 0;
        ge[1] = BASE;
        uint256[] memory gc = new uint256[](2);
        gc[0] = 86337236745000;
        gc[1] = 299462704706616;
        factory.setGasCosts(ge, gc);
        vm.stopPrank();
        assertEq(factory.owner(), ADMIN);
        assertEq(factory.escrowDeployer(), address(ed));
        assertEq(ed.factory(), address(factory));
        assertTrue(address(factory) != address(0x85F8EcA695CD9293ce292590B875e4BE5f8c6E55));
    }

    function test_newRhFactory_liveBaseMirror_roundTrip() public {
        if (!on) return;

        MultiSeaFactoryV3 rhFactory = _deployNewRhFactory();

        // Collection owner lists Ohmies on the NEW Robinhood factory (eids = native first).
        uint32[] memory eids = new uint32[](2);
        eids[0] = RH;
        eids[1] = BASE;
        uint256 fee = rhFactory.listingFee(eids);
        vm.deal(OHMIES_OWNER, 5 ether);
        vm.prank(OHMIES_OWNER);
        (uint256 listingId, address rhEscrow) = rhFactory.list{ value: fee }(OHMIES, eids);
        assertGt(listingId, 0);
        assertEq(rhFactory.escrowOf(OHMIES), rhEscrow);
        assertEq(MultiSeaEscrowV2(rhEscrow).VERSION(), 2);
        assertFalse(MultiSeaEscrowV2(rhEscrow).isMirror());
        // New releaseBlocked policy must allow the list (Ohmies would have failed on the live RH factory).
        assertFalse(MultiSeaEscrowV2(rhEscrow).releaseBlocked(OHMIES_OWNER, TOKEN));

        // Operator pipeline: deployMirror on today's LIVE Base factory (listingId is only an event tag).
        vm.selectFork(baseFork);
        MultiSeaFactoryV3 baseFactory = MultiSeaFactoryV3(LIVE_BASE_FACTORY);
        assertTrue(baseFactory.operators(OPERATOR));
        assertTrue(address(rhFactory) != address(baseFactory), "factories must be per-chain, not the same address");
        vm.deal(OPERATOR, 5 ether);
        vm.prank(OPERATOR);
        (address mirror, address baseEscrow) = baseFactory.deployMirror(
            listingId,
            "Ohmies",
            "OHMIES",
            "https://art.squareapes.com/8F9ty1_81B1fQDdtQfOPD3JQ12Bx9la5_XTjWU-0x5o/",
            1,
            SUPPLY
        );
        assertEq(baseFactory.escrowOf(mirror), baseEscrow);
        assertEq(MultiSeaEscrowV2(baseEscrow).VERSION(), 2);
        assertTrue(MultiSeaEscrowV2(baseEscrow).isMirror());
        // Mirror escrow skips the one-way check, so the old live Base bytecode is fine.
        assertFalse(MultiSeaEscrowV2(baseEscrow).releaseBlocked(OHMIES_OWNER, TOKEN));

        // Wire both ways the way worker/src/bridgeauto.js does: factory.wire(escrow, otherEids, pad(otherEscrows)).
        uint32[] memory toBase = new uint32[](1);
        toBase[0] = BASE;
        bytes32[] memory basePeer = new bytes32[](1);
        basePeer[0] = _peer(baseEscrow);
        vm.selectFork(rhFork);
        vm.prank(OPERATOR);
        rhFactory.wire(rhEscrow, toBase, basePeer);
        assertEq(MultiSeaEscrowV2(rhEscrow).peers(BASE), _peer(baseEscrow));

        uint32[] memory toRh = new uint32[](1);
        toRh[0] = RH;
        bytes32[] memory rhPeer = new bytes32[](1);
        rhPeer[0] = _peer(rhEscrow);
        vm.selectFork(baseFork);
        vm.prank(OPERATOR);
        baseFactory.wire(baseEscrow, toRh, rhPeer);
        assertEq(MultiSeaEscrowV2(baseEscrow).peers(RH), _peer(rhEscrow));

        // Bridge Ohmie #1 Robinhood -> Base (push path; level 3 blocks a pull).
        vm.selectFork(rhFork);
        assertEq(IERC721(OHMIES).ownerOf(TOKEN), OHMIES_OWNER);
        MultiSeaEscrowV2 rhE = MultiSeaEscrowV2(rhEscrow);
        (uint256 pfee, uint256 lzFee) = rhE.quote(BASE, OHMIES_OWNER, TOKEN, opts);
        vm.deal(OHMIES_OWNER, pfee + lzFee + 1 ether);
        vm.startPrank(OHMIES_OWNER);
        rhE.prepay{ value: pfee + lzFee }();
        IERC721(OHMIES).safeTransferFrom(
            OHMIES_OWNER, rhEscrow, TOKEN, abi.encode(BASE, _peer(OHMIES_OWNER), opts)
        );
        vm.stopPrank();
        assertEq(IERC721(OHMIES).ownerOf(TOKEN), rhEscrow, "native token must sit in the new RH escrow");

        // Simulate LayerZero delivery on Base (peer + endpoint checks still run).
        vm.selectFork(baseFork);
        _deliver(BASE_ENDPOINT, baseEscrow, RH, rhEscrow, OHMIES_OWNER, TOKEN, bytes32(uint256(1)));
        assertTrue(IMirrorExists(mirror).exists(TOKEN));
        assertEq(IERC721(mirror).ownerOf(TOKEN), OHMIES_OWNER, "mirror minted to the holder on Base");

        // Bridge the mirror back Base -> Robinhood.
        MultiSeaEscrowV2 baseE = MultiSeaEscrowV2(baseEscrow);
        (uint256 p2, uint256 lz2) = baseE.quote(RH, OHMIES_OWNER, TOKEN, opts);
        vm.deal(OHMIES_OWNER, p2 + lz2 + 1 ether);
        vm.startPrank(OHMIES_OWNER);
        baseE.prepay{ value: p2 + lz2 }();
        IERC721(mirror).safeTransferFrom(
            OHMIES_OWNER, baseEscrow, TOKEN, abi.encode(RH, _peer(OHMIES_OWNER), opts)
        );
        vm.stopPrank();
        assertEq(IERC721(mirror).ownerOf(TOKEN), baseEscrow);

        vm.selectFork(rhFork);
        _deliver(RH_ENDPOINT, rhEscrow, BASE, baseEscrow, OHMIES_OWNER, TOKEN, bytes32(uint256(2)));
        assertEq(IERC721(OHMIES).ownerOf(TOKEN), OHMIES_OWNER, "Ohmie released back to the holder on Robinhood");
    }
}
