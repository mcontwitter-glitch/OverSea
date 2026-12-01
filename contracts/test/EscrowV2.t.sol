// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { TestHelperOz5 } from "@layerzerolabs/test-devtools-evm-foundry/contracts/TestHelperOz5.sol";
import { OptionsBuilder } from "@layerzerolabs/oapp-evm/contracts/oapp/libs/OptionsBuilder.sol";
import { ERC721 } from "@openzeppelin/contracts/token/ERC721/ERC721.sol";
import { MultiSeaEscrowV2 } from "../src/MultiSeaEscrowV2.sol";
import { MultiSeaMirror } from "../src/MultiSeaMirror.sol";
import { MultiSeaFactoryV3 } from "../src/MultiSeaFactoryV3.sol";
import { EscrowDeployer } from "../src/EscrowDeployer.sol";
import { MultiSeaMirrorDeployer } from "../src/MultiSeaMirrorDeployer.sol";

contract FeedV2 {
    uint8 public decimals = 8;
    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) { return (1, 2500e8, block.timestamp, block.timestamp, 1); }
}

contract PlainNFT is ERC721 {
    address public owner;
    constructor() ERC721("Plain", "P") { owner = msg.sender; }
    function mint(address to, uint256 id) external { _mint(to, id); }
}

/// @dev Minimal Limit Break style validator: whitelisted callers, or OTC by the owner itself only when the owner is an
///      EOA (smart-wallet OTC off) -- the Claymons policy that blocks an escrow contract from releasing.
contract MockValidator {
    mapping(address => bool) public whitelisted;
    function setWhitelisted(address a, bool on) external { whitelisted[a] = on; }
    function validateTransferSim(address, address caller, address from, address, uint256) public view returns (bool, bytes4) {
        if (whitelisted[caller]) return (true, bytes4(0));
        if (caller == from && from.code.length == 0) return (true, bytes4(0));
        if (caller == from) return (false, bytes4(0x42d0e0e4)); // OTCNotAllowedForSmartWallets
        return (false, bytes4(0xe1f1d02e)); // CallerOrFromMustBeWhitelisted
    }
}

contract CNFT is ERC721 {
    address public owner; MockValidator public v;
    error Blocked(bytes4 code);
    constructor(MockValidator v_) ERC721("Creator", "C") { owner = msg.sender; v = v_; }
    function getTransferValidator() external view returns (address) { return address(v); }
    function mint(address to, uint256 id) external { _mint(to, id); }
    function _update(address to, uint256 id, address auth) internal override returns (address) {
        address from = _ownerOf(id);
        if (from != address(0) && to != address(0)) {
            (bool ok, bytes4 code) = v.validateTransferSim(address(this), msg.sender, from, to, id);
            if (!ok) revert Blocked(code);
        }
        return super._update(to, id, auth);
    }
}


/// @dev Limit Break StrictAuthorizedTransferSecurityRegistry stand-in: no validateTransferSim (call reverts),
///      policy is exposed via getCollectionSecurityPolicy. Level 3 = OTC on (Ohmies); 4 = OTC off.
contract MockStrictRegistry {
    uint8 public level = 3;
    mapping(address => bool) public wl;
    mapping(address => bool) public eoa;
    function setLevel(uint8 l) external { level = l; }
    function setWhitelisted(address a, bool on) external { wl[a] = on; }
    function setEOA(address a, bool on) external { eoa[a] = on; }
    function getCollectionSecurityPolicy(address) external view returns (uint8, uint120, uint120) { return (level, 0, 0); }
    function isAccountWhitelistedByCollection(address, address account) external view returns (bool) { return wl[account]; }
    function isVerifiedEOA(address account) external view returns (bool) { return eoa[account]; }
}

contract StrictNFT is ERC721 {
    address public owner; MockStrictRegistry public v;
    constructor(MockStrictRegistry v_) ERC721("Strict", "S") { owner = msg.sender; v = v_; }
    function getTransferValidator() external view returns (address) { return address(v); }
    function mint(address to, uint256 id) external { _mint(to, id); }
}

