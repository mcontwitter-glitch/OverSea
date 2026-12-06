// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { ReentrancyGuard } from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import { MultiSeaEscrowV2 } from "./MultiSeaEscrowV2.sol";
import { EscrowDeployerV3 } from "./EscrowDeployerV3.sol";
import { MultiSeaMirrorDeployer } from "./MultiSeaMirrorDeployer.sol";
import { SetConfigParam } from "@layerzerolabs/lz-evm-protocol-v2/contracts/interfaces/IMessageLibManager.sol";

interface ILzEndpointConfig { function setConfig(address oapp, address lib, SetConfigParam[] calldata params) external; function eid() external view returns (uint32); }

/// @title MultiSeaFactoryV5
/// @notice V5 = V4 + Solana as a mirror chain. Escrows are MultiSeaEscrowV3 (V2 + bridgeToSolana / releaseFromGateway through
///         the chain's one MultiSeaSolanaGateway, set once). Every listing has a collection id on every chain,
///         cid = keccak256(abi.encode(uint32 nativeEid, address nft, address lister)) (escrowByCid), which is also the Solana
///         collection id: the lister registers the Solana side (register_mirror) and pays its rent there, so Solana costs
///         nothing in listingFee. Solana is offered only once the gateway is set. Everything else is V4.
/// @notice V4 = V3 with one change: every route it wires uses 2+ REQUIRED DVNs (LayerZero Labs + Horizen), both directions,
///         optional DVNs = none. LayerZero Labs stopped signing 1-of-1 setups on Apr 19, 2026, so V3's single-DVN wire() strands
///         messages. setLzRoute refuses fewer than 2 DVNs (sorted, unique, non-zero), and wire() refuses to run without a route
///         (V3 fell back to LayerZero defaults, which are a dead DVN on Robinhood/ApeChain). Everything else is unchanged.
/// @dev V3 notes:
/// @notice V3: escrows are MultiSeaEscrowV2 (push bridging + release check) created by a one-time-set EscrowDeployer,
///         and listing a collection whose escrow could never send tokens back out reverts OneWayCollection (no charge).
/// @notice Registry + factory deployed once per chain. On the native chain a collection owner pays the listing fee and
///         the factory deploys the native escrow. On every other selected chain the operator (deployer bot) deploys
///         a mirror ERC721 + escrow. Escrows are owned by this factory; peers can only be wired by owner/operator.
contract MultiSeaFactoryV5 is Ownable, ReentrancyGuard {
    address public immutable endpoint;
    address public feeWallet;   // receives the $0.30 bridge platform fee (passed to escrows)
    address public gasWallet;   // receives listing fees: a pure reimbursement of the operator's deploy + wiring gas
    /// @notice Gas reimbursement, in this chain's native token, to deploy a mirror + escrow on `eid` and wire its peers.
    ///         Kept current by the operator from live gas prices and native/USD rates. 0 = chain not offered.
    mapping(uint32 => uint256) public chainGasCost;
    /// @notice Gas reimbursement for the native escrow deploy + peer wiring on this chain.
    uint256 public baseGasCost;
    address public priceFeed;
    uint256 public maxPriceAge;
    uint256 public supportedChains; // total number of chains MultiSea supports (for the "all chains" tier)
    mapping(address => bool) public operators;

    struct Listing { address owner; address nft; address escrow; uint32[] eids; uint256 paid; }
    mapping(uint256 => Listing) internal listings;
    /// @notice Launchpad drops pay the listing gas at review signing, before their contract exists.
    struct Prepaid { address payer; uint32[] eids; uint256 paid; bool used; }
    mapping(bytes32 => Prepaid) internal prepaids;
    uint256 public listingCount;
    mapping(address => address) public escrowOf; // local collection (native or mirror) => escrow
    uint32 public constant SOLANA_EID = 30168;
    uint32 public immutable localEid;
    /// @notice This chain's MultiSeaSolanaGateway (0 = Solana not offered). One-time.
    address public solanaGateway;
    /// @notice Listing collection id (all chains + Solana) => this chain's escrow (native or mirror).
    mapping(bytes32 => address) public escrowByCid;
    event SolanaGatewaySet(address gateway);
    event MirrorCollectionId(bytes32 indexed cid, address indexed escrow);
    event CollectionId(bytes32 indexed cid, address indexed escrow, uint32 nativeEid, address nativeNft, address lister);

    event Listed(uint256 indexed id, address indexed nft, address indexed owner, address escrow, uint32[] eids, uint256 fee);
    event MirrorDeployed(uint256 indexed listingId, address mirror, address escrow);
    event OperatorSet(address op, bool on);
    event GasCostSet(uint32 indexed eid, uint256 cost);
    event Prepaid_(bytes32 indexed dropId, address indexed payer, uint32[] eids, uint256 fee);

    error NotOperator();
    error NotCollectionOwner();
    error BadChainCount();
    error WrongFee(uint256 required);
    error AlreadyListed();
    error PayFailed();
    error ChainNotOffered(uint32 eid);
    error BadPrepay();
    error OneWayCollection();
    error NoDeployer();
    error BadDvns();
    error NoRoute();

    modifier onlyOperator() {
        if (!operators[msg.sender] && msg.sender != owner()) revert NotOperator();
        _;
    }

    constructor(address _endpoint, address _owner, address _operator, address _feeWallet, address _priceFeed, uint256 _maxPriceAge, uint256 _supportedChains)
        Ownable(_owner)
    {
        endpoint = _endpoint;
        feeWallet = _feeWallet;
        gasWallet = _operator != address(0) ? _operator : _owner;
        priceFeed = _priceFeed;
        maxPriceAge = _maxPriceAge;
        supportedChains = _supportedChains;
        localEid = ILzEndpointConfig(_endpoint).eid();
        if (_operator != address(0)) { operators[_operator] = true; emit OperatorSet(_operator, true); }
    }

    /// @notice Listing fee = gas only: the native escrow + wiring here plus a mirror deploy + wiring on each other chain.
    /// @param eids ALL chains (native first) the collection should live on.
    function listingFee(uint32[] calldata eids) public view returns (uint256 fee) {
        if (eids.length < 2 || eids.length > supportedChains) revert BadChainCount();
        fee = baseGasCost;
        for (uint256 i = 1; i < eids.length; i++) {
            if (eids[i] == SOLANA_EID) { if (solanaGateway == address(0)) revert ChainNotOffered(SOLANA_EID); continue; } // paid on Solana
            uint256 c = chainGasCost[eids[i]];
            if (c == 0) revert ChainNotOffered(eids[i]);
            fee += c;
        }
    }

    /// @notice Called on the native chain by the collection's owner() with at least listingFee(eids); excess is refunded.
    function list(address nft, uint32[] calldata eids) external payable nonReentrant returns (uint256 id, address escrow) {
        if (_ownerOfCollection(nft) != msg.sender) revert NotCollectionOwner();
        uint256 fee = listingFee(eids);
        if (msg.value < fee) revert WrongFee(fee);
        (id, escrow) = _list(msg.sender, nft, eids, fee);
        _pay(gasWallet, fee);
        if (msg.value > fee) _pay(msg.sender, msg.value - fee);
    }

    /// @notice Launchpad: the creator pays the listing gas when signing the drop for review (dropId = keccak256(slug)).
    function prepay(bytes32 dropId, uint32[] calldata eids) external payable nonReentrant {
        if (prepaids[dropId].payer != address(0)) revert BadPrepay();
        uint256 fee = listingFee(eids);
        if (msg.value < fee) revert WrongFee(fee);
        prepaids[dropId] = Prepaid(msg.sender, eids, fee, false);
        _pay(gasWallet, fee);
        if (msg.value > fee) _pay(msg.sender, msg.value - fee);
        emit Prepaid_(dropId, msg.sender, eids, fee);
    }

    /// @notice Operator lists a prepaid drop once its contract is deployed; the collection owner must be the payer.
    function listPrepaid(bytes32 dropId, address nft) external onlyOperator nonReentrant returns (uint256 id, address escrow) {
        Prepaid storage p = prepaids[dropId];
        if (p.payer == address(0) || p.used) revert BadPrepay();
        if (_ownerOfCollection(nft) != p.payer) revert NotCollectionOwner();
        p.used = true;
        (id, escrow) = _list(p.payer, nft, p.eids, p.paid);
    }

    /// @notice Owner can refund a prepaid drop that was rejected in review (sent from the caller, e.g. the gas wallet).
    function refundPrepaid(bytes32 dropId) external payable onlyOwner nonReentrant {
        Prepaid storage p = prepaids[dropId];
        if (p.payer == address(0) || p.used || msg.value != p.paid) revert BadPrepay();
        p.used = true;
        _pay(p.payer, msg.value);
    }

    function _list(address owner_, address nft, uint32[] memory eids, uint256 fee) internal returns (uint256 id, address escrow) {
        if (escrowOf[nft] != address(0)) revert AlreadyListed();
        if (escrowDeployer == address(0)) revert NoDeployer();
        bytes32 cid = cidOf(localEid, nft, owner_);
        if (escrowByCid[cid] != address(0)) revert AlreadyListed();
        escrow = EscrowDeployerV3(escrowDeployer).deploy(nft, false, cid);
        // Refuse (and charge nothing: the whole tx reverts) if the collection's transfer rules would block the escrow
        // from ever sending a token back to its owner, e.g. an ERC721-C whitelist that does not include this escrow.
        if (MultiSeaEscrowV2(escrow).releaseBlocked(owner_, 0)) revert OneWayCollection();
        escrowOf[nft] = escrow;
        escrowByCid[cid] = escrow;
        emit CollectionId(cid, escrow, localEid, nft, owner_);
        id = ++listingCount;
        listings[id] = Listing(owner_, nft, escrow, eids, fee);
        emit Listed(id, nft, owner_, escrow, eids, fee);
    }

    function _pay(address to, uint256 amount) internal {
        if (amount == 0) return;
        (bool ok,) = payable(to).call{ value: amount }("");
        if (!ok) revert PayFailed();
    }

    /// @notice The listing's collection id on every chain (and on Solana).
    function cidOf(uint32 nativeEid, address nativeNft, address lister) public pure returns (bytes32) {
        return keccak256(abi.encode(nativeEid, nativeNft, lister));
    }

    /// @notice Operator deploys the mirror + escrow for listing `listingId` (id from the native chain) on this chain.
    ///         cid = the listing's cidOf(nativeEid, nativeNft, lister) (the native chain's CollectionId event); the mirror
    ///         escrow answers for it (Solana gateway). One mirror per cid.
    function deployMirror(uint256 listingId, bytes32 cid, string calldata name, string calldata symbol, string calldata baseURI, uint256 firstId, uint256 supply)
        external onlyOperator returns (address mirror, address escrow)
    {
        if (mirrorDeployer == address(0) || escrowDeployer == address(0)) revert NoDeployer();
        if (cid == bytes32(0) || escrowByCid[cid] != address(0)) revert AlreadyListed();
        (mirror, escrow) = _deployMirror(cid, name, symbol, baseURI, firstId, supply);
        emit MirrorDeployed(listingId, mirror, escrow);
        emit MirrorCollectionId(cid, escrow);
    }

    function _deployMirror(bytes32 cid, string calldata name, string calldata symbol, string calldata baseURI, uint256 firstId, uint256 supply)
        internal returns (address mirror, address escrow)
    {
        mirror = MultiSeaMirrorDeployer(mirrorDeployer).deploy(name, symbol, baseURI, firstId, supply);
        escrow = EscrowDeployerV3(escrowDeployer).deploy(mirror, true, cid);
        MultiSeaMirrorDeployer(mirrorDeployer).initEscrow(mirror, escrow);
        escrowOf[mirror] = escrow;
        escrowByCid[cid] = escrow;
    }

    // ---- One-call wiring (peers + DVN/executor config) so a server operator can finish a listing in ~2 tx per chain ----
    /// @dev dvns: this chain's required DVN addresses (LayerZero Labs + Horizen), ascending order, at least 2.
    struct LzRoute { address sendLib; address receiveLib; address executor; address[] dvns; uint64 confirmations; }
    LzRoute internal route_;                      // this chain's libs / executor / DVNs / outbound confirmations
    mapping(uint32 => uint64) public remoteConfirmations; // inbound confirmations per source eid (= the source's outbound)
    uint8 internal constant NIL_DVN_COUNT = 255;  // LayerZero: 255 = "no optional DVNs" (0 would inherit the default's)

    function lzRoute() external view returns (LzRoute memory) { return route_; }

    function setLzRoute(LzRoute calldata r, uint32[] calldata eids, uint64[] calldata confs) external onlyOperator {
        if (r.dvns.length < 2 || r.dvns.length > 10 || r.sendLib == address(0) || r.receiveLib == address(0) || r.executor == address(0)) revert BadDvns();
        for (uint256 i; i < r.dvns.length; ++i) if (r.dvns[i] == address(0) || (i > 0 && r.dvns[i] <= r.dvns[i - 1])) revert BadDvns();
        route_ = r;
        if (eids.length != confs.length) revert BadChainCount();
        for (uint256 i; i < eids.length; ++i) remoteConfirmations[eids[i]] = confs[i];
    }

    function _uln(uint64 conf, address[] memory dvns) internal pure returns (bytes memory) {
        return abi.encode(UlnCfg(conf, uint8(dvns.length), NIL_DVN_COUNT, 0, dvns, new address[](0)));
    }
    struct UlnCfg { uint64 confirmations; uint8 requiredDVNCount; uint8 optionalDVNCount; uint8 optionalDVNThreshold; address[] requiredDVNs; address[] optionalDVNs; }
    struct ExeCfg { uint32 maxMessageSize; address executor; }

    /// @notice Set peers on `escrow` for every remote eid plus its send + receive LZ config (all route DVNs required, both ways).
    function wire(address escrow, uint32[] calldata eids, bytes32[] calldata peers) external onlyOperator {
        if (eids.length != peers.length) revert BadChainCount();
        LzRoute memory r = route_;
        if (r.dvns.length < 2) revert NoRoute();
        for (uint256 i; i < eids.length; ++i) MultiSeaEscrowV2(escrow).setPeer(eids[i], peers[i]);
        SetConfigParam[] memory s_ = new SetConfigParam[](eids.length * 2);
        SetConfigParam[] memory v_ = new SetConfigParam[](eids.length);
        for (uint256 i; i < eids.length; ++i) {
            uint64 rc = remoteConfirmations[eids[i]]; if (rc == 0) revert ChainNotOffered(eids[i]);
            s_[2 * i] = SetConfigParam(eids[i], 1, abi.encode(ExeCfg(10000, r.executor)));
            s_[2 * i + 1] = SetConfigParam(eids[i], 2, _uln(r.confirmations, r.dvns));
            v_[i] = SetConfigParam(eids[i], 2, _uln(rc, r.dvns));
        }
        ILzEndpointConfig(endpoint).setConfig(escrow, r.sendLib, s_);
        ILzEndpointConfig(endpoint).setConfig(escrow, r.receiveLib, v_);
    }

    function setEscrowFeeConfig(address escrow, address _feeWallet, address _priceFeed, uint256 _maxPriceAge) external onlyOwner {
        MultiSeaEscrowV2(escrow).setFeeConfig(_feeWallet, _priceFeed, _maxPriceAge);
    }

    /// @notice Hand an escrow over to the admin directly (e.g. to set LayerZero DVN/executor config).
    function transferEscrowOwnership(address escrow, address to) external onlyOwner {
        MultiSeaEscrowV2(escrow).transferOwnership(to);
    }

    function setOperator(address op, bool on) external onlyOwner { operators[op] = on; emit OperatorSet(op, on); }
    function setFeeWallet(address w) external onlyOwner { feeWallet = w; }
    function setGasWallet(address w) external onlyOwner { gasWallet = w; }
    address public mirrorDeployer;
    address public escrowDeployer;
    function setEscrowDeployer(address d) external onlyOwner { if (escrowDeployer != address(0)) revert BadPrepay(); escrowDeployer = d; }
    function setMirrorDeployer(address d) external onlyOwner { if (mirrorDeployer != address(0)) revert BadPrepay(); mirrorDeployer = d; }
    /// @notice One-time: this chain's MultiSeaSolanaGateway. Escrows created after this can bridge to Solana.
    function setSolanaGateway(address g) external onlyOwner { if (solanaGateway != address(0) || g == address(0)) revert BadPrepay(); solanaGateway = g; emit SolanaGatewaySet(g); }

    /// @notice Operator keeps gas reimbursements current. eid 0 sets baseGasCost.
    function setGasCosts(uint32[] calldata eids, uint256[] calldata costs) external onlyOperator {
        if (eids.length != costs.length) revert BadChainCount();
        for (uint256 i = 0; i < eids.length; i++) {
            if (eids[i] == 0) baseGasCost = costs[i]; else chainGasCost[eids[i]] = costs[i];
            emit GasCostSet(eids[i], costs[i]);
        }
    }
    function getPrepaid(bytes32 id) external view returns (Prepaid memory) { return prepaids[id]; }
    function setPriceFeed(address f, uint256 age) external onlyOwner { priceFeed = f; maxPriceAge = age; }
    function setSupportedChains(uint256 n) external onlyOwner { supportedChains = n; }

    function getListing(uint256 id) external view returns (Listing memory) { return listings[id]; }

    function _ownerOfCollection(address nft) internal view returns (address o) {
        (bool ok, bytes memory r) = nft.staticcall(abi.encodeWithSignature("owner()"));
        if (ok && r.length >= 32) o = abi.decode(r, (address));
    }

}
