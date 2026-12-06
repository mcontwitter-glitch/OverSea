// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { MultiSeaEscrowV2, IMultiSeaMirrorV2 } from "./MultiSeaEscrowV2.sol";

interface IMultiSeaSolanaGateway {
    function quoteToSolana(bytes32 cid, uint256 tokenId, bytes32 to) external view returns (uint256 lzFee);
    function sendToSolana(bytes32 cid, uint256 tokenId, bytes32 to, address refund) external payable returns (bytes32 guid);
}

/// @title MultiSeaEscrowV3
/// @notice MultiSeaEscrowV2 (same EVM <-> EVM LayerZero messages, pull + push paths, release check) plus Solana through the
///         chain's MultiSeaSolanaGateway:
///           - bridgeToSolana: the holder's token is locked here exactly like an EVM bridge-out and the gateway sends MOVE to
///             the MultiSea Solana program, which releases the token's locked Solana NFT or creates it for the recipient.
///           - releaseFromGateway: a token coming back from Solana is released here (or materialised on a mirror), exactly
///             like an EVM bridge-in. Only the gateway can call it, and the gateway only for this escrow's collection id.
///         Solana token ids are u32, so ids above 2^32-1 can't go to Solana (reverted here, never stranded).
contract MultiSeaEscrowV3 is MultiSeaEscrowV2 {
    address public immutable gateway;
    /// @notice The listing's collection id on every chain (EVM + Solana): keccak256(abi.encode(uint32 nativeEid, address nft, address lister)).
    bytes32 public immutable cid;

    event BridgeOutSolana(bytes32 indexed guid, address indexed from, bytes32 to, uint256 tokenId, uint256 platformFee);
    event BridgeInSolana(address indexed to, uint256 tokenId);

    error NoGateway();
    error NotGateway();
    error IdTooLarge();

    constructor(address _endpoint, address _owner, address _nft, bool _isMirror, address _feeWallet, address _priceFeed, uint256 _maxPriceAge, address _gateway, bytes32 _cid)
        MultiSeaEscrowV2(_endpoint, _owner, _nft, _isMirror, _feeWallet, _priceFeed, _maxPriceAge)
    {
        gateway = _gateway;
        cid = _cid;
    }

    /// @notice Platform fee + the gateway's LayerZero fee (which carries the Solana rent if the NFT has never been on Solana).
    function quoteSolana(uint256 tokenId, bytes32 to) external view returns (uint256 platform, uint256 lzFee) {
        if (gateway == address(0)) revert NoGateway();
        platform = platformFee();
        lzFee = IMultiSeaSolanaGateway(gateway).quoteToSolana(cid, tokenId, to);
    }

    /// @notice Pull path to Solana: approve this escrow for the token, then call with quoteSolana() platform + lzFee.
    function bridgeToSolana(uint256 tokenId, bytes32 to) external payable nonReentrant returns (bytes32 guid) {
        if (gateway == address(0)) revert NoGateway();
        if (to == bytes32(0)) revert BadRecipient();
        if (tokenId > type(uint32).max) revert IdTooLarge();
        if (releaseBlocked(msg.sender, tokenId)) revert ReleaseBlocked(tokenId);
        uint256 pfee = platformFee();
        uint256 lz = IMultiSeaSolanaGateway(gateway).quoteToSolana(cid, tokenId, to);
        if (msg.value < pfee + lz) revert InsufficientFee(pfee + lz, msg.value);
        nft.transferFrom(msg.sender, address(this), tokenId);
        if (nft.ownerOf(tokenId) != address(this)) revert NotHeld(tokenId);
        guid = IMultiSeaSolanaGateway(gateway).sendToSolana{ value: lz }(cid, tokenId, to, msg.sender);
        _pay(feeWallet, pfee);
        if (msg.value > pfee + lz) _pay(msg.sender, msg.value - pfee - lz);
        emit BridgeOutSolana(guid, msg.sender, to, tokenId, pfee);
    }

    /// @notice A token arriving from Solana: same release as an EVM bridge-in.
    function releaseFromGateway(address to, uint256 tokenId) external nonReentrant {
        if (msg.sender != gateway || gateway == address(0)) revert NotGateway();
        if (to == address(0)) revert ZeroAddress();
        if (isMirror && !IMultiSeaMirrorV2(address(nft)).exists(tokenId)) {
            IMultiSeaMirrorV2(address(nft)).mintFromEscrow(to, tokenId);
        } else {
            if (nft.ownerOf(tokenId) != address(this)) revert NotHeld(tokenId);
            nft.safeTransferFrom(address(this), to, tokenId);
        }
        emit BridgeInSolana(to, tokenId);
    }
}
