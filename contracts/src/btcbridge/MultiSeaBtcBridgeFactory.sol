// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/*
 * MultiSeaBtcBridgeFactory (UNAUDITED). One per EVM chain. Holds the shared 2-of-3 MultiSea signer set
 * (BTC keys + EVM attester keys), the BTC network/SPV settings, and deploys one MultiSeaBtcGateway clone per collection.
 * Owner = MC's offline backup wallet. Owner powers are limited to: rotating the signer set (2-day delay, visible on-chain),
 * revoking a keyset for NEW deposits, SPV/fee settings, and an emergency per-gateway pause. The owner cannot move NFTs,
 * approve or reject bridges. There is no withdraw function anywhere.
 */

import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {MultiSeaBtcGateway} from "./MultiSeaBtcGateway.sol";

interface IOwnable { function owner() external view returns (address); }

contract MultiSeaBtcBridgeFactory is Ownable2Step, ReentrancyGuard {
    struct Keyset {
        bytes32[3] btcKeys;     // x-only taproot keys of the 3 signers (sorted ascending, distinct)
        address[3] attesters;   // EVM EIP-712 attester addresses of the same 3 signers (distinct)
        bytes32 backupKey;      // MC offline backup x-only key (recovery leaf only)
        uint16 recoveryDelay;   // CSV blocks before the backup leaf can spend (256..32767)
        uint64 activeAt;        // timestamp from which the keyset is current
        bool revoked;           // refuses NEW deposits to this keyset's addresses
    }

    uint256 public constant ROTATION_DELAY = 2 days;
    uint256 public constant MAX_CONFS = 24;
    uint256 public constant MAINNET_DEFAULT_MAX_TARGET = 0x796b00000000000000000000000000000000000000000;
    uint256 public constant REGTEST_MAX_TARGET = 0x7fffff0000000000000000000000000000000000000000000000000000000000;

    address public immutable implementation;
    uint8 public immutable btcNetwork;          // 0 mainnet (bc1p), 1 testnet/signet (tb1p), 2 regtest (bcrt1p)

    Keyset[] internal _keysets;
    uint256 public currentKeyset;
    uint256 public pendingKeyset = type(uint256).max;

    uint256 public minBtcConfs = 3;
    uint256 public powMaxTarget;
    uint256 public minLockFeeWei;    // floor for the holder-paid BTC network fee on lock (signers check real cost)
    uint256 public setupFeeWei;      // founder-paid setup cost per gateway (gas reimbursement, like the NFT bridge listing)
    address public gasWallet;        // receives setup fees
    address public opsRecipient;     // receives holder-paid BTC network fees after a release is final

    mapping(address => address) public gatewayOf;  // nft => gateway
    mapping(address => bool) public isGateway;
    address[] public allGateways;

    event GatewayCreated(address indexed nft, address indexed gateway, address indexed founder, bytes32 inscriptionRoot, uint256 fee);
    event KeysetProposed(uint256 indexed id, uint64 activeAt);
    event KeysetActivated(uint256 indexed id);
    event KeysetRevoked(uint256 indexed id);
    event ParamsSet(uint256 minBtcConfs, uint256 powMaxTarget, uint256 minLockFeeWei, uint256 setupFeeWei);
    event WalletsSet(address gasWallet, address opsRecipient);

    error NotCollectionOwner();
    error Exists();
    error WrongFee(uint256 need);
    error BadKeyset();
    error BadParam();
    error NotReady();
    error PayFailed();

    constructor(address owner_, uint8 btcNetwork_, Keyset memory ks, address gasWallet_, address opsRecipient_,
                uint256 minLockFeeWei_, uint256 setupFeeWei_) Ownable(owner_) {
        if (btcNetwork_ > 2 || gasWallet_ == address(0) || opsRecipient_ == address(0)) revert BadParam();
        btcNetwork = btcNetwork_;
        powMaxTarget = btcNetwork_ == 2 ? REGTEST_MAX_TARGET : MAINNET_DEFAULT_MAX_TARGET;
        if (btcNetwork_ == 1) powMaxTarget = 0x377ae000000000000000000000000000000000000000000000000000000; // signet floor
        gasWallet = gasWallet_; opsRecipient = opsRecipient_;
        minLockFeeWei = minLockFeeWei_; setupFeeWei = setupFeeWei_;
        _checkKeyset(ks);
        ks.activeAt = uint64(block.timestamp); ks.revoked = false;
        _keysets.push(ks);
        implementation = address(new MultiSeaBtcGateway());
        emit KeysetActivated(0);
    }

    // ---------------- gateways ----------------
    /// @notice Enable the Bitcoin bridge for `nft` (one tx, founder pays setupFeeWei; excess refunded).
    /// @param inscriptionRoot 0 = inscribe on first use; otherwise Merkle root of keccak(keccak(abi.encode(tokenId, inscriptionId)))
    ///        leaves for an already-inscribed collection (fixed forever).
    function createGateway(address nft, bytes32 inscriptionRoot, uint32 capOut, uint32 capIn)
        external payable nonReentrant returns (address gw)
    {
        if (gatewayOf[nft] != address(0)) revert Exists();
        address founder = _collectionOwner(nft);
        if (msg.sender != founder) revert NotCollectionOwner();
        uint256 fee = setupFeeWei;
        if (msg.value < fee) revert WrongFee(fee);
        gw = Clones.cloneDeterministic(implementation, bytes32(uint256(uint160(nft))));
        MultiSeaBtcGateway(gw).initialize(nft, founder, inscriptionRoot, capOut, capIn);
        gatewayOf[nft] = gw; isGateway[gw] = true; allGateways.push(gw);
        emit GatewayCreated(nft, gw, founder, inscriptionRoot, fee);
        if (fee != 0) _pay(gasWallet, fee);
        if (msg.value > fee) _pay(msg.sender, msg.value - fee);
    }

    function predictGateway(address nft) external view returns (address) {
        return Clones.predictDeterministicAddress(implementation, bytes32(uint256(uint160(nft))));
    }

    function gatewayCount() external view returns (uint256) { return allGateways.length; }

    function _collectionOwner(address nft) internal view returns (address o) {
        try IOwnable(nft).owner() returns (address x) { o = x; } catch { revert NotCollectionOwner(); }
        if (o == address(0)) revert NotCollectionOwner();
    }

    function _pay(address to, uint256 v) internal {
        (bool ok,) = payable(to).call{value: v}("");
        if (!ok) revert PayFailed();
    }

    // ---------------- signer set ----------------
    function keyset(uint256 id) external view returns (Keyset memory) { return _keysets[id]; }
    function keysetCount() external view returns (uint256) { return _keysets.length; }
    function attesters(uint256 id) external view returns (address[3] memory) { return _keysets[id].attesters; }

    /// @notice Current keyset, auto-activating a pending one once its delay passed (view-consistent).
    function activeKeyset() public view returns (uint256) {
        uint256 p = pendingKeyset;
        if (p != type(uint256).max && block.timestamp >= _keysets[p].activeAt) return p;
        return currentKeyset;
    }

    /// @notice Deposits are accepted to any activated, non-revoked keyset's addresses (old addresses keep working).
    function keysetAcceptsDeposits(uint256 id) external view returns (bool) {
        if (id >= _keysets.length) return false;
        Keyset storage k = _keysets[id];
        return !k.revoked && block.timestamp >= k.activeAt;
    }

    function proposeKeyset(Keyset memory ks) external onlyOwner {
        _checkKeyset(ks);
        ks.activeAt = uint64(block.timestamp + ROTATION_DELAY); ks.revoked = false;
        _keysets.push(ks);
        pendingKeyset = _keysets.length - 1;
        emit KeysetProposed(pendingKeyset, ks.activeAt);
    }

    /// @notice Anyone can finalize a rotation after the delay.
    function activateKeyset() external {
        uint256 p = pendingKeyset;
        if (p == type(uint256).max || block.timestamp < _keysets[p].activeAt) revert NotReady();
        currentKeyset = p; pendingKeyset = type(uint256).max;
        emit KeysetActivated(p);
    }

    function cancelPendingKeyset() external onlyOwner {
        uint256 p = pendingKeyset;
        if (p == type(uint256).max) revert NotReady();
        _keysets[p].revoked = true; pendingKeyset = type(uint256).max;
        emit KeysetRevoked(p);
    }

    /// @notice Stop NEW deposits to a (compromised) old keyset's addresses. The current keyset cannot be revoked.
    function revokeKeyset(uint256 id) external onlyOwner {
        if (id >= _keysets.length || id == activeKeyset()) revert BadKeyset();
        _keysets[id].revoked = true;
        emit KeysetRevoked(id);
    }

    function _checkKeyset(Keyset memory ks) internal pure {
        for (uint256 i; i < 3; i++) {
            if (ks.btcKeys[i] == 0 || ks.attesters[i] == address(0)) revert BadKeyset();
            if (i > 0 && uint256(ks.btcKeys[i]) <= uint256(ks.btcKeys[i - 1])) revert BadKeyset();
            for (uint256 j; j < i; j++) if (ks.attesters[i] == ks.attesters[j]) revert BadKeyset();
            if (ks.btcKeys[i] == ks.backupKey) revert BadKeyset();
        }
        if (ks.backupKey == 0 || ks.recoveryDelay < 256 || ks.recoveryDelay > 32767) revert BadKeyset();
    }

    // ---------------- params ----------------
    function setParams(uint256 confs, uint256 maxTarget, uint256 lockFee, uint256 setupFee) external onlyOwner {
        if (confs < 3 || confs > MAX_CONFS || maxTarget == 0) revert BadParam();
        if (btcNetwork != 2 && maxTarget > 0x377ae000000000000000000000000000000000000000000000000000000) revert BadParam();
        minBtcConfs = confs; powMaxTarget = maxTarget; minLockFeeWei = lockFee; setupFeeWei = setupFee;
        emit ParamsSet(confs, maxTarget, lockFee, setupFee);
    }

    function setWallets(address gas, address ops) external onlyOwner {
        if (gas == address(0) || ops == address(0)) revert BadParam();
        gasWallet = gas; opsRecipient = ops;
        emit WalletsSet(gas, ops);
    }

    /// @notice Emergency pause of one gateway's directions (founders can also pause their own).
    function guardianPause(address gw, bool out, bool in_) external onlyOwner {
        MultiSeaBtcGateway(gw).guardianSetPaused(out, in_);
    }
}
