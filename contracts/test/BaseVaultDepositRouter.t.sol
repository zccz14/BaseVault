// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {BaseVault} from "../src/BaseVault.sol";
import {BaseVaultDepositRouter, UniversalSweeper} from "../src/BaseVaultDepositRouter.sol";

interface Vm {
    function addr(uint256 privateKey) external pure returns (address);
    function sign(uint256 privateKey, bytes32 digest) external pure returns (uint8 v, bytes32 r, bytes32 s);
    function prank(address msgSender) external;
    function expectRevert(bytes4 revertData) external;
    function chainId(uint256 newChainId) external;
    function etch(address target, bytes calldata newRuntimeBytecode) external;
}

contract MockDepositUSDC {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function approve(address spender, uint256 value) external returns (bool) {
        allowance[msg.sender][spender] = value;
        return true;
    }

    function transfer(address to, uint256 value) external returns (bool) {
        require(balanceOf[msg.sender] >= value, "insufficient");
        balanceOf[msg.sender] -= value;
        balanceOf[to] += value;
        return true;
    }

    function transferFrom(address from, address to, uint256 value) external returns (bool) {
        require(allowance[from][msg.sender] >= value, "allowance");
        require(balanceOf[from] >= value, "insufficient");
        allowance[from][msg.sender] -= value;
        balanceOf[from] -= value;
        balanceOf[to] += value;
        return true;
    }
}

contract MockSpokeTokenMessenger {
    uint256 public burnCount;
    uint256 public lastAmount;
    uint32 public lastDestDomain;
    bytes32 public lastMintRecipient;
    address public lastBurnToken;
    bytes32 public lastDestCaller;
    uint256 public lastMaxFee;
    uint32 public lastMinFinality;

    function depositForBurn(
        uint256 amount,
        uint32 destinationDomain,
        bytes32 mintRecipient,
        address burnToken,
        bytes32 destinationCaller,
        uint256 maxFee,
        uint32 minFinalityThreshold
    ) external {
        MockDepositUSDC(burnToken).transferFrom(msg.sender, address(this), amount);
        burnCount += 1;
        lastAmount = amount;
        lastDestDomain = destinationDomain;
        lastMintRecipient = mintRecipient;
        lastBurnToken = burnToken;
        lastDestCaller = destinationCaller;
        lastMaxFee = maxFee;
        lastMinFinality = minFinalityThreshold;
    }
}

contract MockCreate2Factory {
    function deploy(bytes32 salt, bytes memory initCode) external returns (address deployed) {
        assembly {
            deployed := create2(0, add(initCode, 32), mload(initCode), salt)
        }
        require(deployed != address(0), "create2 failed");
    }
}

