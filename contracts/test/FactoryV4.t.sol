// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { TestHelperOz5 } from "@layerzerolabs/test-devtools-evm-foundry/contracts/TestHelperOz5.sol";
import { OptionsBuilder } from "@layerzerolabs/oapp-evm/contracts/oapp/libs/OptionsBuilder.sol";
import { Vm } from "forge-std/Vm.sol";
import { ERC721 } from "@openzeppelin/contracts/token/ERC721/ERC721.sol";
import { ILayerZeroEndpointV2, Origin } from "@layerzerolabs/lz-evm-protocol-v2/contracts/interfaces/ILayerZeroEndpointV2.sol";
import { ILayerZeroDVN } from "@layerzerolabs/lz-evm-messagelib-v2/contracts/uln/interfaces/ILayerZeroDVN.sol";
import { UlnConfig } from "@layerzerolabs/lz-evm-messagelib-v2/contracts/uln/UlnBase.sol";
import { ExecutorConfig } from "@layerzerolabs/lz-evm-messagelib-v2/contracts/SendLibBase.sol";
import { MultiSeaEscrowV2 } from "../src/MultiSeaEscrowV2.sol";
import { MultiSeaMirror } from "../src/MultiSeaMirror.sol";
import { MultiSeaFactoryV4 } from "../src/MultiSeaFactoryV4.sol";
import { EscrowDeployer } from "../src/EscrowDeployer.sol";
import { MultiSeaMirrorDeployer } from "../src/MultiSeaMirrorDeployer.sol";

contract FeedV4 {
    uint8 public decimals = 8;
    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) { return (1, 2500e8, block.timestamp, block.timestamp, 1); }
}
contract NftV4 is ERC721 {
    address public owner;
    constructor() ERC721("Plain", "P") { owner = msg.sender; }
    function mint(address to, uint256 id) external { _mint(to, id); }
}
/// @dev Free DVN worker: accepts jobs, quotes 0. Verification is done by pranking as this address.
contract FreeDVN is ILayerZeroDVN {
    function assignJob(AssignJobParam calldata, bytes calldata) external payable returns (uint256) { return 0; }
    function getFee(uint32, uint64, address, bytes calldata) external pure returns (uint256) { return 0; }
}
interface IRecv {
    function verify(bytes calldata header, bytes32 payloadHash, uint64 confirmations) external;
    function commitVerification(bytes calldata header, bytes32 payloadHash) external;
    function getUlnConfig(address oapp, uint32 eid) external view returns (UlnConfig memory);
}
interface ISend {
    function getUlnConfig(address oapp, uint32 eid) external view returns (UlnConfig memory);
    function getExecutorConfig(address oapp, uint32 eid) external view returns (ExecutorConfig memory);
}

