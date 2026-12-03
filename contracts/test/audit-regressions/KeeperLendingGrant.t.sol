// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {RedTeamBase} from "../redteam/RedTeamBase.sol";
import {OilskinAccount} from "../../src/account/OilskinAccount.sol";
import {Call} from "../../src/interfaces/IOilskinAccount.sol";
import {MarketParams} from "../../src/interfaces/IMorphoBlue.sol";

/// @notice RT-20261129-60 (Suspected, red team 2026-11-29). The account's fail-closed keeper list covered token movers
///         only, and `grant` accepts any target: a grant aimed straight at a lending protocol (one the product never
///         issues — a phished or tampered grant screen) let a keeper take on debt for the account without the venues'
///         keeper check or the entry floor, with the borrowed USDC sent to the keeper (Morpho `borrow` receiver, Aave
///         `flashLoan` receiver), hand the account's borrowing power to another key (Morpho `setAuthorization`, Aave
///         `approveDelegation`), or pay the account's collateral out to the keeper (Aave `withdraw` / Morpho
///         `withdrawCollateral` with the keeper as receiver). None moves a token the budget reads.
///         Fix: the account refuses those calls on the keeper path (`UnbudgetableSelector`), and lets a lending
///         withdrawal through only when it pays the account. The owner path is untouched.
/// Stand-in for Aave v3's L2Pool on Base (pool 0xA238Dd80C259a72e81d7e4664a9801593F98d1c5, whose implementation carries
/// `borrow(bytes32)`, read 2026-12-03): the compact borrow puts the debt on msg.sender, the account.
contract MockL2PoolBorrow {
    mapping(address => uint256) public debtOf;

    function borrow(bytes32 args) external {
        debtOf[msg.sender] += uint256(uint128(uint256(args) >> 16));
    }
}

/// Stand-in for the pool's `multicall(bytes[])` (on Base's Aave pool implementation 0xf248dd0adb01e78043e8a423b8504c8129f11918,
/// read 2026-12-03): each inner call is a delegatecall to the pool itself, so msg.sender stays the account.
contract MockL2PoolMulticall is MockL2PoolBorrow {
    function multicall(bytes[] calldata data) external returns (bytes[] memory results) {
        results = new bytes[](data.length);
        for (uint256 i = 0; i < data.length; i++) {
            (bool ok, bytes memory r) = address(this).delegatecall(data[i]);
            require(ok, "inner call failed");
            results[i] = r;
        }
    }
}

