// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {Deploy, BaseAddresses} from "../../script/Deploy.s.sol";

/// @notice Red team pass 13 (ctr-router). `requireBasePins` (2c89501, 8e60b22, 81aa214) pins every env-named Base
///         ADDRESS, but `REGISTRY_TIMELOCK_DELAY` still comes from the env unchecked on Base: the registry accepts any
///         value in [1 hours, 30 days] and makes it immutable. A poisoned or careless deploy env cuts the users' window
///         to close before a venue change (RISKS: "2 days in Deploy.s.sol") to one hour, for the deployment's life.
///         The attack test ASSERTS THE SAFE OUTCOME (a refusal), so it fails on today's code. The control passes.
contract RedTeamWfCtrRouterDeployDelayTest is Test {
    Deploy script;

    function setUp() public {
        script = new Deploy();
    }

    /// Every field `requireBasePins` reads, at its recorded value (no code needed: the function is pure).
    function _pinned() internal view returns (Deploy.Config memory c) {
        c.usdc = BaseAddresses.USDC;
        c.weth = BaseAddresses.WETH;
        c.cbbtc = BaseAddresses.CBBTC;
        c.cbzec = BaseAddresses.CBZEC;
        c.aero = BaseAddresses.AERO;
        c.engineRewardToken = BaseAddresses.AERODROME_AERO;
        c.aaveProvider = BaseAddresses.AAVE_POOL_ADDRESSES_PROVIDER;
        c.chainlinkCbbtcUsd = BaseAddresses.CHAINLINK_CBBTC_USD;
        c.chainlinkEthUsd = BaseAddresses.CHAINLINK_ETH_USD;
        c.pyth = BaseAddresses.PYTH;
        c.pythZecUsd = BaseAddresses.PYTH_ZEC_USD;
        c.cbzecUsdcPool = BaseAddresses.AERO_USDC_CBZEC_POOL;
        c.cbzecUsdcNpm = BaseAddresses.AERO_NPM;
        c.cbzecUsdcGauge = BaseAddresses.AERO_USDC_CBZEC_GAUGE;
        c.morpho = BaseAddresses.MORPHO_BLUE;
        c.morphoMarketIds = script.defaultMorphoMarketIds();
        c.permit2 = BaseAddresses.PERMIT2;
        c.engine = BaseAddresses.SNUGGLE_ENGINE;
        c.aerodromeSwapRouter = BaseAddresses.AERODROME_SWAP_ROUTER;
        c.cbzecGuardPool = BaseAddresses.AERO_USDC_CBZEC_POOL;
        c.chainlinkZecUsd = BaseAddresses.CHAINLINK_ZEC_USD;
        c.sequencerUptimeFeed = BaseAddresses.CHAINLINK_L2_SEQUENCER_UPTIME;
        c.cctpTokenMessenger = BaseAddresses.CCTP_TOKEN_MESSENGER_V2;
        c.cctpDomainSolana = BaseAddresses.CCTP_DOMAIN_SOLANA;
        c.cctpDomainHyperEvm = BaseAddresses.CCTP_DOMAIN_HYPEREVM;
        c.registryTimelockDelay = 2 days; // the default `configFromEnv` reads (Deploy.s.sol, REGISTRY_TIMELOCK_DELAY)
        c.entryHfFloorWad = 1.13e18;
    }

    /// CONTROL: the recorded config, with the founder's 2-day delay, passes the pins.
    function test_wfCtrRouter_control_recordedConfigPassesThePins() public view {
        script.requireBasePins(_pinned());
    }

    /// ATTACK: REGISTRY_TIMELOCK_DELAY=3600 in the deploy env. Safe outcome: refused on Base like any other unpinned value.
    function test_wfCtrRouter_aOneHourVenueChangeDelayIsRefusedOnBase() public {
        Deploy.Config memory c = _pinned();
        c.registryTimelockDelay = 1 hours; // CollateralRegistry.MIN_TIMELOCK_DELAY: the registry itself accepts it
        vm.expectRevert();
        script.requireBasePins(c);
    }
}
