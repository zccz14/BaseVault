// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {BaseVault} from "../src/BaseVault.sol";

interface Vm {
    function envAddress(string calldata name) external view returns (address);
    function startBroadcast() external;
    function stopBroadcast() external;
}

/**
 * @notice Deploy the immutable, admin-free BaseVault on Base (or Base Sepolia / Anvil).
 *
 * Usage:
 *   USDC_ADDRESS=0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913 \
 *   WITHDRAW_SIGNER_ADDRESS=0x... \
 *   forge script --root contracts script/DeployBaseVault.s.sol:DeployBaseVault \
 *     --rpc-url https://mainnet.base.org --private-key "$DEPLOYER_KEY" --broadcast
 */
contract DeployBaseVault {
    Vm private constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    function run() external returns (BaseVault vault) {
        address usdc = vm.envAddress("USDC_ADDRESS");
        address signer = vm.envAddress("WITHDRAW_SIGNER_ADDRESS");
        vm.startBroadcast();
        vault = new BaseVault(usdc, signer);
        vm.stopBroadcast();
    }
}
