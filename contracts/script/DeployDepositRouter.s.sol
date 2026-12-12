// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {BaseVaultDepositRouter} from "../src/BaseVaultDepositRouter.sol";

interface Vm {
    function envAddress(string calldata name) external view returns (address);
    function envOr(string calldata name, bytes32 defaultValue) external view returns (bytes32);
    function startBroadcast() external;
    function stopBroadcast() external;
}

/**
 * @notice Deterministically deploy BaseVaultDepositRouter(VAULT_ADDRESS) via Nick's Factory
 *         (0x4e59b44847b379578588920cA78FbF26c0B4956C).
 *
 *         Running this script with the same VAULT_ADDRESS and DEPLOY_SALT on Base, Arbitrum, OP,
 *         Polygon, Ethereum, Avalanche (or Sepolia testnets) produces the EXACT SAME router address
 *         and SWEEPER_INIT_CODE_HASH on every chain — giving every slot one unified 0x deposit address.
 *
 * Usage:
 *   VAULT_ADDRESS=0x... \
 *   forge script --root contracts contracts/script/DeployDepositRouter.s.sol:DeployDepositRouter \
 *     --rpc-url https://mainnet.base.org --private-key "$DEPLOYER_KEY" --broadcast
 */
contract DeployDepositRouter {
    Vm private constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    address public constant DETERMINISTIC_DEPLOYER = 0x4e59b44847b379578588920cA78FbF26c0B4956C;
    bytes32 public constant DEFAULT_DEPLOY_SALT = keccak256("BASEVAULT_DEPOSIT_ROUTER_V1");

    error DeployFailed();
    error AddressMismatch();

    function initCode(address baseVault) public pure returns (bytes memory) {
        return abi.encodePacked(type(BaseVaultDepositRouter).creationCode, abi.encode(baseVault));
    }

    function predictedAddress(address baseVault, bytes32 salt) public pure returns (address) {
        bytes32 initCodeHash = keccak256(initCode(baseVault));
        return address(
            uint160(
                uint256(keccak256(abi.encodePacked(bytes1(0xff), DETERMINISTIC_DEPLOYER, salt, initCodeHash)))
            )
        );
    }

    function run() external returns (BaseVaultDepositRouter router, bytes32 sweeperInitCodeHash) {
        address baseVault = vm.envAddress("VAULT_ADDRESS");
        bytes32 salt = vm.envOr("DEPLOY_SALT", DEFAULT_DEPLOY_SALT);

        // Local Anvil may not have Nick's Factory pre-deployed; deploy directly on chain 31337.
        if (block.chainid == 31337 && DETERMINISTIC_DEPLOYER.code.length == 0) {
            vm.startBroadcast();
            router = new BaseVaultDepositRouter(baseVault);
            vm.stopBroadcast();
            sweeperInitCodeHash = router.SWEEPER_INIT_CODE_HASH();
            return (router, sweeperInitCodeHash);
        }

        address expected = predictedAddress(baseVault, salt);
        if (expected.code.length == 0) {
            vm.startBroadcast();
            (bool ok, ) = DETERMINISTIC_DEPLOYER.call(abi.encodePacked(salt, initCode(baseVault)));
            vm.stopBroadcast();
            if (!ok || expected.code.length == 0) revert DeployFailed();
        }

        router = BaseVaultDepositRouter(expected);
        sweeperInitCodeHash = router.SWEEPER_INIT_CODE_HASH();
        if (address(router) != expected) revert AddressMismatch();
    }
}
