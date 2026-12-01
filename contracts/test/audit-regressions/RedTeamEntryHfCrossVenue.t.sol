// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// RT-20261126-19 (red team, 2026-11-26). Attacker: none needed — the owner's own second open on a
/// different venue. The router keeps ONE entry health factor (HF) per account (`entryHfWad`), and the
/// keeper derives one ladder from it and runs that ladder against the account's WORST venue. But the
/// router writes the record from the entry venue only (`_supplyAndBorrow`), and re-records it on an
/// owner unwind from that asset's venues only (`_rerecordEntryHf` over `_exitVenues(asset)`), writing 0
/// when those venues hold no debt. With disjoint venue lists (production: cbBTC/WETH on Aave, cbZEC on
/// the guarded Morpho venue) an ordinary second open records a far higher entry than the worst book
/// (the keeper then de-risks the first position at the HF its owner chose), and closing one asset's book
/// clears the record while the other still owes (the keeper falls back to the floor's ladder).
/// Passing = the attack fails: the record never sits above the account's worst book, and is not cleared
/// while any book owes.

import {RedTeamBase} from "../redteam/RedTeamBase.sol";
import {StrategyRouter} from "../../src/router/StrategyRouter.sol";
import {MorphoBlueVenue} from "../../src/venues/MorphoBlueVenue.sol";
import {IMorphoBlue, MarketParams} from "../../src/interfaces/IMorphoBlue.sol";
import {ICollateralRegistry} from "../../src/interfaces/ICollateralRegistry.sol";
import {MockERC20} from "../mocks/MockERC20.sol";
import {MockMorphoOracle} from "../mocks/MockMorpho.sol";

contract RedTeamEntryHfCrossVenueTest is RedTeamBase {
    MockERC20 zec;
    MorphoBlueVenue zecVenue;

    uint256 constant ZEC_IN = 10e8; // 10 ZEC-like at $400
    uint256 constant ZEC_BORROW = 1_333e6; // HF ≈ 4,000 × 0.86 / 1,333 ≈ 2.58

    function setUp() public override {
        super.setUp();
        // A collateral served by its own Morpho venue, as production registers cbZEC at the guarded
        // Morpho venue while cbBTC and WETH stay on Aave (Deploy.s.sol): the venue lists are disjoint.
        zec = new MockERC20("ZEC-like", "ZEC", 8);
        MockMorphoOracle o = new MockMorphoOracle(_morphoPrice36(400e8, 8));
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

    /// cbBTC borrow (USDC, 6 decimals) that lands the Aave book at `hfWad`.
    function _cbbtcBorrowFor(uint256 hfWad) internal pure returns (uint256) {
        return (PRICE_CBBTC_E8 / 100) * CBBTC_LT / 10_000 * 1e18 / hfWad;
    }

    function test_openOnASecondVenue_neverRecordsAnEntryAboveTheWorstBook() public {
        _open(address(cbbtc), COLLATERAL, _cbbtcBorrowFor(1.40e18), 0);
        uint256 aaveHf = aaveVenue.healthFactor(address(acct));
        assertApproxEqRel(router.entryHfWad(address(acct)), aaveHf, 1e15, "control: first open records its HF");

        _open(address(zec), ZEC_IN, ZEC_BORROW, 1);
        uint256 zecHf = zecVenue.healthFactor(address(acct));
        assertGt(zecHf, 2.5e18, "control: the second book sits far above the first");
        assertEq(aaveVenue.healthFactor(address(acct)), aaveHf, "control: the Aave book did not move");

        assertLe(
            router.entryHfWad(address(acct)),
            aaveVenue.healthFactor(address(acct)),
            "a second open on another venue recorded an entry HF above the account's worst book: the keeper de-risks the first position at the HF its owner chose"
        );
    }

    function test_closingOneAssetsBook_doesNotClearTheRecordWhileAnotherBookOwes() public {
        _open(address(cbbtc), COLLATERAL, _cbbtcBorrowFor(1.55e18), 0);
        _open(address(zec), ZEC_IN, ZEC_BORROW, 1);

        // The owner closes the ZEC book in full; the cbBTC book on Aave keeps all its debt.
        _ownerExec(
            address(router),
            abi.encodeCall(
                StrategyRouter.unwind,
                (_unwindP(address(zec), new uint256[](0), type(uint256).max, type(uint256).max))
            )
        );
        assertEq(zecVenue.debt(address(acct), address(usdc)), 0, "control: the ZEC book is closed");
        assertGt(aaveVenue.debt(address(acct), address(usdc)), 0, "control: the Aave book still owes");

        assertGt(
            router.entryHfWad(address(acct)),
            0,
            "closing one asset's book cleared the entry record while another book owes: the keeper falls back to the floor's ladder"
        );
        assertApproxEqRel(
            router.entryHfWad(address(acct)),
            aaveVenue.healthFactor(address(acct)),
            1e15,
            "the entry record does not describe the book that still owes"
        );
    }
}
