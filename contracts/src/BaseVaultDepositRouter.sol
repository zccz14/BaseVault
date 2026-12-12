// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

interface IERC20Deposit {
    function balanceOf(address account) external view returns (uint256);
    function transfer(address to, uint256 value) external returns (bool);
    function approve(address spender, uint256 value) external returns (bool);
}

interface IBaseVaultTarget {
    function USDC() external view returns (address);
    function withdraw(bytes32 withdrawId, address recipient, uint256 amount, bytes calldata signature) external;
}

interface ITokenMessengerV2Burn {
    function depositForBurn(
        uint256 amount,
        uint32 destinationDomain,
        bytes32 mintRecipient,
        address burnToken,
        bytes32 destinationCaller,
        uint256 maxFee,
        uint32 minFinalityThreshold
    ) external;
}

/**
 * @title UniversalSweeper
 * @notice Zero-constructor-arg keyless deposit sweeper deployed via CREATE2.
 *         Because its creationCode has no constructor arguments, `SWEEPER_INIT_CODE_HASH` is byte-identical
 *         on every EVM chain. Paired with a deterministically deployed BaseVaultDepositRouter, every slot
 *         receives the exact same 0x deposit address across all supported EVM chains.
 */
contract UniversalSweeper {
    address public immutable FACTORY;

    error OnlyFactory();
    error TransferFailed();

    constructor() {
        FACTORY = msg.sender;
    }

    function sweep(address token) external returns (uint256 amount) {
        if (msg.sender != FACTORY) revert OnlyFactory();
        amount = IERC20Deposit(token).balanceOf(address(this));
        if (amount == 0) return 0;
        (bool ok, bytes memory ret) =
            token.call(abi.encodeWithSelector(IERC20Deposit.transfer.selector, FACTORY, amount));
        if (!ok || (ret.length > 0 && !abi.decode(ret, (bool)))) revert TransferFailed();
    }
}

/**
 * @title BaseVaultDepositRouter
 * @notice Deterministic, non-upgradeable, admin-free multi-chain EVM USDC deposit router.
 *
 * Design invariants:
 *   1. Single address across all EVM chains: deploying `BaseVaultDepositRouter(baseVault)` via Nick's Factory
 *      (0x4e59b44847b379578588920cA78FbF26c0B4956C) with the same `baseVault` constructor argument and fixed salt
 *      produces the exact same router address on Base, Arbitrum, OP, Polygon, Ethereum, Avalanche, and testnets.
 *      Adding a new EVM chain later never changes any existing user's deposit address.
 *   2. Zero-indexer monotonic watermark: `depositState(slot)` returns `(sweptTotal, unsweptBalance)` in one
 *      atomic block snapshot. Their sum is strictly non-decreasing regardless of when sweeps occur.
 *   3. Unified Base liquidity with 0 bps bridge fee:
 *      - On Base hub chains (Base mainnet 8453, Base Sepolia 84532, local Anvil 31337): `sweepBatch` forwards
 *        USDC directly into `BASE_VAULT`, and `sweepAndWithdraw` atomically sweeps + withdraws in one tx.
 *      - On spoke CCTP v2 chains: `sweepBatch` burns USDC via Circle CCTP v2 Standard Transfer
 *        (`minFinalityThreshold = 2000`, `maxFee = 0`, `destinationCaller = 0`) to mint 100% into `BASE_VAULT`.
 */
