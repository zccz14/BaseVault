// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {BaseVault} from "../src/BaseVault.sol";

interface Vm {
    function addr(uint256 privateKey) external pure returns (address);
    function sign(uint256 privateKey, bytes32 digest) external pure returns (uint8 v, bytes32 r, bytes32 s);
    function prank(address msgSender) external;
    function expectRevert(bytes4 revertData) external;
    function chainId(uint256 newChainId) external;
}

contract MockUSDC {
    mapping(address => uint256) public balanceOf;
    bool public failTransfers;
    bool public returnNoData;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function setFailTransfers(bool fail) external {
        failTransfers = fail;
    }

    function setReturnNoData(bool noData) external {
        returnNoData = noData;
    }

    function transfer(address to, uint256 value) external returns (bool) {
        if (failTransfers) return false;
        require(balanceOf[msg.sender] >= value, "insufficient");
        balanceOf[msg.sender] -= value;
        balanceOf[to] += value;
        if (returnNoData) {
            assembly {
                return(0, 0)
            }
        }
        return true;
    }
}

contract BaseVaultTest {
    Vm private constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    uint256 private constant SIGNER_PK = 0x1111111111111111111111111111111111111111111111111111111111111111;
    uint256 private constant OTHER_PK = 0x2222222222222222222222222222222222222222222222222222222222222222;
    uint256 private constant CURVE_ORDER = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;

    MockUSDC private usdc;
    BaseVault private vault;
    address private signer;

    function setUp() public {
        vm.chainId(8453);
        signer = vm.addr(SIGNER_PK);
        usdc = new MockUSDC();
        vault = new BaseVault(address(usdc), signer);
    }

    function _signWithdraw(uint256 pk, bytes32 id, address recipient, uint256 amount)
        private
        view
        returns (bytes memory)
    {
        bytes32 digest = vault.hashWithdrawal(id, recipient, amount);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        return abi.encodePacked(r, s, v);
    }

    function testConstructorRejectsZero() public {
        vm.expectRevert(BaseVault.ZeroAddress.selector);
        new BaseVault(address(0), signer);

        vm.expectRevert(BaseVault.ZeroAddress.selector);
        new BaseVault(address(usdc), address(0));
    }

    function testWithdrawSuccessAndReplayProtection() public {
        usdc.mint(address(vault), 5_000_000);
        bytes32 wid = keccak256("w-1");
        address recipient = address(0xBEEF);
        bytes memory sig = _signWithdraw(SIGNER_PK, wid, recipient, 2_000_000);

        vault.withdraw(wid, recipient, 2_000_000, sig);

        require(vault.used(wid), "used not set");
        require(usdc.balanceOf(recipient) == 2_000_000, "recipient balance");
        require(usdc.balanceOf(address(vault)) == 3_000_000, "vault balance");

        vm.expectRevert(BaseVault.AlreadyUsed.selector);
        vault.withdraw(wid, recipient, 2_000_000, sig);
    }

    function testWithdrawSupportsNoReturnDataToken() public {
        usdc.mint(address(vault), 1_000_000);
        usdc.setReturnNoData(true);
        bytes32 wid = keccak256("w-nodata");
        address recipient = address(0xCAFE);
        bytes memory sig = _signWithdraw(SIGNER_PK, wid, recipient, 500_000);

        vault.withdraw(wid, recipient, 500_000, sig);
        require(usdc.balanceOf(recipient) == 500_000, "recipient balance");
    }

    function testWithdrawRejectsInvalidInputsAndSigner() public {
        usdc.mint(address(vault), 1_000_000);
        bytes32 wid = keccak256("w-bad");
        address recipient = address(0xBEEF);
        bytes memory badSig = _signWithdraw(OTHER_PK, wid, recipient, 100_000);

        vm.expectRevert(BaseVault.ZeroAddress.selector);
        vault.withdraw(wid, address(0), 100_000, badSig);

        vm.expectRevert(BaseVault.ZeroAmount.selector);
        vault.withdraw(wid, recipient, 0, badSig);

        vm.expectRevert(BaseVault.InvalidSignature.selector);
        vault.withdraw(wid, recipient, 100_000, badSig);

        vm.expectRevert(BaseVault.InvalidSignature.selector);
        vault.withdraw(wid, recipient, 100_000, hex"1234");
    }

    function testWithdrawRejectsHighS() public {
        usdc.mint(address(vault), 1_000_000);
        bytes32 wid = keccak256("w-high-s");
        address recipient = address(0xBEEF);
        bytes32 digest = vault.hashWithdrawal(wid, recipient, 100_000);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(SIGNER_PK, digest);
        bytes32 highS = bytes32(CURVE_ORDER - uint256(s));
        uint8 flippedV = v == 27 ? 28 : 27;

        vm.expectRevert(BaseVault.InvalidSignature.selector);
        vault.withdraw(wid, recipient, 100_000, abi.encodePacked(r, highS, flippedV));
    }

    function testDomainSeparatorRecomputesOnChainFork() public {
        bytes32 sepBase = vault.DOMAIN_SEPARATOR();
        vm.chainId(84532);
        bytes32 sepSepolia = vault.DOMAIN_SEPARATOR();
        require(sepBase != sepSepolia, "domain separator must reflect chainId");
    }

    function testWithdrawRevertsOnTransferFailure() public {
        usdc.mint(address(vault), 1_000_000);
        usdc.setFailTransfers(true);
        bytes32 wid = keccak256("w-fail");
        bytes memory sig = _signWithdraw(SIGNER_PK, wid, address(0xBEEF), 100_000);

        vm.expectRevert(BaseVault.TransferFailed.selector);
        vault.withdraw(wid, address(0xBEEF), 100_000, sig);
        require(!vault.used(wid), "used should revert");
    }
}
