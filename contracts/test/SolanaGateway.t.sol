// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { TestHelperOz5 } from "@layerzerolabs/test-devtools-evm-foundry/contracts/TestHelperOz5.sol";
import { OApp, Origin, MessagingFee } from "@layerzerolabs/oapp-evm/contracts/oapp/OApp.sol";
import { OptionsBuilder } from "@layerzerolabs/oapp-evm/contracts/oapp/libs/OptionsBuilder.sol";
import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { Vm } from "forge-std/Vm.sol";
import { ERC721 } from "@openzeppelin/contracts/token/ERC721/ERC721.sol";
import { ILayerZeroEndpointV2 } from "@layerzerolabs/lz-evm-protocol-v2/contracts/interfaces/ILayerZeroEndpointV2.sol";
import { ILayerZeroDVN } from "@layerzerolabs/lz-evm-messagelib-v2/contracts/uln/interfaces/ILayerZeroDVN.sol";
import { UlnConfig } from "@layerzerolabs/lz-evm-messagelib-v2/contracts/uln/UlnBase.sol";
import { ExecutorConfig } from "@layerzerolabs/lz-evm-messagelib-v2/contracts/SendLibBase.sol";
import { SetConfigParam } from "@layerzerolabs/lz-evm-protocol-v2/contracts/interfaces/IMessageLibManager.sol";
import { MultiSeaEscrowV3 } from "../src/MultiSeaEscrowV3.sol";
import { MultiSeaMirror } from "../src/MultiSeaMirror.sol";
import { MultiSeaFactoryV5 } from "../src/MultiSeaFactoryV5.sol";
import { EscrowDeployerV3 } from "../src/EscrowDeployerV3.sol";
import { MultiSeaMirrorDeployer } from "../src/MultiSeaMirrorDeployer.sol";
import { MultiSeaSolanaGateway } from "../src/MultiSeaSolanaGateway.sol";

contract FeedG { uint8 public decimals = 8; function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) { return (1, 2500e8, block.timestamp, block.timestamp, 1); } }
contract NftG is ERC721 { address public owner; constructor() ERC721("Plain", "P") { owner = msg.sender; } function mint(address to, uint256 id) external { _mint(to, id); } }
contract FreeDVNG is ILayerZeroDVN {
    function assignJob(AssignJobParam calldata, bytes calldata) external payable returns (uint256) { return 0; }
    function getFee(uint32, uint64, address, bytes calldata) external pure returns (uint256) { return 0; }
}
interface IRecvG { function verify(bytes calldata header, bytes32 payloadHash, uint64 confirmations) external; function commitVerification(bytes calldata header, bytes32 payloadHash) external; }
interface ISendG { function getExecutorConfig(address oapp, uint32 eid) external view returns (ExecutorConfig memory); }

/// @dev Stands in for the MultiSea Solana program on endpoint B: sends the program's 192-byte MOVE, records what arrives.
contract SolStub is OApp {
    using OptionsBuilder for bytes;
    bytes public last;
    constructor(address ep) OApp(ep, msg.sender) Ownable(msg.sender) {}
    function move(uint32 dst, bytes32 cid, uint256 id, uint256 exists, bytes32 to) external payable {
        _lzSend(dst, abi.encode(uint8(1), cid, id, exists, uint256(0), to), OptionsBuilder.newOptions().addExecutorLzReceiveOption(300_000, 0), MessagingFee(msg.value, 0), payable(msg.sender));
    }
    function _lzReceive(Origin calldata, bytes32, bytes calldata m, address, bytes calldata) internal override { last = m; }
}