contract KeeperLendingGrantTest is RedTeamBase {
    MarketParams mp;

    function setUp() public override {
        super.setUp();
        _openBorrowOnly(1); // 1 cbBTC on Aave, 10,000 USDC owed: borrowing power left to steal
        mp = MarketParams({
            loanToken: address(usdc),
            collateralToken: address(cbbtc),
            oracle: address(morphoOracleCbbtc),
            irm: address(morphoIrm),
            lltv: MORPHO_LLTV_WAD
        });
        // The account also holds collateral on Morpho Blue, supplied by its owner.
        cbbtc.mint(address(acct), COLLATERAL);
        _ownerExecPlain(address(cbbtc), abi.encodeWithSignature("approve(address,uint256)", address(morpho), COLLATERAL));
        _ownerExecPlain(address(morpho), abi.encodeWithSignature(
            "supplyCollateral((address,address,address,address,uint256),uint256,address,bytes)", mp, COLLATERAL, address(acct), ""
        ));
    }

    /// The owner signs a plain grant on the lending protocol itself (the start the row assumes).
    function _grantRaw(address target, bytes memory data) internal {
        vm.prank(alice);
        acct.grant(keeper, _permPlain(target, bytes4(data), _limits1(address(usdc), 1), 0));
    }

    function _keeperCall(address target, bytes memory data) internal returns (bool ok, bytes4 sel) {
        _grantRaw(target, data);
        return _keeperTry(keeper, acct, _one(_call(target, data)));
    }

    function _refused(address target, bytes memory data, string memory what) internal {
        (bool ok, bytes4 sel) = _keeperCall(target, data);
        assertFalse(ok, what);
        assertEq(sel, OilskinAccount.UnbudgetableSelector.selector, what);
    }

    /// The row's proof: Morpho `borrow` on behalf of the account, receiver = the keeper.
    function test_RT60_keeperCannotBorrowOnMorphoToItself() public {
        uint256 keeperBefore = usdc.balanceOf(keeper);
        _refused(
            address(morpho),
            abi.encodeWithSignature(
                "borrow((address,address,address,address,uint256),uint256,uint256,address,address)",
                mp, 20_000e6, 0, address(acct), keeper
            ),
            "a keeper borrowed on Morpho for the account and took the USDC"
        );
        assertEq(usdc.balanceOf(keeper), keeperBefore, "the keeper holds no borrowed USDC");
        (, uint128 borrowShares,) = morpho.position(morphoIdCbbtc, address(acct));
        assertEq(borrowShares, 0, "the account took on no Morpho debt");
    }

    function test_RT60_keeperCannotBorrowOnAave() public {
        uint256 debtBefore = aave.debtOf(address(acct), address(usdc));
        _refused(
            address(aave),
            abi.encodeWithSignature("borrow(address,uint256,uint256,uint16,address)", address(usdc), 5_000e6, 2, 0, address(acct)),
            "a keeper borrowed on Aave for the account"
        );
        assertEq(aave.debtOf(address(acct), address(usdc)), debtBefore, "the account's Aave debt is unchanged");
    }

    /// Review of 916dcab: Base's Aave pool is an L2Pool, whose compact `borrow(bytes32)` borrows with
    /// onBehalfOf = msg.sender (the account): the same debt as the plain `borrow`, under another selector.
    function test_RT60_keeperCannotBorrowThroughTheL2PoolCompactSelector() public {
        MockL2PoolBorrow pool = new MockL2PoolBorrow();
        _refused(
            address(pool),
            abi.encodeWithSignature("borrow(bytes32)", bytes32(uint256(10_000e6) << 16)),
            "a keeper borrowed for the account through the L2Pool's compact borrow"
        );
        assertEq(pool.debtOf(address(acct)), 0, "the account took on no L2Pool debt");
    }

    function test_RT60_keeperCannotFlashLoanIntoDebt() public {
        address[] memory assets = new address[](1);
        assets[0] = address(usdc);
        uint256[] memory amounts = new uint256[](1);
        amounts[0] = 5_000e6;
        uint256[] memory modes = new uint256[](1);
        modes[0] = 2;
        _refused(
            address(aave),
            abi.encodeWithSignature(
                "flashLoan(address,address[],uint256[],uint256[],address,bytes,uint16)",
                keeper, assets, amounts, modes, address(acct), "", uint16(0)
            ),
            "a keeper flash-borrowed into debt on the account"
        );
    }

    function test_RT60_keeperCannotDelegateTheAccountsBorrowingPower() public {
        _refused(address(morpho), abi.encodeWithSignature("setAuthorization(address,bool)", keeper, true), "Morpho setAuthorization");
        // Aave's variable debt token: the selector is refused whatever the target.
        _refused(makeAddr("variableDebtUSDC"), abi.encodeWithSignature("approveDelegation(address,uint256)", keeper, 5_000e6), "Aave approveDelegation");
    }

    function test_RT60_keeperCannotWithdrawCollateralToItself() public {
        _refused(
            address(aave),
            abi.encodeWithSignature("withdraw(address,uint256,address)", address(cbbtc), 1e6, keeper),
            "Aave withdraw paid to the keeper"
        );
        _refused(
            address(morpho),
            abi.encodeWithSignature(
                "withdrawCollateral((address,address,address,address,uint256),uint256,address,address)",
                mp, 1e6, address(acct), keeper
            ),
            "Morpho withdrawCollateral paid to the keeper"
        );
        _refused(
            address(morpho),
            abi.encodeWithSignature(
                "withdraw((address,address,address,address,uint256),uint256,uint256,address,address)",
                mp, 1e6, 0, address(acct), keeper
            ),
            "Morpho withdraw paid to the keeper"
        );
        assertEq(cbbtc.balanceOf(keeper), 0, "no collateral reached the keeper");
    }

    /// Precision: a lending withdrawal that pays the ACCOUNT is not refused by the account (what the grant allows is the
    /// owner's choice, as before); a short receiver word fails closed.
    function test_control_withdrawToTheAccountPasses_shortCalldataFailsClosed() public {
        uint256 before = cbbtc.balanceOf(address(acct));
        (bool ok,) = _keeperCall(address(aave), abi.encodeWithSignature("withdraw(address,uint256,address)", address(cbbtc), 1e6, address(acct)));
        assertTrue(ok, "a withdrawal into the account goes through");
        assertEq(cbbtc.balanceOf(address(acct)), before + 1e6);
        bytes memory short_ = abi.encodePacked(bytes4(keccak256("withdraw(address,uint256,address)")), bytes32(uint256(uint160(address(cbbtc)))), uint256(1e6));
        (ok,) = _keeperTry(keeper, acct, _one(_call(address(aave), short_)));
        assertFalse(ok, "a withdrawal with no receiver word is refused");
    }

    /// Bypass of the first fix (triage 2026-12-02, proven on a Base fork by `test/fork/RedTeamRT60AaveMulticallBypass.t.sol`):
    /// the pool's `multicall(bytes[])` runs the refused borrow with the account still the caller, under another outer
    /// selector. Every batching shape is refused on the keeper path; the owner's own multicall still works.
    function test_RT60_keeperCannotWrapARefusedCallInAPoolMulticall() public {
        MockL2PoolMulticall pool = new MockL2PoolMulticall();
        bytes[] memory inner = new bytes[](1);
        inner[0] = abi.encodeWithSignature("borrow(bytes32)", bytes32(uint256(10_000e6) << 16));
        _refused(address(pool), abi.encodeWithSignature("multicall(bytes[])", inner), "multicall(bytes[])");
        _refused(address(pool), abi.encodeWithSignature("multicall(uint256,bytes[])", block.timestamp, inner), "multicall(uint256,bytes[])");
        _refused(address(pool), abi.encodeWithSignature("multicall(bytes32,bytes[])", bytes32(0), inner), "multicall(bytes32,bytes[])");
        assertEq(pool.debtOf(address(acct)), 0, "the account took on no debt through the batch");
        // Control: the batch is a real path to the debt (the owner's own call goes through).
        _ownerExecPlain(address(pool), abi.encodeWithSignature("multicall(bytes[])", inner));
        assertEq(pool.debtOf(address(acct)), 10_000e6, "control: the owner's multicall borrowed for the account");
    }

    /// Aave's position manager: an approved key may change the account's collateral flags and efficiency mode after any
    /// grant ends.
    function test_RT60_keeperCannotApproveAnAavePositionManager() public {
        _refused(address(aave), abi.encodeWithSignature("approvePositionManager(address,bool)", keeper, true), "Aave approvePositionManager");
    }

    /// The owner path is untouched: the owner may still borrow on Aave directly.
    function test_control_ownerStillBorrowsDirectly() public {
        uint256 debtBefore = aave.debtOf(address(acct), address(usdc));
        _ownerExecPlain(
            address(aave),
            abi.encodeWithSignature("borrow(address,uint256,uint256,uint16,address)", address(usdc), 1_000e6, 2, 0, address(acct))
        );
        assertEq(aave.debtOf(address(acct), address(usdc)), debtBefore + 1_000e6);
    }
}
