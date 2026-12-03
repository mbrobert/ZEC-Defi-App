// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// RT-20261126-19 triage bypass (verifier, 2026-12-02). The fix (3c02784) makes every write of `entryHfWad` the
/// account's worst book via `_walkAccount`, which SKIPS a venue that owes but reads HF 0 (a reverting Morpho oracle:
/// `MorphoBlueVenue.healthFactor` answers 0). Review M-2 kept the record only when NOTHING readable owes. When one
/// readable book owes and another owing book is unreadable, the walk returns the readable book's HF and overwrites a
/// lower record: an open on the readable venue, or an owner repay on it, lifts the record above the unreadable book.
/// Once the oracle answers again the keeper's one ladder (judged on the worst venue) acts on that book at the HF its
/// owner chose — the row's own prize. Passing = the attack fails.

import {RedTeamBase} from "./RedTeamBase.sol";
import {StrategyRouter} from "../../src/router/StrategyRouter.sol";
import {MorphoBlueVenue} from "../../src/venues/MorphoBlueVenue.sol";
import {IMorphoBlue, MarketParams} from "../../src/interfaces/IMorphoBlue.sol";
import {ICollateralRegistry} from "../../src/interfaces/ICollateralRegistry.sol";
import {MockERC20} from "../mocks/MockERC20.sol";
import {MockMorphoOracle} from "../mocks/MockMorpho.sol";

contract RedTeamEntryHfUnreadableBookTest is RedTeamBase {
    MockERC20 zec;
    MorphoBlueVenue zecVenue;
    MockMorphoOracle zecOracle;

    uint256 constant ZEC_IN = 10e8; // 10 ZEC-like at $400
    uint256 constant ZEC_BORROW_140 = 2_457e6; // HF = 4,000 x 0.86 / 2,457 = 1.40

    function setUp() public override {
        super.setUp();
        zec = new MockERC20("ZEC-like", "ZEC", 8);
        zecOracle = new MockMorphoOracle(_morphoPrice36(400e8, 8));
        MarketParams memory mp = MarketParams({
            loanToken: address(usdc),
            collateralToken: address(zec),
            oracle: address(zecOracle),
            irm: address(morphoIrm),
            lltv: MORPHO_LLTV_WAD
        });
        bytes32 id = morpho.createMarket(mp);
        usdc.mint(morphoLender, 10_000_000e6);
        vm.prank(morphoLender);
        morpho.supply(mp, 10_000_000e6, 0, morphoLender, "");
        bytes32[] memory ids = new bytes32[](1);
        ids[0] = id;
        zecVenue = new MorphoBlueVenue(
            IMorphoBlue(address(morpho)), ICollateralRegistry(address(registry)), address(usdc), ids
        );
        vm.prank(registryOwner);
        registry.register(address(zec), address(zecVenue), makeAddr("feed-zec"), true, "");
        vm.warp(block.timestamp + REGISTRY_TIMELOCK + 1);
        zec.mint(alice, 100e8);
        vm.prank(alice);
        zec.approve(address(permit2), type(uint256).max);
    }

    function _open(address asset, uint256 amount, uint256 borrow, uint256 nonce) internal {
        StrategyRouter.BorrowOnlyParams memory p;
        p.collateralAsset = asset;
        p.collateralAmount = amount;
        p.permit = StrategyRouter.Permit2Pull({
            nonce: nonce,
            deadline: block.timestamp + 10 minutes,
            signature: _signPermit(asset, amount, nonce, block.timestamp + 10 minutes, address(acct))
        });
        p.borrowAmount = borrow;
        p.deadline = block.timestamp + 10 minutes;
        _ownerExec(address(router), abi.encodeCall(StrategyRouter.openBorrowOnly, (p)));
    }

    function _cbbtcBorrowFor(uint256 hfWad) internal pure returns (uint256) {
        return (PRICE_CBBTC_E8 / 100) * CBBTC_LT / 10_000 * 1e18 / hfWad;
    }

    /// Control: with every book readable the fix holds — a second open far above keeps the record on the 1.40 book.
    function test_control_readableBooks_secondOpenKeepsTheWorst() public {
        _open(address(zec), ZEC_IN, ZEC_BORROW_140, 0);
        _open(address(cbbtc), COLLATERAL, _cbbtcBorrowFor(2.5e18), 1);
        assertApproxEqRel(router.entryHfWad(address(acct)), zecVenue.healthFactor(address(acct)), 1e15, "control");
    }

    function test_openOnAnotherVenue_whileTheWorstBookIsUnreadable_doesNotLiftTheRecord() public {
        _open(address(zec), ZEC_IN, ZEC_BORROW_140, 0);
        uint256 zecHf = zecVenue.healthFactor(address(acct));
        assertApproxEqRel(router.entryHfWad(address(acct)), 1.40e18, 1e15, "control: the record is the ZEC book");

        zecOracle.setRevert(true);
        assertEq(zecVenue.healthFactor(address(acct)), 0, "control: the ZEC book reads HF 0 while its oracle reverts");
        assertGt(zecVenue.debt(address(acct), address(usdc)), 0, "control: the ZEC book still owes");

        _open(address(cbbtc), COLLATERAL, _cbbtcBorrowFor(2.5e18), 1);
        zecOracle.setRevert(false);
        assertEq(zecVenue.healthFactor(address(acct)), zecHf, "control: the ZEC book did not move");

        assertLe(
            router.entryHfWad(address(acct)),
            zecHf,
            "an open on another venue while the worst book was unreadable lifted the record above that book"
        );
    }

    function test_ownerRepayOnAnotherBook_whileTheWorstBookIsUnreadable_doesNotLiftTheRecord() public {
        _open(address(cbbtc), COLLATERAL, _cbbtcBorrowFor(2.5e18), 0);
        _open(address(zec), ZEC_IN, ZEC_BORROW_140, 1);
        uint256 zecHf = zecVenue.healthFactor(address(acct));
        assertApproxEqRel(router.entryHfWad(address(acct)), zecHf, 1e15, "control: the record is the ZEC book");

        zecOracle.setRevert(true);
        // The owner pays down a little of the Aave book; nothing about the ZEC book changes.
        _ownerExec(
            address(router),
            abi.encodeCall(StrategyRouter.unwind, (_unwindP(address(cbbtc), new uint256[](0), 100e6, 0)))
        );
        zecOracle.setRevert(false);
        assertEq(zecVenue.healthFactor(address(acct)), zecHf, "control: the ZEC book did not move");

        assertLe(
            router.entryHfWad(address(acct)),
            zecHf,
            "an owner repay on another book while the worst book was unreadable lifted the record above that book"
        );
    }
}
