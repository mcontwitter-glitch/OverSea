// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;
import { MultiSeaEscrowV2 } from "./MultiSeaEscrowV2.sol";

/// @notice Creates MultiSeaEscrowV2 contracts for one MultiSeaFactoryV3 (keeps escrow bytecode out of the factory, EIP-170).
contract EscrowDeployer {
    address public immutable factory;
    error NotFactory();
    constructor(address f) { factory = f; }
    function deploy(address endpoint, address nft, bool isMirror, address feeWallet, address priceFeed, uint256 maxPriceAge) external returns (address) {
        if (msg.sender != factory) revert NotFactory();
        return address(new MultiSeaEscrowV2(endpoint, factory, nft, isMirror, feeWallet, priceFeed, maxPriceAge));
    }
}
