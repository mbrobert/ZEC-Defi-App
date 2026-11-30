// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Fixture} from "./Fixture.sol";
import {ICollateralVenue} from "../src/interfaces/ICollateralVenue.sol";
import {ICollateralRegistry} from "../src/interfaces/ICollateralRegistry.sol";
import {IChainlinkAggregator} from "../src/interfaces/IChainlinkAggregator.sol";
import {IAerodromeCLPool} from "../src/interfaces/IAerodromeCLPool.sol";
import {IMorphoBlue, IMorphoOracle, MarketParams} from "../src/interfaces/IMorphoBlue.sol";
import {ChainlinkOracleAdapter} from "../src/oracle/ChainlinkOracleAdapter.sol";
import {GuardedMorphoBlueVenue} from "../src/venues/GuardedMorphoBlueVenue.sol";
import {MorphoBlueVenue} from "../src/venues/MorphoBlueVenue.sol";
import {StrategyRouter} from "../src/router/StrategyRouter.sol";
import {PriceBand} from "../src/interfaces/ILpVenue.sol";
import {MockChainlinkFeed} from "./mocks/MockChainlinkFeed.sol";
import {MockSequencerUptimeFeed} from "./mocks/MockSequencerUptimeFeed.sol";
import {MockMorphoOracle} from "./mocks/MockMorpho.sol";

