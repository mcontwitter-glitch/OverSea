// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/*
 * MultiSeaBtcGateway (UNAUDITED). One clone per collection, on the collection's home EVM chain.
 * Moves an ERC-721 token between this chain and Bitcoin Ordinals. Each token is outside an escrow on one chain only:
 *   NONE       never bridged: NFT with its holder, no ordinal (inscribe-on-first-use collections)
 *   LOCKED     holder locked the NFT here, waiting for the MultiSea signers (refundable after the deadline)
 *   ON_BTC     the ordinal is with a holder on Bitcoin, the NFT sits in this gateway
 *   IN_ESCROW  the ordinal sits in this collection's BTC escrow, the NFT is with a holder here
 * EVM -> BTC: lock() -> markReleasing() (2-of-3 attest) -> finalizeRelease() (SPV proof + 2-of-3 attest).
 * BTC -> EVM: holder sends the ordinal to depositAddress(wallet) (2-of-3 escrow script, labelled with the wallet);
 *             anyone calls claimDeposit() with an SPV proof + 2-of-3 indexer attestations; the NFT goes to `wallet`.
 * Whoever holds the NFT later (any buyer) can lock it and gets the same ordinal back from wherever it sits in escrow.
 * No MultiSea or founder approval is involved in any bridge. There is no withdraw function.
 */

import {IERC721} from "@openzeppelin/contracts/token/ERC721/IERC721.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {MerkleProof} from "@openzeppelin/contracts/utils/cryptography/MerkleProof.sol";
import {Bech32m} from "../launchpad/ordinals/Bech32m.sol";
import {BtcSpv} from "../launchpad/ordinals/BtcSpv.sol";
import {BtcTaproot} from "./BtcTaproot.sol";

interface IBtcBridgeFactory {
    struct Keyset { bytes32[3] btcKeys; address[3] attesters; bytes32 backupKey; uint16 recoveryDelay; uint64 activeAt; bool revoked; }
    function keyset(uint256 id) external view returns (Keyset memory);
    function activeKeyset() external view returns (uint256);
    function keysetAcceptsDeposits(uint256 id) external view returns (bool);
    function attesters(uint256 id) external view returns (address[3] memory);
    function btcNetwork() external view returns (uint8);
    function minBtcConfs() external view returns (uint256);
    function powMaxTarget() external view returns (uint256);
    function minLockFeeWei() external view returns (uint256);
    function opsRecipient() external view returns (address);
    function owner() external view returns (address);
}