contract BaseVaultDepositRouterTest {
    Vm private constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    uint256 private constant SIGNER_PK = 0x1111111111111111111111111111111111111111111111111111111111111111;
    address private constant USDC_BASE = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    address private constant USDC_ARBITRUM = 0xaf88d065e77c8cC2239327C5EDb3A432268e5831;
    address private constant TOKEN_MESSENGER_V2 = 0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d;

    BaseVault private vault;
    BaseVaultDepositRouter private router;
    address private signer;

    function setUp() public {
        vm.chainId(8453);
        signer = vm.addr(SIGNER_PK);
        MockDepositUSDC usdcImpl = new MockDepositUSDC();
        vm.etch(USDC_BASE, address(usdcImpl).code);
        vm.etch(USDC_ARBITRUM, address(usdcImpl).code);

        MockSpokeTokenMessenger messengerImpl = new MockSpokeTokenMessenger();
        vm.etch(TOKEN_MESSENGER_V2, address(messengerImpl).code);

        vault = new BaseVault(USDC_BASE, signer, signer);
        router = new BaseVaultDepositRouter(address(vault));
    }

    function testConstructorRejectsZeroVault() public {
        vm.expectRevert(BaseVaultDepositRouter.ZeroAddress.selector);
        new BaseVaultDepositRouter(address(0));
    }

    function testDeterministicSameAddressAcrossChains() public {
        MockCreate2Factory factoryA = new MockCreate2Factory();
        MockCreate2Factory factoryB = new MockCreate2Factory();
        vm.etch(address(factoryB), address(factoryA).code);

        bytes32 salt = keccak256("BASEVAULT_DEPOSIT_ROUTER_V1");
        bytes memory initCode = abi.encodePacked(type(BaseVaultDepositRouter).creationCode, abi.encode(address(vault)));

        vm.chainId(8453);
        address deployedBase = factoryA.deploy(salt, initCode);

        // Same factory address + same salt + same initCode on Arbitrum yields identical address.
        bytes32 expectedAddr = keccak256(abi.encodePacked(bytes1(0xff), address(factoryA), salt, keccak256(initCode)));
        require(deployedBase == address(uint160(uint256(expectedAddr))), "CREATE2 mismatch");

        bytes32 slot = keccak256("user-42");
        address depositOnBase = BaseVaultDepositRouter(deployedBase).depositAddress(slot);
        vm.chainId(42161);
        address depositOnArb = BaseVaultDepositRouter(deployedBase).depositAddress(slot);
        require(depositOnBase == depositOnArb, "deposit address must match across chains");
    }

    function testHubChainDepositWatermarkAndSweep() public {
        bytes32 slot = keccak256("slot-alice");
        address depositAddr = router.depositAddress(slot);

        MockDepositUSDC(USDC_BASE).mint(depositAddr, 3_500_000);
        (uint256 swept0, uint256 unswept0) = router.depositState(slot);
        require(swept0 == 0 && unswept0 == 3_500_000, "state before sweep");
        require(router.cumulativeDeposit(slot) == 3_500_000, "cumulative before sweep");

        bytes32[] memory slots = new bytes32[](1);
        slots[0] = slot;
        uint256 swept = router.sweepBatch(slots);
        require(swept == 3_500_000, "swept amount");
        require(MockDepositUSDC(USDC_BASE).balanceOf(address(vault)) == 3_500_000, "vault received");

        (uint256 swept1, uint256 unswept1) = router.depositState(slot);
        require(swept1 == 3_500_000 && unswept1 == 0, "state after first sweep");

        // Second deposit to already-deployed UniversalSweeper stays monotonic.
        MockDepositUSDC(USDC_BASE).mint(depositAddr, 1_250_000);
        require(router.cumulativeDeposit(slot) == 4_750_000, "cumulative after second deposit");
        router.sweepBatch(slots);
        require(MockDepositUSDC(USDC_BASE).balanceOf(address(vault)) == 4_750_000, "vault total");

        // Direct sweep call from non-factory reverts.
        vm.expectRevert(UniversalSweeper.OnlyFactory.selector);
        UniversalSweeper(depositAddr).sweep(USDC_BASE);
    }

    function testAtomicSweepAndWithdrawOnHubChain() public {
        bytes32 slot = keccak256("slot-bob");
        address depositAddr = router.depositAddress(slot);
        MockDepositUSDC(USDC_BASE).mint(depositAddr, 10_000_000);

        bytes32 wid = keccak256("w-atomic");
        address recipient = address(0xABCD);
        bytes32 digest = vault.hashWithdrawal(wid, recipient, 6_000_000);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(SIGNER_PK, digest);
        bytes memory sig = abi.encodePacked(r, s, v);

        bytes32[] memory slots = new bytes32[](1);
        slots[0] = slot;
        router.sweepAndWithdraw(slots, wid, recipient, 6_000_000, sig);

        require(MockDepositUSDC(USDC_BASE).balanceOf(recipient) == 6_000_000, "recipient paid");
        require(MockDepositUSDC(USDC_BASE).balanceOf(address(vault)) == 4_000_000, "vault remainder");
        require(vault.used(wid), "voucher marked used");
    }

    function testSpokeChainSweepsViaZeroFeeCctpStandard() public {
        vm.chainId(42161);
        bytes32 slot1 = keccak256("slot-1");
        bytes32 slot2 = keccak256("slot-2");
        MockDepositUSDC(USDC_ARBITRUM).mint(router.depositAddress(slot1), 25_000_000);
        MockDepositUSDC(USDC_ARBITRUM).mint(router.depositAddress(slot2), 30_000_000);

        bytes32[] memory slots = new bytes32[](2);
        slots[0] = slot1;
        slots[1] = slot2;
        uint256 total = router.sweepBatch(slots);
        require(total == 55_000_000, "spoke swept total");

        MockSpokeTokenMessenger m = MockSpokeTokenMessenger(TOKEN_MESSENGER_V2);
        require(m.burnCount() == 1, "burn called once");
        require(m.lastAmount() == 55_000_000, "burn amount");
        require(m.lastDestDomain() == 6, "dest domain Base");
        require(m.lastMintRecipient() == bytes32(uint256(uint160(address(vault)))), "mint recipient is BASE_VAULT");
        require(m.lastBurnToken() == USDC_ARBITRUM, "burn token arb usdc");
        require(m.lastDestCaller() == bytes32(0), "permissionless destinationCaller");
        require(m.lastMaxFee() == 0, "0 bps protocol fee");
        require(m.lastMinFinality() == 2000, "standard finality");

        // sweepAndWithdraw is hub-chain only.
        vm.expectRevert(BaseVaultDepositRouter.HubChainOnly.selector);
        router.sweepAndWithdraw(slots, keccak256("w"), address(0x1), 1, hex"");
    }

    function testLocalAnvilReadsVaultUsdc() public {
        vm.chainId(31337);
        MockDepositUSDC localUsdc = new MockDepositUSDC();
        BaseVault localVault = new BaseVault(address(localUsdc), signer, signer);
        BaseVaultDepositRouter localRouter = new BaseVaultDepositRouter(address(localVault));
        require(localRouter.usdc() == address(localUsdc), "local anvil reads BASE_VAULT.USDC()");

        bytes32 slot = keccak256("local-user");
        localUsdc.mint(localRouter.depositAddress(slot), 5_000_000);
        bytes32[] memory slots = new bytes32[](1);
        slots[0] = slot;
        localRouter.sweepBatch(slots);
        require(localUsdc.balanceOf(address(localVault)) == 5_000_000, "local sweep works");
    }

    function testUnsupportedChainReverts() public {
        vm.chainId(999999);
        vm.expectRevert(BaseVaultDepositRouter.UnsupportedChain.selector);
        router.usdc();
    }
}