contract SolanaGatewayTest is TestHelperOz5 {
    uint32 constant A = 1; uint32 constant S = 2; uint32 constant C = 3; // A = native EVM chain, S = "Solana", C = a mirror EVM chain
    uint32 constant SOL = 30168;
    address constant FEE = 0x25411039F77529A543344603bD8acdd65fABA4d0;
    address holder = address(0xA11CE); address bob = address(0xB0B);
    bytes32 solWallet = bytes32(uint256(keccak256("sol wallet")));
    FeedG feed; SolStub stub;
    mapping(uint32 => address[]) dv; // DVNs per chain (sorted)
    MultiSeaFactoryV5 fA; MultiSeaFactoryV5 fC; MultiSeaSolanaGateway gA; MultiSeaSolanaGateway gC;

    function _sorted(address x, address y) internal pure returns (address[] memory d) { d = new address[](2); (d[0], d[1]) = x < y ? (x, y) : (y, x); }
    function _factory(uint32 eid) internal returns (MultiSeaFactoryV5 f) {
        f = new MultiSeaFactoryV5(address(endpoints[eid]), address(this), address(0), FEE, address(feed), 3600, 6);
        f.setEscrowDeployer(address(new EscrowDeployerV3(address(f))));
        f.setMirrorDeployer(address(new MultiSeaMirrorDeployer(address(f))));
        uint32[] memory e = new uint32[](2); e[0] = 0; e[1] = eid == A ? C : A;
        uint256[] memory cs = new uint256[](2); cs[0] = 0.001 ether; cs[1] = 0.002 ether;
        f.setGasCosts(e, cs);
    }
    function _libs(uint32 eid) internal view returns (address sl, address rl, address ex) {
        ILayerZeroEndpointV2 ep = ILayerZeroEndpointV2(endpoints[eid]);
        sl = ep.defaultSendLibrary(S); rl = ep.defaultReceiveLibrary(S); ex = ISendG(sl).getExecutorConfig(address(0xdead), S).executor;
    }
    function _gateway(uint32 eid, MultiSeaFactoryV5 f) internal returns (MultiSeaSolanaGateway g) {
        g = new MultiSeaSolanaGateway(address(endpoints[eid]), address(this), S, address(f));
        (address sl, address rl, address ex) = _libs(eid);
        g.wire(addressToBytes32(address(stub)), sl, rl, ex, dv[eid], 10, 10);
        f.setSolanaGateway(address(g));
    }
    function _stubConfig(uint32 remote) internal {
        ILayerZeroEndpointV2 ep = ILayerZeroEndpointV2(endpoints[S]);
        address sl = ep.defaultSendLibrary(remote); address rl = ep.defaultReceiveLibrary(remote);
        bytes memory u = abi.encode(UlnConfig(10, 2, 255, 0, dv[S], new address[](0)));
        SetConfigParam[] memory p = new SetConfigParam[](1); p[0] = SetConfigParam(remote, 2, u);
        vm.startPrank(address(stub)); ep.setConfig(address(stub), sl, p); ep.setConfig(address(stub), rl, p); vm.stopPrank();
    }

    function setUp() public override {
        super.setUp();
        setUpEndpoints(3, LibraryType.UltraLightNode);
        feed = new FeedG();
        for (uint32 e = 1; e <= 3; e++) dv[e] = _sorted(address(new FreeDVNG()), address(new FreeDVNG()));
        stub = new SolStub(address(endpoints[S]));
        fA = _factory(A); fC = _factory(C);
        gA = _gateway(A, fA); gC = _gateway(C, fC);
        stub.setPeer(A, addressToBytes32(address(gA))); stub.setPeer(C, addressToBytes32(address(gC)));
        _stubConfig(A); _stubConfig(C);
        vm.deal(holder, 10 ether); vm.deal(bob, 10 ether); vm.deal(address(this), 10 ether);
    }

    // ------------------------------------------------------------- helpers
    struct L { NftG nft; address eA; address mC; address eC; bytes32 cid; }
    function _list() internal returns (L memory l) {
        vm.prank(holder); l.nft = new NftG(); l.nft.mint(holder, 7); l.nft.mint(holder, 0);
        uint32[] memory eids = new uint32[](3); eids[0] = A; eids[1] = C; eids[2] = SOL;
        uint256 fee = fA.listingFee(eids);
        assertEq(fee, 0.001 ether + 0.002 ether, "Solana costs nothing in the EVM listing fee");
        vm.prank(holder); (, l.eA) = fA.list{ value: fee }(address(l.nft), eids);
        l.cid = fA.cidOf(A, address(l.nft), holder);
        (l.mC, l.eC) = fC.deployMirror(1, l.cid, "Plain", "P", "ipfs://x/", 0, 100);
    }
    function _packetSent() internal returns (bytes memory packet) {
        Vm.Log[] memory logs = vm.getRecordedLogs(); bytes32 t = keccak256("PacketSent(bytes,bytes,address)");
        for (uint256 i; i < logs.length; i++) if (logs[i].topics[0] == t) { (packet, , ) = abi.decode(logs[i].data, (bytes, bytes, address)); return packet; }
        revert("no PacketSent");
    }
    function _slice(bytes memory b, uint256 start, uint256 len) internal pure returns (bytes memory o) { o = new bytes(len); for (uint256 i; i < len; i++) o[i] = b[start + i]; }
    /// verify with both DVNs of `dst` and deliver
    function _deliver(bytes memory packet, uint32 src, uint32 dst, address receiver, uint64 nonce) internal {
        bytes memory header = _slice(packet, 0, 81); bytes memory body = _slice(packet, 81, packet.length - 81);
        bytes32 ph = keccak256(body);
        (address rl, ) = ILayerZeroEndpointV2(endpoints[dst]).getReceiveLibrary(receiver, src);
        vm.prank(dv[dst][0]); IRecvG(rl).verify(header, ph, 10);
        vm.prank(dv[dst][1]); IRecvG(rl).verify(header, ph, 10);
        IRecvG(rl).commitVerification(header, ph);
        bytes32 guid; assembly { guid := mload(add(body, 32)) }
        bytes32 sender; assembly { sender := mload(add(header, 81)) } // header: version 1 | nonce 8 | srcEid 4 | sender 32 | dstEid 4 | receiver 32
        sender = bytes32(_slice(header, 13, 32));
        uint256 g0 = gasleft();
        ILayerZeroEndpointV2(endpoints[dst]).lzReceive(Origin(src, sender, nonce), receiver, guid, _slice(body, 32, body.length - 32), "");
        lastGas = g0 - gasleft();
    }
    uint256 lastGas;
    function _toSolana(L memory l, address esc, address who, uint256 id) internal returns (bytes memory packet) {
        (uint256 p, uint256 lz) = MultiSeaEscrowV3(esc).quoteSolana(id, solWallet);
        vm.recordLogs();
        vm.startPrank(who);
        ERC721(address(MultiSeaEscrowV3(esc).nft())).approve(esc, id);
        MultiSeaEscrowV3(esc).bridgeToSolana{ value: p + lz }(id, solWallet);
        vm.stopPrank();
        packet = _packetSent();
        l; // silence
    }
    function _fromSolana(uint32 dst, address gw, bytes32 cid, uint256 id, address to, uint64 nonce) internal {
        vm.recordLogs();
        stub.move{ value: 1 ether }(dst, cid, id, 1, addressToBytes32(to));
        _deliver(_packetSent(), S, dst, gw, nonce);
    }

    // ------------------------------------------------------------- tests
    function test_listingWithSolanaNeedsGateway() public {
        MultiSeaFactoryV5 f = _factory(A);
        uint32[] memory eids = new uint32[](2); eids[0] = A; eids[1] = SOL;
        vm.expectRevert(abi.encodeWithSelector(MultiSeaFactoryV5.ChainNotOffered.selector, SOL)); f.listingFee(eids);
        f.setSolanaGateway(address(0x1234));
        assertEq(f.listingFee(eids), 0.001 ether);
        vm.expectRevert(MultiSeaFactoryV5.BadPrepay.selector); f.setSolanaGateway(address(0x5678)); // one-time
    }

    function test_cidAndEscrowByCid() public {
        L memory l = _list();
        assertEq(l.cid, keccak256(abi.encode(A, address(l.nft), holder)));
        assertEq(fA.escrowByCid(l.cid), l.eA); assertEq(fC.escrowByCid(l.cid), l.eC);
        assertEq(MultiSeaEscrowV3(l.eA).cid(), l.cid); assertEq(MultiSeaEscrowV3(l.eA).gateway(), address(gA));
        vm.expectRevert(MultiSeaFactoryV5.AlreadyListed.selector); fC.deployMirror(1, l.cid, "Plain", "P", "ipfs://x/", 0, 100);
    }

    function test_gatewayWireRejectsOneDvn() public {
        MultiSeaSolanaGateway g = new MultiSeaSolanaGateway(address(endpoints[A]), address(this), S, address(fA));
        (address sl, address rl, address ex) = _libs(A);
        address[] memory one = new address[](1); one[0] = dv[A][0];
        vm.expectRevert(MultiSeaSolanaGateway.BadDvns.selector); g.wire(bytes32(uint256(1)), sl, rl, ex, one, 10, 10);
        address[] memory uns = new address[](2); uns[0] = dv[A][1]; uns[1] = dv[A][0];
        vm.expectRevert(MultiSeaSolanaGateway.BadDvns.selector); g.wire(bytes32(uint256(1)), sl, rl, ex, uns, 10, 10);
        vm.prank(holder); vm.expectRevert(); g.wire(bytes32(uint256(1)), sl, rl, ex, dv[A], 10, 10);
    }

    /// EVM -> Solana: locked in the native escrow, gateway sends the program's MOVE (u32 id, 32-byte recipient, rent value).
    function test_bridgeToSolanaLocksAndSendsMove() public {
        L memory l = _list();
        assertEq(gA.routeDvns(true), 2); assertEq(gA.routeDvns(false), 2);
        uint256 feeBefore = FEE.balance;
        bytes memory packet = _toSolana(l, l.eA, holder, 7);
        assertEq(l.nft.ownerOf(7), l.eA, "locked in the escrow");
        assertGt(FEE.balance, feeBefore, "platform fee paid");
        bytes memory body = _slice(packet, 81, packet.length - 81);
        bytes memory msg_ = _slice(body, 32, body.length - 32);
        assertEq(msg_.length, 192);
        (uint8 k, bytes32 cid, uint256 id, uint256 b, uint256 c, bytes32 to) = abi.decode(msg_, (uint8, bytes32, uint256, uint256, uint256, bytes32));
        assertEq(k, 1); assertEq(cid, l.cid); assertEq(id, 7); assertEq(b, 0); assertEq(c, 0); assertEq(to, solWallet);
        // and the stub (Solana) receives it through 2 DVNs
        _deliver(packet, A, S, address(stub), 1);
        assertEq(stub.last(), msg_);
    }

    function test_tokenIdZeroGoesToSolana() public {
        L memory l = _list();
        _toSolana(l, l.eA, holder, 0);
        assertEq(l.nft.ownerOf(0), l.eA);
    }

    function test_idAboveU32Reverts() public {
        L memory l = _list();
        uint256 big = uint256(type(uint32).max) + 1; l.nft.mint(holder, big);
        vm.startPrank(holder); l.nft.approve(l.eA, big);
        vm.expectRevert(MultiSeaEscrowV3.IdTooLarge.selector); MultiSeaEscrowV3(l.eA).bridgeToSolana{ value: 1 ether }(big, solWallet);
        vm.stopPrank();
    }

    /// Solana -> EVM (native chain): the gateway releases the locked token; onSolana is remembered (no rent next time).
    function test_fromSolanaReleasesNative() public {
        L memory l = _list();
        _toSolana(l, l.eA, holder, 7);
        (, uint256 lzFirst) = MultiSeaEscrowV3(l.eA).quoteSolana(7, solWallet);
        _fromSolana(A, address(gA), l.cid, 7, bob, 1);
        assertEq(l.nft.ownerOf(7), bob, "released to bob");
        assertTrue(gA.onSolana(l.cid, 7));
        (, uint256 lzAgain) = MultiSeaEscrowV3(l.eA).quoteSolana(7, solWallet);
        assertLe(lzAgain, lzFirst, "no rent once the NFT exists on Solana");
        // re-bridge to Solana by bob
        _toSolana(l, l.eA, bob, 7);
        assertEq(l.nft.ownerOf(7), l.eA);
    }

    /// Solana -> mirror chain: the mirror materialises the token; it can bridge back to Solana from there.
    function test_fromSolanaMintsMirrorThenBack() public {
        L memory l = _list();
        _toSolana(l, l.eA, holder, 7);
        _fromSolana(C, address(gC), l.cid, 7, bob, 1);
        assertEq(MultiSeaMirror(l.mC).ownerOf(7), bob);
        emit log_named_uint("lzReceive gas, Solana -> mirror (materialise)", lastGas);
        assertLt(lastGas, 400_000, "fits the program's MIRROR_GAS (400k)");
        _toSolana(l, l.eC, bob, 7);
        assertEq(MultiSeaMirror(l.mC).ownerOf(7), l.eC);
        _fromSolana(C, address(gC), l.cid, 7, holder, 2);
        assertEq(MultiSeaMirror(l.mC).ownerOf(7), holder, "released (no second mint)");
    }

    function test_onlyEscrowCanSendAndOnlyGatewayCanRelease() public {
        L memory l = _list();
        vm.expectRevert(MultiSeaSolanaGateway.NotEscrow.selector); gA.sendToSolana{ value: 1 ether }(l.cid, 7, solWallet, holder);
        vm.expectRevert(MultiSeaEscrowV3.NotGateway.selector); MultiSeaEscrowV3(l.eA).releaseFromGateway(holder, 7);
    }

    function test_unknownCidOrBadRecipientWaits() public {
        _list();
        vm.recordLogs();
        stub.move{ value: 1 ether }(A, keccak256("nope"), 7, 1, addressToBytes32(bob));
        bytes memory packet = _packetSent();
        vm.expectRevert(); this.deliverExt(packet, S, A, address(gA), 1);
    }
    function deliverExt(bytes memory p, uint32 s, uint32 d, address r, uint64 n) external { _deliver(p, s, d, r, n); }

    /// The gateway re-reads its live LayerZero config: a 1-DVN route (e.g. changed by the delegate) blocks sends.
    function test_oneDvnRouteBlocksSends() public {
        L memory l = _list();
        (address sl, , ) = _libs(A);
        address[] memory one = new address[](1); one[0] = dv[A][0];
        SetConfigParam[] memory p = new SetConfigParam[](1); p[0] = SetConfigParam(S, 2, abi.encode(UlnConfig(10, 1, 255, 0, one, new address[](0))));
        ILayerZeroEndpointV2(endpoints[A]).setConfig(address(gA), sl, p); // this test is the gateway's delegate (owner)
        assertEq(gA.routeDvns(true), 0);
        (uint256 pf, uint256 lz) = MultiSeaEscrowV3(l.eA).quoteSolana(7, solWallet);
        vm.startPrank(holder); l.nft.approve(l.eA, 7);
        vm.expectRevert(MultiSeaSolanaGateway.DvnRoute.selector); MultiSeaEscrowV3(l.eA).bridgeToSolana{ value: pf + lz }(7, solWallet);
        vm.stopPrank();
    }
}
