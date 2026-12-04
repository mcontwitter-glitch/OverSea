// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;
import "forge-std/Script.sol";
import {MultiSeaBtcBridgeFactory} from "../../src/btcbridge/MultiSeaBtcBridgeFactory.sol";

/// Mainnet deploy of the BTC bridge factory, ONE chain per run. UNAUDITED. MC signs with his own wallet, e.g.
///   forge script script/btcbridge/DeployBtcBridge.s.sol:DeployBtcBridge --rpc-url <chain rpc> --ledger --broadcast
/// Reads ../config/btcbridge.json (signer public keys, MC backup key, wallets, per-chain fees). No private key is read here.
/// The /deploy-btc-bridge page sends the same constructor call from the browser wallet instead.
contract DeployBtcBridge is Script {
    function _chainKey() internal view returns (string memory) {
        if (block.chainid == 1) return "ethereum";
        if (block.chainid == 8453) return "base";
        if (block.chainid == 56) return "bnb";
        if (block.chainid == 4663) return "robinhood";
        if (block.chainid == 33139) return "apechain";
        revert("unsupported chain (Ethereum, Base, BNB, Robinhood, ApeChain only; Abstract excluded)");
    }

    function config() public view returns (address owner, MultiSeaBtcBridgeFactory.Keyset memory ks, address gas, address ops,
                                            uint256 lockFee, uint256 setupFee) {
        string memory j = vm.readFile("../config/btcbridge.json");
        string memory k = _chainKey();
        owner = vm.parseJsonAddress(j, ".owner");
        gas = vm.parseJsonAddress(j, ".gasWallet");
        ops = vm.parseJsonAddress(j, ".opsRecipient");
        bytes32[] memory bk = vm.parseJsonBytes32Array(j, ".signers.btcKeys");
        address[] memory at = vm.parseJsonAddressArray(j, ".signers.attesters");
        require(bk.length == 3 && at.length == 3, "config: need exactly 3 signers (run `npm run keygen` on each signer host)");
        ks.btcKeys = [bk[0], bk[1], bk[2]];
        ks.attesters = [at[0], at[1], at[2]];
        ks.backupKey = vm.parseJsonBytes32(j, ".signers.backupKey");
        ks.recoveryDelay = uint16(vm.parseJsonUint(j, ".signers.recoveryDelay"));
        lockFee = vm.parseJsonUint(j, string.concat(".chains.", k, ".minLockFeeWei"));
        setupFee = vm.parseJsonUint(j, string.concat(".chains.", k, ".setupFeeWei"));
        require(owner != address(0) && gas != address(0) && ops != address(0), "config: owner/gasWallet/opsRecipient");
    }

    function run() external returns (MultiSeaBtcBridgeFactory f) {
        (address owner, MultiSeaBtcBridgeFactory.Keyset memory ks, address gas, address ops, uint256 lockFee, uint256 setupFee) = config();
        vm.startBroadcast();
        f = new MultiSeaBtcBridgeFactory(owner, 0, ks, gas, ops, lockFee, setupFee);
        vm.stopBroadcast();
        require(f.owner() == owner && f.btcNetwork() == 0 && f.minBtcConfs() == 3 && f.implementation() != address(0), "post-deploy check");
        console.log(_chainKey(), "BTC_BRIDGE_FACTORY", address(f));
    }
}
