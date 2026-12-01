// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// Next up 36 / RT-20261126-19: the entry record is the account's WORST book across every venue any registered asset
/// names now or ever did — the book the keeper's ladder runs on. The red team's two proofs are
/// `RedTeamEntryHfCrossVenue.t.sol`; these are the cases its write-up adds (a venue switch with the old venue still
/// owing; both books closed) and the one the fix itself creates (the walk now reads every venue, so a venue of an
/// unrelated asset that answers junk must not lock an owner's exit).

import {RedTeamBase} from "../redteam/RedTeamBase.sol";
import {StrategyRouter} from "../../src/router/StrategyRouter.sol";
import {MorphoBlueVenue} from "../../src/venues/MorphoBlueVenue.sol";
import {IMorphoBlue, MarketParams} from "../../src/interfaces/IMorphoBlue.sol";
import {ICollateralRegistry} from "../../src/interfaces/ICollateralRegistry.sol";
import {MockERC20} from "../mocks/MockERC20.sol";
import {MockMorphoOracle} from "../mocks/MockMorpho.sol";

/// Answers every call with one byte: a `try` on it fails to decode OUTSIDE the try and reverts the caller.
contract JunkVenue {
    fallback() external {
        assembly {
            mstore(0, 0)
            return(0, 1)
        }
    }
}