contract MultiSeaBtcGateway is ReentrancyGuard, EIP712 {
    enum Loc { NONE, LOCKED, ON_BTC, IN_ESCROW }
    enum LockStatus { None, Locked, Releasing, Done, Refunded }

    struct Token {
        Loc loc;
        Loc prevLoc;           // where to go back on refund
        uint64 since;          // when it entered `loc`
        uint32 escrowKeyset;   // keyset of the escrow UTXO (IN_ESCROW / LOCKED-from-escrow)
        address escrowWallet;  // label of the escrow address holding the ordinal
        bytes32 escrowTxid;    // display order; the ordinal is in output 0 of this tx
        uint256 activeLock;
        bytes32 inscriptionHash; // keccak256(bytes(inscriptionId)), 0 until inscribed/registered
    }

    struct Lock {
        address locker;
        uint64 createdAt;
        uint64 deadline;
        LockStatus status;
        bool firstUse;
        uint256 tokenId;
        uint256 fee;
        bytes32 program;
        string btcAddress;
    }

    struct SpvProof { bytes rawTx; uint256 index; bytes siblings; bytes headers; }

    bytes32 public constant RELEASING_TYPEHASH = keccak256("Releasing(uint256 lockId,uint256 tokenId,bytes32 program)");
    bytes32 public constant RELEASED_TYPEHASH = keccak256("Released(uint256 lockId,bytes32 btcTxid,bytes32 inscriptionIdHash)");
    bytes32 public constant DEPOSIT_TYPEHASH =
        keccak256("Deposit(uint256 tokenId,address wallet,uint256 keysetId,bytes32 btcTxid,bytes32 inscriptionIdHash)");
    bytes32 public constant DEPOSIT_TAG = keccak256("MultiSea BTC bridge deposit v1");
    uint256 public constant THRESHOLD = 2;
    uint256 public constant LOCK_WINDOW = 3 days;
    uint256 public constant BTC_TIME_TOLERANCE = 2 hours;
    uint32 public constant MAX_CAP = 1000;

    IBtcBridgeFactory public factory;
    IERC721 public nft;
    address public founder;
    bytes32 public inscriptionRoot;   // 0 = inscribe on first use
    bool public pausedOut;            // EVM -> BTC (new locks)
    bool public pausedIn;             // BTC -> EVM (claims)
    uint32 public capOut;
    uint32 public capIn;
    mapping(uint256 => uint32) public usedOut; // day => count
    mapping(uint256 => uint32) public usedIn;

    mapping(uint256 => Token) internal _tokens;
    mapping(uint256 => Lock) internal _locks;
    mapping(uint256 => string) public inscriptionOf;
    mapping(bytes32 => uint256) public tokenOfInscription; // inscriptionHash => tokenId + 1
    mapping(bytes32 => bool) public usedBtcTx;
    uint256 public nextLockId;
    mapping(address => uint256) public refundOwed;

    event Locked(uint256 indexed lockId, uint256 indexed tokenId, address indexed locker, string btcAddress, bytes32 program,
                 uint256 fee, bool firstUse, bytes32 escrowTxid, uint64 deadline);
    event Releasing(uint256 indexed lockId, uint256 indexed tokenId);
    event Released(uint256 indexed lockId, uint256 indexed tokenId, bytes32 btcTxid, string inscriptionId);
    event LockRefunded(uint256 indexed lockId, uint256 indexed tokenId, address locker);
    event Deposited(uint256 indexed tokenId, address indexed wallet, bytes32 btcTxid, uint256 keysetId, string inscriptionId);
    event PausedSet(bool out, bool in_, address by);
    event CapsSet(uint32 capOut, uint32 capIn);
    event FounderSet(address founder);

    error AlreadyInit();
    error NotFounder();
    error Paused();
    error CapReached();
    error BadState();
    error LowFee();
    error NotHolder();
    error TooLate();
    error TooEarly();
    error BadSigs();
    error SpvBadProgram();
    error SpvBadInclusion();
    error SpvTooOld();
    error TxUsed();
    error BadInscription();
    error BadDeposit();
    error BadEscrowInput();
    error BadCap();
    error PayFailed();

    constructor() EIP712("MultiSeaBtcGateway", "1") { factory = IBtcBridgeFactory(address(1)); } // implementation is inert

    function initialize(address nft_, address founder_, bytes32 root, uint32 capOut_, uint32 capIn_) external {
        if (address(factory) != address(0)) revert AlreadyInit();
        factory = IBtcBridgeFactory(msg.sender);
        nft = IERC721(nft_); founder = founder_; inscriptionRoot = root;
        _setCaps(capOut_, capIn_);
        nextLockId = 1;
    }

    // ---------------- founder / guardian ----------------
    modifier onlyFounder() { if (msg.sender != founder) revert NotFounder(); _; }

    function setPaused(bool out, bool in_) external onlyFounder { pausedOut = out; pausedIn = in_; emit PausedSet(out, in_, msg.sender); }
    function guardianSetPaused(bool out, bool in_) external {
        if (msg.sender != address(factory)) revert NotFounder();
        pausedOut = out; pausedIn = in_; emit PausedSet(out, in_, msg.sender);
    }
    function setCaps(uint32 out, uint32 in_) external onlyFounder { _setCaps(out, in_); }
    function setFounder(address f) external onlyFounder { if (f == address(0)) revert NotFounder(); founder = f; emit FounderSet(f); }

    function _setCaps(uint32 out, uint32 in_) internal {
        if (out == 0 || in_ == 0 || out > MAX_CAP || in_ > MAX_CAP) revert BadCap();
        capOut = out; capIn = in_; emit CapsSet(out, in_);
    }

    function _useCap(bool out) internal {
        uint256 d = block.timestamp / 1 days;
        if (out) { if (usedOut[d] >= capOut) revert CapReached(); usedOut[d]++; }
        else { if (usedIn[d] >= capIn) revert CapReached(); usedIn[d]++; }
    }

    // ---------------- views ----------------
    function tokenState(uint256 id) external view returns (Token memory) { return _tokens[id]; }
    function getLock(uint256 id) external view returns (Lock memory) { return _locks[id]; }
    function domainSeparator() external view returns (bytes32) { return _domainSeparatorV4(); }

    function hrp() public view returns (bytes memory) {
        uint8 n = factory.btcNetwork();
        return n == 0 ? bytes("bc") : n == 1 ? bytes("tb") : bytes("bcrt");
    }

    /// @notice Label committed into the escrow script for deposits that pay out to `wallet` on this chain.
    function depositCommitment(address wallet) public view returns (bytes32) {
        return keccak256(abi.encode(DEPOSIT_TAG, block.chainid, address(this), wallet));
    }

    /// @notice Taproot merkle root of the escrow address for (`keysetId`, `wallet`). Off-chain: output key = NUMS + tweak.
    function depositMerkleRoot(uint256 keysetId, address wallet) public view returns (bytes32) {
        IBtcBridgeFactory.Keyset memory k = factory.keyset(keysetId);
        return BtcTaproot.merkleRoot(depositCommitment(wallet), k.btcKeys, k.backupKey, k.recoveryDelay);
    }

    function isDepositProgram(uint256 keysetId, address wallet, bytes32 program) public view returns (bool) {
        return BtcTaproot.outputKeyMatches(depositMerkleRoot(keysetId, wallet), program);
    }

    // ---------------- EVM -> BTC ----------------
    /// @notice Lock your NFT and receive its ordinal at `btcAddress` (taproot). msg.value pays the BTC network fee.
    function lock(uint256 tokenId, string calldata btcAddress) external payable nonReentrant returns (uint256 lockId) {
        if (pausedOut) revert Paused();
        if (msg.value < factory.minLockFeeWei()) revert LowFee();
        if (nft.ownerOf(tokenId) != msg.sender) revert NotHolder();
        Token storage t = _tokens[tokenId];
        bool firstUse;
        if (t.loc == Loc.NONE && inscriptionRoot == 0) firstUse = true;
        else if (t.loc != Loc.IN_ESCROW) revert BadState();
        bytes32 program = Bech32m.decodeTaproot(btcAddress, hrp());
        _useCap(true);
        lockId = nextLockId++;
        uint64 deadline = uint64(block.timestamp + LOCK_WINDOW);
        _locks[lockId] = Lock(msg.sender, uint64(block.timestamp), deadline, LockStatus.Locked, firstUse, tokenId, msg.value, program, btcAddress);
        t.prevLoc = t.loc; t.loc = Loc.LOCKED; t.since = uint64(block.timestamp); t.activeLock = lockId;
        emit Locked(lockId, tokenId, msg.sender, btcAddress, program, msg.value, firstUse, t.escrowTxid, deadline);
        nft.transferFrom(msg.sender, address(this), tokenId);
    }

    /// @notice 2-of-3 signers commit to releasing; after this the lock can no longer be refunded.
    function markReleasing(uint256 lockId, bytes[] calldata sigs) external {
        Lock storage l = _locks[lockId];
        if (l.status != LockStatus.Locked) revert BadState();
        if (block.timestamp > l.deadline) revert TooLate();
        _checkSigs(keccak256(abi.encode(RELEASING_TYPEHASH, lockId, l.tokenId, l.program)), sigs);
        l.status = LockStatus.Releasing;
        emit Releasing(lockId, l.tokenId);
    }

    /// @notice Finalize with an SPV proof of the BTC tx whose output 0 pays the holder, plus 2-of-3 attestations.
    function finalizeRelease(uint256 lockId, SpvProof calldata p, string calldata inscriptionId, bytes[] calldata sigs)
        external nonReentrant
    {
        Lock storage l = _locks[lockId];
        if (l.status != LockStatus.Releasing) revert BadState();
        Token storage t = _tokens[l.tokenId];
        (bytes32 txid, uint256 btcTime, bytes32 program) = _spv(p);
        if (program != l.program) revert SpvBadProgram();
        if (btcTime + BTC_TIME_TOLERANCE < l.createdAt) revert SpvTooOld();
        if (usedBtcTx[txid]) revert TxUsed();
        bytes32 ih = keccak256(bytes(inscriptionId));
        if (l.firstUse) {
            // first inscription: the reveal tx itself carries it, id = "<revealTxid>i0"
            if (ih != keccak256(abi.encodePacked(_hex32(txid), "i0"))) revert BadInscription();
            if (tokenOfInscription[ih] != 0) revert BadInscription();
            tokenOfInscription[ih] = l.tokenId + 1; t.inscriptionHash = ih; inscriptionOf[l.tokenId] = inscriptionId;
        } else {
            if (ih != t.inscriptionHash) revert BadInscription();
            (bytes32 prevTxid, uint32 prevVout) = BtcTaproot.input0Prevout(p.rawTx);
            if (prevTxid != t.escrowTxid || prevVout != 0) revert BadEscrowInput();
        }
        _checkSigs(keccak256(abi.encode(RELEASED_TYPEHASH, lockId, txid, ih)), sigs);
        usedBtcTx[txid] = true;
        l.status = LockStatus.Done;
        t.loc = Loc.ON_BTC; t.since = uint64(block.timestamp); t.activeLock = 0;
        t.escrowTxid = 0; t.escrowWallet = address(0); t.escrowKeyset = 0;
        emit Released(lockId, l.tokenId, txid, inscriptionId);
        if (l.fee != 0) _pay(factory.opsRecipient(), l.fee);
    }

    /// @notice If the signers never committed before the deadline, the locker gets the NFT and fee back. Never paused.
    function refundLock(uint256 lockId) external nonReentrant {
        Lock storage l = _locks[lockId];
        if (l.status != LockStatus.Locked) revert BadState();
        if (block.timestamp <= l.deadline) revert TooEarly();
        l.status = LockStatus.Refunded;
        Token storage t = _tokens[l.tokenId];
        t.loc = t.prevLoc; t.since = uint64(block.timestamp); t.activeLock = 0;
        emit LockRefunded(lockId, l.tokenId, l.locker);
        nft.transferFrom(address(this), l.locker, l.tokenId);
        if (l.fee != 0) {
            (bool ok,) = payable(l.locker).call{value: l.fee}("");
            if (!ok) refundOwed[l.locker] += l.fee; // a wallet that rejects ETH can pull it later; the NFT refund never blocks
        }
    }

    /// @notice Pull a lock-fee refund that could not be pushed.
    function withdrawRefund() external nonReentrant {
        uint256 v = refundOwed[msg.sender];
        refundOwed[msg.sender] = 0;
        _pay(msg.sender, v);
    }

    // ---------------- BTC -> EVM ----------------
    struct Deposit { uint256 tokenId; address wallet; uint256 keysetId; string inscriptionId; }

    /// @notice Anyone can submit. The NFT always goes to `d.wallet`, the wallet committed in the deposit address.
    function claimDeposit(Deposit calldata d, SpvProof calldata p, bytes32[] calldata merkleProof, bytes[] calldata sigs)
        external nonReentrant
    {
        if (pausedIn) revert Paused();
        if (d.wallet == address(0) || !factory.keysetAcceptsDeposits(d.keysetId)) revert BadDeposit();
        (bytes32 txid, uint256 btcTime, bytes32 program) = _spv(p);
        if (usedBtcTx[txid]) revert TxUsed();
        if (!isDepositProgram(d.keysetId, d.wallet, program)) revert SpvBadProgram();
        Token storage t = _tokens[d.tokenId];
        bytes32 ih = keccak256(bytes(d.inscriptionId));
        if (t.loc == Loc.ON_BTC) {
            if (ih != t.inscriptionHash) revert BadInscription();
            if (btcTime + BTC_TIME_TOLERANCE < t.since) revert SpvTooOld();
        } else if (t.loc == Loc.NONE && inscriptionRoot != 0) {
            bytes32 leaf = keccak256(bytes.concat(keccak256(abi.encode(d.tokenId, d.inscriptionId))));
            if (!MerkleProof.verifyCalldata(merkleProof, inscriptionRoot, leaf)) revert BadInscription();
            if (tokenOfInscription[ih] != 0) revert BadInscription();
            tokenOfInscription[ih] = d.tokenId + 1; t.inscriptionHash = ih; inscriptionOf[d.tokenId] = d.inscriptionId;
        } else revert BadState();
        _checkSigs(keccak256(abi.encode(DEPOSIT_TYPEHASH, d.tokenId, d.wallet, d.keysetId, txid, ih)), sigs);
        _useCap(false);
        usedBtcTx[txid] = true;
        t.loc = Loc.IN_ESCROW; t.since = uint64(block.timestamp);
        t.escrowTxid = txid; t.escrowWallet = d.wallet; t.escrowKeyset = uint32(d.keysetId);
        emit Deposited(d.tokenId, d.wallet, txid, d.keysetId, d.inscriptionId);
        nft.transferFrom(address(this), d.wallet, d.tokenId);
    }

    // ---------------- internals ----------------
    function _spv(SpvProof calldata p) internal view returns (bytes32 txidDisplay, uint256 time, bytes32 program) {
        program = BtcSpv.output0Taproot(p.rawTx);
        if (program == 0) revert SpvBadProgram();
        bytes32 txid = BtcSpv.hash256(p.rawTx);
        bytes32 root;
        (root, time) = BtcSpv.verifyHeaders(p.headers, factory.minBtcConfs(), factory.powMaxTarget());
        if (BtcSpv.merkleRoot(txid, p.siblings, p.index) != root) revert SpvBadInclusion();
        txidDisplay = BtcSpv.reverse32(txid);
    }

    /// @dev >= 2 signatures from the active keyset's attesters, strictly ascending signer addresses.
    function _checkSigs(bytes32 structHash, bytes[] calldata sigs) internal view {
        bytes32 digest = _hashTypedDataV4(structHash);
        address[3] memory a = factory.attesters(factory.activeKeyset());
        uint256 ok; address last;
        for (uint256 i; i < sigs.length; i++) {
            address s = ECDSA.recover(digest, sigs[i]);
            if (s <= last) revert BadSigs();
            last = s;
            if (s == a[0] || s == a[1] || s == a[2]) ok++;
            else revert BadSigs();
        }
        if (ok < THRESHOLD) revert BadSigs();
    }

    function _hex32(bytes32 x) internal pure returns (string memory) {
        bytes memory s = new bytes(64);
        bytes16 HEX = "0123456789abcdef";
        for (uint256 i; i < 32; i++) { s[2 * i] = HEX[uint8(x[i]) >> 4]; s[2 * i + 1] = HEX[uint8(x[i]) & 15]; }
        return string(s);
    }

    function _pay(address to, uint256 v) internal {
        (bool ok,) = payable(to).call{value: v}("");
        if (!ok) revert PayFailed();
    }
}
