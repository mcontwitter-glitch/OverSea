// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import { ERC165 } from "@openzeppelin/contracts/utils/introspection/ERC165.sol";
import { IMessageLib, MessageLibType, SetConfigParam } from "@layerzerolabs/lz-evm-protocol-v2/contracts/interfaces/IMessageLib.sol";
import { Packet } from "@layerzerolabs/lz-evm-protocol-v2/contracts/interfaces/ISendLib.sol";
import { ILayerZeroEndpointV2, MessagingFee, Origin } from "@layerzerolabs/lz-evm-protocol-v2/contracts/interfaces/ILayerZeroEndpointV2.sol";
import { PacketV1Codec } from "@layerzerolabs/lz-evm-protocol-v2/contracts/messagelib/libs/PacketV1Codec.sol";

/// Local end-to-end only (anvil): E2eMessageLib that also stores per-OApp configs like ULN302 (setConfig / getConfig), so
/// contracts that write and read back their DVN config (MultiSeaSolanaGateway) run unchanged. The relayer plays the DVNs.
contract E2eUlnLib is ERC165 {
    using PacketV1Codec for bytes;
    address public immutable endpoint;
    uint256 public nativeFee = 1e12;
    mapping(address => mapping(uint32 => mapping(uint32 => bytes))) internal cfg;
    constructor(address _endpoint) { endpoint = _endpoint; }
    function supportsInterface(bytes4 i) public view override returns (bool) { return i == type(IMessageLib).interfaceId || super.supportsInterface(i); }
    function validatePacket(bytes calldata p) external {
        ILayerZeroEndpointV2(endpoint).verify(Origin(p.srcEid(), p.sender(), p.nonce()), p.receiverB20(), keccak256(p.payload()));
    }
    function send(Packet calldata _packet, bytes memory _options, bool) external returns (MessagingFee memory fee, bytes memory encodedPacket, bytes memory options) {
        require(msg.sender == endpoint, "only endpoint");
        encodedPacket = PacketV1Codec.encode(_packet); options = _options; fee = MessagingFee(nativeFee, 0);
    }
    function quote(Packet calldata, bytes calldata, bool) external view returns (MessagingFee memory) { return MessagingFee(nativeFee, 0); }
    function isSupportedEid(uint32) external pure returns (bool) { return true; }
    function version() external pure returns (uint64, uint8, uint8) { return (0, 0, 2); }
    function messageLibType() external pure returns (MessageLibType) { return MessageLibType.SendAndReceive; }
    function setConfig(address oapp, SetConfigParam[] calldata p) external {
        require(msg.sender == endpoint, "only endpoint");
        for (uint256 i; i < p.length; i++) cfg[oapp][p[i].eid][p[i].configType] = p[i].config;
    }
    function getConfig(uint32 eid, address oapp, uint32 t) external view returns (bytes memory) { return cfg[oapp][eid][t]; }
    receive() external payable {}
}
