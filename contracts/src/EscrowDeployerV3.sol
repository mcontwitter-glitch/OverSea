// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;
import { MultiSeaEscrowV3 } from "./MultiSeaEscrowV3.sol";

interface IFactoryV5Params {
    function endpoint() external view returns (address);
    function feeWallet() external view returns (address);
    function priceFeed() external view returns (address);
    function maxPriceAge() external view returns (uint256);
    function solanaGateway() external view returns (address);
}

/// @notice Creates MultiSeaEscrowV3 contracts for one MultiSeaFactoryV5 (keeps escrow bytecode out of the factory, EIP-170).
///         Endpoint, fee wallet, price feed and Solana gateway are read from the factory at creation.
contract EscrowDeployerV3 {
    address public immutable factory;
    error NotFactory();
    constructor(address f) { factory = f; }
    function deploy(address nft, bool isMirror, bytes32 cid) external returns (address) {
        if (msg.sender != factory) revert NotFactory();
        IFactoryV5Params f = IFactoryV5Params(factory);
        return address(new MultiSeaEscrowV3(f.endpoint(), factory, nft, isMirror, f.feeWallet(), f.priceFeed(), f.maxPriceAge(), f.solanaGateway(), cid));
    }
}
