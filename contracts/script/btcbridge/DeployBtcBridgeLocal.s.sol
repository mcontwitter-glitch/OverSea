// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;
import "forge-std/Script.sol";
import {MultiSeaBtcBridgeFactory} from "../../src/btcbridge/MultiSeaBtcBridgeFactory.sol";
import {LocalNft} from "./LocalNft.sol";

/// LOCAL (anvil, chainId 31337) e2e deploy: regtest factory + a test collection + its gateway. Never for mainnet.
contract DeployBtcBridgeLocal is Script {
    function run() external {
        require(block.chainid == 31337, "local anvil only");
        uint256 pk = vm.envUint("DEPLOYER_PK");
        address founder = vm.addr(pk);
        MultiSeaBtcBridgeFactory.Keyset memory ks;
        ks.btcKeys = [vm.envBytes32("BTC_KEY1"), vm.envBytes32("BTC_KEY2"), vm.envBytes32("BTC_KEY3")];
        ks.attesters = [vm.envAddress("ATT1"), vm.envAddress("ATT2"), vm.envAddress("ATT3")];
        ks.backupKey = vm.envBytes32("BACKUP_KEY");
        ks.recoveryDelay = 26280;
        vm.startBroadcast(pk);
        MultiSeaBtcBridgeFactory f = new MultiSeaBtcBridgeFactory(founder, 2, ks, founder, vm.envAddress("OPS"), 1e14, 0);
        LocalNft nft = new LocalNft(founder);
        nft.mint(vm.envAddress("ALICE"), 1);
        nft.mint(vm.envAddress("ALICE"), 2);
        address gw = f.createGateway(address(nft), bytes32(0), 50, 50);
        vm.stopBroadcast();
        console.log("FACTORY", address(f));
        console.log("NFT", address(nft));
        console.log("GATEWAY", gw);
    }
}