contract EntryHfAccountWideTest is RedTeamBase {
    MockERC20 zec;
    MorphoBlueVenue zecVenue;
    MockMorphoOracle zecOracle;

    uint256 constant ZEC_IN = 10e8; // 10 ZEC-like at $400
    uint256 constant ZEC_BORROW = 1_333e6; // HF ≈ 4,000 × 0.86 / 1,333 ≈ 2.58

    function setUp() public override {
        super.setUp();
        // The same second venue as the red team's proof: a collateral on its own Morpho venue, disjoint from Aave.
        zec = new MockERC20("ZEC-like", "ZEC", 8);
        MockMorphoOracle o = new MockMorphoOracle(_morphoPrice36(400e8, 8));
        zecOracle = o;
        MarketParams memory mp = MarketParams({
            loanToken: address(usdc),
            collateralToken: address(zec),
            oracle: address(o),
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

    function _min(uint256 a, uint256 b) internal pure returns (uint256) {
        return a < b ? a : b;
    }

    /// The write-up's variant: one asset switches venue (propose → timelock → accept) while the old venue still owes.
    /// A second open on the new venue records the old book, not the new one; an owner repay re-records the worst of
    /// both.
    function test_aVenueSwitchWithTheOldVenueOwing_recordsTheWorstOfBoth() public {
        _open(address(cbbtc), COLLATERAL, _cbbtcBorrowFor(1.40e18), 0);
        uint256 aaveHf = aaveVenue.healthFactor(address(acct));
        _switchToMorpho(address(cbbtc));

        _open(address(cbbtc), COLLATERAL, 26_000e6, 1); // HF ≈ 79,594 × 0.86 / 26,000 ≈ 2.63 on Morpho
        assertGt(morphoVenue.healthFactor(address(acct)), 2.5e18, "control: the new book sits far above the old");
        assertEq(aaveVenue.healthFactor(address(acct)), aaveHf, "control: the old Aave book did not move");
        assertApproxEqRel(router.entryHfWad(address(acct)), aaveHf, 1e15, "the open recorded the new venue's book");

        // An owner's partial repay goes to the worst book first and re-records over BOTH venues.
        _ownerExec(
            address(router),
            abi.encodeCall(StrategyRouter.unwind, (_unwindP(address(cbbtc), new uint256[](0), 1_000e6, 0)))
        );
        assertEq(
            router.entryHfWad(address(acct)),
            _min(aaveVenue.healthFactor(address(acct)), morphoVenue.healthFactor(address(acct))),
            "the re-record is not the worst of the asset's two books"
        );
    }

    /// The record clears only when no venue anywhere owes: one book closed keeps it on the other, both closed clear it.
    function test_closingBothBooks_clearsTheRecord() public {
        _open(address(cbbtc), COLLATERAL, _cbbtcBorrowFor(1.55e18), 0);
        _open(address(zec), ZEC_IN, ZEC_BORROW, 1);
        uint256[] memory none = new uint256[](0);

        _ownerExec(
            address(router),
            abi.encodeCall(StrategyRouter.unwind, (_unwindP(address(cbbtc), none, type(uint256).max, type(uint256).max)))
        );
        assertEq(aaveVenue.debt(address(acct), address(usdc)), 0, "control: the Aave book is closed");
        assertEq(
            router.entryHfWad(address(acct)),
            zecVenue.healthFactor(address(acct)),
            "with the Aave book closed the record is the book that still owes"
        );

        _ownerExec(
            address(router),
            abi.encodeCall(StrategyRouter.unwind, (_unwindP(address(zec), none, type(uint256).max, type(uint256).max)))
        );
        assertEq(router.entryHfWad(address(acct)), 0, "nothing owes anywhere: the record clears");
    }

    /// The fix reads every registered asset's venues inside the OWNER's unwind and every open. A venue of an
    /// unrelated asset that answers one byte must not lock either: its reading is skipped, not decoded.
    function test_aJunkVenueOfAnUnrelatedAsset_locksNeitherTheOpenNorTheOwnersExit() public {
        MockERC20 other = new MockERC20("Other", "OTH", 18);
        JunkVenue junk = new JunkVenue();
        vm.prank(registryOwner);
        registry.register(address(other), address(junk), makeAddr("feed-other"), false, "");
        vm.warp(block.timestamp + REGISTRY_TIMELOCK + 1);
        assertEq(registry.venueOf(address(other)), address(junk), "control: the junk venue is live in the registry");

        _open(address(cbbtc), COLLATERAL, _cbbtcBorrowFor(1.40e18), 0);
        _open(address(zec), ZEC_IN, ZEC_BORROW, 1);
        assertApproxEqRel(
            router.entryHfWad(address(acct)), aaveVenue.healthFactor(address(acct)), 1e15, "the record is the worst book"
        );

        _ownerExec(
            address(router),
            abi.encodeCall(
                StrategyRouter.unwind,
                (_unwindP(address(zec), new uint256[](0), type(uint256).max, type(uint256).max))
            )
        );
        assertEq(zecVenue.debt(address(acct), address(usdc)), 0, "the owner's exit went through");
        assertApproxEqRel(
            router.entryHfWad(address(acct)), aaveVenue.healthFactor(address(acct)), 1e15, "the Aave book still owes"
        );
    }

    /// Review of Next up 36, M-2: a book that owes but cannot be read (its Morpho oracle reverts, so the venue reads
    /// HF 0) is not "nothing owes". Closing the OTHER book in full leaves the record as it was; clearing it would put
    /// the keeper on the floor's ladder for the ZEC book once its oracle reads again.
    function test_closingTheOtherBook_whileAnOwingBookIsUnreadable_keepsTheRecord() public {
        _open(address(cbbtc), COLLATERAL, _cbbtcBorrowFor(1.55e18), 0);
        _open(address(zec), ZEC_IN, ZEC_BORROW, 1);
        uint256 before = router.entryHfWad(address(acct));
        assertApproxEqRel(before, 1.55e18, 1e15, "control: the record is the Aave book");

        zecOracle.setRevert(true);
        assertEq(zecVenue.healthFactor(address(acct)), 0, "control: the ZEC book reads HF 0 while its oracle reverts");
        assertGt(zecVenue.debt(address(acct), address(usdc)), 0, "control: the ZEC book still owes");

        _ownerExec(
            address(router),
            abi.encodeCall(
                StrategyRouter.unwind,
                (_unwindP(address(cbbtc), new uint256[](0), type(uint256).max, type(uint256).max))
            )
        );
        assertEq(aaveVenue.debt(address(acct), address(usdc)), 0, "control: the Aave book is closed");
        assertEq(router.entryHfWad(address(acct)), before, "an unreadable owing book let the re-record clear the record");
    }
}
