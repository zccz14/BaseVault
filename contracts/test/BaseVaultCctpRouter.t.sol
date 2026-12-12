// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {BaseVault} from "../src/BaseVault.sol";
import {BaseVaultCctpRouter} from "../src/BaseVaultCctpRouter.sol";
import {BaseVaultDepositRouter} from "../src/BaseVaultDepositRouter.sol";

interface Vm {
    function addr(uint256 privateKey) external pure returns (address);
    function sign(uint256 privateKey, bytes32 digest) external pure returns (uint8 v, bytes32 r, bytes32 s);
    function prank(address msgSender) external;
    function expectRevert(bytes4 revertData) external;
    function chainId(uint256 newChainId) external;
}

contract MockCctpUSDC {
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

contract MockTokenMessengerV2 {
    MockCctpUSDC public immutable usdc;

    uint256 public burnCount;
    uint256 public lastAmount;
    uint32 public lastDestinationDomain;
    bytes32 public lastMintRecipient;
    address public lastBurnToken;
    bytes32 public lastDestinationCaller;
    uint256 public lastMaxFee;
    uint32 public lastMinFinalityThreshold;
    bytes public lastHookData;
    bool public lastUsedHook;

    constructor(MockCctpUSDC usdc_) {
        usdc = usdc_;
    }

    function depositForBurn(
        uint256 amount,
        uint32 destinationDomain,
        bytes32 mintRecipient,
        address burnToken,
        bytes32 destinationCaller,
        uint256 maxFee,
        uint32 minFinalityThreshold
    ) external {
        usdc.transferFrom(msg.sender, address(this), amount);
        burnCount += 1;
        lastAmount = amount;
        lastDestinationDomain = destinationDomain;
        lastMintRecipient = mintRecipient;
        lastBurnToken = burnToken;
        lastDestinationCaller = destinationCaller;
        lastMaxFee = maxFee;
        lastMinFinalityThreshold = minFinalityThreshold;
        lastHookData = "";
        lastUsedHook = false;
    }

    function depositForBurnWithHook(
        uint256 amount,
        uint32 destinationDomain,
        bytes32 mintRecipient,
        address burnToken,
        bytes32 destinationCaller,
        uint256 maxFee,
        uint32 minFinalityThreshold,
        bytes calldata hookData
    ) external {
        usdc.transferFrom(msg.sender, address(this), amount);
        burnCount += 1;
        lastAmount = amount;
        lastDestinationDomain = destinationDomain;
        lastMintRecipient = mintRecipient;
        lastBurnToken = burnToken;
        lastDestinationCaller = destinationCaller;
        lastMaxFee = maxFee;
        lastMinFinalityThreshold = minFinalityThreshold;
        lastHookData = hookData;
        lastUsedHook = true;
    }
}

contract BaseVaultCctpRouterTest {
    Vm private constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    uint256 private constant SIGNER_PK = 0x1111111111111111111111111111111111111111111111111111111111111111;
    uint256 private constant NEW_SIGNER_PK = 0x2222222222222222222222222222222222222222222222222222222222222222;
    bytes private constant FORWARD_HOOK =
        hex"636374702d666f72776172640000000000000000000000000000000000000000";

    MockCctpUSDC private usdc;
    MockTokenMessengerV2 private messenger;
    BaseVault private vault;
    BaseVaultDepositRouter private depositRouter;
    BaseVaultCctpRouter private cctpRouter;
    address private signer;

    function setUp() public {
        vm.chainId(31337);
        signer = vm.addr(SIGNER_PK);
        usdc = new MockCctpUSDC();
        messenger = new MockTokenMessengerV2(usdc);
        vault = new BaseVault(address(usdc), signer, signer);
        depositRouter = new BaseVaultDepositRouter(address(vault));
        cctpRouter = new BaseVaultCctpRouter(address(vault), address(depositRouter), address(messenger));
    }

    function _signForRouterWithKey(uint256 pk, bytes32 wid, uint256 amount) private view returns (bytes memory) {
        bytes32 digest = vault.hashWithdrawal(wid, address(cctpRouter), amount);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        return abi.encodePacked(r, s, v);
    }

    function _signForRouter(bytes32 wid, uint256 amount) private view returns (bytes memory) {
        return _signForRouterWithKey(SIGNER_PK, wid, amount);
    }

    function testConstructorRejectsMismatchedDepositRouter() public {
        BaseVault otherVault = new BaseVault(address(usdc), signer, signer);
        BaseVaultDepositRouter wrongRouter = new BaseVaultDepositRouter(address(otherVault));

        vm.expectRevert(BaseVaultCctpRouter.InvalidDepositRouter.selector);
        new BaseVaultCctpRouter(address(vault), address(wrongRouter), address(messenger));
    }

    function testWithdrawViaCctpWithForwardHook() public {
        usdc.mint(address(vault), 20_000_000);
        bytes32 salt = keccak256("cctp-1");
        bytes32 recipient = bytes32(uint256(uint160(address(0xBEEF))));
        uint256 amount = 10_000_000;
        uint256 maxFee = 50_000;
        bytes32 wid = cctpRouter.computeWithdrawId(salt, 3, recipient, amount, maxFee, 1000, FORWARD_HOOK);
        bytes memory sig = _signForRouter(wid, amount);

        cctpRouter.withdrawViaCctp(salt, 3, recipient, amount, maxFee, 1000, FORWARD_HOOK, sig);

        require(cctpRouter.routed(wid), "routed");
        require(vault.used(wid), "vault used");
        require(usdc.balanceOf(address(cctpRouter)) == 0, "zero balance left on router");
        require(messenger.burnCount() == 1 && messenger.lastUsedHook(), "hook burn");
        require(messenger.lastAmount() == amount, "burn amount");
        require(messenger.lastDestinationDomain() == 3, "dest domain arb");
        require(messenger.lastMintRecipient() == recipient, "mint recipient");
        require(messenger.lastDestinationCaller() == bytes32(0), "permissionless caller");

        vm.expectRevert(BaseVaultCctpRouter.AlreadyRouted.selector);
        cctpRouter.withdrawViaCctp(salt, 3, recipient, amount, maxFee, 1000, FORWARD_HOOK, sig);
    }

    function testAntiGriefingDirectVaultWithdrawThenRoute() public {
        usdc.mint(address(vault), 15_000_000);
        bytes32 salt = keccak256("cctp-grief");
        bytes32 recipient = bytes32(uint256(uint160(address(0xCAFE))));
        uint256 amount = 8_000_000;
        uint256 maxFee = 20_000;
        bytes32 wid = cctpRouter.computeWithdrawId(salt, 2, recipient, amount, maxFee, 1000, FORWARD_HOOK);
        bytes memory sig = _signForRouter(wid, amount);

        vault.withdraw(wid, address(cctpRouter), amount, sig);
        require(usdc.balanceOf(address(cctpRouter)) == amount, "funds landed on router");

        cctpRouter.withdrawViaCctp(salt, 2, recipient, amount, maxFee, 1000, FORWARD_HOOK, sig);
        require(cctpRouter.routed(wid), "routed after griefing");
        require(usdc.balanceOf(address(cctpRouter)) == 0, "no stranded funds");
        require(messenger.burnCount() == 1, "burn completed");
    }

    function testTamperedParamsFailVerification() public {
        usdc.mint(address(vault), 10_000_000);
        bytes32 salt = keccak256("cctp-tamper");
        bytes32 recipient = bytes32(uint256(uint160(address(0xBEEF))));
        bytes32 attacker = bytes32(uint256(uint160(address(0xBAD))));
        uint256 amount = 5_000_000;
        bytes32 wid = cctpRouter.computeWithdrawId(salt, 3, recipient, amount, 10_000, 1000, FORWARD_HOOK);
        bytes memory sig = _signForRouter(wid, amount);

        vm.expectRevert(BaseVault.InvalidSignature.selector);
        cctpRouter.withdrawViaCctp(salt, 3, attacker, amount, 10_000, 1000, FORWARD_HOOK, sig);
    }

    function testAtomicSweepAndWithdrawViaCctp() public {
        bytes32 slot = keccak256("slot-cctp");
        usdc.mint(depositRouter.depositAddress(slot), 12_000_000);

        bytes32 salt = keccak256("cctp-sweep");
        bytes32 recipient = bytes32(uint256(uint160(address(0xBEEF))));
        uint256 amount = 9_000_000;
        bytes32 wid = cctpRouter.computeWithdrawId(salt, 7, recipient, amount, 30_000, 1000, FORWARD_HOOK);
        bytes memory sig = _signForRouter(wid, amount);

        bytes32[] memory slots = new bytes32[](1);
        slots[0] = slot;
        cctpRouter.sweepAndWithdrawViaCctp(
            slots, salt, 7, recipient, amount, 30_000, 1000, FORWARD_HOOK, sig
        );

        require(messenger.burnCount() == 1 && messenger.lastAmount() == amount, "cctp burned");
        require(usdc.balanceOf(address(vault)) == 3_000_000, "remainder kept in vault");
    }

    function testWithdrawViaCctpAfterSignerRotation() public {
        usdc.mint(address(vault), 20_000_000);
        address newSigner = vm.addr(NEW_SIGNER_PK);

        vm.prank(signer);
        vault.rotateSigner(newSigner, newSigner);

        bytes32 salt = keccak256("cctp-rotated");
        bytes32 recipient = bytes32(uint256(uint160(address(0xBEEF))));
        uint256 amount = 7_000_000;
        uint256 maxFee = 20_000;
        bytes32 wid = cctpRouter.computeWithdrawId(salt, 3, recipient, amount, maxFee, 1000, FORWARD_HOOK);

        // Old signer voucher is rejected.
        bytes memory oldSig = _signForRouterWithKey(SIGNER_PK, wid, amount);
        vm.expectRevert(BaseVault.InvalidSignature.selector);
        cctpRouter.withdrawViaCctp(salt, 3, recipient, amount, maxFee, 1000, FORWARD_HOOK, oldSig);

        // New signer voucher succeeds (including anti-griefing re-verification path).
        bytes memory newSig = _signForRouterWithKey(NEW_SIGNER_PK, wid, amount);
        vault.withdraw(wid, address(cctpRouter), amount, newSig);
        cctpRouter.withdrawViaCctp(salt, 3, recipient, amount, maxFee, 1000, FORWARD_HOOK, newSig);
        require(cctpRouter.routed(wid), "routed with rotated signer");
        require(messenger.burnCount() == 1 && messenger.lastAmount() == amount, "burned with rotated signer");
    }
}
