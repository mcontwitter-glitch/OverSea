// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { OApp, Origin, MessagingFee, MessagingReceipt } from "@layerzerolabs/oapp-evm/contracts/oapp/OApp.sol";
import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { ReentrancyGuard } from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import { IERC721 } from "@openzeppelin/contracts/token/ERC721/IERC721.sol";
import { IERC721Receiver } from "@openzeppelin/contracts/token/ERC721/IERC721Receiver.sol";

interface IAggregatorV3V2 {
    function decimals() external view returns (uint8);
    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80);
}

interface IMultiSeaMirrorV2 {
    function exists(uint256 tokenId) external view returns (bool);
    function mintFromEscrow(address to, uint256 tokenId) external;
}

/// @dev Limit Break Creator Token Transfer Validator (ERC721-C). Sim variant takes the collection explicitly.
interface ITransferValidatorSim {
    function validateTransferSim(address collection, address caller, address from, address to, uint256 tokenId)
        external view returns (bool isTransferAllowed, bytes4 errorCode);
}

/// @title MultiSeaEscrowV2
/// @notice Same LayerZero message format and pull path as MultiSeaEscrow, plus a push path for collections whose
///         transfer rules block contract-initiated transfers (ERC721-C / Limit Break whitelists):
///           1. holder calls prepay() (or anyone calls prepayFor(holder)) with quote() platform + LZ fee;
///           2. holder calls nft.safeTransferFrom(holder, escrow, id, abi.encode(dstEid, recipient, options)).
///         The holder is msg.sender of the transfer, so no operator approval is needed. onERC721Received charges the
///         holder's credit and sends the message. Unused credit is withdrawable at any time.
///         On the native chain, deposits whose release back out of the escrow would be refused by the collection's
///         transfer validator are rejected (ReleaseBlocked), so a token can never get stuck in a one-way escrow.
contract MultiSeaEscrowV2 is OApp, ReentrancyGuard, IERC721Receiver {
    uint256 public constant FEE_USD_8 = 30_000_000; // $0.30, 8 decimals
    uint256 public constant VERSION = 2;

    IERC721 public immutable nft;
    bool public immutable isMirror;
    address public feeWallet;
    IAggregatorV3V2 public priceFeed;
    uint256 public maxPriceAge;

    /// @notice Native-token credit per holder for push bridging (prepay / withdrawCredit).
    mapping(address => uint256) public credit;
    bool private pushing; // set only while a push send is in flight: LZ fee comes from credit, not msg.value

    event BridgeOut(bytes32 indexed guid, uint32 indexed dstEid, address indexed from, address to, uint256 tokenId, uint256 platformFee);
    event BridgeIn(bytes32 indexed guid, uint32 indexed srcEid, address indexed to, uint256 tokenId);
    event FeeConfig(address feeWallet, address priceFeed, uint256 maxPriceAge);
    event Credit(address indexed account, uint256 balance);

    error StalePrice();
    error BadPrice();
    error InsufficientFee(uint256 required, uint256 sent);
    error InsufficientCredit(uint256 required, uint256 available);
    error NotHeld(uint256 tokenId);
    error ZeroAddress();
    error PayFailed();
    error WrongCollection();
    error BridgeDataRequired();
    error BadRecipient();
    error ReleaseBlocked(uint256 tokenId);

    constructor(address _endpoint, address _owner, address _nft, bool _isMirror, address _feeWallet, address _priceFeed, uint256 _maxPriceAge)
        OApp(_endpoint, _owner) Ownable(_owner)
    {
        if (_nft == address(0) || _feeWallet == address(0) || _priceFeed == address(0)) revert ZeroAddress();
        nft = IERC721(_nft);
        isMirror = _isMirror;
        feeWallet = _feeWallet;
        priceFeed = IAggregatorV3V2(_priceFeed);
        maxPriceAge = _maxPriceAge;
        emit FeeConfig(_feeWallet, _priceFeed, _maxPriceAge);
    }

    // ------------------------------------------------------------------ fees
    function platformFee() public view returns (uint256) {
        (, int256 answer,, uint256 updatedAt,) = priceFeed.latestRoundData();
        if (answer <= 0) revert BadPrice();
        if (updatedAt == 0 || block.timestamp - updatedAt > maxPriceAge) revert StalePrice();
        uint256 dec = priceFeed.decimals();
        uint256 num = FEE_USD_8 * 1e18 * (10 ** dec);
        uint256 den = uint256(answer) * 1e8;
        return (num + den - 1) / den;
    }

    function _payload(address to, uint256 tokenId) internal pure returns (bytes memory) {
        return abi.encode(to, tokenId);
    }

    function quote(uint32 dstEid, address to, uint256 tokenId, bytes calldata options)
        external view returns (uint256 platform, uint256 lzFee)
    {
        platform = platformFee();
        lzFee = _quote(dstEid, _payload(to, tokenId), options, false).nativeFee;
    }

    // ------------------------------------------------------- release check
    /// @notice The collection's ERC721-C transfer validator, or address(0) if it has none.
    function transferValidator() public view returns (address v) {
        (bool ok, bytes memory r) = address(nft).staticcall(abi.encodeWithSignature("getTransferValidator()"));
        if (ok && r.length >= 32) v = abi.decode(r, (address));
    }

    /// @notice True when the collection would refuse this escrow sending `tokenId` back out to `to`.
    ///         Mirrors are ours and never block. A validator that cannot be queried counts as blocked.
    ///         Classic CreatorTokenTransferValidator is asked via validateTransferSim. Limit Break's
    ///         StrictAuthorizedTransferSecurityRegistry does not implement that function (reverts
    ///         NotImplemented); we then read getCollectionSecurityPolicy and apply the same rules the
    ///         registry uses when this escrow is both caller and holder (OTC / direct transfer).
    function releaseBlocked(address to, uint256 tokenId) public view returns (bool) {
        if (isMirror) return false;
        address v = transferValidator();
        if (v == address(0)) return false;
        try ITransferValidatorSim(v).validateTransferSim(address(nft), address(this), address(this), to, tokenId) returns (bool ok, bytes4) {
            return !ok;
        } catch {
            return _releaseBlockedByPolicy(v, to);
        }
    }

    /// @dev Fallback for StrictAuthorizedTransferSecurityRegistry (and anything with the same policy view).
    ///      Levels 2, 3, 5, 6 keep direct/OTC transfers on, so a holding escrow can send back.
    ///      Levels 4, 7, 8 turn direct transfers off, so the escrow must be a whitelisted operator.
    ///      Level 1 bypasses the policy. Levels 5 and 7 also refuse contract recipients; 6 and 8 require a verified EOA.
    function _releaseBlockedByPolicy(address v, address to) internal view returns (bool) {
        (bool ok, bytes memory r) = v.staticcall(abi.encodeWithSignature("getCollectionSecurityPolicy(address)", address(nft)));
        if (!ok || r.length < 96) return true;
        uint8 level = uint8(uint256(bytes32(r)));
        // Recommended (0) is stored as Three on this registry; treat a bare 0 the same way.
        if (level == 0) level = 3;
        if (level == 1) return false; // policy bypassed
        if (level > 8) return true;

        bool directOff = (level == 4 || level == 7 || level == 8);
        if (directOff) {
            (bool wok, bytes memory wr) = v.staticcall(abi.encodeWithSignature("isAccountWhitelistedByCollection(address,address)", address(nft), address(this)));
            bool wl = wok && wr.length >= 32 && abi.decode(wr, (bool));
            if (!wl) return true;
        }

        if ((level == 5 || level == 7) && to.code.length != 0) return true;
        if (level == 6 || level == 8) {
            (bool eok, bytes memory er) = v.staticcall(abi.encodeWithSignature("isVerifiedEOA(address)", to));
            if (!(eok && er.length >= 32 && abi.decode(er, (bool)))) return true;
        }
        return false;
    }

    // ---------------------------------------------------------------- credit
    function prepay() external payable { _credit(msg.sender); }
    function prepayFor(address account) external payable { if (account == address(0)) revert ZeroAddress(); _credit(account); }
    function _credit(address a) internal { credit[a] += msg.value; emit Credit(a, credit[a]); }

    function withdrawCredit() external nonReentrant {
        uint256 c = credit[msg.sender];
        credit[msg.sender] = 0;
        emit Credit(msg.sender, 0);
        _pay(msg.sender, c);
    }

    // ------------------------------------------------------------ pull path
    /// @notice V1 pull flow (holder approves the escrow, escrow calls transferFrom). Unchanged message format.
    function bridge(uint32 dstEid, address to, uint256 tokenId, bytes calldata options)
        external payable nonReentrant returns (MessagingReceipt memory receipt)
    {
        if (to == address(0)) revert ZeroAddress();
        if (releaseBlocked(msg.sender, tokenId)) revert ReleaseBlocked(tokenId);
        uint256 pfee = platformFee();
        bytes memory payload = _payload(to, tokenId);
        MessagingFee memory f = _quote(dstEid, payload, options, false);
        uint256 required = pfee + f.nativeFee;
        if (msg.value < required) revert InsufficientFee(required, msg.value);

        nft.transferFrom(msg.sender, address(this), tokenId);
        receipt = _lzSend(dstEid, payload, options, MessagingFee(f.nativeFee, 0), payable(msg.sender));

        _pay(feeWallet, pfee);
        uint256 extra = msg.value - required;
        if (extra > 0) _pay(msg.sender, extra);
        emit BridgeOut(receipt.guid, dstEid, msg.sender, to, tokenId, pfee);
    }

    // ------------------------------------------------------------ push path
    /// @notice Push flow: data = abi.encode(uint32 dstEid, bytes32 recipient, bytes options). Only this escrow's
    ///         collection, only with data; fees come from credit[from]. Any revert here reverts the holder's transfer.
    function onERC721Received(address, address from, uint256 tokenId, bytes calldata data)
        external nonReentrant returns (bytes4)
    {
        if (msg.sender != address(nft)) revert WrongCollection();
        if (data.length == 0) revert BridgeDataRequired();
        (uint32 dstEid, bytes32 r, bytes memory options) = abi.decode(data, (uint32, bytes32, bytes));
        if (uint256(r) >> 160 != 0 || r == bytes32(0)) revert BadRecipient();
        address to = address(uint160(uint256(r)));
        if (releaseBlocked(from, tokenId)) revert ReleaseBlocked(tokenId);
        if (nft.ownerOf(tokenId) != address(this)) revert NotHeld(tokenId);

        _pushSend(from, to, tokenId, dstEid, options);
        return IERC721Receiver.onERC721Received.selector;
    }

    function _pushSend(address from, address to, uint256 tokenId, uint32 dstEid, bytes memory options) internal {
        uint256 pfee = platformFee();
        bytes memory payload = _payload(to, tokenId);
        MessagingFee memory f = _quote(dstEid, payload, options, false);
        uint256 required = pfee + f.nativeFee;
        uint256 c = credit[from];
        if (c < required) revert InsufficientCredit(required, c);
        credit[from] = c - required;
        emit Credit(from, c - required);

        pushing = true;
        MessagingReceipt memory receipt = _lzSend(dstEid, payload, options, MessagingFee(f.nativeFee, 0), payable(from));
        pushing = false;

        _pay(feeWallet, pfee);
        emit BridgeOut(receipt.guid, dstEid, from, to, tokenId, pfee);
    }

    // --------------------------------------------------------------- receive
    function _lzReceive(Origin calldata origin, bytes32 guid, bytes calldata message, address, bytes calldata)
        internal virtual override nonReentrant
    {
        (address to, uint256 tokenId) = abi.decode(message, (address, uint256));
        if (isMirror && !IMultiSeaMirrorV2(address(nft)).exists(tokenId)) {
            IMultiSeaMirrorV2(address(nft)).mintFromEscrow(to, tokenId);
        } else {
            if (nft.ownerOf(tokenId) != address(this)) revert NotHeld(tokenId);
            nft.safeTransferFrom(address(this), to, tokenId);
        }
        emit BridgeIn(guid, origin.srcEid, to, tokenId);
    }

    function _payNative(uint256 _nativeFee) internal override returns (uint256) {
        if (pushing) return _nativeFee; // paid from the holder's credit, already deducted
        if (msg.value < _nativeFee) revert NotEnoughNative(msg.value);
        return _nativeFee;
    }

    function _pay(address to, uint256 amount) internal {
        if (amount == 0) return;
        (bool ok,) = payable(to).call{ value: amount }("");
        if (!ok) revert PayFailed();
    }

    // ----------------------------------------------------------------- admin
    function setFeeConfig(address _feeWallet, address _priceFeed, uint256 _maxPriceAge) external onlyOwner {
        if (_feeWallet == address(0) || _priceFeed == address(0)) revert ZeroAddress();
        feeWallet = _feeWallet;
        priceFeed = IAggregatorV3V2(_priceFeed);
        maxPriceAge = _maxPriceAge;
        emit FeeConfig(_feeWallet, _priceFeed, _maxPriceAge);
    }
}
