// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

interface IERC20Approve {
    function approve(address spender, uint256 value) external returns (bool);
}

interface IBaseVaultForCctp {
    function USDC() external view returns (address);
    function signer() external view returns (address);
    function used(bytes32 withdrawId) external view returns (bool);
    function hashWithdrawal(bytes32 withdrawId, address recipient, uint256 amount) external view returns (bytes32);
    function withdraw(bytes32 withdrawId, address recipient, uint256 amount, bytes calldata signature) external;
}

interface IDepositRouterSweep {
    function BASE_VAULT() external view returns (address);
    function sweepBatch(bytes32[] calldata slots) external returns (uint256);
}

interface ITokenMessengerV2 {
    function depositForBurn(
        uint256 amount,
        uint32 destinationDomain,
        bytes32 mintRecipient,
        address burnToken,
        bytes32 destinationCaller,
        uint256 maxFee,
        uint32 minFinalityThreshold
    ) external;

    function depositForBurnWithHook(
        uint256 amount,
        uint32 destinationDomain,
        bytes32 mintRecipient,
        address burnToken,
        bytes32 destinationCaller,
        uint256 maxFee,
        uint32 minFinalityThreshold,
        bytes calldata hookData
    ) external;
}

/**
 * @title BaseVaultCctpRouter
 * @notice Non-upgradeable, admin-free, zero-balance CCTP v2 cross-chain withdrawal router on Base.
 *
 * Security invariants:
 *   - Parameter commitment: `withdrawId` hashes all cross-chain parameters (`salt`, `destinationDomain`,
 *     `mintRecipient`, `amount`, `maxFee`, `minFinalityThreshold`, `keccak256(hookData)`). Any 1-byte
 *     tampering changes `withdrawId` and fails `BaseVault` signature verification.
 *   - Anti-griefing: if someone front-runs by calling `BaseVault.withdraw(withdrawId, router, amount, sig)`
 *     directly, this router detects `VAULT.used(withdrawId) && !routed[withdrawId]`, re-verifies the same
 *     voucher against the live `VAULT.signer()`, and executes the CCTP burn so funds can never be stranded.
 *   - Seamless signer rotation: reads `VAULT.signer()` dynamically so rotating `BaseVault`'s withdraw signer
 *     takes effect immediately without redeploying the CCTP router.
 *   - Permissionless escape: `destinationCaller = bytes32(0)` allows Circle Forwarding Service to auto-mint
 *     on the destination chain while still permitting anyone to claim manually with an Iris attestation.
 */
