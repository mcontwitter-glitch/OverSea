// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { OApp, Origin, MessagingFee, MessagingReceipt } from "@layerzerolabs/oapp-evm/contracts/oapp/OApp.sol";
import { OptionsBuilder } from "@layerzerolabs/oapp-evm/contracts/oapp/libs/OptionsBuilder.sol";
import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { SetConfigParam } from "@layerzerolabs/lz-evm-protocol-v2/contracts/interfaces/IMessageLibManager.sol";

interface IGatewayEndpoint {
    function setConfig(address oapp, address lib, SetConfigParam[] calldata params) external;
    function getConfig(address oapp, address lib, uint32 eid, uint32 configType) external view returns (bytes memory);
    function getSendLibrary(address sender, uint32 eid) external view returns (address);
    function getReceiveLibrary(address receiver, uint32 eid) external view returns (address lib, bool isDefault);
}

interface IFactoryV5Escrows { function escrowByCid(bytes32 cid) external view returns (address); }
interface IEscrowV3Release { function releaseFromGateway(address to, uint256 tokenId) external; }

/// @title MultiSeaSolanaGateway
/// @notice The one LayerZero path between this EVM chain and the MultiSea Solana program for bridge mirrors (collections listed
///         on MultiSeaFactoryV5 with Solana among their chains). One gateway per chain means one Solana nonce path and one
///         DVN config per chain, set once, instead of one per collection.
///         - sendToSolana: only the factory's escrow for `cid` can send, after locking the token (MultiSeaEscrowV3).
///         - lzReceive: MOVE from the Solana program releases the token from the factory's escrow for `cid`.
///         - Every send and every receive checks this gateway's live LayerZero config for Solana: at least 2 REQUIRED DVNs,
///           including every DVN the owner pinned (LayerZero Labs + Horizen), and no optional ones. With fewer, sends revert
///           and inbound messages wait (retryable) until the config is fixed.
///         Message: the Solana program's 192-byte abi.encode(uint8 kind, bytes32 cid, uint256 tokenId, uint256 onSolana,
///         uint256 0, bytes32 to). onSolana = 1 on a message from Solana: the NFT now exists there (never burned), so later
///         moves to Solana need no rent.
contract MultiSeaSolanaGateway is OApp {
    using OptionsBuilder for bytes;

    uint8 public constant MOVE = 1;
    uint8 internal constant NIL_DVN_COUNT = 255;
    uint32 public immutable solanaEid;
    IFactoryV5Escrows public immutable factory;
    /// Solana lzReceive budget: compute units, and lamports for the Core asset when the NFT is created on Solana.
    uint128 public solCompute = 200_000;
    uint128 public solRentLamports = 3_500_000;
    /// The NFT exists on Solana (created once, never burned): no rent on later moves.
    mapping(bytes32 => mapping(uint256 => bool)) public onSolana;
    address[] internal pinned; // required DVNs (ascending), set by wire()

    event Wired(bytes32 peer, address sendLib, address receiveLib, address[] dvns);
    event SolanaOptionsSet(uint128 computeUnits, uint128 lamports);
    event ToSolana(bytes32 indexed guid, bytes32 indexed cid, uint256 indexed tokenId, bytes32 to);
    event FromSolana(bytes32 indexed guid, bytes32 indexed cid, uint256 indexed tokenId, address to);

    error NotEscrow();
    error UnknownCollection(bytes32 cid);
    error BadMessage();
    error BadDvns();
    error DvnRoute();
    error IdTooLarge();

    struct UlnCfg { uint64 confirmations; uint8 requiredDVNCount; uint8 optionalDVNCount; uint8 optionalDVNThreshold; address[] requiredDVNs; address[] optionalDVNs; }
    struct ExeCfg { uint32 maxMessageSize; address executor; }

    constructor(address _endpoint, address _owner, uint32 _solanaEid, address _factory) OApp(_endpoint, _owner) Ownable(_owner) {
        solanaEid = _solanaEid;
        factory = IFactoryV5Escrows(_factory);
    }

    // ------------------------------------------------------------------ owner
    /// @notice Peer = the Solana program's Store PDA; send + receive ULN config with `dvns` as ALL required DVNs (>= 2,
    ///         ascending, unique), optional none. Re-callable to fix a route.
    function wire(bytes32 peer, address sendLib, address receiveLib, address executor, address[] calldata dvns, uint64 sendConfirmations, uint64 receiveConfirmations)
        external onlyOwner
    {
        if (dvns.length < 2 || dvns.length > 10 || peer == bytes32(0) || sendLib == address(0) || receiveLib == address(0) || executor == address(0)) revert BadDvns();
        for (uint256 i; i < dvns.length; ++i) if (dvns[i] == address(0) || (i > 0 && dvns[i] <= dvns[i - 1])) revert BadDvns();
        pinned = dvns;
        _setPeer(solanaEid, peer);
        SetConfigParam[] memory s = new SetConfigParam[](2);
        s[0] = SetConfigParam(solanaEid, 1, abi.encode(ExeCfg(10000, executor)));
        s[1] = SetConfigParam(solanaEid, 2, abi.encode(UlnCfg(sendConfirmations, uint8(dvns.length), NIL_DVN_COUNT, 0, dvns, new address[](0))));
        SetConfigParam[] memory r = new SetConfigParam[](1);
        r[0] = SetConfigParam(solanaEid, 2, abi.encode(UlnCfg(receiveConfirmations, uint8(dvns.length), NIL_DVN_COUNT, 0, dvns, new address[](0))));
        IGatewayEndpoint(address(endpoint)).setConfig(address(this), sendLib, s);
        IGatewayEndpoint(address(endpoint)).setConfig(address(this), receiveLib, r);
        emit Wired(peer, sendLib, receiveLib, dvns);
    }

    function setSolanaOptions(uint128 computeUnits, uint128 lamports) external onlyOwner {
        solCompute = computeUnits; solRentLamports = lamports;
        emit SolanaOptionsSet(computeUnits, lamports);
    }

    function pinnedDvns() external view returns (address[] memory) { return pinned; }

    // ------------------------------------------------------------------ DVN check
    /// @notice Required DVNs on this gateway's live send (or receive) config for Solana; 0 if the config is not safe
    ///         (fewer than 2, a pinned DVN missing, or optional DVNs present).
    function routeDvns(bool send) public view returns (uint256) {
        IGatewayEndpoint ep = IGatewayEndpoint(address(endpoint));
        address lib;
        if (send) lib = ep.getSendLibrary(address(this), solanaEid); else (lib, ) = ep.getReceiveLibrary(address(this), solanaEid);
        UlnCfg memory u = abi.decode(ep.getConfig(address(this), lib, solanaEid, 2), (UlnCfg));
        if (u.requiredDVNs.length < 2 || u.optionalDVNs.length != 0 || pinned.length < 2) return 0;
        for (uint256 i; i < pinned.length; ++i) {
            bool found;
            for (uint256 j; j < u.requiredDVNs.length; ++j) if (u.requiredDVNs[j] == pinned[i]) { found = true; break; }
            if (!found) return 0;
        }
        return u.requiredDVNs.length;
    }

    // ------------------------------------------------------------------ send
    function _payload(bytes32 cid, uint256 tokenId, bytes32 to) internal pure returns (bytes memory) {
        return abi.encode(MOVE, cid, tokenId, uint256(0), uint256(0), to);
    }
    function _options(bytes32 cid, uint256 tokenId) internal view returns (bytes memory) {
        return OptionsBuilder.newOptions().addExecutorLzReceiveOption(solCompute, onSolana[cid][tokenId] ? 0 : solRentLamports);
    }

    function quoteToSolana(bytes32 cid, uint256 tokenId, bytes32 to) external view returns (uint256) {
        return _quote(solanaEid, _payload(cid, tokenId, to), _options(cid, tokenId), false).nativeFee;
    }

    /// @notice Called by the factory's escrow for `cid` once it holds the token. msg.value = the quoted LayerZero fee.
    function sendToSolana(bytes32 cid, uint256 tokenId, bytes32 to, address refund) external payable returns (bytes32) {
        if (factory.escrowByCid(cid) != msg.sender || msg.sender == address(0)) revert NotEscrow();
        if (tokenId > type(uint32).max) revert IdTooLarge();
        if (to == bytes32(0)) revert BadMessage();
        if (routeDvns(true) < 2) revert DvnRoute();
        MessagingReceipt memory r = _lzSend(solanaEid, _payload(cid, tokenId, to), _options(cid, tokenId), MessagingFee(msg.value, 0), payable(refund));
        emit ToSolana(r.guid, cid, tokenId, to);
        return r.guid;
    }

    // ------------------------------------------------------------------ receive
    function _lzReceive(Origin calldata, bytes32 guid, bytes calldata message, address, bytes calldata) internal override {
        if (message.length != 192) revert BadMessage();
        (uint8 kind, bytes32 cid, uint256 tokenId, uint256 exists, , bytes32 to) = abi.decode(message, (uint8, bytes32, uint256, uint256, uint256, bytes32));
        if (kind != MOVE || to == bytes32(0) || uint256(to) >> 160 != 0) revert BadMessage();
        if (routeDvns(false) < 2) revert DvnRoute();
        address escrow = factory.escrowByCid(cid);
        if (escrow == address(0)) revert UnknownCollection(cid);
        if (exists == 1) onSolana[cid][tokenId] = true;
        address recipient = address(uint160(uint256(to)));
        IEscrowV3Release(escrow).releaseFromGateway(recipient, tokenId);
        emit FromSolana(guid, cid, tokenId, recipient);
    }
}