/// @dev A validator that implements nothing: sim and policy calls both revert, so release must stay blocked.
contract EmptyValidator {}

contract EmptyValNFT is ERC721 {
    address public owner; address public v;
    constructor(address v_) ERC721("Empty", "E") { owner = msg.sender; v = v_; }
    function getTransferValidator() external view returns (address) { return v; }
}

contract EscrowV2Test is TestHelperOz5 {
    using OptionsBuilder for bytes;
    uint32 constant A = 1; uint32 constant B = 2;
    address constant FEE = 0x25411039F77529A543344603bD8acdd65fABA4d0;
    address holder = address(0xA11CE);
    address other = address(0xB0B);
    FeedV2 feed; PlainNFT orig; MultiSeaMirror mirror; MultiSeaEscrowV2 escA; MultiSeaEscrowV2 escB; bytes opts;

    function setUp() public override {
        super.setUp();
        setUpEndpoints(2, LibraryType.UltraLightNode);
        feed = new FeedV2();
        orig = new PlainNFT();
        mirror = new MultiSeaMirror("Plain", "P", "ipfs://x/", 1, 100);
        escA = new MultiSeaEscrowV2(address(endpoints[A]), address(this), address(orig), false, FEE, address(feed), 3600);
        escB = new MultiSeaEscrowV2(address(endpoints[B]), address(this), address(mirror), true, FEE, address(feed), 3600);
        mirror.initEscrow(address(escB));
        escA.setPeer(B, addressToBytes32(address(escB)));
        escB.setPeer(A, addressToBytes32(address(escA)));
        orig.mint(holder, 7); orig.mint(holder, 8);
        opts = OptionsBuilder.newOptions().addExecutorLzReceiveOption(300_000, 0);
        vm.deal(holder, 10 ether); vm.deal(other, 10 ether);
    }

    function _data(uint32 dst, address to) internal view returns (bytes memory) { return abi.encode(dst, addressToBytes32(to), opts); }
    function _cost(MultiSeaEscrowV2 e, uint32 dst, address to, uint256 id) internal view returns (uint256) {
        (uint256 p, uint256 lz) = e.quote(dst, to, id, opts); return p + lz;
    }

    function test_pushNativeToMirrorAndBack() public {
        uint256 c = _cost(escA, B, holder, 7);
        uint256 feeBefore = FEE.balance;
        vm.startPrank(holder);
        escA.prepay{ value: c }();
        orig.safeTransferFrom(holder, address(escA), 7, _data(B, holder)); // no approval needed: holder is the caller
        vm.stopPrank();
        assertEq(orig.ownerOf(7), address(escA));
        assertEq(escA.credit(holder), 0);
        assertEq(FEE.balance - feeBefore, escA.platformFee());
        verifyPackets(B, addressToBytes32(address(escB)));
        assertEq(mirror.ownerOf(7), holder);

        uint256 c2 = _cost(escB, A, holder, 7);
        vm.startPrank(holder);
        escB.prepay{ value: c2 }();
        mirror.safeTransferFrom(holder, address(escB), 7, _data(A, holder));
        vm.stopPrank();
        assertEq(mirror.ownerOf(7), address(escB));
        verifyPackets(A, addressToBytes32(address(escA)));
        assertEq(orig.ownerOf(7), holder);
    }

    function test_pushToOtherRecipient() public {
        vm.startPrank(holder);
        escA.prepay{ value: _cost(escA, B, other, 7) }();
        orig.safeTransferFrom(holder, address(escA), 7, _data(B, other));
        vm.stopPrank();
        verifyPackets(B, addressToBytes32(address(escB)));
        assertEq(mirror.ownerOf(7), other);
    }

    function test_prepayForThirdParty() public {
        uint256 c = _cost(escA, B, holder, 7);
        vm.prank(other); escA.prepayFor{ value: c }(holder);
        vm.prank(holder); orig.safeTransferFrom(holder, address(escA), 7, _data(B, holder));
        verifyPackets(B, addressToBytes32(address(escB)));
        assertEq(mirror.ownerOf(7), holder);
    }

    function test_emptyDataReverts() public {
        vm.prank(holder);
        vm.expectRevert(MultiSeaEscrowV2.BridgeDataRequired.selector);
        orig.safeTransferFrom(holder, address(escA), 7);
        assertEq(orig.ownerOf(7), holder);
    }

    function test_wrongCollectionReverts() public {
        PlainNFT stranger = new PlainNFT(); stranger.mint(holder, 1);
        vm.startPrank(holder);
        escA.prepay{ value: 1 ether }();
        vm.expectRevert(MultiSeaEscrowV2.WrongCollection.selector);
        stranger.safeTransferFrom(holder, address(escA), 1, _data(B, holder));
        vm.stopPrank();
        assertEq(stranger.ownerOf(1), holder);
    }

    function test_insufficientCreditReverts() public {
        uint256 c = _cost(escA, B, holder, 7);
        vm.startPrank(holder);
        escA.prepay{ value: c - 1 }();
        vm.expectRevert(abi.encodeWithSelector(MultiSeaEscrowV2.InsufficientCredit.selector, c, c - 1));
        orig.safeTransferFrom(holder, address(escA), 7, _data(B, holder));
        vm.stopPrank();
        assertEq(orig.ownerOf(7), holder);
        assertEq(escA.credit(holder), c - 1);
    }

    function test_creditIsPerAccount() public {
        vm.prank(other); escA.prepay{ value: 1 ether }();
        vm.prank(holder);
        vm.expectRevert(); // holder has no credit of its own
        orig.safeTransferFrom(holder, address(escA), 7, _data(B, holder));
        assertEq(escA.credit(other), 1 ether);
    }

    function test_badRecipientReverts() public {
        vm.startPrank(holder);
        escA.prepay{ value: 1 ether }();
        bytes memory d = abi.encode(B, bytes32(uint256(1) << 200), opts);
        vm.expectRevert(MultiSeaEscrowV2.BadRecipient.selector);
        orig.safeTransferFrom(holder, address(escA), 7, d);
        vm.stopPrank();
    }

    function test_withdrawCredit() public {
        vm.startPrank(holder);
        escA.prepay{ value: 1 ether }();
        uint256 bal = holder.balance;
        escA.withdrawCredit();
        vm.stopPrank();
        assertEq(holder.balance, bal + 1 ether);
        assertEq(escA.credit(holder), 0);
        assertEq(address(escA).balance, 0);
    }

    function test_leftoverCreditWithdrawableAfterPush() public {
        uint256 c = _cost(escA, B, holder, 7);
        vm.startPrank(holder);
        escA.prepay{ value: c + 0.5 ether }();
        orig.safeTransferFrom(holder, address(escA), 7, _data(B, holder));
        assertEq(escA.credit(holder), 0.5 ether);
        escA.withdrawCredit();
        vm.stopPrank();
        assertEq(address(escA).balance, 0);
    }

    function test_pullStillWorks() public {
        uint256 c = _cost(escA, B, holder, 8);
        vm.startPrank(holder);
        orig.approve(address(escA), 8);
        escA.bridge{ value: c }(B, holder, 8, opts);
        vm.stopPrank();
        verifyPackets(B, addressToBytes32(address(escB)));
        assertEq(mirror.ownerOf(8), holder);
    }

    // ---------------------------------------------------------------- ERC721-C one-way protection
    function _cSetup() internal returns (MockValidator v, CNFT c, MultiSeaEscrowV2 e) {
        v = new MockValidator(); c = new CNFT(v); c.mint(holder, 5);
        e = new MultiSeaEscrowV2(address(endpoints[A]), address(this), address(c), false, FEE, address(feed), 3600);
        e.setPeer(B, addressToBytes32(address(escB)));
    }

    function test_oneWayCollectionPushRefused() public {
        (, CNFT c, MultiSeaEscrowV2 e) = _cSetup();
        assertTrue(e.releaseBlocked(holder, 5));
        vm.startPrank(holder);
        e.prepay{ value: 1 ether }();
        vm.expectRevert(abi.encodeWithSelector(MultiSeaEscrowV2.ReleaseBlocked.selector, 5));
        c.safeTransferFrom(holder, address(e), 5, _data(B, holder));
        vm.stopPrank();
        assertEq(c.ownerOf(5), holder); // token never left the holder
        assertEq(e.credit(holder), 1 ether);
    }

    function test_oneWayCollectionPullRefused() public {
        (, CNFT c, MultiSeaEscrowV2 e) = _cSetup();
        vm.startPrank(holder);
        c.approve(address(e), 5);
        vm.expectRevert(abi.encodeWithSelector(MultiSeaEscrowV2.ReleaseBlocked.selector, 5));
        e.bridge{ value: 1 ether }(B, holder, 5, opts);
        vm.stopPrank();
    }

    function test_whitelistedEscrowPushWorks() public {
        (MockValidator v, CNFT c, MultiSeaEscrowV2 e) = _cSetup();
        v.setWhitelisted(address(e), true);
        assertFalse(e.releaseBlocked(holder, 5));
        vm.startPrank(holder);
        e.prepay{ value: _cost(e, B, holder, 5) }();
        c.safeTransferFrom(holder, address(e), 5, _data(B, holder));
        vm.stopPrank();
        assertEq(c.ownerOf(5), address(e));
    }

    // ---------------------------------------------------------------- factory v3
    function _factory() internal returns (MultiSeaFactoryV3 f) {
        f = new MultiSeaFactoryV3(address(endpoints[A]), address(this), address(0), FEE, address(feed), 3600, 5);
        f.setEscrowDeployer(address(new EscrowDeployer(address(f))));
        f.setMirrorDeployer(address(new MultiSeaMirrorDeployer(address(f))));
        uint32[] memory e = new uint32[](2); e[0] = 0; e[1] = B;
        uint256[] memory cs = new uint256[](2); cs[0] = 0.001 ether; cs[1] = 0.002 ether;
        f.setGasCosts(e, cs);
    }

    function test_factoryRefusesOneWayCollection() public {
        MultiSeaFactoryV3 f = _factory();
        MockValidator v = new MockValidator();
        vm.prank(holder); CNFT c = new CNFT(v); // holder is the collection owner
        uint32[] memory eids = new uint32[](2); eids[0] = A; eids[1] = B;
        uint256 fee = f.listingFee(eids);
        uint256 bal = holder.balance;
        vm.prank(holder);
        vm.expectRevert(MultiSeaFactoryV3.OneWayCollection.selector);
        f.list{ value: fee }(address(c), eids);
        assertEq(holder.balance, bal); // not charged
        assertEq(f.escrowOf(address(c)), address(0));
    }

    function test_factoryListsTwoWayCollection() public {
        MultiSeaFactoryV3 f = _factory();
        vm.prank(holder); PlainNFT p = new PlainNFT();
        uint32[] memory eids = new uint32[](2); eids[0] = A; eids[1] = B;
        uint256 fee = f.listingFee(eids);
        vm.prank(holder);
        (, address e) = f.list{ value: fee }(address(p), eids);
        assertEq(MultiSeaEscrowV2(e).VERSION(), 2);
        assertEq(address(MultiSeaEscrowV2(e).nft()), address(p));
        assertEq(MultiSeaEscrowV2(e).owner(), address(f));
    }

    function test_factoryDeployMirrorV2() public {
        MultiSeaFactoryV3 f = _factory();
        (address m, address e) = f.deployMirror(1, "Plain", "P", "ipfs://x/", 1, 10);
        assertEq(MultiSeaMirror(m).escrow(), e);
        assertTrue(MultiSeaEscrowV2(e).isMirror());
    }

    function test_deployersAreOneTime() public {
        MultiSeaFactoryV3 f = _factory();
        vm.expectRevert(MultiSeaFactoryV3.BadPrepay.selector);
        f.setEscrowDeployer(address(1));
        EscrowDeployer d = EscrowDeployer(f.escrowDeployer());
        vm.expectRevert(EscrowDeployer.NotFactory.selector);
        d.deploy(address(endpoints[A]), address(orig), false, FEE, address(feed), 3600);
    }

    function _strictSetup(uint8 level) internal returns (MockStrictRegistry v, StrictNFT c, MultiSeaEscrowV2 e) {
        v = new MockStrictRegistry(); v.setLevel(level); v.setEOA(holder, true);
        vm.prank(holder); c = new StrictNFT(v);
        c.mint(holder, 5);
        e = new MultiSeaEscrowV2(address(endpoints[A]), address(this), address(c), false, FEE, address(feed), 3600);
        e.setPeer(B, addressToBytes32(address(escB)));
    }

    function test_strictLevel3ReleaseAllowed() public {
        (, , MultiSeaEscrowV2 e) = _strictSetup(3);
        assertFalse(e.releaseBlocked(holder, 5));
    }

    function test_strictLevel4BlockedUntilWhitelisted() public {
        (MockStrictRegistry v, , MultiSeaEscrowV2 e) = _strictSetup(4);
        assertTrue(e.releaseBlocked(holder, 5));
        v.setWhitelisted(address(e), true);
        assertFalse(e.releaseBlocked(holder, 5));
    }

    function test_strictLevel1Bypass() public {
        (, , MultiSeaEscrowV2 e) = _strictSetup(1);
        assertFalse(e.releaseBlocked(holder, 5));
    }

    function test_strictLevel5BlocksContractRecipient() public {
        (, , MultiSeaEscrowV2 e) = _strictSetup(5);
        assertFalse(e.releaseBlocked(holder, 5));
        assertTrue(e.releaseBlocked(address(orig), 5));
    }

    function test_strictLevel6RequiresVerifiedEoa() public {
        (MockStrictRegistry v, , MultiSeaEscrowV2 e) = _strictSetup(6);
        assertFalse(e.releaseBlocked(holder, 5));
        v.setEOA(holder, false);
        assertTrue(e.releaseBlocked(holder, 5));
    }

    function test_strictUnknownPolicyIsBlocked() public {
        EmptyValidator ev = new EmptyValidator();
        vm.prank(holder); EmptyValNFT c = new EmptyValNFT(address(ev));
        MultiSeaEscrowV2 e = new MultiSeaEscrowV2(address(endpoints[A]), address(this), address(c), false, FEE, address(feed), 3600);
        assertTrue(e.releaseBlocked(holder, 1));
    }

    function test_factoryListsStrictLevel3Collection() public {
        MultiSeaFactoryV3 f = _factory();
        MockStrictRegistry v = new MockStrictRegistry(); v.setLevel(3);
        vm.prank(holder); StrictNFT c = new StrictNFT(v);
        uint32[] memory eids = new uint32[](2); eids[0] = A; eids[1] = B;
        uint256 fee = f.listingFee(eids);
        vm.prank(holder);
        (, address e) = f.list{ value: fee }(address(c), eids);
        assertFalse(MultiSeaEscrowV2(e).releaseBlocked(holder, 0));
        assertEq(f.escrowOf(address(c)), e);
    }

    function test_factoryRefusesStrictLevel4Collection() public {
        MultiSeaFactoryV3 f = _factory();
        MockStrictRegistry v = new MockStrictRegistry(); v.setLevel(4);
        vm.prank(holder); StrictNFT c = new StrictNFT(v);
        uint32[] memory eids = new uint32[](2); eids[0] = A; eids[1] = B;
        uint256 fee = f.listingFee(eids);
        uint256 bal = holder.balance;
        vm.prank(holder);
        vm.expectRevert(MultiSeaFactoryV3.OneWayCollection.selector);
        f.list{ value: fee }(address(c), eids);
        assertEq(holder.balance, bal);
        assertEq(f.escrowOf(address(c)), address(0));
    }
}
