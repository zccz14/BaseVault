// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {BaseVault} from "../src/BaseVault.sol";

interface Vm {
    function envAddress(string calldata name) external view returns (address);
    function envOr(string calldata name, address defaultValue) external view returns (address);
    function startBroadcast() external;
    function stopBroadcast() external;
}

/**
 * @notice Deploy the non-upgradeable BaseVault on Base (or Base Sepolia / Anvil).
 *         Optional `AUTHORITY_ADDRESS` defaults to `WITHDRAW_SIGNER_ADDRESS` for 2-wallet quickstart;
 *         pass a cold wallet or Safe multisig public address to isolate signer-rotation authority.
 */
contract DeployBaseVault {
    Vm private constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    function run() external returns (BaseVault vault) {
        address usdc = vm.envAddress("USDC_ADDRESS");
        address signer = vm.envAddress("WITHDRAW_SIGNER_ADDRESS");
        address authority = vm.envOr("AUTHORITY_ADDRESS", signer);
        vm.startBroadcast();
        vault = new BaseVault(usdc, signer, authority);
        vm.stopBroadcast();
    }
}
