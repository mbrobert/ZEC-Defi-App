// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test, console2} from "forge-std/Test.sol";
import {BaseAddresses} from "../../script/Deploy.s.sol";
import {OilskinAccount} from "../../src/account/OilskinAccount.sol";
import {OilskinAccountFactory} from "../../src/account/OilskinAccountFactory.sol";
import {ILpVenue, LpOpenParams, PriceBand} from "../../src/interfaces/ILpVenue.sol";
import {ISwapAdapter} from "../../src/interfaces/ISwapAdapter.sol";
import {IAerodromeCLPool} from "../../src/interfaces/IAerodromeCLPool.sol";
import {ISlipstreamGauge, ISlipstreamNpm, ISlipstreamPool} from "../../src/interfaces/ISlipstream.sol";
import {SlipstreamLpVenue} from "../../src/venues/SlipstreamLpVenue.sol";
import {SlipstreamPoolSwapAdapter} from "../../src/swap/SlipstreamPoolSwapAdapter.sol";

/// @title AeroCloseGas — what one staked position costs to close through the direct venue (Next up 32).
///
/// RT-20261124-23: strangers' dust LP positions padded the keeper's ONE emergency transaction past any
/// per-transaction gas limit. The keeper now caps the ids it closes in one transaction; this measures the
/// gas a close takes on Aero's live contracts so that cap is read, not guessed (CLAUDE.md rule 3). The numbers
/// are recorded in VERIFIED-BASE-FACTS (Addendum 33).
///
/// Run:   FORK_URL=https://mainnet.base.org forge test --match-path test/fork/AeroCloseGas.t.sol -vv
/// Without FORK_URL every test is SKIPPED, never passed. Same pinned block and pool as `AeroFork.t.sol`.
contract AeroCloseGasTest is Test {
    uint256 constant AERO_FORK_BLOCK = 62_668_608;
    address constant AERO_WETH_USDC_POOL = 0x2A430bEbD2082d8e05D56d64DEDE8944279bbC24;

    bool forked;
    OilskinAccount acct;
    SlipstreamLpVenue venue;
    address alice = makeAddr("alice-aero-close-gas");
    address treasury = makeAddr("treasury-aero-close-gas");

    function setUp() public {
        string memory url = vm.envOr("FORK_URL", string(""));
        if (bytes(url).length == 0) return;
        vm.createSelectFork(url, vm.envOr("AERO_FORK_BLOCK", AERO_FORK_BLOCK));
        forked = true;
        require(block.chainid == BaseAddresses.CHAIN_ID, "FORK_URL is not Base");
        OilskinAccountFactory factory = new OilskinAccountFactory(BaseAddresses.PERMIT2);
        acct = OilskinAccount(payable(factory.createAccount(alice)));
        ISlipstreamPool p = ISlipstreamPool(AERO_WETH_USDC_POOL);
        SlipstreamPoolSwapAdapter adapter = new SlipstreamPoolSwapAdapter(p);
        venue = new SlipstreamLpVenue(
            p, ISlipstreamNpm(p.nft()), ISlipstreamGauge(p.gauge()), ISwapAdapter(address(adapter)), BaseAddresses.AERO, treasury, 1000
        );
    }

    modifier onlyForked() {
        vm.skip(!forked);
        _;
    }

    function _band(uint256 pctBps) internal view returns (PriceBand memory) {
        (uint160 sp,,,,,) = IAerodromeCLPool(AERO_WETH_USDC_POOL).slot0();
        return PriceBand({
            minSqrtPriceX96: uint160((uint256(sp) * (10_000 - pctBps)) / 10_000),
            maxSqrtPriceX96: uint160((uint256(sp) * (10_000 + pctBps)) / 10_000)
        });
    }

    function _open(uint256 usdcIn) internal returns (uint256 id) {
        deal(BaseAddresses.USDC, address(acct), usdcIn);
        LpOpenParams memory p = LpOpenParams({
            poolId: venue.POOL_ID(),
            amount0: 0,
            amount1: usdcIn, // token1 is USDC on this pool (AeroFork asserts it)
            rangeWidthBps: 1500,
            rebalanceDelay: 0,
            autoCompound: false,
            band: _band(1000),
            deadline: block.timestamp + 10 minutes
        });
        vm.prank(alice);
        id = abi.decode(acct.execWithCallback(address(venue), 0, abi.encodeCall(ILpVenue.open, (p))), (uint256));
    }

    /// Opens `n` staked positions, lets the reward window pass, then closes them all in ONE `closeMany`
    /// through the account (the keeper's path reaches the same `closeMany` through the router's unwind).
    function _closeGas(uint256 n) internal returns (uint256 used) {
        uint256[] memory ids = new uint256[](n);
        for (uint256 i = 0; i < n; i++) {
            ids[i] = _open(400e6);
            vm.roll(block.number + 1);
        }
        vm.roll(block.number + 1_000);
        vm.warp(block.timestamp + 1 hours);
        PriceBand memory band = _band(1000);
        bytes memory data = abi.encodeCall(ILpVenue.closeMany, (ids, band));
        vm.prank(alice);
        uint256 before = gasleft();
        acct.execWithCallback(address(venue), 0, data);
        used = before - gasleft();
        assertEq(venue.positionsOf(address(acct)).length, 0, "every id closed");
    }

    function test_fork_closeGas_one() public onlyForked {
        uint256 g = _closeGas(1);
        console2.log("closeMany of 1 staked id, gas:", g);
    }

    function test_fork_closeGas_four() public onlyForked {
        uint256 g = _closeGas(4);
        console2.log("closeMany of 4 staked ids, gas:", g);
    }

    /// The keeper's bound (`MAX_CLOSE_IDS_PER_TX` = 18 in agent/src/dispatch/policy.ts) holds on today's venue: 18 ids
    /// at the measured per-id cost take at most half of Base's 2^24 per-transaction limit (Addendum 33). Fails if a
    /// change to the close makes it cost more, so the bound is re-derived rather than silently exceeded.
    function test_fork_closeGas_keeperBoundHolds() public onlyForked {
        uint256 one = _closeGas(1);
        uint256 four = _closeGas(4);
        uint256 perId = (four - one) / 3;
        console2.log("per additional id / fixed:", perId, one - perId);
        assertLe(18 * perId, (1 << 24) / 2, "MAX_CLOSE_IDS_PER_TX no longer fits half the per-transaction limit");
    }
}