contract BaseVaultCctpRouter {
    address public immutable VAULT;
    address public immutable DEPOSIT_ROUTER;
    address public immutable USDC;
    address public immutable TOKEN_MESSENGER;

    bytes32 public constant CCTP_WITHDRAW_TAG = keccak256("BASEVAULT_CCTP_V2_WITHDRAW");

    uint256 private constant HALF_CURVE_ORDER =
        0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0;

    mapping(bytes32 => bool) public routed;

    event CctpWithdrawn(
        bytes32 indexed withdrawId,
        uint32 indexed destinationDomain,
        bytes32 indexed mintRecipient,
        uint256 amount,
        uint256 maxFee,
        uint32 minFinalityThreshold
    );

    error ZeroAddress();
    error ZeroRecipient();
    error InvalidAmount();
    error InvalidDepositRouter();
    error AlreadyRouted();
    error InvalidSignature();
    error ApproveFailed();

    constructor(address vault, address depositRouter, address tokenMessenger) {
        if (vault == address(0) || depositRouter == address(0) || tokenMessenger == address(0)) {
            revert ZeroAddress();
        }
        if (IDepositRouterSweep(depositRouter).BASE_VAULT() != vault) revert InvalidDepositRouter();
        address usdc = IBaseVaultForCctp(vault).USDC();
        address currentSigner = IBaseVaultForCctp(vault).signer();
        if (usdc == address(0) || currentSigner == address(0)) revert ZeroAddress();

        VAULT = vault;
        DEPOSIT_ROUTER = depositRouter;
        USDC = usdc;
        TOKEN_MESSENGER = tokenMessenger;
    }

    function computeWithdrawId(
        bytes32 salt,
        uint32 destinationDomain,
        bytes32 mintRecipient,
        uint256 amount,
        uint256 maxFee,
        uint32 minFinalityThreshold,
        bytes calldata hookData
    ) public pure returns (bytes32) {
        return keccak256(
            abi.encode(
                CCTP_WITHDRAW_TAG,
                salt,
                destinationDomain,
                mintRecipient,
                amount,
                maxFee,
                minFinalityThreshold,
                keccak256(hookData)
            )
        );
    }

    function withdrawViaCctp(
        bytes32 salt,
        uint32 destinationDomain,
        bytes32 mintRecipient,
        uint256 amount,
        uint256 maxFee,
        uint32 minFinalityThreshold,
        bytes calldata hookData,
        bytes calldata signature
    ) external {
        _execute(salt, destinationDomain, mintRecipient, amount, maxFee, minFinalityThreshold, hookData, signature);
    }

    function sweepAndWithdrawViaCctp(
        bytes32[] calldata slots,
        bytes32 salt,
        uint32 destinationDomain,
        bytes32 mintRecipient,
        uint256 amount,
        uint256 maxFee,
        uint32 minFinalityThreshold,
        bytes calldata hookData,
        bytes calldata signature
    ) external {
        if (slots.length > 0) {
            IDepositRouterSweep(DEPOSIT_ROUTER).sweepBatch(slots);
        }
        _execute(salt, destinationDomain, mintRecipient, amount, maxFee, minFinalityThreshold, hookData, signature);
    }

    function _execute(
        bytes32 salt,
        uint32 destinationDomain,
        bytes32 mintRecipient,
        uint256 amount,
        uint256 maxFee,
        uint32 minFinalityThreshold,
        bytes calldata hookData,
        bytes calldata signature
    ) private {
        if (mintRecipient == bytes32(0)) revert ZeroRecipient();
        if (amount == 0 || maxFee >= amount) revert InvalidAmount();

        bytes32 withdrawId = computeWithdrawId(
            salt,
            destinationDomain,
            mintRecipient,
            amount,
            maxFee,
            minFinalityThreshold,
            hookData
        );
        if (routed[withdrawId]) revert AlreadyRouted();

        // INVARIANT: Only a valid current-signer voucher targeting `address(this)` can move funds from VAULT here.
        // If someone already called `VAULT.withdraw(withdrawId, address(this), amount, signature)` directly,
        // the USDC is already held by this contract; re-verifying the same voucher allows the CCTP burn to finish.
        if (!IBaseVaultForCctp(VAULT).used(withdrawId)) {
            IBaseVaultForCctp(VAULT).withdraw(withdrawId, address(this), amount, signature);
        } else {
            _verifyVaultSignature(withdrawId, amount, signature);
        }

        routed[withdrawId] = true;
        _safeApprove(TOKEN_MESSENGER, amount);

        if (hookData.length > 0) {
            ITokenMessengerV2(TOKEN_MESSENGER).depositForBurnWithHook(
                amount,
                destinationDomain,
                mintRecipient,
                USDC,
                bytes32(0),
                maxFee,
                minFinalityThreshold,
                hookData
            );
        } else {
            ITokenMessengerV2(TOKEN_MESSENGER).depositForBurn(
                amount,
                destinationDomain,
                mintRecipient,
                USDC,
                bytes32(0),
                maxFee,
                minFinalityThreshold
            );
        }

        emit CctpWithdrawn(withdrawId, destinationDomain, mintRecipient, amount, maxFee, minFinalityThreshold);
    }

    function _verifyVaultSignature(bytes32 withdrawId, uint256 amount, bytes calldata signature) private view {
        if (signature.length != 65) revert InvalidSignature();
        bytes32 r;
        bytes32 s;
        uint8 v;
        assembly {
            r := calldataload(signature.offset)
            s := calldataload(add(signature.offset, 32))
            v := byte(0, calldataload(add(signature.offset, 64)))
        }
        if (v != 27 && v != 28) revert InvalidSignature();
        if (uint256(s) > HALF_CURVE_ORDER) revert InvalidSignature();

        bytes32 digest = IBaseVaultForCctp(VAULT).hashWithdrawal(withdrawId, address(this), amount);
        address recovered = ecrecover(digest, v, r, s);
        if (recovered == address(0) || recovered != IBaseVaultForCctp(VAULT).signer()) revert InvalidSignature();
    }

    function _safeApprove(address spender, uint256 amount) private {
        (bool ok, bytes memory ret) =
            USDC.call(abi.encodeWithSelector(IERC20Approve.approve.selector, spender, amount));
        if (!ok || (ret.length > 0 && !abi.decode(ret, (bool)))) revert ApproveFailed();
    }
}
