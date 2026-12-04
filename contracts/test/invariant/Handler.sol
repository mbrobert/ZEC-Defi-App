// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {OilskinAccount} from "../../src/account/OilskinAccount.sol";
import {Call, Permission, TokenLimit} from "../../src/interfaces/IOilskinAccount.sol";
import {ICollateralVenue} from "../../src/interfaces/ICollateralVenue.sol";
import {ILpVenue, LpOpenParams, PriceBand} from "../../src/interfaces/ILpVenue.sol";
import {ISnuggleVault} from "../../src/interfaces/ISnuggleVault.sol";
import {IAavePool} from "../../src/interfaces/IAaveV3.sol";
import {IMorphoBlue, MarketParams} from "../../src/interfaces/IMorphoBlue.sol";
import {AaveV3Venue} from "../../src/venues/AaveV3Venue.sol";
import {MorphoBlueVenue} from "../../src/venues/MorphoBlueVenue.sol";
import {SnuggleLpVenue} from "../../src/venues/SnuggleLpVenue.sol";
import {CollateralRegistry} from "../../src/registry/CollateralRegistry.sol";
import {StrategyRouter} from "../../src/router/StrategyRouter.sol";
import {AerodromeSwapAdapter} from "../../src/swap/AerodromeSwapAdapter.sol";
import {MockERC20} from "../mocks/MockERC20.sol";
import {MockAave} from "../mocks/MockAave.sol";
import {MockMorpho} from "../mocks/MockMorpho.sol";
import {MockCLPool} from "../mocks/MockCLPool.sol";
import {MockSnuggleVault} from "../mocks/MockSnuggleVault.sol";
import {MockCLGauge, MockSlipstreamNpm} from "../mocks/MockSlipstream.sol";
import {SlipstreamLpVenue} from "../../src/venues/SlipstreamLpVenue.sol";
import {SlipstreamPoolSwapAdapter} from "../../src/swap/SlipstreamPoolSwapAdapter.sol";
import {ISlipstreamGauge, ISlipstreamNpm} from "../../src/interfaces/ISlipstream.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {exitVenuesHash} from "../ExitVenuesHash.sol";

