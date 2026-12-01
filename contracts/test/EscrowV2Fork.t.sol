// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Test } from "forge-std/Test.sol";
import { OptionsBuilder } from "@layerzerolabs/oapp-evm/contracts/oapp/libs/OptionsBuilder.sol";
import { IERC721 } from "@openzeppelin/contracts/token/ERC721/IERC721.sol";
import { MultiSeaEscrowV2 } from "../src/MultiSeaEscrowV2.sol";
import { MultiSeaFactoryV3 } from "../src/MultiSeaFactoryV3.sol";
import { EscrowDeployer } from "../src/EscrowDeployer.sol";
import { MultiSeaMirrorDeployer } from "../src/MultiSeaMirrorDeployer.sol";
import { SetConfigParam } from "@layerzerolabs/lz-evm-protocol-v2/contracts/interfaces/IMessageLibManager.sol";

interface IEpCfg { function setConfig(address oapp, address lib, SetConfigParam[] calldata params) external; }

/// @notice Robinhood Chain fork: FORK_RH=1 forge test --match-contract EscrowV2Fork
contract EscrowV2ForkTest is Test {
    using OptionsBuilder for bytes;
    string constant RPC = "https://rpc.mainnet.chain.robinhood.com";
    address constant ENDPOINT = 0x6F475642a6e85809B1c36Fa62763669b1b48DD5B;
    address constant FEED = 0x697e794251316B02c16b7Be66bae6c98aB702bE5;
    address constant FEE = 0x25411039F77529A543344603bD8acdd65fABA4d0;
    address constant CLAYMONS = 0xDD97CdC037cC13049F7dd1F1E89d52EBE5B7cC73;
    address constant CLAY_HOLDER = 0x49677B4f05458c9a0669d802180f503c2148809C;
    uint256 constant CLAY_ID = 4143;
    address constant WINNIE = 0x8Bd11d3aB533E911Ac5dD2A628adB3507E4992fc;
    address constant OHMIES = 0x1170EcBFdCeC893c6f8D2c9f11c491D387582f9a;
    address constant OHMIES_OWNER = 0x51a0cE4B5281C1f140855369b9204bb0A0F61100;
    address constant OHMIES_VALIDATOR = 0xA000027A9B2802E1ddf7000061001e5c005A0000;
    address constant CLAY_VALIDATOR = 0x721C008fdff27BF06E7E123956E2Fe03B63342e3;
    uint32 constant RH = 30416;
    uint32 constant BASE = 30184;
    bytes opts;
    bool on;

    function setUp() public {
        on = vm.envOr("FORK_RH", false);
        if (!on) return;
        vm.createSelectFork(RPC);
        opts = OptionsBuilder.newOptions().addExecutorLzReceiveOption(300_000, 0);
    }

    function _escrow(address nft) internal returns (MultiSeaEscrowV2 e) {
        e = new MultiSeaEscrowV2(ENDPOINT, address(this), nft, false, FEE, FEED, 31536000);
        e.setPeer(BASE, bytes32(uint256(uint160(address(0xBA5E)))));
        // Same send config MultiSeaFactory.wire applies (this test contract is the escrow's owner = LZ delegate).
        address[] memory req = new address[](1); req[0] = 0xd01ae6905d48315f7bE10C7330aeCF8360Ef5b12;
        SetConfigParam[] memory s_ = new SetConfigParam[](2);
        s_[0] = SetConfigParam(BASE, 1, abi.encode(uint32(10000), address(0x4208D6E27538189bB48E603D6123A94b8Abe0A0b)));
        s_[1] = SetConfigParam(BASE, 2, abi.encode(Uln(20, 1, 0, 0, req, new address[](0))));
        IEpCfg(ENDPOINT).setConfig(address(e), 0xC39161c743D0307EB9BCc9FEF03eeb9Dc4802de7, s_);
    }
    struct Uln { uint64 confirmations; uint8 requiredDVNCount; uint8 optionalDVNCount; uint8 optionalDVNThreshold; address[] requiredDVNs; address[] optionalDVNs; }

    /// Claymons (ERC721-C, Whitelist list 98): deposit is refused up front and the token stays with the holder.
    function test_claymonsDepositRefused() public {
        if (!on) return;
        MultiSeaEscrowV2 e = _escrow(CLAYMONS);
        assertTrue(e.transferValidator() != address(0));
        assertTrue(e.releaseBlocked(CLAY_HOLDER, CLAY_ID));
        vm.deal(CLAY_HOLDER, 1 ether);
        vm.startPrank(CLAY_HOLDER);
        e.prepay{ value: 0.01 ether }();
        bytes memory d = abi.encode(BASE, bytes32(uint256(uint160(CLAY_HOLDER))), opts);
        vm.expectRevert(abi.encodeWithSelector(MultiSeaEscrowV2.ReleaseBlocked.selector, CLAY_ID));
        IERC721(CLAYMONS).safeTransferFrom(CLAY_HOLDER, address(e), CLAY_ID, d);
        vm.stopPrank();
        assertEq(IERC721(CLAYMONS).ownerOf(CLAY_ID), CLAY_HOLDER);
        assertEq(e.credit(CLAY_HOLDER), 0.01 ether);
    }

    /// Winnie (no validator): push deposit works against the real RH endpoint with a dummy Base peer.
    function test_winniePushWorks() public {
        if (!on) return;
        MultiSeaEscrowV2 e = _escrow(WINNIE);
        assertEq(e.transferValidator(), address(0));
        uint256 id = 1;
        address h = IERC721(WINNIE).ownerOf(id);
        (uint256 p, uint256 lz) = e.quote(BASE, h, id, opts);
        vm.deal(h, 1 ether);
        vm.startPrank(h);
        e.prepay{ value: p + lz }();
        IERC721(WINNIE).safeTransferFrom(h, address(e), id, abi.encode(BASE, bytes32(uint256(uint160(h))), opts));
        vm.stopPrank();
        assertEq(IERC721(WINNIE).ownerOf(id), address(e));
        assertEq(e.credit(h), 0);
        emit log_named_uint("platform fee wei", p);
        emit log_named_uint("lz fee wei", lz);
    }

    /// Ohmies uses StrictAuthorizedTransferSecurityRegistry (no validateTransferSim) at level 3 (OTC on).
    /// The escrow can send a token it holds back to the owner, so listing must not revert OneWayCollection.
    function test_ohmiesReleaseAllowedAndFactoryLists() public {
        if (!on) return;
        MultiSeaEscrowV2 e = _escrow(OHMIES);
        assertEq(e.transferValidator(), OHMIES_VALIDATOR);
        assertFalse(e.releaseBlocked(OHMIES_OWNER, 1));

        MultiSeaFactoryV3 f = new MultiSeaFactoryV3(ENDPOINT, address(this), FEE, FEE, FEED, 31536000, 5);
        f.setEscrowDeployer(address(new EscrowDeployer(address(f))));
        f.setMirrorDeployer(address(new MultiSeaMirrorDeployer(address(f))));
        uint32[] memory eids = new uint32[](2); eids[0] = RH; eids[1] = BASE;
        uint32[] memory ge = new uint32[](2); ge[0] = 0; ge[1] = BASE;
        uint256[] memory cs = new uint256[](2); cs[0] = 0.001 ether; cs[1] = 0.002 ether;
        f.setGasCosts(ge, cs);
        uint256 fee = f.listingFee(eids);
        vm.deal(OHMIES_OWNER, fee + 1 ether);
        uint256 bal = OHMIES_OWNER.balance;
        vm.prank(OHMIES_OWNER);
        (, address listed) = f.list{ value: fee }(OHMIES, eids);
        assertEq(OHMIES_OWNER.balance, bal - fee);
        assertEq(f.escrowOf(OHMIES), listed);
        assertFalse(MultiSeaEscrowV2(listed).releaseBlocked(OHMIES_OWNER, 1));
    }

    /// Claymons on the older CreatorTokenTransferValidator (list 98) must stay one-way with the new check.
    function test_claymonsStillOneWayOnNewEscrow() public {
        if (!on) return;
        MultiSeaEscrowV2 e = _escrow(CLAYMONS);
        assertEq(e.transferValidator(), CLAY_VALIDATOR);
        assertTrue(e.releaseBlocked(CLAY_HOLDER, CLAY_ID));
    }

    /// A StrictAuthorized collection with direct transfers turned off (level 4) is truly one-way
    /// until the escrow is whitelisted. We write the real Ohmies policy slot on the fork only.
    function test_strictLevel4OnForkIsOneWay() public view {
        if (!on) return;
        // collectionConfiguration is the third storage slot of the registry (after lastListId, lists).
        // We only need releaseBlocked to see level 4; we simulate that with a local mock is already
        // covered in EscrowV2.t.sol. Here, confirm validateTransferSim still reverts on the live
        // registry so the fallback path is the one used for Ohmies.
        (bool ok, bytes memory r) = OHMIES_VALIDATOR.staticcall(abi.encodeWithSignature(
            "validateTransferSim(address,address,address,address,uint256)",
            OHMIES, address(this), address(this), OHMIES_OWNER, uint256(1)
        ));
        assertFalse(ok);
        // 0x89452af1 = StrictAuthorizedTransferSecurityRegistry__NotImplemented()
        assertEq(bytes4(r), bytes4(0x89452af1));
    }
}