/// The cbZEC/USDC market on Base has an oracle nobody can change: it prices ZEC, not cbZEC, and it
/// does not check its price's age (VERIFIED-BASE-FACTS Addendum 20). `GuardedMorphoBlueVenue` puts a
/// second, stricter read in front of every ENTRY and leaves every exit alone. These tests prove
/// both halves. The numbers here (one hour, 3 %, 1 %) are test inputs, not the deployment's.
contract GuardedMorphoBlueVenueTest is Fixture {
    uint256 constant MAX_AGE = 3600;
    uint256 constant MAX_PEG_DEV_BPS = 300;
    uint32 constant TWAP_WINDOW = 1800;
    uint256 constant MAX_GAP_BPS = 100;
    uint256 constant CBZEC_LLTV_WAD = 0.625e18; // the live market's LLTV (Addendum 18)
    uint256 constant TEN_CBZEC = 10e8;

    MockChainlinkFeed zecFeed;
    ChainlinkOracleAdapter guard;
    MockMorphoOracle marketOracle;
    GuardedMorphoBlueVenue venue;
    bytes32 idCbzec;

    function setUp() public override {
        super.setUp();
        zecFeed = new MockChainlinkFeed(18, "ZEC / USD");
        // Base's sequencer, up and long settled (the adapter now refuses a price while it is down or just back).
        MockSequencerUptimeFeed seq = new MockSequencerUptimeFeed();
        seq.setStatus(0, block.timestamp);
        vm.warp(block.timestamp + 2 hours); // past the grace period below: the fixture's clock starts at 1
        guard = new ChainlinkOracleAdapter(
            IChainlinkAggregator(address(zecFeed)),
            IAerodromeCLPool(address(poolCbzecUsdc)),
            address(cbzec),
            address(usdc),
            MAX_AGE,
            MAX_PEG_DEV_BPS,
            TWAP_WINDOW,
            IChainlinkAggregator(address(seq)),
            3600 // Chainlink's worked example; the deploy-time grace period is still the founder's (backlog D-1)
        );
        poolCbzecUsdc.setTwapTick(TICK_CBZEC_USDC);
        _freshFeedAtPoolPrice();
        marketOracle = new MockMorphoOracle(guard.price());

        MarketParams memory mp = MarketParams({
            loanToken: address(usdc),
            collateralToken: address(cbzec),
            oracle: address(marketOracle),
            irm: address(morphoIrm),
            lltv: CBZEC_LLTV_WAD
        });
        idCbzec = morpho.createMarket(mp);
        usdc.mint(morphoLender, 5_000_000e6);
        vm.prank(morphoLender);
        morpho.supply(mp, 5_000_000e6, 0, morphoLender, "");

        bytes32[] memory ids = new bytes32[](2);
        ids[0] = morphoIdCbbtc;
        ids[1] = idCbzec;
        venue = new GuardedMorphoBlueVenue(
            IMorphoBlue(address(morpho)),
            ICollateralRegistry(address(registry)),
            address(usdc),
            ids,
            _one(address(cbzec)),
            _oneGuard(IMorphoOracle(address(guard))),
            MAX_GAP_BPS
        );

        // cbZEC is registered at Aave, disabled. Point it at the guarded venue through the
        // registry's timelock and switch it on, as the founder would.
        address feedRef = registry.config(address(cbzec)).priceFeed;
        vm.prank(registryOwner);
        registry.proposeVenue(address(cbzec), address(venue), feedRef);
        vm.warp(block.timestamp + REGISTRY_TIMELOCK);
        vm.startPrank(registryOwner);
        registry.acceptVenue(address(cbzec));
        registry.setEnabled(address(cbzec), true, "");
        vm.stopPrank();
        _freshFeedAtPoolPrice(); // the timelock wait aged the feed

        cbzec.mint(address(acct), 100e8);
    }

    function _one(address a) internal pure returns (address[] memory arr) {
        arr = new address[](1);
        arr[0] = a;
    }

    function _oneGuard(IMorphoOracle g) internal pure returns (IMorphoOracle[] memory arr) {
        arr = new IMorphoOracle[](1);
        arr[0] = g;
    }

    /// The ZEC feed answers what the cbZEC pool's average says, stamped now: fresh and on peg.
    function _freshFeedAtPoolPrice() internal {
        zecFeed.setAnswer(int256(guard.twapPriceE8() * 1e10), block.timestamp);
    }

    /// Next up 22: the guarded venue inherits Morpho's `withdraw`, and its keeper refusal with it.
    function test_keeperDirectVenueWithdraw_refused() public {
        _supply(10e8);
        uint256 wallet = cbzec.balanceOf(address(acct));
        vm.prank(alice);
        acct.grant(keeper, _perm(address(venue), ICollateralVenue.withdraw.selector, _limits1(address(cbzec), 1), 0));
        vm.prank(keeper);
        (bool ok, bytes memory ret) = address(acct).call(
            abi.encodeCall(acct.execAsKeeper, (_one(_call(address(venue), abi.encodeCall(ICollateralVenue.withdraw, (address(cbzec), 10e8))))))
        );
        assertFalse(ok, "a keeper withdrew cbZEC straight from the guarded venue");
        assertEq(ret, abi.encodeWithSelector(bytes4(keccak256("KeeperCannotWithdraw(address)")), address(acct)));
        assertEq(cbzec.balanceOf(address(acct)), wallet);
        assertEq(cbzec.balanceOf(keeper), 0);
    }

    function _supply(uint256 amount) internal {
        _ownerExec(address(venue), abi.encodeCall(ICollateralVenue.supply, (address(cbzec), amount)));
    }

    function _borrowAgainst(uint256 amount) internal {
        _ownerExec(
            address(venue), abi.encodeCall(ICollateralVenue.borrowAgainst, (address(cbzec), address(usdc), amount))
        );
    }

    function _expectEntryRefused(bytes4 selector, bytes memory data) internal {
        vm.prank(alice);
        vm.expectPartialRevert(selector);
        acct.execWithCallback(address(venue), 0, data);
    }

    function _supplyData() internal view returns (bytes memory) {
        return abi.encodeCall(ICollateralVenue.supply, (address(cbzec), 1e8));
    }

    function _borrowAgainstData() internal view returns (bytes memory) {
        return abi.encodeCall(ICollateralVenue.borrowAgainst, (address(cbzec), address(usdc), 100e6));
    }

    function _borrowData() internal view returns (bytes memory) {
        return abi.encodeCall(ICollateralVenue.borrow, (address(usdc), 100e6));
    }

    function _assertExitsStillWork() internal {
        usdc.mint(address(acct), 10e6); // interest accrued while the test waited
        _ownerExec(address(venue), abi.encodeCall(ICollateralVenue.repay, (address(usdc), type(uint256).max)));
        assertEq(venue.debt(address(acct), address(usdc)), 0, "a tripped guard must not block a repay");
        _ownerExec(address(venue), abi.encodeCall(ICollateralVenue.withdraw, (address(cbzec), type(uint256).max)));
        assertEq(venue.collateral(address(acct), address(cbzec)), 0, "a tripped guard must not block a withdrawal");
        assertEq(cbzec.balanceOf(address(acct)), 100e8, "the collateral is back in the account");
    }

    // ------------------------------------------------------------ construction

    function test_constructorBindsTheGuardToItsCollateralOnly() public view {
        assertEq(venue.entryGuardOf(address(cbzec)), address(guard));
        assertEq(venue.entryGuardOf(address(cbbtc)), address(0), "cbBTC has a market here and no guard");
        assertEq(venue.MAX_ORACLE_GAP_BPS(), MAX_GAP_BPS);
        assertEq(venue.marketIdOf(address(cbzec)), idCbzec);
    }

    function test_constructorRefusesABadGuardList() public {
        bytes32[] memory ids = new bytes32[](1);
        ids[0] = idCbzec;
        IMorphoBlue m = IMorphoBlue(address(morpho));
        ICollateralRegistry r = ICollateralRegistry(address(registry));
        IMorphoOracle g = IMorphoOracle(address(guard));

        vm.expectRevert(GuardedMorphoBlueVenue.InvalidGuardConfig.selector);
        new GuardedMorphoBlueVenue(m, r, address(usdc), ids, new address[](0), _oneGuard(g), MAX_GAP_BPS);
        vm.expectRevert(GuardedMorphoBlueVenue.InvalidGuardConfig.selector);
        new GuardedMorphoBlueVenue(m, r, address(usdc), ids, _one(address(cbzec)), _oneGuard(g), 0);
        vm.expectRevert(GuardedMorphoBlueVenue.InvalidGuardConfig.selector);
        new GuardedMorphoBlueVenue(m, r, address(usdc), ids, _one(address(cbzec)), _oneGuard(g), 10_000);
        vm.expectRevert(MorphoBlueVenue.ZeroAddress.selector);
        new GuardedMorphoBlueVenue(
            m, r, address(usdc), ids, _one(address(cbzec)), _oneGuard(IMorphoOracle(address(0))), MAX_GAP_BPS
        );
        vm.expectRevert(abi.encodeWithSelector(GuardedMorphoBlueVenue.GuardWithoutMarket.selector, address(weth)));
        new GuardedMorphoBlueVenue(m, r, address(usdc), ids, _one(address(weth)), _oneGuard(g), MAX_GAP_BPS);

        address[] memory twice = new address[](2);
        twice[0] = address(cbzec);
        twice[1] = address(cbzec);
        IMorphoOracle[] memory guards = new IMorphoOracle[](2);
        guards[0] = g;
        guards[1] = g;
        vm.expectRevert(abi.encodeWithSelector(GuardedMorphoBlueVenue.DuplicateGuard.selector, address(cbzec)));
        new GuardedMorphoBlueVenue(m, r, address(usdc), ids, twice, guards, MAX_GAP_BPS);
    }

    // ------------------------------------------------------------------ entry

    function test_aFreshOnPegPriceLetsTheEntryThrough() public {
        venue.checkEntry(address(cbzec));
        _supply(TEN_CBZEC);
        _borrowAgainst(3_000e6);
        assertEq(venue.collateral(address(acct), address(cbzec)), TEN_CBZEC);
        assertEq(venue.debt(address(acct), address(usdc)), 3_000e6);
        assertEq(usdc.balanceOf(address(acct)), 3_000e6);
        _ownerExec(address(venue), _borrowData()); // the "borrow against what is here" path too
        assertEq(venue.debt(address(acct), address(usdc)), 3_100e6);
    }

    function test_aStaleFeedRefusesEveryEntryAndNoExit() public {
        _supply(TEN_CBZEC);
        _borrowAgainst(3_000e6);
        vm.warp(block.timestamp + MAX_AGE + 1);

        vm.expectPartialRevert(ChainlinkOracleAdapter.StalePrice.selector);
        venue.checkEntry(address(cbzec));
        _expectEntryRefused(ChainlinkOracleAdapter.StalePrice.selector, _supplyData());
        _expectEntryRefused(ChainlinkOracleAdapter.StalePrice.selector, _borrowAgainstData());
        _expectEntryRefused(ChainlinkOracleAdapter.StalePrice.selector, _borrowData());
        _assertExitsStillWork();

        _freshFeedAtPoolPrice();
        _supply(1e8); // one fresh round and the door opens again
    }

    function test_aBrokenPegRefusesEveryEntryAndNoExit() public {
        _supply(TEN_CBZEC);
        _borrowAgainst(3_000e6);
        // cbZEC trades about 5 % under ZEC on the pool: 500 ticks, beyond the guard's 3 %.
        poolCbzecUsdc.setTwapTick(TICK_CBZEC_USDC - 500);

        vm.expectPartialRevert(ChainlinkOracleAdapter.PegBreak.selector);
        venue.checkEntry(address(cbzec));
        _expectEntryRefused(ChainlinkOracleAdapter.PegBreak.selector, _supplyData());
        _expectEntryRefused(ChainlinkOracleAdapter.PegBreak.selector, _borrowAgainstData());
        _expectEntryRefused(ChainlinkOracleAdapter.PegBreak.selector, _borrowData());
        _assertExitsStillWork();
    }

    /// Next up 1b: the dashboard's borrow-only Close, at router level — `unwind` with no position ids repays the cbZEC
    /// loan from the account's USDC and takes the cbZEC back through the guarded venue even with its guard tripped,
    /// then `sweep` moves both to the owner. Entries stay refused; the owner's exit never is.
    function test_routerCloseOfACbzecHold_worksWithTheGuardTripped() public {
        _supply(TEN_CBZEC);
        _borrowAgainst(3_000e6);
        poolCbzecUsdc.setTwapTick(TICK_CBZEC_USDC - 500); // a broken peg: every entry refused
        vm.expectPartialRevert(ChainlinkOracleAdapter.PegBreak.selector);
        venue.checkEntry(address(cbzec));

        usdc.mint(address(acct), 10e6); // the top-up step: interest accrued while the test waited
        StrategyRouter.UnwindParams memory u;
        u.collateralAsset = address(cbzec);
        u.positionIds = new uint256[](0);
        u.band = PriceBand({minSqrtPriceX96: 0, maxSqrtPriceX96: 0});
        u.repayAmount = type(uint256).max;
        u.withdrawAmount = type(uint256).max;
        u.deadline = block.timestamp + 10 minutes;
        _ownerExec(address(router), abi.encodeCall(StrategyRouter.unwind, (u)));
        assertEq(venue.debt(address(acct), address(usdc)), 0, "repaid in full");
        assertEq(venue.collateral(address(acct), address(cbzec)), 0, "the collateral left the venue");

        address[] memory tokens = new address[](2);
        tokens[0] = address(cbzec);
        tokens[1] = address(usdc);
        _ownerExec(address(router), abi.encodeCall(StrategyRouter.sweep, (tokens)));
        assertEq(cbzec.balanceOf(alice), 100e8, "the cbZEC is in the owner's wallet");
        assertEq(cbzec.balanceOf(address(acct)), 0);
    }

    function test_aMarketOracleThatHasMovedAwayRefusesEveryEntryAndNoExit() public {
        _supply(TEN_CBZEC);
        _borrowAgainst(3_000e6);
        // The market's own feed is repointed, or stalls while ZEC moves: it now reads 3 % high.
        marketOracle.setPrice((guard.price() * 103) / 100);

        vm.expectPartialRevert(GuardedMorphoBlueVenue.MarketOracleDiverges.selector);
        venue.checkEntry(address(cbzec));
        _expectEntryRefused(GuardedMorphoBlueVenue.MarketOracleDiverges.selector, _supplyData());
        _expectEntryRefused(GuardedMorphoBlueVenue.MarketOracleDiverges.selector, _borrowAgainstData());
        _assertExitsStillWork();

        // Inside the gap it passes: 0.5 % against a 1 % bound, in either direction.
        marketOracle.setPrice((guard.price() * 995) / 1000);
        venue.checkEntry(address(cbzec));
        marketOracle.setPrice((guard.price() * 1005) / 1000);
        venue.checkEntry(address(cbzec));
    }

    function test_aCollateralWithNoGuardIsNotGatedByAnotherOnesGuard() public {
        vm.warp(block.timestamp + MAX_AGE + 1); // the ZEC feed is stale
        venue.checkEntry(address(cbbtc)); // cbBTC's market has no guard: nothing is read
    }

    /// Next up 126, on the mainnet shape: this venue also serves a cbBTC market the registry routes to Aave. A
    /// stranger's cbBTC donated into the account's cbBTC market here must not pull the cbZEC holder's next
    /// no-collateral borrow into it (unguarded by the cbZEC entry guard, and a book the keeper cannot unwind).
    function test_126_donatedCbbtcMarketOnTheGuardedVenueIsNeverBorrowedIn() public {
        cbbtc.mint(bob, 10e8);
        vm.startPrank(bob);
        cbbtc.approve(address(morpho), type(uint256).max);
        morpho.supplyCollateral(venue.marketParamsOf(address(cbbtc)), 10e8, address(acct), "");
        vm.stopPrank();
        _supply(10e8);
        _ownerExec(address(venue), _borrowData());
        (, uint128 inCbzec,) = morpho.position(idCbzec, address(acct));
        (, uint128 inCbbtc,) = morpho.position(morphoIdCbbtc, address(acct));
        assertGt(inCbzec, 0, "the borrow went to the cbZEC market the registry offers here");
        assertEq(inCbbtc, 0, "never into the donated cbBTC market");
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(MorphoBlueVenue.AssetNotOffered.selector, address(cbbtc), address(venue)));
        acct.execWithCallback(address(venue), 0, abi.encodeCall(ICollateralVenue.borrowAgainst, (address(cbbtc), address(usdc), 100e6)));
    }
}