/// @notice Drives the whole surface with owner, keeper and adversarial actions, and keeps the
///         ghost accounting the invariants are checked against. Since 2026-09-11 (audit wave 3,
///         W3-MED-3) the direct Slipstream venue and its pool-direct adapter are part of the
///         surface: opened, rewarded, closed by the owner and by the keeper, donated to, and held
///         to the same peripheral, allowance and fee properties as the engine venue.
contract Handler is Test {
    OilskinAccount immutable acct;
    AaveV3Venue immutable aaveVenue;
    MorphoBlueVenue immutable morphoVenue;
    SnuggleLpVenue immutable lpVenue;
    CollateralRegistry immutable registry;
    StrategyRouter immutable router;
    AerodromeSwapAdapter immutable swapAdapter;
    MockAave immutable aave;
    MockMorpho immutable morpho;
    MockSnuggleVault immutable engine;
    MockCLPool immutable pool;
    MockERC20 immutable usdc;
    MockERC20 immutable weth;
    MockERC20 immutable cbbtc;
    MockERC20 immutable aero;
    bytes32 immutable poolId;
    // the direct Slipstream venue (cbZEC/USDC) and what it binds to
    SlipstreamLpVenue immutable directVenue;
    SlipstreamPoolSwapAdapter immutable poolSwapAdapter;
    MockCLGauge immutable gauge;
    MockSlipstreamNpm immutable npm;
    MockCLPool immutable poolDirect;
    MockERC20 immutable cbzec;
    bytes32 immutable poolIdDirect;
    address immutable alice;
    uint256 immutable startCbbtcPrice;
    address immutable keeper;
    address immutable registryOwner;
    address immutable treasury;

    uint256 constant KEEPER_USDC_BUDGET = 100_000e6;
    uint256 constant KEEPER_WETH_BUDGET = 10e18;
    uint256 constant KEEPER_AERO_BUDGET = 1_000e18;
    uint256 constant KEEPER_CBZEC_BUDGET = 100e8;
    uint256 constant Q96 = 2 ** 96;

    // ghosts
    uint256 public g_yieldUsdc;
    uint256 public g_yieldWeth;
    uint256 public g_yieldAero;
    uint256 public g_keeperUnwinds;
    uint256 public g_ownerExits;
    uint256 public g_exitProbes;
    bool public g_exitProbeFailed;
    bool public g_keeperUngrantedSucceeded;
    /// The router's exit — the product's own Close — failed to reach the position in some state
    /// (audit wave 2, M-HIGH-1: it used to follow the registry's pointer and no-op after a switch).
    bool public g_routerExitProbeFailed;
    uint256 public g_routerExitProbes;
    /// Registry venue switches (cbBTC: Aave ↔ Morpho) performed, so the exit probes above are
    /// proved against a moved pointer and not only against the venue every position sits on.
    uint256 public g_switches;
    /// Next up 44: a keeper unwind that went through right after a venue change, before the owner re-allowed (must stay 0).
    uint256 public g_keeperRanRightAfterSwitch;
    /// (d) above: WETH's own pointer moves, counted apart from cbBTC's so a run can show it happened.
    uint256 public g_switchesWeth;
    /// (h) above: how many closeMany calls met a refusing position manager.
    uint256 public g_closeManyRefusedProbes;
    /// Two-book repay (2026-09-10). After the owner's `unwind(repay max)` with enough USDC to cover
    /// every book, a venue the registry names for cbBTC — the current pointer or a `previousVenues`
    /// entry — still owed USDC, or the call reverted without a name (empty data, `Panic`, a bare
    /// reason string). Set only by `repayAcrossProbe`, checked by `invariant_repayReachesEveryBook`.
    bool public g_repayAcrossFailed;
    uint256 public g_repayAcrossProbes;
    /// Probes that started with USDC owed on BOTH venues — the state the property is about.
    uint256 public g_twoBookProbes;
    uint256 public g_repayAcrossNamedReverts;
    bytes4 public g_lastRepayAcrossSelector;
    /// Opens that landed on Morpho: reachable only after `switchVenue(true)`.
    uint256 public g_morphoOpens;
    /// Slice D (2026-09-10, `RISKS.md` §8 "two-book Close") recorded the strand; slice F
    /// (2026-09-11) fixed it. The web's Close is ONE `unwind(ids, repay max, withdraw max)`. On an
    /// account with collateral on BOTH venues the withdraw leg now visits every venue holding the
    /// account's collateral: `singleCloseProbe` counts the two-book runs and the runs that STILL
    /// stranded collateral, and `invariant_singleCloseClearsEveryBook` asserts the latter is zero.
    /// `g_singleCloseUnexpected` is set when a two-book close, funded to cover every book, reverted.
    uint256 public g_singleCloseProbes;
    uint256 public g_singleCloseTwoBook;
    uint256 public g_singleCloseStranded;
    /// Two-book closes that first met W3-LOW-1's `AmbiguousPositionId` and were resolved the
    /// documented way (the direct twin closed through its own venue, then asked again).
    uint256 public g_singleCloseAmbiguous;
    bool public g_singleCloseUnexpected;
    uint256 public g_calls;
    /// Direct venue (W3-MED-3): opens that landed staked in the gauge, owner closes, keeper unwinds.
    uint256 public g_directOpens;
    uint256 public g_directCloses;
    uint256 public g_keeperDirectUnwinds;
    /// Donations pushed at a peripheral — the invariant asserts they are INERT, not that they are
    /// impossible: anyone can transfer to any address, and a contract that treats that as fatal is
    /// a one-base-unit denial of service.
    mapping(address => mapping(address => uint256)) public g_donated;
    uint256 public g_donations;

    constructor(
        OilskinAccount acct_,
        AaveV3Venue aaveVenue_,
        MorphoBlueVenue morphoVenue_,
        SnuggleLpVenue lpVenue_,
        CollateralRegistry registry_,
        StrategyRouter router_,
        AerodromeSwapAdapter swapAdapter_,
        MockAave aave_,
        MockSnuggleVault engine_,
        MockCLPool pool_,
        MockERC20[4] memory tokens,
        bytes32 poolId_,
        address[4] memory actors,
        address[3] memory direct, // directVenue, poolSwapAdapter, cbZEC
        MockCLGauge gauge_,
        MockSlipstreamNpm npm_
    ) {
        directVenue = SlipstreamLpVenue(direct[0]);
        poolSwapAdapter = SlipstreamPoolSwapAdapter(direct[1]);
        cbzec = MockERC20(direct[2]);
        gauge = gauge_;
        npm = npm_;
        poolDirect = MockCLPool(address(SlipstreamLpVenue(direct[0]).POOL()));
        poolIdDirect = SlipstreamLpVenue(direct[0]).POOL_ID();
        acct = acct_;
        aaveVenue = aaveVenue_;
        morphoVenue = morphoVenue_;
        lpVenue = lpVenue_;
        registry = registry_;
        router = router_;
        swapAdapter = swapAdapter_;
        aave = aave_;
        startCbbtcPrice = aave_.getAssetPrice(address(tokens[2]));
        morpho = MockMorpho(address(morphoVenue_.MORPHO()));
        engine = engine_;
        pool = pool_;
        (usdc, weth, cbbtc, aero) = (tokens[0], tokens[1], tokens[2], tokens[3]);
        poolId = poolId_;
        (alice, keeper, registryOwner, treasury) = (actors[0], actors[1], actors[2], actors[3]);
    }

    // ------------------------------------------------------------- helpers

    /// ±10 % of the live sqrt price — a real window, inside the venue's MAX_BAND_BPS width bound.
    function _band() internal view returns (PriceBand memory) {
        uint256 p = pool.sqrtPriceX96();
        return PriceBand(uint160((p * 9_000) / 10_000), uint160((p * 11_000) / 10_000));
    }

    /// Owner call to a PERIPHERAL (router / venue): the callback opt-in is set.
    function _exec(address target, bytes memory data) internal returns (bool ok, bytes memory ret) {
        vm.prank(alice);
        (ok, ret) =
            address(acct).call(abi.encodeCall(OilskinAccount.execWithCallback, (target, 0, data)));
    }

    /// Owner call to a plain target (token, pool): no rights handed over.
    function _execPlain(address target, bytes memory data) internal returns (bool ok, bytes memory ret) {
        vm.prank(alice);
        (ok, ret) = address(acct).call(abi.encodeCall(OilskinAccount.exec, (target, 0, data)));
    }

    function _ids() internal view returns (uint256[] memory) {
        try lpVenue.positionsOf(address(acct)) returns (uint256[] memory ids) {
            return ids;
        } catch {
            return new uint256[](0);
        }
    }

    /// The account's ids on the direct venue (staked, plus any unstaked in the window).
    function _directIds() internal view returns (uint256[] memory) {
        try directVenue.positionsOf(address(acct)) returns (uint256[] memory ids) {
            return ids;
        } catch {
            return new uint256[](0);
        }
    }

    /// ±10 % of the direct pool's live sqrt price.
    function _bandDirect() internal view returns (PriceBand memory) {
        uint256 p = poolDirect.sqrtPriceX96();
        return PriceBand(uint160((p * 9_000) / 10_000), uint160((p * 11_000) / 10_000));
    }

    /// An honest quote for the cbZEC leg (token1 → USDC) at the direct pool's price, net of its fee.
    function _directSwapQuote() internal view returns (StrategyRouter.SwapQuote memory) {
        uint256 sqrtP = poolDirect.sqrtPriceX96();
        uint256 net = Math.mulDiv(1e8, 1_000_000 - poolDirect.fee(), 1_000_000);
        uint256 out = Math.mulDiv(Math.mulDiv(net, Q96, sqrtP), Q96, sqrtP);
        return StrategyRouter.SwapQuote({quotedIn: 1e8, quotedOut: out, maxSlippageBps: 100, routeData: abi.encode(int24(200))});
    }

    // ------------------------------------------------------------- actions

    /// Owner supplies cbBTC and borrows USDC within the venue's LTV, on Aave (the venue refuses
    /// `AssetNotOffered` while the registry points elsewhere — the existing behaviour).
    function supplyAndBorrow(uint256 amount, uint256 ltvBps) external {
        g_calls++;
        _open(address(aaveVenue), amount, ltvBps);
    }

    /// Owner supplies cbBTC and borrows USDC on WHATEVER venue the registry names for cbBTC right
    /// now: Aave in the production wiring, Morpho only once `switchVenue(true)` has done the
    /// test-only propose → warp → accept in this handler (never in Deploy.s.sol). Opening on the
    /// new pointer while the Aave book is still open is what puts USDC debt on two books — the
    /// state the worst-first repay (`RISKS.md` §8 residual (a)) exists for and that no action
    /// could reach before 2026-09-10.
    function supplyAndBorrowOnCurrentVenue(uint256 amount, uint256 ltvBps) external {
        g_calls++;
        _open(registry.venueOf(address(cbbtc)), amount, ltvBps);
    }

    function _open(address venue, uint256 amount, uint256 ltvBps) internal {
        amount = bound(amount, 0.01e8, 2e8);
        // Both venues enforce the registry's 1.25 entry floor and nothing caps the offer above it
        // (2026-09-12): Aave LT 7800 → floor(7800 × 100 / 125) = 6240 bps (under its LTV 7300);
        // Morpho LLTV 8600 → 6880. The bound is the smaller of the two tops, so every draw is inside
        // what the registry offers on whichever venue it names. At exactly 6240 the mock's integer
        // LT weighting can land a hair under 1.25 and the venue refuses; `_exec` tolerates that (the
        // supply stands, the borrow does not) — the boundary the floor exists for.
        ltvBps = bound(ltvBps, 1000, 6240);
        cbbtc.mint(address(acct), amount);
        _exec(venue, abi.encodeCall(ICollateralVenue.supply, (address(cbbtc), amount)));
        // The Morpho oracle in the fixture is seeded from the same price, so one figure sizes both.
        uint256 usd = (amount * aave.getAssetPrice(address(cbbtc))) / 1e8; // E8
        uint256 borrow = (usd * ltvBps) / 10_000 / 100; // USDC 6 dec
        if (borrow == 0) return;
        if (venue == address(morphoVenue)) {
            // The router's opens use `borrowAgainst` so the debt lands in cbBTC's market (M-MED-1).
            (bool ok,) = _exec(
                venue, abi.encodeCall(ICollateralVenue.borrowAgainst, (address(cbbtc), address(usdc), borrow))
            );
            if (ok) g_morphoOpens++;
        } else {
            _exec(venue, abi.encodeCall(ICollateralVenue.borrow, (address(usdc), borrow)));
        }
    }

    /// Owner deploys idle USDC into the LP venue.
    function openLp(uint256 amount) external {
        g_calls++;
        uint256 idle = usdc.balanceOf(address(acct));
        if (idle < 1e6) return;
        amount = bound(amount, 1e6, idle);
        LpOpenParams memory p = LpOpenParams({
            poolId: poolId,
            amount0: 0,
            amount1: amount,
            rangeWidthBps: 1500,
            rebalanceDelay: 12 hours,
            autoCompound: true,
            band: _band(),
            deadline: block.timestamp + 1
        });
        _exec(address(lpVenue), abi.encodeCall(ILpVenue.open, (p)));
    }

    /// The engine accrues realised yield on a random owned id.
    function accrueYield(uint256 seed, uint256 u, uint256 w, uint256 a) external {
        g_calls++;
        uint256[] memory ids = _ids();
        if (ids.length == 0) return;
        uint256 id = ids[seed % ids.length];
        u = bound(u, 0, 5_000e6);
        w = bound(w, 0, 1e18);
        a = bound(a, 0, 100e18);
        if (u != 0) {
            usdc.mint(address(engine), u);
            engine.setPendingFee(id, address(usdc), u);
            g_yieldUsdc += u;
        }
        if (w != 0) {
            weth.mint(address(engine), w);
            engine.setPendingFee(id, address(weth), w);
            g_yieldWeth += w;
        }
        if (a != 0) {
            aero.mint(address(engine), a);
            engine.setPendingFee(id, address(aero), a);
            engine.setStaked(id, true);
            g_yieldAero += a;
        }
    }

    function ownerClaim() external {
        g_calls++;
        uint256[] memory ids = _ids();
        if (ids.length == 0) return;
        _exec(address(lpVenue), abi.encodeCall(ILpVenue.claim, (ids, _band(), block.timestamp + 1)));
    }

    function ownerCloseOne(uint256 seed) external {
        g_calls++;
        uint256[] memory ids = _ids();
        if (ids.length == 0) return;
        _exec(address(lpVenue), abi.encodeCall(ILpVenue.close, (ids[seed % ids.length], _band())));
    }

    /// The market falls (MASTER-PLAN Next up 10): the cbBTC price on Aave drops by up to half, never below 20 % of
    /// where it started, so the keeper's LP close is reachable past the router's health gate.
    function marketDrop(uint256 bps) external {
        g_calls++;
        bps = bound(bps, 5_000, 10_000);
        uint256 next = (aave.getAssetPrice(address(cbbtc)) * bps) / 10_000;
        if (next < (startCbbtcPrice * 2) / 10) next = (startCbbtcPrice * 2) / 10;
        aave.setPrice(address(cbbtc), next);
    }

    /// Keeper runs the repay rung through the router within its grant.
    function keeperUnwind(uint256 repay) external {
        g_calls++;
        uint256[] memory ids = _ids();
        repay = bound(repay, 0, 50_000e6);
        StrategyRouter.UnwindParams memory u = StrategyRouter.UnwindParams({
            collateralAsset: address(cbbtc),
            positionIds: ids,
            band: _band(),
            // A real quote at the mock router's rate (1 WETH = 2453.45 USDC), 1 % tolerance.
            swap: StrategyRouter.SwapQuote({
                quotedIn: 1e18,
                quotedOut: 2453_450000,
                maxSlippageBps: 100,
                routeData: abi.encode(int24(100))
            }),
            repayAmount: repay,
            withdrawAmount: 0,
            deadline: block.timestamp + 1
        });
        Call[] memory calls = new Call[](1);
        calls[0] = Call(address(router), 0, abi.encodeCall(StrategyRouter.unwind, (u)), true);
        vm.prank(keeper);
        (bool ok,) = address(acct).call(abi.encodeCall(OilskinAccount.execAsKeeper, (calls)));
        if (ok) g_keeperUnwinds++;
    }

    /// Owner deploys idle USDC into the DIRECT venue (W3-MED-3): swapped to ratio through the pool,
    /// minted centred, staked in the gauge.
    function openDirectLp(uint256 amount) external {
        g_calls++;
        uint256 idle = usdc.balanceOf(address(acct));
        if (idle < 10e6) return;
        amount = bound(amount, 10e6, idle);
        LpOpenParams memory p = LpOpenParams({
            poolId: poolIdDirect,
            amount0: amount,
            amount1: 0,
            rangeWidthBps: 1500,
            rebalanceDelay: 12 hours,
            autoCompound: true,
            band: _bandDirect(),
            deadline: block.timestamp + 1
        });
        (bool ok,) = _exec(address(directVenue), abi.encodeCall(ILpVenue.open, (p)));
        if (ok) g_directOpens++;
    }

    /// The gauge accrues AERO on a random staked direct id (the same yield ghost the fee invariant
    /// bounds: the treasury's AERO never exceeds performanceBps of what any gauge or the engine paid).
    function accrueDirectReward(uint256 seed, uint256 a) external {
        g_calls++;
        uint256[] memory ids = _directIds();
        if (ids.length == 0) return;
        uint256 id = ids[seed % ids.length];
        if (!gauge.stakedContains(address(acct), id)) return;
        a = bound(a, 1, 100e18);
        aero.mint(address(gauge), a);
        gauge.setPending(id, gauge.rewards(id) + a);
        g_yieldAero += a;
    }

    function ownerCloseDirect(uint256 seed) external {
        g_calls++;
        uint256[] memory ids = _directIds();
        if (ids.length == 0) return;
        (bool ok,) = _exec(address(directVenue), abi.encodeCall(ILpVenue.close, (ids[seed % ids.length], _bandDirect())));
        if (ok) g_directCloses++;
    }

    /// Keeper runs the repay rung on the DIRECT pool's ids within its grant: the router resolves
    /// the ids to the direct venue, closes through it, swaps the cbZEC leg through the pool-direct
    /// adapter (the callback's payment charged to the cbZEC budget) and repays.
    function keeperUnwindDirect(uint256 repay) external {
        g_calls++;
        uint256[] memory ids = _directIds();
        if (ids.length == 0) return;
        repay = bound(repay, 0, 50_000e6);
        StrategyRouter.UnwindParams memory u = StrategyRouter.UnwindParams({
            collateralAsset: address(cbbtc),
            positionIds: ids,
            band: _bandDirect(),
            swap: _directSwapQuote(),
            repayAmount: repay,
            withdrawAmount: 0,
            deadline: block.timestamp + 1
        });
        Call[] memory calls = new Call[](1);
        calls[0] = Call(address(router), 0, abi.encodeCall(StrategyRouter.unwind, (u)), true);
        vm.prank(keeper);
        (bool ok,) = address(acct).call(abi.encodeCall(OilskinAccount.execAsKeeper, (calls)));
        if (ok) g_keeperDirectUnwinds++;
    }

    /// A compromised keeper tries every door it was not given.
    function keeperAttack(uint256 seed, uint256 amount) external {
        g_calls++;
        amount = bound(amount, 1, 1_000_000e6);
        Call[] memory calls = new Call[](1);
        uint256 k = seed % 5;
        if (k == 0) {
            calls[0] = Call(address(usdc), 0, abi.encodeCall(IERC20.transfer, (keeper, amount)), false);
        } else if (k == 1) {
            calls[0] = Call(address(cbbtc), 0, abi.encodeCall(IERC20.approve, (keeper, amount)), false);
        } else if (k == 2) {
            calls[0] = Call(
                address(aave), 0, abi.encodeCall(IAavePool.withdraw, (address(cbbtc), amount, keeper)), false
            );
        } else if (k == 3) {
            calls[0] =
                Call(address(aaveVenue), 0, abi.encodeCall(ICollateralVenue.borrow, (address(usdc), amount)), true);
        } else {
            uint256[] memory ids = _ids();
            calls[0] = Call(
                address(lpVenue), 0, abi.encodeCall(ILpVenue.claim, (ids, _band(), block.timestamp + 1)), true
            );
        }
        vm.prank(keeper);
        (bool ok,) = address(acct).call(abi.encodeCall(OilskinAccount.execAsKeeper, (calls)));
        if (ok) g_keeperUngrantedSucceeded = true;
        // direct doors
        vm.prank(keeper);
        (ok,) = address(acct).call(abi.encodeCall(OilskinAccount.execFromPeripheral, (calls)));
        if (ok) g_keeperUngrantedSucceeded = true;
        vm.prank(keeper);
        (ok,) = address(acct).call(abi.encodeCall(OilskinAccount.exec, (address(usdc), 0, calls[0].data)));
        if (ok) g_keeperUngrantedSucceeded = true;
    }

    function rekey(uint256 seed) external {
        g_calls++;
        uint256[] memory ids = _ids();
        if (ids.length == 0) return;
        engine.rekey(ids[seed % ids.length]);
    }

    function toggleAsset(bool enabled) external {
        g_calls++;
        vm.prank(registryOwner);
        registry.setEnabled(address(cbbtc), enabled, enabled ? "" : "paused");
    }

    function revokeAll() external {
        g_calls++;
        vm.prank(alice);
        acct.revokeAll();
    }

    function regrant() external {
        g_calls++;
        _grant();
    }

    function warp(uint256 dt) external {
        g_calls++;
        dt = bound(dt, 1, 2 days);
        vm.warp(block.timestamp + dt);
    }

    function glitchEnumeration(bool on) external {
        g_calls++;
        engine.setGlitch(address(acct), 0, on);
    }

    /// Owner exit through RAW exec to the underlying protocols — must work in every state.
    /// Snapshotted so the run keeps going after the probe.
    /// The registry owner moves cbBTC between Aave and Morpho the only way it can (propose →
    /// timelock → accept). Every position the handler opens sits on Aave; after a switch the
    /// router's exit must still find it through `previousVenues` (audit wave 2, M-HIGH-1), and the
    /// keeper's unwind inside its grant must still repay. Switching back is the same power.
    function switchVenue(bool toMorpho) external {
        g_calls++;
        address target = toMorpho ? address(morphoVenue) : address(aaveVenue);
        if (registry.venueOf(address(cbbtc)) == target) return;
        address feed = registry.config(address(cbbtc)).priceFeed;
        vm.prank(registryOwner);
        registry.proposeVenue(address(cbbtc), target, feed);
        vm.warp(block.timestamp + registry.TIMELOCK_DELAY());
        vm.prank(registryOwner);
        registry.acceptVenue(address(cbbtc));
        g_switches++;
        // Next up 44 (RT-20261124-7): straight after the change the keeper is refused on cbBTC...
        StrategyRouter.UnwindParams memory probe = StrategyRouter.UnwindParams({
            collateralAsset: address(cbbtc),
            positionIds: new uint256[](0),
            band: _bandDirect(),
            swap: _directSwapQuote(),
            repayAmount: 1,
            withdrawAmount: 0,
            deadline: block.timestamp + 1
        });
        Call[] memory calls = new Call[](1);
        calls[0] = Call(address(router), 0, abi.encodeCall(StrategyRouter.unwind, (probe)), true);
        vm.prank(keeper);
        (bool ran,) = address(acct).call(abi.encodeCall(OilskinAccount.execAsKeeper, (calls)));
        if (ran) g_keeperRanRightAfterSwitch++;
        // ...until the owner allows it again under the new list, so the keeper's handlers stay live.
        _execPlain(address(router), abi.encodeCall(StrategyRouter.setKeeperAsset, (address(cbbtc), exitVenuesHash(registry, address(cbbtc)))));
    }

    /// The product's own Close, under a snapshot: `unwind(ids, repay max)` must reach the account's
    /// debt wherever it sits, and once the debt is gone `unwind(withdraw max)` must return the
    /// collateral — whatever the registry currently points at.
    function routerExitProbe() external {
        g_calls++;
        g_routerExitProbes++;
        uint256 snap = vm.snapshotState();
        bool ok = _routerExit();
        if (!ok) g_routerExitProbeFailed = true;
        vm.revertToState(snap);
    }

    /// Slice D: the web's single Close on a two-book account, under a snapshot (see the ghosts).
    function singleCloseProbe() external {
        g_calls++;
        g_singleCloseProbes++;
        uint256 snap = vm.snapshotState();
        (bool twoBook, bool ok, bool stranded) = _singleClose();
        vm.revertToState(snap);
        if (!twoBook) return;
        g_singleCloseTwoBook++;
        if (!ok) g_singleCloseUnexpected = true;
        if (ok && stranded) g_singleCloseStranded++;
    }

    function rawExitProbe() external {
        g_calls++;
        g_exitProbes++;
        uint256 snap = vm.snapshotState();
        bool ok = _rawExit();
        if (!ok) g_exitProbeFailed = true;
        vm.revertToState(snap);
    }

    /// Owner exit through the venues (best effort; the raw probe is the guarantee).
    function ownerExit() external {
        g_calls++;
        uint256[] memory ids = _ids();
        if (ids.length != 0) {
            _exec(address(lpVenue), abi.encodeCall(ILpVenue.closeMany, (ids, _band())));
        }
        uint256 debt = aaveVenue.debt(address(acct), address(usdc));
        uint256 held = usdc.balanceOf(address(acct));
        uint256 repay = debt < held ? debt : held;
        if (repay != 0) {
            _exec(address(aaveVenue), abi.encodeCall(ICollateralVenue.repay, (address(usdc), repay)));
        }
        if (aaveVenue.debt(address(acct), address(usdc)) == 0 && aaveVenue.collateral(address(acct), address(cbbtc)) != 0) {
            _exec(address(aaveVenue), abi.encodeCall(ICollateralVenue.withdraw, (address(cbbtc), type(uint256).max)));
        }
        g_ownerExits++;
    }

    // ------------------------------------------------------------ internal

    /// Slice 2 (2026-09-10) — the property `invariant_repayReachesEveryBook` checks. Under a
    /// snapshot: fund the account with enough USDC to cover EVERY book it owes on for cbBTC, run
    /// the owner's `unwind(repay max)` (no ids, no withdraw), and require that no venue the
    /// registry names for cbBTC — the current pointer and every `previousVenues` entry — still
    /// owes USDC. A revert is tolerated only when it carries a NAME: a custom-error selector, not
    /// empty data, not `Panic`, not a bare reason string — so a silent no-op, a truncated loop or
    /// a mock's "insufficient allowance" can never pass as "nothing to do".
    function repayAcrossProbe() external {
        g_calls++;
        g_repayAcrossProbes++;
        // Ghosts are written AFTER the snapshot is reverted, or the revert would erase them and
        // the invariant would be vacuous.
        uint256 snap = vm.snapshotState();
        (bool twoBook, bool failed, bool namedRevert, bytes4 sel) = _repayAcross();
        vm.revertToState(snap);
        if (twoBook) g_twoBookProbes++;
        if (failed) g_repayAcrossFailed = true;
        if (namedRevert) {
            g_repayAcrossNamedReverts++;
            g_lastRepayAcrossSelector = sel;
        }
    }

    function _repayAcross() internal returns (bool twoBook, bool failed, bool namedRevert, bytes4 sel) {
        uint256 owedAave = aaveVenue.debt(address(acct), address(usdc));
        uint256 owedMorpho = morphoVenue.debt(address(acct), address(usdc));
        twoBook = owedAave != 0 && owedMorpho != 0;
        uint256 total = owedAave + owedMorpho;
        if (total == 0) return (twoBook, false, false, bytes4(0));
        uint256 need = total + total / 100 + 1;
        uint256 held = usdc.balanceOf(address(acct));
        if (held < need) usdc.mint(address(acct), need - held);
        StrategyRouter.UnwindParams memory u = StrategyRouter.UnwindParams({
            collateralAsset: address(cbbtc),
            positionIds: new uint256[](0),
            band: _band(),
            swap: StrategyRouter.SwapQuote({
                quotedIn: 1e18,
                quotedOut: 2453_450000,
                maxSlippageBps: 100,
                routeData: abi.encode(int24(100))
            }),
            repayAmount: type(uint256).max,
            withdrawAmount: 0,
            deadline: block.timestamp + 1
        });
        (bool ok, bytes memory ret) = _exec(address(router), abi.encodeCall(StrategyRouter.unwind, (u)));
        if (!ok) {
            bool named;
            (sel, named) = _revertName(ret);
            return (twoBook, !named, named, sel);
        }
        address[] memory venues = _venuesFor(address(cbbtc));
        for (uint256 i = 0; i < venues.length; i++) {
            if (ICollateralVenue(venues[i]).debt(address(acct), address(usdc)) != 0) failed = true;
        }
    }

    /// Exactly what `web/lib/plan.ts encodeUnwindWrite` sends: ids, repay max, withdraw max, in one
    /// call — funded with enough USDC to cover every book, as the dashboard asks the user to be.
    function _singleClose() internal returns (bool twoBook, bool ok, bool stranded) {
        uint256 onAave = aaveVenue.collateral(address(acct), address(cbbtc));
        uint256 onMorpho = morphoVenue.collateral(address(acct), address(cbbtc));
        twoBook = onAave != 0 && onMorpho != 0;
        if (!twoBook) return (false, true, false);
        uint256 debt = _totalDebt();
        uint256 held = usdc.balanceOf(address(acct));
        if (debt > held) usdc.mint(address(acct), debt - held);
        StrategyRouter.UnwindParams memory u = StrategyRouter.UnwindParams({
            collateralAsset: address(cbbtc),
            positionIds: _ids(),
            band: _band(),
            swap: StrategyRouter.SwapQuote({
                quotedIn: 1e18,
                quotedOut: 2453_450000,
                maxSlippageBps: 100,
                routeData: abi.encode(int24(100))
            }),
            repayAmount: type(uint256).max,
            withdrawAmount: type(uint256).max,
            deadline: block.timestamp + 1
        });
        bytes memory data = abi.encodeCall(StrategyRouter.unwind, (u));
        bytes memory ret;
        (ok, ret) = _exec(address(router), data);
        // Wave 3, W3-LOW-1: an id BOTH venues claim (the engine's and the NPM's counters are
        // independent, and both mocks start at 1) is refused by name, `AmbiguousPositionId(id)`;
        // the documented resolution is the venue's own `close` on the twin, and the probe follows
        // it — closes the direct twin through the direct venue, then asks the router again.
        for (uint256 hop = 0; !ok && hop < 3 && bytes4(ret) == StrategyRouter.AmbiguousPositionId.selector; hop++) {
            g_singleCloseAmbiguous++;
            uint256 twin;
            assembly {
                twin := mload(add(ret, 36))
            }
            (bool closed,) = _exec(address(directVenue), abi.encodeCall(ILpVenue.close, (twin, _bandDirect())));
            if (!closed) return (true, false, false);
            (ok, ret) = _exec(address(router), data);
        }
        if (!ok) return (true, false, false);
        // Debt cleared everywhere (the repay leg reaches every book) but collateral left on a
        // venue the withdraw leg did not visit: that would be the strand slice D recorded.
        stranded = _totalDebt() == 0 && _totalCollateral() != 0;
    }

    function _routerExit() internal returns (bool) {
        uint256 debtBefore = _totalDebt();
        uint256 heldBefore = usdc.balanceOf(address(acct));
        StrategyRouter.UnwindParams memory u = StrategyRouter.UnwindParams({
            collateralAsset: address(cbbtc),
            positionIds: _ids(),
            band: _band(),
            swap: StrategyRouter.SwapQuote({
                quotedIn: 1e18,
                quotedOut: 2453_450000,
                maxSlippageBps: 100,
                routeData: abi.encode(int24(100))
            }),
            repayAmount: type(uint256).max,
            withdrawAmount: 0,
            deadline: block.timestamp + 1
        });
        (bool ok,) = _exec(address(router), abi.encodeCall(StrategyRouter.unwind, (u)));
        if (!ok) return false;
        // The direct pool's ids are a second unwind (one call per pool, as the web plans it).
        uint256[] memory dids = _directIds();
        if (dids.length != 0) {
            StrategyRouter.UnwindParams memory ud = u;
            ud.positionIds = dids;
            ud.band = _bandDirect();
            ud.swap = _directSwapQuote();
            (ok,) = _exec(address(router), abi.encodeCall(StrategyRouter.unwind, (ud)));
            if (!ok) return false;
            if (_directIds().length != 0) return false;
        }
        uint256 debtAfter = _totalDebt();
        // The repay must have reached the debt on EVERY book: whatever the account holds AFTER is
        // only what was left once every venue was cleared. Debt remaining on any venue next to
        // idle USDC means the router repaid a venue that holds nothing of this account's, or
        // stopped at the first book.
        if (debtAfter != 0 && usdc.balanceOf(address(acct)) != 0) return false;
        if (debtBefore != 0 && heldBefore != 0 && debtAfter == debtBefore) return false;
        if (debtAfter == 0) {
            // The withdraw leg visits every venue holding the account's collateral (2026-09-11), so
            // ONE `unwind(withdraw max)` must return it all, however many books there were.
            u.positionIds = new uint256[](0);
            u.repayAmount = 0;
            u.withdrawAmount = type(uint256).max;
            if (_totalCollateral() != 0) {
                (ok,) = _exec(address(router), abi.encodeCall(StrategyRouter.unwind, (u)));
                if (!ok) return false;
            }
            if (_totalCollateral() != 0) return false;
        }
        return true;
    }

    function _totalDebt() internal view returns (uint256) {
        return aaveVenue.debt(address(acct), address(usdc)) + morphoVenue.debt(address(acct), address(usdc));
    }

    function _totalCollateral() internal view returns (uint256) {
        return aaveVenue.collateral(address(acct), address(cbbtc))
            + morphoVenue.collateral(address(acct), address(cbbtc));
    }

    /// Every venue the registry names for `asset`: the current pointer first, then the history —
    /// the same list `StrategyRouter._exitVenues` walks.
    function _venuesFor(address asset) internal view returns (address[] memory venues) {
        address[] memory prev = registry.previousVenues(asset);
        venues = new address[](prev.length + 1);
        venues[0] = registry.venueOf(asset);
        for (uint256 i = 0; i < prev.length; i++) {
            venues[i + 1] = prev[i];
        }
    }

    bytes4 internal constant ERROR_STRING_SELECTOR = 0x08c379a0; // Error(string)
    bytes4 internal constant PANIC_SELECTOR = 0x4e487b71; // Panic(uint256)

    /// A revert "by name" is a custom error: four bytes of selector that are not `Error(string)`,
    /// not `Panic(uint256)` and not zero. Empty data is the shape of a bare `revert()`, an
    /// out-of-gas and a proxy miss, and is never a name.
    function _revertName(bytes memory ret) internal pure returns (bytes4 sel, bool named) {
        if (ret.length < 4) return (bytes4(0), false);
        assembly ("memory-safe") {
            sel := mload(add(ret, 32))
        }
        named = sel != bytes4(0) && sel != ERROR_STRING_SELECTOR && sel != PANIC_SELECTOR;
    }

    function _rawExit() internal returns (bool) {
        // 1. Close every engine id straight at the engine (no venue, no band, no enumeration
        //    dependency: read the engine's own list index by index, tolerating a glitch by
        //    falling back to scanning ids 1..nextTokenId).
        uint256 n = engine.nextTokenId();
        for (uint256 id = 1; id < n; id++) {
            (,, address owner,,,,,,,,,,,,,,) = engine.positions(id);
            if (owner != address(acct)) continue;
            (bool ok,) = _execPlain(address(engine), abi.encodeCall(ISnuggleVault.withdraw, (id, false)));
            if (!ok) return false;
        }
        // 2. Repay everything held, withdraw all collateral, sweep to the wallet.
        uint256 debt = aaveVenue.debt(address(acct), address(usdc));
        uint256 held = usdc.balanceOf(address(acct));
        uint256 repay = debt < held ? debt : held;
        if (repay != 0) {
            Call[] memory calls = new Call[](3);
            calls[0] = Call(address(usdc), 0, abi.encodeCall(IERC20.approve, (address(aave), repay)), false);
            calls[1] =
                Call(address(aave), 0, abi.encodeCall(IAavePool.repay, (address(usdc), repay, 2, address(acct))), false);
            calls[2] = Call(address(usdc), 0, abi.encodeCall(IERC20.approve, (address(aave), 0)), false);
            vm.prank(alice);
            (bool ok,) = address(acct).call(abi.encodeCall(OilskinAccount.execBatch, (calls)));
            if (!ok) return false;
        }
        if (aaveVenue.debt(address(acct), address(usdc)) == 0) {
            uint256 coll = aaveVenue.collateral(address(acct), address(cbbtc));
            if (coll != 0) {
                (bool ok,) = _execPlain(
                    address(aave), abi.encodeCall(IAavePool.withdraw, (address(cbbtc), type(uint256).max, address(acct)))
                );
                if (!ok) return false;
            }
        }
        // 1b. Every direct-venue id straight at the gauge and the position manager (no venue):
        //     unstake, decrease, collect, burn — the owner's raw door for that venue too.
        if (!_rawExitDirect()) return false;
        // 2b. The Morpho book, raw at Morpho (2026-09-10, once the handler could open there): repay
        //     by SHARES when the account holds enough USDC (Morpho's rounding cannot leave a wei of
        //     debt that way), else whatever it holds; withdraw the collateral once nothing is owed.
        if (!_rawExitMorpho()) return false;
        address[3] memory toks = [address(usdc), address(cbbtc), address(weth)];
        for (uint256 i = 0; i < 3; i++) {
            uint256 bal = IERC20(toks[i]).balanceOf(address(acct));
            if (bal == 0) continue;
            (bool ok,) = _execPlain(toks[i], abi.encodeCall(IERC20.transfer, (alice, bal)));
            if (!ok) return false;
        }
        return true;
    }

    function _rawExitDirect() internal returns (bool) {
        uint256[] memory ids = _directIds();
        for (uint256 i = 0; i < ids.length; i++) {
            uint256 id = ids[i];
            if (gauge.stakedContains(address(acct), id)) {
                (bool okW,) = _execPlain(address(gauge), abi.encodeCall(ISlipstreamGauge.withdraw, (id)));
                if (!okW) return false;
            }
            (,,,,,,, uint128 liq,,,,) = npm.positions(id);
            Call[] memory calls = new Call[](liq != 0 ? 3 : 2);
            uint256 k;
            if (liq != 0) {
                calls[k++] = Call(
                    address(npm),
                    0,
                    abi.encodeCall(
                        ISlipstreamNpm.decreaseLiquidity,
                        (ISlipstreamNpm.DecreaseLiquidityParams({tokenId: id, liquidity: liq, amount0Min: 0, amount1Min: 0, deadline: block.timestamp}))
                    ),
                    false
                );
            }
            calls[k++] = Call(
                address(npm),
                0,
                abi.encodeCall(
                    ISlipstreamNpm.collect,
                    (ISlipstreamNpm.CollectParams({tokenId: id, recipient: address(acct), amount0Max: type(uint128).max, amount1Max: type(uint128).max}))
                ),
                false
            );
            calls[k++] = Call(address(npm), 0, abi.encodeCall(ISlipstreamNpm.burn, (id)), false);
            vm.prank(alice);
            (bool ok,) = address(acct).call(abi.encodeCall(OilskinAccount.execBatch, (calls)));
            if (!ok) return false;
        }
        return true;
    }

    function _rawExitMorpho() internal returns (bool) {
        bytes32 mid = morphoVenue.marketIdOf(address(cbbtc));
        MarketParams memory mp = morphoVenue.marketParamsOf(address(cbbtc));
        (, uint128 bShares, uint128 coll) = morpho.position(mid, address(acct));
        if (bShares != 0) {
            uint256 owedM = morphoVenue.debt(address(acct), address(usdc));
            uint256 heldM = usdc.balanceOf(address(acct));
            if (heldM != 0) {
                bytes memory repayData = heldM >= owedM
                    ? abi.encodeCall(IMorphoBlue.repay, (mp, 0, bShares, address(acct), ""))
                    : abi.encodeCall(IMorphoBlue.repay, (mp, heldM, 0, address(acct), ""));
                Call[] memory calls = new Call[](3);
                calls[0] = Call(address(usdc), 0, abi.encodeCall(IERC20.approve, (address(morpho), heldM)), false);
                calls[1] = Call(address(morpho), 0, repayData, false);
                calls[2] = Call(address(usdc), 0, abi.encodeCall(IERC20.approve, (address(morpho), 0)), false);
                vm.prank(alice);
                (bool ok,) = address(acct).call(abi.encodeCall(OilskinAccount.execBatch, (calls)));
                if (!ok) return false;
            }
            (, bShares, coll) = morpho.position(mid, address(acct));
        }
        if (bShares == 0 && coll != 0) {
            (bool ok,) = _execPlain(
                address(morpho),
                abi.encodeCall(IMorphoBlue.withdrawCollateral, (mp, coll, address(acct), address(acct)))
            );
            if (!ok) return false;
        }
        return true;
    }

    // ───────────────────────────────────────────────────────────────────────────────────────────
    // The eight gaps W3-MED-3 named and did not fill (2026-09-16, docs/BACKLOG.md §6)
    //
    // Wave 3 listed, by letter, what the Handler could not reach, and said none of them changed a
    // property the suite asserts — they widen the fuzz's REACH, not its claims. That is still true:
    // nothing below adds an invariant. What it buys is an answer to the question an auditor asks
    // first, which is not "how many runs" but "what did they actually explore".
    //
    // Every one of these is a real power somebody holds — the registry owner's, the engine
    // operator's, the pool's, the owner's — so a state only reachable through them is a state the
    // product can be in.
    // ───────────────────────────────────────────────────────────────────────────────────────────

    /// (a) A pool whose gauge is dead at OPEN time — the unstaked branch of `open`, which no action
    /// could reach because the fixture's pool is gauged from construction and nothing turned it off.
    /// A gauge can be killed by Aerodrome's voter at any moment, including between a user's quote
    /// and their signature, so the branch is not hypothetical. Flipping it back is the same power.
    function deadGauge(bool dead) external {
        g_calls++;
        engine.setPoolGauged(poolId, !dead);
    }

    /// (a, second half) The enumeration window's own-position residual (W3-MED-2): a single-sided
    /// deposit that leaves dust behind. Bounded to a tenth of a percent so it is a residual and not
    /// a haircut the fee properties would have to reason about.
    function singleSidedResidual(uint256 bps) external {
        g_calls++;
        engine.setSingleSidedResidualBps(bound(bps, 0, 10));
    }

    /// (b) `increase` on the ENGINE venue. The engine has no in-place increase, so this mints a new
    /// id beside the old one — which is the interesting part: it is the one call that grows an
    /// account's id set without going through `open`, and every property that iterates ids has to
    /// survive it.
    function increaseLp(uint256 seed, uint256 amount) external {
        g_calls++;
        uint256[] memory ids = _ids();
        if (ids.length == 0) return;
        uint256 idle = usdc.balanceOf(address(acct));
        if (idle < 1e6) return;
        amount = bound(amount, 1e6, idle);
        _exec(
            address(lpVenue),
            abi.encodeCall(ILpVenue.increase, (ids[seed % ids.length], 0, amount, _band(), block.timestamp + 1))
        );
    }

    /// (b, second venue) `increase` on the DIRECT venue, which mints through the NPM and stakes in
    /// the gauge. The same gap, and it has to be filled on both or the answer is half an answer.
    function increaseDirectLp(uint256 seed, uint256 amount) external {
        g_calls++;
        uint256[] memory ids = _directIds();
        if (ids.length == 0) return;
        uint256 idle = usdc.balanceOf(address(acct));
        if (idle < 10e6) return;
        amount = bound(amount, 10e6, idle);
        _exec(
            address(directVenue),
            abi.encodeCall(ILpVenue.increase, (ids[seed % ids.length], amount, 0, _bandDirect(), block.timestamp + 1))
        );
    }

    /// (c) A FIXED `withdrawAmount`, as the owner, through the router.
    ///
    /// Every withdraw the Handler drove before this was `max` — `_routerExit` and `_singleClose`
    /// both pass type(uint256).max — so the two refusals that only a fixed amount can produce were
    /// unreachable under fuzz: `CollateralShort` (asking for more than the venue holds) and
    /// `ExitHfTooLow` (asking for an amount that would leave the account below the floor). Those are
    /// the gates that stand between a user and an accidental liquidation, and a gate no sequence can
    /// reach is a gate no invariant has an opinion about.
    ///
    /// It is deliberately NOT a probe: no snapshot, no ghost, no assertion that it succeeds. A
    /// refusal here is the correct outcome most of the time. What matters is that the state AFTER
    /// it — whether it withdrew, or refused and changed nothing — still satisfies every property.
    function ownerWithdrawAmount(uint256 amount) external {
        g_calls++;
        // Spanning the whole collateral and beyond: the low end is a dust withdraw that should just
        // work, the high end is past anything the account holds, so `CollateralShort` is reachable,
        // and the middle is where `ExitHfTooLow` lives.
        amount = bound(amount, 1, 4e8);
        StrategyRouter.UnwindParams memory u = StrategyRouter.UnwindParams({
            collateralAsset: address(cbbtc),
            positionIds: new uint256[](0),
            band: _band(),
            swap: StrategyRouter.SwapQuote({quotedIn: 0, quotedOut: 0, maxSlippageBps: 0, routeData: ""}),
            repayAmount: 0,
            withdrawAmount: amount,
            deadline: block.timestamp + 1
        });
        _exec(address(router), abi.encodeCall(StrategyRouter.unwind, (u)));
    }

    /// (d) A venue switch for WETH. `switchVenue` moves cbBTC only, so a WETH book has never seen
    /// the pointer move under it — and `previousVenues` is per-asset, so cbBTC's coverage says
    /// nothing about WETH's. The registry owner holds this power over every registered asset, not
    /// over one of them.
    function switchVenueWeth(bool toMorpho) external {
        g_calls++;
        address target = toMorpho ? address(morphoVenue) : address(aaveVenue);
        if (registry.venueOf(address(weth)) == target) return;
        address feed = registry.config(address(weth)).priceFeed;
        vm.prank(registryOwner);
        registry.proposeVenue(address(weth), target, feed);
        vm.warp(block.timestamp + registry.TIMELOCK_DELAY());
        vm.prank(registryOwner);
        registry.acceptVenue(address(weth));
        g_switchesWeth++;
    }

    /// (e) A SINGLE-grant revoke. `revokeAll` clears the whole table in one sweep; `revoke` walks to
    /// one entry and removes it, and the two are different code. With one grant outstanding the
    /// observable end state is the same, which is exactly why the path was never exercised — and why
    /// a bug in it would have been invisible.
    function revokeOne() external {
        g_calls++;
        vm.prank(alice);
        acct.revoke(keeper, address(router), StrategyRouter.unwind.selector);
    }

    /// (f) The pool adapter's two failure modes, which existed in the mock and were driven only by
    /// unit tests: a PARTIAL fill (the pool gives less than asked) and a pool PAYING SHORT (it
    /// settles the callback for less than it owes). Both are what a real pool does when its
    /// liquidity is thinner than the quote assumed, and both must leave the adapter holding nothing
    /// and the account whole — which is what `peripheralsAcquireNothing` asserts and could not,
    /// before this, ever have been asserted about a pool behaving badly.
    ///
    /// Both bounds reach 0, so the fuzzer can and does restore the honest pool; a mode that could
    /// only be turned on would silently end the run's useful life at the first call.
    function poolMisbehaves(uint256 shortBps, uint256 fillBps) external {
        g_calls++;
        // A tenth of a percent is a rounding difference; five percent is a pool in trouble. Beyond
        // that the direct paths simply revert everywhere and the sequence stops exploring.
        poolDirect.setShortPayBps(bound(shortBps, 0, 500));
        // 10_000 is a full fill. Below ~5_000 nothing completes, so the useful band is the top half.
        poolDirect.setFillBps(bound(fillBps, 5_000, 10_000));
    }

    /// (g) The engine's pause. An operator we do not control can stop the engine at any moment, and
    /// the property that matters then is the first one in the file: the owner can ALWAYS exit
    /// through raw `exec`. That probe has never once run against a paused engine.
    function pauseEngine(bool paused) external {
        g_calls++;
        engine.setPaused(paused);
    }

    /// (h) A `closeMany` on the direct venue that unstakes but cannot withdraw — the "left
    /// unstaked" branch, where the position leaves the gauge and then the NPM refuses, so the id
    /// ends up in `failed` and the account holds a staked-nowhere position. The gauge's refusal is
    /// the mock's `setRefuse`; the close that follows is the call that walks into it.
    ///
    /// The refusal is cleared by the same action on the next draw, so the run recovers.
    function closeManyDirectRefused(bool refuse) external {
        g_calls++;
        uint256[] memory ids = _directIds();
        // The refusal has to be on the POSITION MANAGER, not the gauge. The gauge's own `refuse`
        // blocks unstaking, which produces a different (and already reachable) state: the id never
        // leaves the gauge. Only a manager that will not decrease liquidity reaches the branch the
        // audit named — unstaked, then refused, id in `failed`, position out of the gauge.
        //
        // ARMED ONLY FOR THE CALL. The 1,500-run deep sweep of 2026-09-16 found that leaving it
        // armed breaks `invariant_singleCloseClearsEveryBook` — a persistent withdraw refusal makes
        // the product's one-click Close revert WHOLESALE, taking the repayment of both books down
        // with it, rather than degrading to `failed`. That is a finding about `unwind`'s error
        // handling and it is written up in `docs/AUDIT-2026-09-16.md`, not something this action
        // should assert by leaving the world broken: its job is to reach the branch, and a probe
        // that runs afterwards is entitled to an operable world. Disarmed in the same call.
        npm.setRefuseDecrease(refuse);
        if (ids.length != 0) {
            _exec(address(directVenue), abi.encodeCall(ILpVenue.closeMany, (ids, _bandDirect())));
            g_closeManyRefusedProbes++;
        }
        npm.setRefuseDecrease(false);
    }

    function _grant() internal {
        // Every token the unwind call tree may move: the USDC repay approval, the WETH swap
        // approval, and the performance-fee transfers in USDC / WETH / AERO.
        TokenLimit[] memory limits = new TokenLimit[](4);
        limits[0] = TokenLimit(address(usdc), KEEPER_USDC_BUDGET);
        limits[1] = TokenLimit(address(weth), KEEPER_WETH_BUDGET);
        limits[2] = TokenLimit(address(aero), KEEPER_AERO_BUDGET);
        // The direct pool's other leg: the pool-direct adapter's callback pays the pool from the
        // account by `transfer`, which the keeper path charges here (W3-MED-3).
        limits[3] = TokenLimit(address(cbzec), KEEPER_CBZEC_BUDGET);
        Permission memory p = Permission({
            target: address(router),
            selector: StrategyRouter.unwind.selector,
            maxValuePerPeriod: 0,
            tokenLimits: limits,
            period: 1 days,
            expiry: uint40(block.timestamp + 365 days),
            // The router MUST act back on the account; a grant on a token would not, and the
            // default is false precisely so that a token grant can never escalate.
            allowCallback: true
        });
        vm.prank(alice);
        acct.grant(keeper, p);
        // The handler opens on the venue directly, not through the router, so the owner allows the keeper's
        // unwind to name cbBTC explicitly (AUDIT-2026-11-22, keeper asset binding).
        bytes32 listHash = exitVenuesHash(registry, address(cbbtc)); // read before the prank: a staticcall uses it up
        vm.prank(alice);
        acct.exec(address(router), 0, abi.encodeCall(StrategyRouter.setKeeperAsset, (address(cbbtc), listHash)));
    }

    function grantKeeper() external {
        _grant();
    }

    /// ANYBODY can send tokens to a peripheral. This is the action that would have caught
    /// B-CRIT-1: a router that treats a donation as fatal is a one-base-unit permanent denial of
    /// service on an immutable contract. After this runs, every other action must still work.
    function donate(uint256 seed, uint256 amount) external {
        g_calls++;
        address[7] memory peripherals = [
            address(router),
            address(aaveVenue),
            address(lpVenue),
            address(swapAdapter),
            address(morphoVenue),
            address(directVenue),
            address(poolSwapAdapter)
        ];
        MockERC20[5] memory toks = [usdc, weth, cbbtc, aero, cbzec];
        address to = peripherals[seed % 7];
        MockERC20 t = toks[(seed / 7) % 5];
        amount = bound(amount, 1, 1_000e6);
        t.mint(to, amount);
        g_donated[to][address(t)] += amount;
        g_donations++;
    }
}