contract FactoryV4Test is TestHelperOz5 {
    using OptionsBuilder for bytes;
    uint32 constant A = 1; uint32 constant B = 2;
    address constant FEE = 0x25411039F77529A543344603bD8acdd65fABA4d0;
    address holder = address(0xA11CE);
    FeedV4 feed; MultiSeaFactoryV4 fA; MultiSeaFactoryV4 fB; address[2] dA; address[2] dB; bytes opts;

    function _sorted(address x, address y) internal pure returns (address[] memory d) {
        d = new address[](2); (d[0], d[1]) = x < y ? (x, y) : (y, x);
    }
    function _factory(uint32 eid) internal returns (MultiSeaFactoryV4 f) {
        f = new MultiSeaFactoryV4(address(endpoints[eid]), address(this), address(0), FEE, address(feed), 3600, 5);
        f.setEscrowDeployer(address(new EscrowDeployer(address(f))));
        f.setMirrorDeployer(address(new MultiSeaMirrorDeployer(address(f))));
        uint32[] memory e = new uint32[](2); e[0] = 0; e[1] = eid == A ? B : A;
        uint256[] memory cs = new uint256[](2); cs[0] = 0.001 ether; cs[1] = 0.002 ether;
        f.setGasCosts(e, cs);
    }
    function _route(uint32 eid, address[] memory dvns) internal view returns (MultiSeaFactoryV4.LzRoute memory r) {
        ILayerZeroEndpointV2 ep = ILayerZeroEndpointV2(endpoints[eid]); uint32 other = eid == A ? B : A;
        address sl = ep.defaultSendLibrary(other); address rl = ep.defaultReceiveLibrary(other);
        r = MultiSeaFactoryV4.LzRoute(sl, rl, ISend(sl).getExecutorConfig(address(0xdead), other).executor, dvns, 10);
    }
    function _setRoute(MultiSeaFactoryV4 f, uint32 eid, address[] memory dvns) internal {
        uint32[] memory e = new uint32[](1); e[0] = eid == A ? B : A; uint64[] memory c = new uint64[](1); c[0] = 10;
        f.setLzRoute(_route(eid, dvns), e, c);
    }

    function setUp() public override {
        super.setUp();
        setUpEndpoints(2, LibraryType.UltraLightNode);
        feed = new FeedV4();
        dA = [address(new FreeDVN()), address(new FreeDVN())]; dB = [address(new FreeDVN()), address(new FreeDVN())];
        fA = _factory(A); fB = _factory(B);
        opts = OptionsBuilder.newOptions().addExecutorLzReceiveOption(300_000, 0);
        vm.deal(holder, 10 ether);
    }

    function _expectBad(address[] memory dvns) internal {
        MultiSeaFactoryV4.LzRoute memory r = _route(A, dvns);
        uint32[] memory e = new uint32[](1); e[0] = B; uint64[] memory c = new uint64[](1); c[0] = 10;
        vm.expectRevert(MultiSeaFactoryV4.BadDvns.selector); fA.setLzRoute(r, e, c);
    }
    function test_setLzRouteRejectsFewerThanTwoDvns() public {
        address[] memory one = new address[](1); one[0] = dA[0]; _expectBad(one);
        _expectBad(new address[](0));
    }
    function test_setLzRouteRejectsUnsortedDuplicateOrZero() public {
        address[] memory d = _sorted(dA[0], dA[1]); (d[0], d[1]) = (d[1], d[0]); _expectBad(d);
        address[] memory dup = new address[](2); dup[0] = dA[0]; dup[1] = dA[0]; _expectBad(dup);
        address[] memory z = new address[](2); z[0] = address(0); z[1] = dA[0]; _expectBad(z);
    }
    function test_setLzRouteOnlyOperator() public {
        MultiSeaFactoryV4.LzRoute memory r = _route(A, _sorted(dA[0], dA[1]));
        uint32[] memory e = new uint32[](1); e[0] = B; uint64[] memory c = new uint64[](1); c[0] = 10;
        vm.prank(holder); vm.expectRevert(MultiSeaFactoryV4.NotOperator.selector); fA.setLzRoute(r, e, c);
    }
    function test_wireRefusesWithoutRoute() public {
        (, address e) = fA.deployMirror(1, "P", "P", "ipfs://x/", 1, 10);
        uint32[] memory eids = new uint32[](1); eids[0] = B; bytes32[] memory peers = new bytes32[](1); peers[0] = bytes32(uint256(1));
        vm.expectRevert(MultiSeaFactoryV4.NoRoute.selector); fA.wire(e, eids, peers);
    }
    function test_lzRouteReadBack() public {
        address[] memory d = _sorted(dA[0], dA[1]); _setRoute(fA, A, d);
        MultiSeaFactoryV4.LzRoute memory r = fA.lzRoute();
        assertEq(r.dvns.length, 2); assertEq(r.dvns[0], d[0]); assertEq(r.dvns[1], d[1]); assertEq(r.confirmations, 10);
        assertEq(fA.remoteConfirmations(B), 10);
    }

    struct L { NftV4 nft; address eA; address eB; address mB; }
    function _listAndWire() internal returns (L memory l) {
        _setRoute(fA, A, _sorted(dA[0], dA[1])); _setRoute(fB, B, _sorted(dB[0], dB[1]));
        vm.prank(holder); l.nft = new NftV4(); l.nft.mint(holder, 7);
        uint32[] memory eids = new uint32[](2); eids[0] = A; eids[1] = B;
        uint256 fee = fA.listingFee(eids);
        vm.prank(holder); (, l.eA) = fA.list{ value: fee }(address(l.nft), eids);
        (l.mB, l.eB) = fB.deployMirror(1, "Plain", "P", "ipfs://x/", 1, 100);
        uint32[] memory toB = new uint32[](1); toB[0] = B; bytes32[] memory pB = new bytes32[](1); pB[0] = addressToBytes32(l.eB);
        uint32[] memory toA = new uint32[](1); toA[0] = A; bytes32[] memory pA = new bytes32[](1); pA[0] = addressToBytes32(l.eA);
        fA.wire(l.eA, toB, pB); fB.wire(l.eB, toA, pA);
    }
    function _assert2of2(UlnConfig memory u, address[2] memory d) internal pure {
        address[] memory w = _sorted(d[0], d[1]);
        assertEq(u.requiredDVNCount, 2); assertEq(u.optionalDVNCount, 0); assertEq(u.requiredDVNs[0], w[0]); assertEq(u.requiredDVNs[1], w[1]); assertEq(u.confirmations, 10);
    }

    /// @dev Full listing on V4: list on A, mirror on B, wire both: every direction is 2 required DVNs, no optional.
    function test_wireWritesTwoRequiredDvnsBothWays() public {
        L memory l = _listAndWire();
        ILayerZeroEndpointV2 epA = ILayerZeroEndpointV2(endpoints[A]); ILayerZeroEndpointV2 epB = ILayerZeroEndpointV2(endpoints[B]);
        _assert2of2(ISend(epA.getSendLibrary(l.eA, B)).getUlnConfig(l.eA, B), dA);
        _assert2of2(ISend(epB.getSendLibrary(l.eB, A)).getUlnConfig(l.eB, A), dB);
        (address rlB, ) = epB.getReceiveLibrary(l.eB, A); _assert2of2(IRecv(rlB).getUlnConfig(l.eB, A), dB);
        (address rlA, ) = epA.getReceiveLibrary(l.eA, B); _assert2of2(IRecv(rlA).getUlnConfig(l.eA, B), dA);
    }

    /// @dev A bridge on a V4 listing is delivered only once BOTH DVNs verified it.
    function test_bridgeNeedsBothDvns() public {
        L memory l = _listAndWire();
        (uint256 p, uint256 lz) = MultiSeaEscrowV2(l.eA).quote(B, holder, 7, opts);
        vm.recordLogs();
        vm.startPrank(holder);
        MultiSeaEscrowV2(l.eA).prepay{ value: p + lz }();
        l.nft.safeTransferFrom(holder, l.eA, 7, abi.encode(B, addressToBytes32(holder), opts));
        vm.stopPrank();
        bytes memory packet = _packetSent();
        bytes memory header = _slice(packet, 0, 81); bytes memory body = _slice(packet, 81, packet.length - 81);
        bytes32 ph = keccak256(body);
        (address rlB, ) = ILayerZeroEndpointV2(endpoints[B]).getReceiveLibrary(l.eB, A);
        vm.prank(dB[0]); IRecv(rlB).verify(header, ph, 10);
        vm.expectRevert(); IRecv(rlB).commitVerification(header, ph); // one DVN is not enough
        vm.prank(dB[1]); IRecv(rlB).verify(header, ph, 10);
        IRecv(rlB).commitVerification(header, ph);
        bytes32 guid; assembly { guid := mload(add(body, 32)) }
        ILayerZeroEndpointV2(endpoints[B]).lzReceive(Origin(A, addressToBytes32(l.eA), 1), l.eB, guid, _slice(body, 32, body.length - 32), "");
        assertEq(MultiSeaMirror(l.mB).ownerOf(7), holder);
    }

    function _packetSent() internal returns (bytes memory packet) {
        Vm.Log[] memory logs = vm.getRecordedLogs(); bytes32 t = keccak256("PacketSent(bytes,bytes,address)");
        for (uint256 i; i < logs.length; i++) if (logs[i].topics[0] == t) { (packet, , ) = abi.decode(logs[i].data, (bytes, bytes, address)); return packet; }
        revert("no PacketSent");
    }
    function _slice(bytes memory b, uint256 start, uint256 len) internal pure returns (bytes memory o) {
        o = new bytes(len); for (uint256 i; i < len; i++) o[i] = b[start + i];
    }
}
