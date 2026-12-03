// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {BaseAddresses} from "../../script/Deploy.s.sol";
import {OilskinAccount} from "../../src/account/OilskinAccount.sol";
import {Call, Permission, TokenLimit} from "../../src/interfaces/IOilskinAccount.sol";

interface IAavePoolLike {
    function supply(address asset, uint256 amount, address onBehalfOf, uint16 referralCode) external;
    function getReserveData(address asset) external view returns (bytes memory);
}

/// The keeper's flash-loan receiver: keeps whatever Aave sends it (mode 2: nothing is pulled back).
contract KeeperFlashReceiver {
    function executeOperation(address[] calldata, uint256[] calldata, uint256[] calldata, address, bytes calldata)
        external
        pure
        returns (bool)
    {
        return true;
    }
}

/// Verifier bypass of 5bc1bd8 + 156aff9 (RT-20261129-60), triage 2026-12-03. Base's Aave pool
/// (0xA238Dd80C259a72e81d7e4664a9801593F98d1c5, implementation 0xf248dd0adb01e78043e8a423b8504c8129f11918)
/// exposes `multicall(bytes[])` (0xac9650d8), a delegatecall to itself that keeps msg.sender = the account. The
/// account's fail-closed list reads only the OUTER selector, so a grant on the pool's `multicall` carries the row's
/// exact flashLoan (mode 2, onBehalfOf = the account, receiver = the keeper's contract) and an Aave withdraw paid to
/// the keeper, both of which the fix refuses when called directly. Since the second fix (2026-12-03) the account refuses
/// the batch itself on the keeper path; the two bypass tests now pass when the attack FAILS.
/// Run: FORK_URL=https://base-rpc.publicnode.com forge test --match-path test/fork/RedTeamRT60AaveMulticallBypass.t.sol -vv
contract RedTeamRT60AaveMulticallBypass is Test {
    address constant POOL = BaseAddresses.AAVE_POOL;
    address constant USDC = BaseAddresses.USDC;
    address constant WETH = BaseAddresses.WETH;
    address alice = makeAddr("alice");
    address keeper = makeAddr("keeper");
    OilskinAccount acct;
    KeeperFlashReceiver recv;
    address variableDebtUsdc;

    function setUp() public {
        string memory url = vm.envOr("FORK_URL", string(""));
        if (bytes(url).length == 0) vm.skip(true);
        vm.createSelectFork(url);
        OilskinAccount impl = new OilskinAccount(address(this), BaseAddresses.PERMIT2);
        acct = OilskinAccount(payable(Clones.clone(address(impl))));
        acct.initialize(alice, new Call[](0));
        recv = new KeeperFlashReceiver();
        // The owner's own Aave position: 10 WETH supplied from the account.
        deal(WETH, address(acct), 10 ether);
        vm.startPrank(alice);
        acct.exec(WETH, 0, abi.encodeWithSignature("approve(address,uint256)", POOL, 10 ether));
        acct.exec(POOL, 0, abi.encodeCall(IAavePoolLike.supply, (WETH, 10 ether, address(acct), 0)));
        vm.stopPrank();
        (bool ok, bytes memory r) = POOL.staticcall(abi.encodeWithSignature("getReserveVariableDebtToken(address)", USDC));
        require(ok, "getReserveVariableDebtToken");
        variableDebtUsdc = abi.decode(r, (address));
    }

    function _grant(bytes4 sel) internal {
        TokenLimit[] memory lim = new TokenLimit[](1);
        lim[0] = TokenLimit({token: USDC, amountPerPeriod: 1});
        Permission memory p;
        p.target = POOL;
        p.selector = sel;
        p.tokenLimits = lim;
        p.period = 1 days;
        p.expiry = uint40(block.timestamp + 30 days);
        vm.prank(alice);
        acct.grant(keeper, p);
    }

    function _keeper(bytes memory data) internal returns (bool ok, bytes memory r) {
        Call[] memory calls = new Call[](1);
        calls[0] = Call({target: POOL, value: 0, data: data, callback: false});
        vm.prank(keeper);
        (ok, r) = address(acct).call(abi.encodeCall(OilskinAccount.execAsKeeper, (calls)));
    }

    function _flashLoanData() internal view returns (bytes memory) {
        address[] memory assets = new address[](1);
        assets[0] = USDC;
        uint256[] memory amounts = new uint256[](1);
        amounts[0] = 5_000e6;
        uint256[] memory modes = new uint256[](1);
        modes[0] = 2;
        return abi.encodeWithSignature(
            "flashLoan(address,address[],uint256[],uint256[],address,bytes,uint16)",
            address(recv), assets, amounts, modes, address(acct), bytes(""), uint16(0)
        );
    }

    /// Control: the fix holds for the direct call.
    function test_control_directFlashLoanIsRefused() public {
        bytes memory fl = _flashLoanData();
        _grant(bytes4(fl));
        (bool ok, bytes memory r) = _keeper(fl);
        assertFalse(ok);
        assertEq(bytes4(r), OilskinAccount.UnbudgetableSelector.selector);
    }

    /// Bypass 1, fixed: the same flashLoan inside the pool's own multicall (which put 5,000 USDC of debt on the account
    /// and the USDC with the keeper's contract) is refused.
    function test_bypass_flashLoanIntoDebtThroughPoolMulticall() public {
        bytes[] memory inner = new bytes[](1);
        inner[0] = _flashLoanData();
        bytes memory mc = abi.encodeWithSignature("multicall(bytes[])", inner);
        _grant(bytes4(mc));
        uint256 debtBefore = IERC20(variableDebtUsdc).balanceOf(address(acct));
        (bool ok, bytes memory r) = _keeper(mc);
        assertFalse(ok, "the account let the multicall through");
        assertEq(bytes4(r), OilskinAccount.UnbudgetableSelector.selector);
        assertEq(IERC20(USDC).balanceOf(address(recv)), 0, "the keeper's contract holds no borrowed USDC");
        assertEq(IERC20(variableDebtUsdc).balanceOf(address(acct)), debtBefore, "the account took on no debt");
    }

    /// Bypass 2, fixed: an Aave withdraw paid to the keeper inside the multicall is refused.
    function test_bypass_withdrawToKeeperThroughPoolMulticall() public {
        bytes[] memory inner = new bytes[](1);
        inner[0] = abi.encodeWithSignature("withdraw(address,uint256,address)", WETH, 1 ether, keeper);
        bytes memory mc = abi.encodeWithSignature("multicall(bytes[])", inner);
        _grant(bytes4(mc));
        (bool ok, bytes memory r) = _keeper(mc);
        assertFalse(ok, "the account let the multicall through");
        assertEq(bytes4(r), OilskinAccount.UnbudgetableSelector.selector);
        assertEq(IERC20(WETH).balanceOf(keeper), 0, "none of the account's collateral reached the keeper");
    }

    /// Control: the pool's multicall is real and runs as the account — the OWNER's own multicall withdraw goes through.
    function test_control_ownerMulticallWithdrawRuns() public {
        bytes[] memory inner = new bytes[](1);
        inner[0] = abi.encodeWithSignature("withdraw(address,uint256,address)", WETH, 1 ether, address(acct));
        vm.prank(alice);
        acct.exec(POOL, 0, abi.encodeWithSignature("multicall(bytes[])", inner));
        assertEq(IERC20(WETH).balanceOf(address(acct)), 1 ether, "the owner's batch ran with the account as caller");
    }
}
