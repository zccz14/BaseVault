// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

interface IERC20 {
    function balanceOf(address account) external view returns (uint256);
    function transfer(address to, uint256 value) external returns (bool);
}

/**
 * @title BaseVault
 * @notice Minimal, non-upgradeable USDC liquidity vault on Base with zero-disruption signer rotation.
 *
 * Security invariants:
 *   - No upgrade proxy, pause switch, adminWithdraw, or on-chain rate limiter.
 *   - `USDC` is fixed as `immutable` at construction time.
 *   - `signer` authorizes EIP-712 withdrawal vouchers (`used[withdrawId]`, no deadline -> permanent escape hatch).
 *   - `authority` can ONLY rotate `signer` (and optionally transfer `authority`) without changing this contract
 *     address, so every user's multi-chain CREATE2 deposit address remains 100% intact. `authority` cannot withdraw,
 *     pause, or upgrade.
 *   - Setting `authority` to an offline cold wallet / Safe multisig prevents a compromised hot `signer` from
 *     hijacking the vault; leaving `authority == initialSigner` keeps 2-wallet zero-friction ergonomics while still
 *     allowing gasless EIP-712 signer rotation when a hot key is accidentally exposed.
 */
contract BaseVault {
    address public immutable USDC;
    address public signer;
    address public authority;
    uint256 public signerNonce;

    uint256 private immutable INITIAL_CHAIN_ID;
    bytes32 private immutable INITIAL_DOMAIN_SEPARATOR;

    bytes32 private constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 private constant NAME_HASH = keccak256("BaseVault");
    bytes32 private constant VERSION_HASH = keccak256("1");

    bytes32 public constant WITHDRAW_TYPEHASH =
        keccak256("Withdraw(bytes32 withdrawId,address recipient,uint256 amount)");
    bytes32 public constant ROTATE_SIGNER_TYPEHASH =
        keccak256("RotateSigner(address newSigner,address newAuthority,uint256 nonce)");

    // secp256k1n / 2: enforce low-s to prevent signature malleability.
    uint256 private constant HALF_CURVE_ORDER =
        0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0;

    mapping(bytes32 => bool) public used;

    event Withdrawn(bytes32 indexed withdrawId, address indexed recipient, uint256 amount);
    event SignerRotated(address indexed previousSigner, address indexed newSigner, uint256 nonce);
    event AuthorityTransferred(address indexed previousAuthority, address indexed newAuthority, uint256 nonce);

    error ZeroAddress();
    error ZeroAmount();
    error AlreadyUsed();
    error Unauthorized();
    error InvalidNonce();
    error InvalidSignature();
    error TransferFailed();

    constructor(address usdc, address initialSigner, address initialAuthority) {
        if (usdc == address(0) || initialSigner == address(0) || initialAuthority == address(0)) {
            revert ZeroAddress();
        }
        USDC = usdc;
        signer = initialSigner;
        authority = initialAuthority;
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

    function hashRotateSigner(address newSigner, address newAuthority, uint256 nonce) public view returns (bytes32) {
        bytes32 structHash = keccak256(abi.encode(ROTATE_SIGNER_TYPEHASH, newSigner, newAuthority, nonce));
        return keccak256(abi.encodePacked("\x19\x01", DOMAIN_SEPARATOR(), structHash));
    }

    function withdraw(bytes32 withdrawId, address recipient, uint256 amount, bytes calldata signature) external {
        if (recipient == address(0)) revert ZeroAddress();
        if (amount == 0) revert ZeroAmount();
        if (used[withdrawId]) revert AlreadyUsed();

        bytes32 digest = hashWithdrawal(withdrawId, recipient, amount);
        if (_recoverSigner(digest, signature) != signer) revert InvalidSignature();

        used[withdrawId] = true;
        _safeTransfer(recipient, amount);
        emit Withdrawn(withdrawId, recipient, amount);
    }

    /**
     * @notice Direct on-chain signer rotation by `authority` (e.g., cold hardware wallet or Safe multisig).
     *         Pass `newAuthority = address(0)` to keep the current `authority` unchanged.
     */
    function rotateSigner(address newSigner, address newAuthority) external {
        if (msg.sender != authority) revert Unauthorized();
        _applyRotation(newSigner, newAuthority);
    }

    /**
     * @notice Gasless EIP-712 signer rotation signed offline by `authority` and broadcast by any relayer.
     *         Pass `newAuthority = address(0)` to keep the current `authority` unchanged, or pass a new
     *         address to atomically rotate both `signer` and `authority` in a single transaction.
     */
    function rotateSignerBySig(
        address newSigner,
        address newAuthority,
        uint256 nonce,
        bytes calldata signature
    ) external {
        if (nonce != signerNonce) revert InvalidNonce();
        bytes32 digest = hashRotateSigner(newSigner, newAuthority, nonce);
        if (_recoverSigner(digest, signature) != authority) revert InvalidSignature();
        _applyRotation(newSigner, newAuthority);
    }

    function _applyRotation(address newSigner, address newAuthority) private {
        if (newSigner == address(0)) revert ZeroAddress();
        uint256 nextNonce = signerNonce + 1;
        signerNonce = nextNonce;

        address prevSigner = signer;
        signer = newSigner;
        emit SignerRotated(prevSigner, newSigner, nextNonce);

        if (newAuthority != address(0)) {
            address prevAuthority = authority;
            authority = newAuthority;
            emit AuthorityTransferred(prevAuthority, newAuthority, nextNonce);
        }
    }

    function _recoverSigner(bytes32 digest, bytes calldata signature) private pure returns (address recovered) {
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
        recovered = ecrecover(digest, v, r, s);
        if (recovered == address(0)) revert InvalidSignature();
    }

    function _safeTransfer(address to, uint256 amount) private {
        (bool ok, bytes memory ret) = USDC.call(abi.encodeWithSelector(IERC20.transfer.selector, to, amount));
        if (!ok || (ret.length > 0 && !abi.decode(ret, (bool)))) revert TransferFailed();
    }
}
