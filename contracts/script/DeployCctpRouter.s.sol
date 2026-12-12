// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {BaseVaultCctpRouter} from "../src/BaseVaultCctpRouter.sol";

interface Vm {
    function envAddress(string calldata name) external view returns (address);
    function startBroadcast() external;
    function stopBroadcast() external;
}

/**
 * @notice Deploy BaseVaultCctpRouter on Base (reuses existing BaseVault + BaseVaultDepositRouter).
 *
 * Usage:
 *   VAULT_ADDRESS=0x... \
 *   DEPOSIT_ROUTER_ADDRESS=0x... \
 *   TOKEN_MESSENGER_V2_ADDRESS=0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d \
 *   forge script --root contracts contracts/script/DeployCctpRouter.s.sol:DeployCctpRouter \
 *     --rpc-url https://mainnet.base.org --private-key "$DEPLOYER_KEY" --broadcast
 */
contract DeployCctpRouter {
    Vm private constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    function run() external returns (BaseVaultCctpRouter router) {
        address vault = vm.envAddress("VAULT_ADDRESS");
        address depositRouter = vm.envAddress("DEPOSIT_ROUTER_ADDRESS");
        address tokenMessenger = vm.envAddress("TOKEN_MESSENGER_V2_ADDRESS");
        vm.startBroadcast();
        router = new BaseVaultCctpRouter(vault, depositRouter, tokenMessenger);
        vm.stopBroadcast();
    }
}