contract BaseVaultDepositRouter {
    uint256 public constant BASE_MAINNET_CHAIN_ID = 8453;
    uint256 public constant BASE_SEPOLIA_CHAIN_ID = 84532;
    uint256 public constant LOCAL_ANVIL_CHAIN_ID = 31337;

    uint32 public constant BASE_CCTP_DOMAIN = 6;
    uint32 public constant CCTP_STANDARD_FINALITY = 2000;

    // Circle CCTP v2 TokenMessengerV2 addresses (identical across all supported mainnets / testnets respectively).
    address public constant MAINNET_TOKEN_MESSENGER_V2 = 0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d;
    address public constant TESTNET_TOKEN_MESSENGER_V2 = 0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA;

    // Native Circle USDC addresses (mainnets).
    address private constant USDC_ETHEREUM = 0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48;
    address private constant USDC_OPTIMISM = 0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85;
    address private constant USDC_POLYGON = 0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359;
    address private constant USDC_BASE = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    address private constant USDC_ARBITRUM = 0xaf88d065e77c8cC2239327C5EDb3A432268e5831;
    address private constant USDC_AVALANCHE = 0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E;

    // Native Circle USDC addresses (testnets).
    address private constant USDC_ETH_SEPOLIA = 0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238;
    address private constant USDC_OP_SEPOLIA = 0x5fd84259d66Cd46123540766Be93DFE6D43130D7;
    address private constant USDC_BASE_SEPOLIA = 0x036CbD53842c5426634e7929541eC2318f3dCF7e;
    address private constant USDC_ARB_SEPOLIA = 0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d;

    address public immutable BASE_VAULT;
    bytes32 public constant SWEEPER_INIT_CODE_HASH = keccak256(type(UniversalSweeper).creationCode);

    mapping(bytes32 => uint256) public totalDeposited;

    event Swept(bytes32 indexed slot, address indexed depositAddr, uint256 amount, uint256 cumulativeTotal);
    event ForwardedToBaseVault(uint256 amount);
    event BurnedToBaseVault(uint256 indexed sourceChainId, uint256 amount);

    error ZeroAddress();
    error UnsupportedChain();
    error HubChainOnly();
    error TransferFailed();
    error ApproveFailed();

    constructor(address baseVault) {
        if (baseVault == address(0)) revert ZeroAddress();
        BASE_VAULT = baseVault;
    }

    function isHubChain() public view returns (bool) {
        uint256 cid = block.chainid;
        return cid == BASE_MAINNET_CHAIN_ID || cid == BASE_SEPOLIA_CHAIN_ID || cid == LOCAL_ANVIL_CHAIN_ID;
    }

    function isTestnetChain() public view returns (bool) {
        uint256 cid = block.chainid;
        return cid == BASE_SEPOLIA_CHAIN_ID || cid == 421614 || cid == 11155420 || cid == 11155111;
    }

    function tokenMessenger() public view returns (address) {
        return isTestnetChain() ? TESTNET_TOKEN_MESSENGER_V2 : MAINNET_TOKEN_MESSENGER_V2;
    }

    function usdc() public view returns (address) {
        uint256 cid = block.chainid;
        if (cid == BASE_MAINNET_CHAIN_ID) return USDC_BASE;
        if (cid == 42161) return USDC_ARBITRUM;
        if (cid == 10) return USDC_OPTIMISM;
        if (cid == 137) return USDC_POLYGON;
        if (cid == 1) return USDC_ETHEREUM;
        if (cid == 43114) return USDC_AVALANCHE;
        if (cid == BASE_SEPOLIA_CHAIN_ID) return USDC_BASE_SEPOLIA;
        if (cid == 421614) return USDC_ARB_SEPOLIA;
        if (cid == 11155420) return USDC_OP_SEPOLIA;
        if (cid == 11155111) return USDC_ETH_SEPOLIA;
        if (cid == LOCAL_ANVIL_CHAIN_ID) return IBaseVaultTarget(BASE_VAULT).USDC();
        revert UnsupportedChain();
    }

    function depositAddress(bytes32 slot) public view returns (address) {
        bytes32 hash = keccak256(abi.encodePacked(bytes1(0xff), address(this), slot, SWEEPER_INIT_CODE_HASH));
        return address(uint160(uint256(hash)));
    }

    function depositState(bytes32 slot) external view returns (uint256 sweptTotal, uint256 unsweptBalance) {
        sweptTotal = totalDeposited[slot];
        unsweptBalance = IERC20Deposit(usdc()).balanceOf(depositAddress(slot));
    }

    function cumulativeDeposit(bytes32 slot) external view returns (uint256) {
        return totalDeposited[slot] + IERC20Deposit(usdc()).balanceOf(depositAddress(slot));
    }

    /**
     * @notice Permissionlessly sweep a batch of deposit slots and route funds to BASE_VAULT:
     *         direct transfer on Base hub chains, or 0-fee CCTP v2 Standard burn on spoke chains.
     */
    function sweepBatch(bytes32[] calldata slots) public returns (uint256 totalSwept) {
        address token = usdc();
        uint256 len = slots.length;

        for (uint256 i = 0; i < len; ) {
            totalSwept += _sweepOne(token, slots[i]);
            unchecked {
                ++i;
            }
        }

        uint256 balance = IERC20Deposit(token).balanceOf(address(this));
        if (balance == 0) return totalSwept;

        if (isHubChain()) {
            _safeTransfer(token, BASE_VAULT, balance);
            emit ForwardedToBaseVault(balance);
        } else {
            address messenger = tokenMessenger();
            _safeApprove(token, messenger, balance);
            ITokenMessengerV2Burn(messenger).depositForBurn(
                balance,
                BASE_CCTP_DOMAIN,
                bytes32(uint256(uint160(BASE_VAULT))),
                token,
                bytes32(0),
                0,
                CCTP_STANDARD_FINALITY
            );
            emit BurnedToBaseVault(block.chainid, balance);
        }
    }

    /**
     * @notice Atomic hub-chain sweep + withdraw in a single transaction:
     *         when BASE_VAULT cash is below a pending withdrawal, the permissionless relayer sweeps
     *         the largest unswept Base slots straight into BASE_VAULT and pays out the voucher immediately.
     */
    function sweepAndWithdraw(
        bytes32[] calldata slots,
        bytes32 withdrawId,
        address recipient,
        uint256 amount,
        bytes calldata signature
    ) external {
        if (!isHubChain()) revert HubChainOnly();
        sweepBatch(slots);
        IBaseVaultTarget(BASE_VAULT).withdraw(withdrawId, recipient, amount, signature);
    }

    function _sweepOne(address token, bytes32 slot) private returns (uint256 received) {
        address addr = depositAddress(slot);
        if (IERC20Deposit(token).balanceOf(addr) == 0) return 0;

        if (addr.code.length == 0) {
            new UniversalSweeper{salt: slot}();
        }

        uint256 beforeBal = IERC20Deposit(token).balanceOf(address(this));
        UniversalSweeper(addr).sweep(token);
        received = IERC20Deposit(token).balanceOf(address(this)) - beforeBal;
        if (received == 0) return 0;

        uint256 cumulative = totalDeposited[slot] + received;
        totalDeposited[slot] = cumulative;
        emit Swept(slot, addr, received, cumulative);
    }

    function _safeTransfer(address token, address to, uint256 amount) private {
        (bool ok, bytes memory ret) = token.call(abi.encodeWithSelector(IERC20Deposit.transfer.selector, to, amount));
        if (!ok || (ret.length > 0 && !abi.decode(ret, (bool)))) revert TransferFailed();
    }

    function _safeApprove(address token, address spender, uint256 amount) private {
        (bool ok, bytes memory ret) = token.call(abi.encodeWithSelector(IERC20Deposit.approve.selector, spender, amount));
        if (!ok || (ret.length > 0 && !abi.decode(ret, (bool)))) revert ApproveFailed();
    }
}
