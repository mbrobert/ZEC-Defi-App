// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test, console2} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {BaseAddresses, IAeroRootChain} from "../../script/Deploy.s.sol";
import {OilskinAccount} from "../../src/account/OilskinAccount.sol";
import {OilskinAccountFactory} from "../../src/account/OilskinAccountFactory.sol";
import {ILpVenue, LpOpenParams, PriceBand} from "../../src/interfaces/ILpVenue.sol";
import {ISwapAdapter} from "../../src/interfaces/ISwapAdapter.sol";
import {IAerodromeCLPool} from "../../src/interfaces/IAerodromeCLPool.sol";
import {
    ISlipstreamGauge, ISlipstreamGaugeFactory, ISlipstreamNpm, ISlipstreamPool, ISlipstreamVoter
} from "../../src/interfaces/ISlipstream.sol";
import {SlipstreamLpVenue} from "../../src/venues/SlipstreamLpVenue.sol";
import {SlipstreamPoolSwapAdapter} from "../../src/swap/SlipstreamPoolSwapAdapter.sol";

/// @title AeroFork — the direct venue against Aero's live contracts (MASTER-PLAN 7b-1, 2026-11-26).
///
/// Run:   FORK_URL=<Base archive RPC> forge test --match-path test/fork/AeroFork.t.sol -vv
///        (`https://mainnet.base.org` serves the pinned block; VERIFIED-BASE-FACTS Addendum 27.)
/// Without FORK_URL every test is SKIPPED, never passed.
///
/// Pinned at block 62,668,608 (`AERO_FORK_BLOCK` overrides), the block Addendum 27 read Aero at. Aero
/// did not exist at `BaseFork`'s September block, which is why these live in their own file.
///
/// The USDC/cbZEC pool itself cannot be traded in a fork EVM (cbZEC is a B20 precompile, Addendum 18),
/// so the end-to-end runs use Aero's WETH/USDC pool (spacing 100) on the same NPM, gauge factory and
/// LeafVoter; `test_fork_aeroVenueBindsToTheCbzecPool` proves the launch pool's wiring with views only.
contract AeroForkTest is Test {
    uint256 constant AERO_FORK_BLOCK = 62_668_608;
    /// Addendum 27 §3: Aero's WETH/USDC pool at spacing 100 and its gauge (activated, cap > 0).
    address constant AERO_WETH_USDC_POOL = 0x2A430bEbD2082d8e05D56d64DEDE8944279bbC24;
    address constant AERO_WETH_USDC_GAUGE = 0x14018f5AFaeCA44BB49d5036267d836723B57c91;

    bool forked;
    OilskinAccountFactory factory;
    OilskinAccount acct;
    address alice = makeAddr("alice-aero-fork");
    address treasury = makeAddr("treasury-aero-fork");

    function setUp() public {
        string memory url = vm.envOr("FORK_URL", string(""));
        if (bytes(url).length == 0) return;
        vm.createSelectFork(url, vm.envOr("AERO_FORK_BLOCK", AERO_FORK_BLOCK));
        forked = true;
        require(block.chainid == BaseAddresses.CHAIN_ID, "FORK_URL is not Base");
        factory = new OilskinAccountFactory(BaseAddresses.PERMIT2);
        acct = OilskinAccount(payable(factory.createAccount(alice)));
    }

    modifier onlyForked() {
        vm.skip(!forked);
        _;
    }

    function _venueOver(address pool) internal returns (SlipstreamLpVenue venue, SlipstreamPoolSwapAdapter adapter) {
        ISlipstreamPool p = ISlipstreamPool(pool);
        adapter = new SlipstreamPoolSwapAdapter(p);
        venue = new SlipstreamLpVenue(
            p, ISlipstreamNpm(p.nft()), ISlipstreamGauge(p.gauge()), ISwapAdapter(address(adapter)), BaseAddresses.AERO, treasury, 1000
        );
    }

    function _band(address pool, uint256 pctBps) internal view returns (PriceBand memory) {
        (uint160 sp,,,,,) = IAerodromeCLPool(pool).slot0();
        return PriceBand({
            minSqrtPriceX96: uint160((uint256(sp) * (10_000 - pctBps)) / 10_000),
            maxSqrtPriceX96: uint160((uint256(sp) * (10_000 + pctBps)) / 10_000)
        });
    }

    function _open(SlipstreamLpVenue venue, address pool, uint256 usdcIn) internal returns (uint256 id) {
        deal(BaseAddresses.USDC, address(acct), usdcIn);
        bool usdcIs0 = ISlipstreamPool(pool).token0() == BaseAddresses.USDC;
        LpOpenParams memory p = LpOpenParams({
            poolId: venue.POOL_ID(),
            amount0: usdcIs0 ? usdcIn : 0,
            amount1: usdcIs0 ? 0 : usdcIn,
            rangeWidthBps: 1500,
            rebalanceDelay: 0,
            autoCompound: false,
            band: _band(pool, 1000),
            deadline: block.timestamp + 10 minutes
        });
        vm.prank(alice);
        bytes memory ret = acct.execWithCallback(address(venue), 0, abi.encodeCall(ILpVenue.open, (p)));
        id = abi.decode(ret, (uint256));
    }

    function _usdcEquivalent(address pool) internal view returns (uint256) {
        (uint160 sp,,,,,) = IAerodromeCLPool(pool).slot0();
        uint256 weth = IERC20(BaseAddresses.WETH).balanceOf(address(acct));
        // token0 WETH, token1 USDC on this pool: price = token1 per token0 = sp² / 2^192.
        return IERC20(BaseAddresses.USDC).balanceOf(address(acct)) + Math.mulDiv(Math.mulDiv(weth, sp, 2 ** 96), sp, 2 ** 96);
    }

    /// open (to-ratio swap through the pool + callback, mint on Aero's NPM, stake in Aero's gauge) →
    /// the penalty view in blocks → past the window, a claim through `claimEmissions` → close
    /// (withdraw, decrease, collect, burn). Principal comes back; no allowance survives.
    function test_fork_aeroVenueOpenStakeClaimClose() public onlyForked {
        address pool = AERO_WETH_USDC_POOL;
        assertEq(ISlipstreamPool(pool).factory(), BaseAddresses.AERO_CL_FACTORY);
        assertEq(ISlipstreamPool(pool).token0(), BaseAddresses.WETH);
        assertEq(ISlipstreamPool(pool).token1(), BaseAddresses.USDC);
        assertEq(ISlipstreamPool(pool).gauge(), AERO_WETH_USDC_GAUGE);
        (SlipstreamLpVenue venue,) = _venueOver(pool);
        uint256 amount = 400e6;
        uint256 id = _open(venue, pool, amount);

        (,,, bool staked) = venue.positionRange(id, address(acct));
        assertTrue(staked, "staked: the gauge is activated and its cap is above zero (Addendum 27 section 3)");
        assertEq(ISlipstreamNpm(BaseAddresses.AERO_NPM).ownerOf(id), AERO_WETH_USDC_GAUGE);
        (uint256 bps, uint256 untilBlock, uint256 left) = venue.earlyWithdrawPenalty(id, address(acct));
        assertEq(bps, 10_000, "the whole reward inside the window, as read");
        assertEq(untilBlock, block.number + 70, "70 blocks, as read");
        assertEq(left, 70);
        assertEq(IERC20(BaseAddresses.USDC).allowance(address(acct), BaseAddresses.AERO_NPM), 0, "no allowance survives");

        vm.roll(block.number + 1_000);
        vm.warp(block.timestamp + 1 hours);
        (bps,,) = venue.earlyWithdrawPenalty(id, address(acct));
        assertEq(bps, 0, "the window has passed");

        uint256[] memory ids = new uint256[](1);
        ids[0] = id;
        PriceBand memory band = _band(pool, 1000);
        vm.prank(alice);
        bytes memory ret = acct.execWithCallback(address(venue), 0, abi.encodeCall(ILpVenue.claim, (ids, band, block.timestamp + 1)));
        (,, uint256 claimed, uint256[] memory failed) = abi.decode(ret, (uint256, uint256, uint256, uint256[]));
        console2.log("claimed AERO (net) / refused ids", claimed, failed.length);
        if (failed.length == 0 && claimed > 0) {
            assertEq(IERC20(BaseAddresses.AERO).balanceOf(address(acct)), claimed, "paid in Aero's AERO");
            assertApproxEqAbs(IERC20(BaseAddresses.AERO).balanceOf(treasury) * 9, claimed, 9, "the 10 % fee, once");
        }

        band = _band(pool, 1000);
        vm.prank(alice);
        ret = acct.execWithCallback(address(venue), 0, abi.encodeCall(ILpVenue.close, (id, band)));
        (uint256 out0, uint256 out1, uint256 rewards) = abi.decode(ret, (uint256, uint256, uint256));
        console2.log("close paid WETH / USDC / AERO(net)", out0, out1, rewards);
        assertEq(venue.positionsOf(address(acct)).length, 0);
        vm.expectRevert();
        ISlipstreamNpm(BaseAddresses.AERO_NPM).ownerOf(id); // burnt
        uint256 back = _usdcEquivalent(pool);
        console2.log("round trip: USDC-equivalent back of 400e6", back);
        assertGt(back, amount * 97 / 100, "no more than 3 % lost to fees and impact");
        assertLe(back, amount * 101 / 100);
    }

    /// A close inside the 70-block window forfeits the AERO and nothing else: the principal comes back.
    function test_fork_aeroCloseInsideTheWindowForfeitsOnlyTheReward() public onlyForked {
        address pool = AERO_WETH_USDC_POOL;
        (SlipstreamLpVenue venue,) = _venueOver(pool);
        uint256 id = _open(venue, pool, 400e6);
        vm.roll(block.number + 10);
        vm.warp(block.timestamp + 2);
        (uint256 bps,,) = venue.earlyWithdrawPenalty(id, address(acct));
        assertEq(bps, 10_000);
        PriceBand memory band = _band(pool, 1000);
        vm.prank(alice);
        bytes memory ret = acct.execWithCallback(address(venue), 0, abi.encodeCall(ILpVenue.close, (id, band)));
        (,, uint256 rewards) = abi.decode(ret, (uint256, uint256, uint256));
        assertEq(rewards, 0, "forfeited inside the window");
        assertEq(IERC20(BaseAddresses.AERO).balanceOf(treasury), 0, "no fee on nothing");
        assertGt(_usdcEquivalent(pool), 400e6 * 97 / 100, "the principal came back");
    }

    /// The deploy script's wiring for the launch pool, on the live pointers, without moving cbZEC: the
    /// pool names Aero's NPM and gauge, the gauge is registered and activated, the reward-token chain ends
    /// at Aero's AERO, and the venue's constructor cross-checks pass.
    function test_fork_aeroVenueBindsToTheCbzecPool() public onlyForked {
        ISlipstreamPool pool = ISlipstreamPool(BaseAddresses.AERO_USDC_CBZEC_POOL);
        assertEq(pool.factory(), BaseAddresses.AERO_CL_FACTORY);
        assertEq(pool.nft(), BaseAddresses.AERO_NPM);
        assertEq(pool.gauge(), BaseAddresses.AERO_USDC_CBZEC_GAUGE);
        ISlipstreamGauge gauge = ISlipstreamGauge(BaseAddresses.AERO_USDC_CBZEC_GAUGE);
        assertEq(gauge.nft(), BaseAddresses.AERO_NPM);
        assertEq(gauge.pool(), address(pool));
        assertEq(gauge.gaugeFactory(), BaseAddresses.AERO_GAUGE_FACTORY);
        assertEq(gauge.voter(), BaseAddresses.AERO_LEAF_VOTER);
        assertEq(ISlipstreamNpm(BaseAddresses.AERO_NPM).factory(), BaseAddresses.AERO_CL_FACTORY);
        assertTrue(ISlipstreamGaugeFactory(BaseAddresses.AERO_GAUGE_FACTORY).isGauge(address(gauge)));
        assertTrue(ISlipstreamVoter(BaseAddresses.AERO_LEAF_VOTER).isActivated(address(gauge)));
        assertGt(ISlipstreamGaugeFactory(BaseAddresses.AERO_GAUGE_FACTORY).emissionCap(address(gauge)), 0);
        (uint256 minStakeBlocks, uint256 ratePips) =
            ISlipstreamGaugeFactory(BaseAddresses.AERO_GAUGE_FACTORY).effectivePenaltyConfig(address(gauge));
        assertEq(minStakeBlocks, 70);
        assertEq(ratePips, 1_000_000);

        address orchestrator = IAeroRootChain(BaseAddresses.AERO_LEAF_VOTER).ORCHESTRATOR();
        address rootVoter =
            IAeroRootChain(IAeroRootChain(IAeroRootChain(orchestrator).adapter()).ROOT_MESSAGE_ORCHESTRATOR()).VOTER();
        assertEq(IAeroRootChain(rootVoter).TOKEN(), BaseAddresses.AERO, "claims pay Aero's AERO");

        SlipstreamPoolSwapAdapter adapter = new SlipstreamPoolSwapAdapter(pool);
        assertEq(adapter.TOKEN0(), BaseAddresses.USDC);
        assertEq(adapter.TOKEN1(), BaseAddresses.CBZEC);
        assertEq(adapter.TICK_SPACING(), 200);
        SlipstreamLpVenue venue = new SlipstreamLpVenue(
            pool, ISlipstreamNpm(pool.nft()), gauge, ISwapAdapter(address(adapter)), BaseAddresses.AERO, treasury, 1000
        );
        assertEq(venue.POOL_ID(), bytes32(uint256(uint160(address(pool)))));
        assertEq(address(venue.VOTER()), BaseAddresses.AERO_LEAF_VOTER);
        assertEq(venue.positionsOf(address(acct)).length, 0, "a fresh account holds nothing there");
    }
}
