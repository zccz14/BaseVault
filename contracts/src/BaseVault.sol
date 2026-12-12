// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

interface IERC20 {
    function balanceOf(address account) external view returns (uint256);
    function transfer(address to, uint256 value) external returns (bool);
}

/**
 * @title BaseVault
 * @notice Minimal, non-upgradeable, admin-free USDC liquidity vault on Base.
 *
 * Security invariants:
 *   - No owner, guardian, pause switch, signer rotation, adminWithdraw, or on-chain rate limiter.
 *   - `USDC` and `SIGNER` are fixed as `immutable` at construction time.
 *   - Funds leave only via EIP-712 vouchers signed by `SIGNER`, replay-protected by `used[withdrawId]`.
 *   - Vouchers carry no deadline: users can always self-claim directly on-chain as a permissionless escape hatch.
 */
contract BaseVault {
    address public immutable USDC;
    address public immutable SIGNER;

    uint256 private immutable INITIAL_CHAIN_ID;
    bytes32 private immutable INITIAL_DOMAIN_SEPARATOR;

    bytes32 private constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 private constant NAME_HASH = keccak256("BaseVault");
    bytes32 private constant VERSION_HASH = keccak256("1");

    bytes32 public constant WITHDRAW_TYPEHASH =
        keccak256("Withdraw(bytes32 withdrawId,address recipient,uint256 amount)");

    // secp256k1n / 2: enforce low-s to prevent signature malleability.
    uint256 private constant HALF_CURVE_ORDER =
        0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0;

    mapping(bytes32 => bool) public used;

    event Withdrawn(bytes32 indexed withdrawId, address indexed recipient, uint256 amount);

    error ZeroAddress();
    error ZeroAmount();
    error AlreadyUsed();
    error InvalidSignature();
    error TransferFailed();

    constructor(address usdc, address signer) {
        if (usdc == address(0) || signer == address(0)) revert ZeroAddress();
        USDC = usdc;
        SIGNER = signer;
        INITIAL_CHAIN_ID = block.chainid;
        INITIAL_DOMAIN_SEPARATOR = _computeDomainSeparator(block.chainid);
    }

    function DOMAIN_SEPARATOR() public view returns (bytes32) {
        return block.chainid == INITIAL_CHAIN_ID ? INITIAL_DOMAIN_SEPARATOR : _computeDomainSeparator(block.chainid);
    }

    function _computeDomainSeparator(uint256 chainId) private view returns (bytes32) {
        return keccak256(abi.encode(DOMAIN_TYPEHASH, NAME_HASH, VERSION_HASH, chainId, address(this)));
    }

    function hashWithdrawal(bytes32 withdrawId, address recipient, uint256 amount) public view returns (bytes32) {
        bytes32 structHash = keccak256(abi.encode(WITHDRAW_TYPEHASH, withdrawId, recipient, amount));
        return keccak256(abi.encodePacked("\x19\x01", DOMAIN_SEPARATOR(), structHash));
    }

    function withdraw(bytes32 withdrawId, address recipient, uint256 amount, bytes calldata signature) external {
        if (recipient == address(0)) revert ZeroAddress();
        if (amount == 0) revert ZeroAmount();
        if (used[withdrawId]) revert AlreadyUsed();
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

        bytes32 digest = hashWithdrawal(withdrawId, recipient, amount);
        address recovered = ecrecover(digest, v, r, s);
        if (recovered == address(0) || recovered != SIGNER) revert InvalidSignature();

        used[withdrawId] = true;
        _safeTransfer(recipient, amount);
        emit Withdrawn(withdrawId, recipient, amount);
    }

    function _safeTransfer(address to, uint256 amount) private {
        (bool ok, bytes memory ret) = USDC.call(abi.encodeWithSelector(IERC20.transfer.selector, to, amount));
        if (!ok || (ret.length > 0 && !abi.decode(ret, (bool)))) revert TransferFailed();
    }
}
