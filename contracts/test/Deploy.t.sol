// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Fixture} from "./Fixture.sol";
import {Deploy, BaseAddresses} from "../script/Deploy.s.sol";
import {CollateralRegistry} from "../src/registry/CollateralRegistry.sol";
import {MockERC20} from "./mocks/MockERC20.sol";
import {MockChainlinkFeed} from "./mocks/MockChainlinkFeed.sol";
import {MockSequencerUptimeFeed} from "./mocks/MockSequencerUptimeFeed.sol";
import {MockMorphoOracle} from "./mocks/MockMorpho.sol";
import {MockCLPool} from "./mocks/MockCLPool.sol";
import {MarketParams} from "../src/interfaces/IMorphoBlue.sol";
import {GuardedMorphoBlueVenue} from "../src/venues/GuardedMorphoBlueVenue.sol";
import {ChainlinkOracleAdapter} from "../src/oracle/ChainlinkOracleAdapter.sol";
import {TickMath} from "../src/libraries/TickMath.sol";
import {IChainlinkAggregator} from "../src/interfaces/IChainlinkAggregator.sol";
import {IAerodromeCLPool} from "../src/interfaces/IAerodromeCLPool.sol";

/// @notice Proves the deploy script's wiring and its guard against the mocks (no RPC needed).
contract DeployTest is Fixture {
    Deploy script;

    function setUp() public override {
        super.setUp();
        script = new Deploy();
    }

    function _config() internal view returns (Deploy.Config memory c) {
        c.usdc = address(usdc);
        c.weth = address(weth);
        c.cbbtc = address(cbbtc);
        c.cbzec = address(cbzec);
        c.aero = address(aero);
        c.engineRewardToken = address(aero);
        c.aaveProvider = address(aave);
        c.chainlinkCbbtcUsd = makeAddrView("feed-cbbtc");
        c.chainlinkEthUsd = makeAddrView("feed-eth");
        c.pyth = makeAddrView("pyth");
        c.pythZecUsd = BaseAddresses.PYTH_ZEC_USD;
        c.cbzecUsdcPool = address(poolCbzecUsdc);
        c.cbzecUsdcNpm = address(npmCbzec);
        c.cbzecUsdcGauge = address(gaugeCbzec);
        c.deployDirectLpVenue = true;
        c.morpho = address(morpho);
        c.morphoMarketIds = _morphoIds();
        c.permit2 = address(permit2);
        c.engine = address(engine);
        c.aerodromeSwapRouter = address(aeroRouter);
        c.treasury = treasury;
        c.registryOwner = registryOwner;
        c.deployer = address(script);
        c.performanceBps = 1000;
        c.entryHfFloorWad = 1.25e18;
        c.registryTimelockDelay = REGISTRY_TIMELOCK;
        // The cbZEC guard's numbers, as the founder approved them (MASTER-PLAN D21). They only take effect when
        // a Morpho market here lends against cbZEC; the default fixture has none.
        c.cbzecGuardPool = address(poolCbzecUsdc);
        c.chainlinkZecUsd = makeAddrView("feed-zec");
        c.sequencerUptimeFeed = makeAddrView("feed-sequencer");
        c.guardMaxAge = 90_000;
        c.guardPegBps = 300;
        c.guardTwapWindow = 1800;
        c.guardGracePeriod = 3600;
        c.guardOracleGapBps = 50;
        c.cbzecPoolHistory = 9000;
        c.cctpTokenMessenger = address(cctpMessenger);
        c.cctpDomainSolana = CCTP_DOMAIN_SOLANA;
        c.cctpDomainHyperEvm = CCTP_DOMAIN_HYPEREVM;
        // The fixture chain is 31337: opt in by default; the mainnet tests set what they need.
        c.allowAnyChain = true;
        c.confirmBaseMainnet = false;
    }

    function makeAddrView(string memory n) internal pure returns (address) {
        return address(uint160(uint256(keccak256(bytes(n)))));
    }

    function test_verifiedConstantsAreTheFactsDocument() public pure {
        assertEq(BaseAddresses.CHAIN_ID, 8453);
        assertEq(BaseAddresses.USDC, 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913);
        assertEq(BaseAddresses.CBZEC, 0xB2000000000000000000008501b13360000cb2EC);
        assertEq(BaseAddresses.AAVE_POOL, 0xA238Dd80C259a72e81d7e4664a9801593F98d1c5);
        assertEq(BaseAddresses.PERMIT2, 0x000000000022D473030F116dDEE9F6B43aC78BA3);
        assertEq(BaseAddresses.SNUGGLE_ENGINE, 0x7D27CDfBFcC878F7E7349e216d44204BFd2AFd55);
        assertEq(BaseAddresses.AERODROME_CBZEC_USDC_POOL, 0x0Fc47C17AF86078d809358db1b4db2DeBC988566);
        // VERIFIED-BASE-FACTS Addenda 26 and 27 (Aero, read 2026-11-26, block 62,668,608)
        assertEq(BaseAddresses.AERO, 0x3f5bF3EdAc59d650D8fDf9657a71F2f904A3a4Ee);
        assertEq(BaseAddresses.AERODROME_AERO, 0x940181a94A35A4569E4529A3CDfB74e38FD98631);
        assertEq(BaseAddresses.AERO_CL_FACTORY, 0x9CB220581b91b0C83223012FE69688b92aD07a76);
        assertEq(BaseAddresses.AERO_NPM, 0x4857DB576eE0e45F10525eC59527BfD10beeC60b);
        assertEq(BaseAddresses.AERO_USDC_CBZEC_GAUGE, 0xCBa7452690663D6789C0115fe889C9da85Bf8c56);
        assertEq(BaseAddresses.AERO_GAUGE_FACTORY, 0xf437f62053ACB121665b8fDBfeA8F214FB8E589d);
        assertEq(BaseAddresses.AERO_LEAF_VOTER, 0x382409fad8503FbCdbB27A4211551fa03e884078);
        // VERIFIED-SOLANA-FACTS Addenda 1 and 3 (CCTP V2 on Base, the domains)
        assertEq(BaseAddresses.CCTP_TOKEN_MESSENGER_V2, 0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d);
        assertEq(BaseAddresses.CCTP_MESSAGE_TRANSMITTER_V2, 0x81D40F21F12A8F0E3252Bccb954D722d4c464B64);
        assertEq(BaseAddresses.CCTP_DOMAIN_BASE, 6);
        assertEq(BaseAddresses.CCTP_DOMAIN_SOLANA, 5);
        assertEq(BaseAddresses.CCTP_DOMAIN_HYPEREVM, 19);
        // VERIFIED-BASE-FACTS, the 2026-09-06 addendum and Addendum 28 (the Slipstream SwapRouter)
        assertEq(BaseAddresses.AERODROME_SWAP_ROUTER, 0xBE6D8f0d05cC4be24d5167a3eF062215bE6D18a5);
    }

    function test_guardRefusesUnknownChainWithoutOptIn() public {
        Deploy.Config memory c = _config();
        c.allowAnyChain = false;
        vm.expectRevert(abi.encodeWithSelector(Deploy.UnsupportedChain.selector, block.chainid));
        script.guard(c);
    }

    function test_guardRefusesMainnetWithoutConfirmation() public {
        Deploy.Config memory c = _config();
        vm.chainId(8453);
        vm.expectRevert(Deploy.MainnetNotConfirmed.selector);
        script.guard(c);
    }

    // ---- Next up 11: the SwapRouter and every engine USDC pool on one CL factory --------------------

    function _enginePools(address factory_) internal returns (address[] memory pools) {
        pools = new address[](3);
        for (uint256 i = 0; i < 3; i++) {
            MockCLPool p = new MockCLPool(address(weth), address(usdc), 100, 500, 2 ** 96);
            p.setGaugeAndNft(address(0), address(0), factory_);
            pools[i] = address(p);
        }
    }

    function test_engineRouteFactories_allOnTheRoutersFactory_pass() public {
        address f = makeAddr("cl-factory");
        aeroRouter.setFactory(f);
        script.requireEngineRouteFactories(address(aeroRouter), f, _enginePools(f));
    }

    function test_engineRouteFactories_aRouterOnAnotherFactory_refused() public {
        address f = makeAddr("cl-factory");
        address other = makeAddr("other-factory");
        aeroRouter.setFactory(other);
        address[] memory pools = _enginePools(f);
        vm.expectRevert(abi.encodeWithSelector(Deploy.SlipstreamDrift.selector, "swapRouter.factory", f, other));
        script.requireEngineRouteFactories(address(aeroRouter), f, pools);
    }

    function test_engineRouteFactories_aPoolOnAnotherFactory_refused() public {
        address f = makeAddr("cl-factory");
        address other = makeAddr("other-factory");
        aeroRouter.setFactory(f);
        address[] memory pools = _enginePools(f);
        MockCLPool(pools[1]).setGaugeAndNft(address(0), address(0), other); // the twin's factory
        vm.expectRevert(abi.encodeWithSelector(Deploy.SlipstreamDrift.selector, "engine pool.factory", f, other));
        script.requireEngineRouteFactories(address(aeroRouter), f, pools);
    }

    function test_engineRouteFactories_aPoolWithNoCode_refused() public {
        address f = makeAddr("cl-factory");
        aeroRouter.setFactory(f);
        address[] memory pools = _enginePools(f);
        pools[2] = makeAddr("no-pool-here");
        vm.expectRevert(abi.encodeWithSelector(Deploy.NoCode.selector, "engine USDC pool", pools[2]));
        script.requireEngineRouteFactories(address(aeroRouter), f, pools);
    }

    /// The pools the deploy checks are the ones the facts file read on the SwapRouter's factory.
    function test_engineRouteFactories_constantsAreTheReadOnes() public pure {
        assertEq(BaseAddresses.ENGINE_POOL_CBBTC_USDC, 0x4e962BB3889Bf030368F56810A9c96B83CB3E778);
        assertEq(BaseAddresses.ENGINE_POOL_WETH_USDC, 0xb2cc224c1c9feE385f8ad6a55b4d94E92359DC59);
        assertEq(BaseAddresses.ENGINE_POOL_USDT_USDC, 0xa41Bc0AFfbA7Fd420d186b84899d7ab2aC57fcD1);
        assertEq(BaseAddresses.AERODROME_CL_FACTORY, 0x5e7BB104d84c7CB9B682AaC2F3d509f5F406809A);
    }

    /// A chain-8453 config naming every dependency by its `BaseAddresses` constant, with code etched there so the
    /// guard's code checks pass: the mock Aave provider's code sits at the verified provider address and, like
    /// any impostor, resolves to itself — so a pinned config passes `requireBasePins` and stops at the Aave check.
    function _pinnedMainnetConfig() internal returns (Deploy.Config memory c) {
        c = _config();
        vm.chainId(8453);
        c.confirmBaseMainnet = true;
        c.registryOwner = address(aave); // a contract owner: past the S-LOW-1 check
        // RT-20261203-7: the Base pins include the numbers the product states — the floor is 1.13 since 2026-11-28.
        c.entryHfFloorWad = 1.13e18;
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
        c.cbzecGuardPool = BaseAddresses.AERO_USDC_CBZEC_POOL;
        c.chainlinkZecUsd = BaseAddresses.CHAINLINK_ZEC_USD;
        c.sequencerUptimeFeed = BaseAddresses.CHAINLINK_L2_SEQUENCER_UPTIME;
        c.cctpTokenMessenger = BaseAddresses.CCTP_TOKEN_MESSENGER_V2;
        c.cctpDomainSolana = BaseAddresses.CCTP_DOMAIN_SOLANA;
        c.cctpDomainHyperEvm = BaseAddresses.CCTP_DOMAIN_HYPEREVM;
        c.aerodromeSwapRouter = BaseAddresses.AERODROME_SWAP_ROUTER;
        address[9] memory withCode = [
            c.usdc, c.weth, c.cbbtc, c.cbzec, c.aero, c.engineRewardToken, c.permit2, c.engine, c.morpho
        ];
        for (uint256 i = 0; i < withCode.length; i++) {
            vm.etch(withCode[i], hex"00");
        }
        vm.etch(c.aerodromeSwapRouter, hex"00");
        vm.etch(c.aaveProvider, address(aave).code);
    }

    // ---- RT-20261126-24: on Base every env-named dependency is the recorded address -------------------------

    /// The row's proof: an impostor Aave provider whose getters return the REAL pool, data provider and oracle
    /// passes every drift check; the pin refuses it by address before it is asked anything.
    function test_RT20261126_24_anImpostorProviderThatDescribesItselfHonestlyIsRefused() public {
        ImpostorProvider impostor = new ImpostorProvider();
        Deploy.Config memory c = _pinnedMainnetConfig();
        c.aaveProvider = address(impostor);
        vm.expectRevert(
            abi.encodeWithSelector(
                Deploy.NotPinned.selector, "AAVE_POOL_ADDRESSES_PROVIDER", BaseAddresses.AAVE_POOL_ADDRESSES_PROVIDER, address(impostor)
            )
        );
        script.guard(c);
    }

    function test_RT20261126_24_everyEnvNamedAddressIsPinnedOnBase() public {
        address x = makeAddrView("impostor");
        string[16] memory names = [
            "WETH", "CBBTC", "AERO", "ENGINE_REWARD_TOKEN", "AAVE_POOL_ADDRESSES_PROVIDER", "CHAINLINK_CBBTC_USD",
            "CHAINLINK_ETH_USD", "PYTH", "AERO_CBZEC_USDC_POOL", "AERO_CBZEC_USDC_NPM", "AERO_CBZEC_USDC_GAUGE", "PERMIT2",
            "SNUGGLE_ENGINE", "AERODROME_SWAP_ROUTER", "CCTP_TOKEN_MESSENGER_V2", "USDC"
        ];
        address[16] memory expected = [
            BaseAddresses.WETH, BaseAddresses.CBBTC, BaseAddresses.AERO, BaseAddresses.AERODROME_AERO,
            BaseAddresses.AAVE_POOL_ADDRESSES_PROVIDER, BaseAddresses.CHAINLINK_CBBTC_USD, BaseAddresses.CHAINLINK_ETH_USD,
            BaseAddresses.PYTH, BaseAddresses.AERO_USDC_CBZEC_POOL, BaseAddresses.AERO_NPM, BaseAddresses.AERO_USDC_CBZEC_GAUGE,
            BaseAddresses.PERMIT2, BaseAddresses.SNUGGLE_ENGINE, BaseAddresses.AERODROME_SWAP_ROUTER,
            BaseAddresses.CCTP_TOKEN_MESSENGER_V2, BaseAddresses.USDC
        ];
        for (uint256 i = 0; i < names.length; i++) {
            Deploy.Config memory c = _pinnedMainnetConfig();
            if (i == 0) c.weth = x;
            else if (i == 1) c.cbbtc = x;
            else if (i == 2) c.aero = x;
            else if (i == 3) c.engineRewardToken = x;
            else if (i == 4) c.aaveProvider = x;
            else if (i == 5) c.chainlinkCbbtcUsd = x;
            else if (i == 6) c.chainlinkEthUsd = x;
            else if (i == 7) c.pyth = x;
            else if (i == 8) c.cbzecUsdcPool = x;
            else if (i == 9) c.cbzecUsdcNpm = x;
            else if (i == 10) c.cbzecUsdcGauge = x;
            else if (i == 11) c.permit2 = x;
            else if (i == 12) c.engine = x;
            else if (i == 13) c.aerodromeSwapRouter = x;
            else if (i == 14) c.cctpTokenMessenger = x;
            else c.usdc = x;
            vm.expectRevert(abi.encodeWithSelector(Deploy.NotPinned.selector, names[i], expected[i], x));
            script.guard(c);
        }
        Deploy.Config memory p = _pinnedMainnetConfig();
        p.pythZecUsd = keccak256("another feed");
        vm.expectRevert(abi.encodeWithSelector(Deploy.FeedIdNotPinned.selector, BaseAddresses.PYTH_ZEC_USD, p.pythZecUsd));
        script.guard(p);
    }

    /// RT-20261126-24 review (Low): the HyperEVM factory and its implementation become router immutables that
    /// `setPerpRecipient` derives the expected clone from. No HyperEVM deployment is recorded in `BaseAddresses`,
    /// so on Base both must be zero (unchecked, the owner's word) until one is: an env naming an attacker's pair is
    /// refused rather than baked in.
    function test_RT20261126_24_thePerpFactoryPairIsZeroOnBaseUntilPinned() public {
        address x = makeAddrView("impostor");
        Deploy.Config memory c = _pinnedMainnetConfig();
        c.perpFactory = x;
        c.perpAccountImplementation = makeAddrView("impostor impl");
        vm.expectRevert(abi.encodeWithSelector(Deploy.NotPinned.selector, "PERP_FACTORY", address(0), x));
        script.guard(c);
        c = _pinnedMainnetConfig();
        c.perpAccountImplementation = x;
        vm.expectRevert(abi.encodeWithSelector(Deploy.NotPinned.selector, "PERP_ACCOUNT_IMPLEMENTATION", address(0), x));
        script.guard(c);
    }

    /// The comment on RT-20261126-24 in AUDIT-2026-11-27-redteam: swapping 5 and 19 would burn every Base-to-Solana
    /// rescue towards HyperEVM. Each domain is its constant or 0 (that rail off); so is the messenger.
    function test_RT20261126_24_theCctpDomainsArePinnedOrOff() public {
        Deploy.Config memory c = _pinnedMainnetConfig();
        c.cctpDomainSolana = BaseAddresses.CCTP_DOMAIN_HYPEREVM;
        vm.expectRevert(
            abi.encodeWithSelector(
                Deploy.CctpDomainNotPinned.selector, "CCTP_DOMAIN_SOLANA", BaseAddresses.CCTP_DOMAIN_SOLANA, BaseAddresses.CCTP_DOMAIN_HYPEREVM
            )
        );
        script.guard(c);
        c = _pinnedMainnetConfig();
        c.cctpDomainHyperEvm = BaseAddresses.CCTP_DOMAIN_SOLANA;
        vm.expectRevert(
            abi.encodeWithSelector(
                Deploy.CctpDomainNotPinned.selector, "CCTP_DOMAIN_HYPEREVM", BaseAddresses.CCTP_DOMAIN_HYPEREVM, BaseAddresses.CCTP_DOMAIN_SOLANA
            )
        );
        script.guard(c);
        // Off is allowed: messenger 0 and both domains 0 pass the pins and stop at the next check (Aave's drift).
        c = _pinnedMainnetConfig();
        c.cctpTokenMessenger = address(0);
        c.cctpDomainSolana = 0;
        c.cctpDomainHyperEvm = 0;
        vm.expectRevert(
            abi.encodeWithSelector(
                Deploy.AaveProviderDrift.selector, "pool", BaseAddresses.AAVE_POOL, BaseAddresses.AAVE_POOL_ADDRESSES_PROVIDER
            )
        );
        script.guard(c);
    }

    function test_guardCatchesAaveProviderDrift() public {
        Deploy.Config memory c = _pinnedMainnetConfig();
        // The provider at the verified address resolves to itself, not to the verified pool: the guard must refuse.
        vm.expectRevert(
            abi.encodeWithSelector(
                Deploy.AaveProviderDrift.selector, "pool", BaseAddresses.AAVE_POOL, BaseAddresses.AAVE_POOL_ADDRESSES_PROVIDER
            )
        );
        script.guard(c);
    }

    // ---- RT-20261124-4: on Base the cbZEC market, its guard pool and its feeds are the recorded ones ----------

    /// A deploy env naming another cbZEC market (a hostile oracle that prices honestly at deploy) is refused by
    /// id, before anything is asked of Morpho. The id hashes the oracle and the LLTV, so this pins both.
    function test_RT20261124_4_aCbzecMarketOtherThanTheVerifiedOneIsRefusedOnBase() public {
        Deploy.Config memory c = _pinnedMainnetConfig();
        bytes32 hostile = keccak256("a cbZEC/USDC market with a hostile oracle");
        c.morphoMarketIds[2] = hostile;
        vm.expectRevert(abi.encodeWithSelector(Deploy.MarketNotPinned.selector, hostile));
        script.guard(c);
    }

    function test_RT20261124_4_theCbzecGuardPoolAndFeedsArePinnedOnBase() public {
        address impostor = makeAddrView("impostor");
        Deploy.Config memory c = _pinnedMainnetConfig();
        c.cbzecGuardPool = impostor;
        vm.expectRevert(
            abi.encodeWithSelector(Deploy.NotPinned.selector, "CBZEC_GUARD_POOL", BaseAddresses.AERO_USDC_CBZEC_POOL, impostor)
        );
        script.guard(c);
        c = _pinnedMainnetConfig();
        c.chainlinkZecUsd = impostor;
        vm.expectRevert(
            abi.encodeWithSelector(Deploy.NotPinned.selector, "CHAINLINK_ZEC_USD", BaseAddresses.CHAINLINK_ZEC_USD, impostor)
        );
        script.guard(c);
        c = _pinnedMainnetConfig();
        c.sequencerUptimeFeed = impostor;
        vm.expectRevert(
            abi.encodeWithSelector(
                Deploy.NotPinned.selector, "CHAINLINK_SEQUENCER_UPTIME", BaseAddresses.CHAINLINK_L2_SEQUENCER_UPTIME, impostor
            )
        );
        script.guard(c);
        c = _pinnedMainnetConfig();
        c.morpho = impostor;
        vm.expectRevert(abi.encodeWithSelector(Deploy.NotPinned.selector, "MORPHO_BLUE", BaseAddresses.MORPHO_BLUE, impostor));
        script.guard(c);
    }

    /// The pins are Base-only: the fixture chain (31337, ALLOW_ANY_CHAIN) takes mock markets and feeds.
    function test_RT20261124_4_thePinsAreMainnetOnly() public {
        Deploy.Config memory c = _config();
        c.morphoMarketIds = _morphoIds();
        script.guard(c); // passes with every address a mock
        // A subset of the verified markets (or none) is allowed on Base: the pins refuse only an unknown id.
        c = _pinnedMainnetConfig();
        c.morphoMarketIds = new bytes32[](0);
        vm.expectRevert(
            abi.encodeWithSelector(
                Deploy.AaveProviderDrift.selector, "pool", BaseAddresses.AAVE_POOL, BaseAddresses.AAVE_POOL_ADDRESSES_PROVIDER
            )
        );
        script.guard(c);
    }

    /// Audit wave 2, S-LOW-1. The header of Deploy.s.sol said "TREASURY must not be the broadcaster"
    /// and "REGISTRY_OWNER — a Safe on mainnet"; the guard enforced neither, and the Sepolia runbook
    /// exports `TREASURY=$DEPLOYER` and a personal `REGISTRY_OWNER` into the same shell a mainnet
    /// run would inherit. Both are named reverts on chain 8453 now; a contract owner is enough.
    function test_FIX_S1_mainnetGuardRefusesTheBroadcasterAsTreasury() public {
        Deploy.Config memory c = _config();
        vm.chainId(8453);
        c.confirmBaseMainnet = true;
        c.treasury = c.deployer;
        vm.expectRevert(abi.encodeWithSelector(Deploy.TreasuryIsBroadcaster.selector, c.deployer));
        script.guard(c);
    }

    function test_FIX_S1b_mainnetGuardRefusesAnEoaRegistryOwner() public {
        Deploy.Config memory c = _config();
        vm.chainId(8453);
        c.confirmBaseMainnet = true;
        c.registryOwner = makeAddr("an-eoa-safe-is-not");
        vm.expectRevert(abi.encodeWithSelector(Deploy.RegistryOwnerNotAContract.selector, c.registryOwner));
        script.guard(c);
        // A contract owner (any code — a Safe on mainnet) passes this check and reaches the next one.
        c = _pinnedMainnetConfig();
        c.registryOwner = address(aave);
        vm.expectRevert(
            abi.encodeWithSelector(
                Deploy.AaveProviderDrift.selector, "pool", BaseAddresses.AAVE_POOL, BaseAddresses.AAVE_POOL_ADDRESSES_PROVIDER
            )
        );
        script.guard(c);
    }

    /// Off mainnet (a local chain, Sepolia's own script) the deployer may be its own treasury and
    /// an EOA may own the registry: the checks are mainnet-only by design.
    function test_FIX_S1c_theChecksAreMainnetOnly() public {
        Deploy.Config memory c = _config();
        c.treasury = c.deployer;
        c.registryOwner = makeAddr("eoa-owner-on-a-test-chain");
        script.guard(c); // passes
    }

    function test_configFromEnvReadsTheTwoOptIns() public {
        vm.setEnv("CONFIRM_BASE_MAINNET", "true");
        vm.setEnv("ALLOW_ANY_CHAIN", "true");
        Deploy.Config memory c = script.configFromEnv();
        assertTrue(c.confirmBaseMainnet);
        assertTrue(c.allowAnyChain);
        vm.setEnv("CONFIRM_BASE_MAINNET", "false");
        vm.setEnv("ALLOW_ANY_CHAIN", "false");
        c = script.configFromEnv();
        assertFalse(c.confirmBaseMainnet);
        assertFalse(c.allowAnyChain);
    }

    function test_guardRequiresEnvAndCode() public {
        Deploy.Config memory c = _config();
        c.aerodromeSwapRouter = address(0);
        vm.expectRevert(abi.encodeWithSelector(Deploy.MissingEnv.selector, "AERODROME_SWAP_ROUTER"));
        script.guard(c);
        c = _config();
        c.treasury = address(0);
        vm.expectRevert(abi.encodeWithSelector(Deploy.MissingEnv.selector, "TREASURY"));
        script.guard(c);
        c = _config();
        c.permit2 = makeAddrView("nothing-here");
        vm.expectRevert(abi.encodeWithSelector(Deploy.NoCode.selector, "Permit2", c.permit2));
        script.guard(c);
        c = _config();
        script.guard(c); // everything present → passes
    }

    /// Next up 102: the engine venue's SWAP_FACTORY is read from the swap router the adapter is built on — not a default.
    function test_theEngineVenueTakesTheSwapRoutersFactory() public {
        address f = makeAddr("another-cl-factory");
        aeroRouter.setFactory(f);
        Deploy.Deployed memory d = script.deploy(_config());
        assertEq(d.lpVenue.SWAP_FACTORY(), f);
        assertEq(address(d.swapAdapter.ROUTER()), address(aeroRouter), "the venue and the adapter read one router");
    }

    function test_deployWiresEverything() public {
        Deploy.Config memory c = _config();
        Deploy.Deployed memory d = script.deploy(c);
        assertEq(d.factory.accountOf(alice) != address(0), true);
        assertEq(address(d.aaveVenue.PROVIDER()), address(aave));
        assertTrue(d.morphoVenue.enabled(), "built over the two verified markets");
        assertEq(d.morphoVenue.marketIdOf(address(cbbtc)), morphoIdCbbtc);
        assertEq(d.morphoVenue.marketIdOf(address(weth)), morphoIdWeth);
        assertEq(address(d.morphoVenue.REGISTRY()), address(d.registry));
        assertEq(d.registry.venueOf(address(cbbtc)), address(d.aaveVenue), "Aave stays the registry's venue");
        assertEq(d.registry.venueOf(address(weth)), address(d.aaveVenue));
        assertEq(d.lpVenue.performanceBps(), 1000);
        assertEq(d.lpVenue.treasury(), treasury);
        assertEq(d.lpVenue.REWARD_TOKEN(), address(aero));
        assertEq(d.lpVenue.SWAP_FACTORY(), aeroRouter.factory(), "Next up 102: the swap router's own factory");
        assertEq(d.registry.entryHfFloorWad(), 1.25e18);
        assertTrue(d.registry.isEnabled(address(cbbtc)));
        assertTrue(d.registry.isEnabled(address(weth)));
        CollateralRegistry.AssetConfig memory z = d.registry.config(address(cbzec));
        assertFalse(z.enabled);
        assertEq(z.note, "no collateral market on Base yet");
        assertEq(z.decimals, 8);
        // floor(7800 × 100 / 125) = 6240, under Aave's LTV 7300; no product cap above it.
        assertEq(d.registry.maxOfferedLtvBps(address(cbbtc)), 6240);
        assertEq(d.registry.maxOfferedLtvBps(address(cbzec)), 0);
        assertEq(d.registry.owner(), address(script), "deployer owns until the Safe accepts");
        assertEq(d.registry.pendingOwner(), registryOwner);
        assertEq(address(d.router.REGISTRY()), address(d.registry));
        assertEq(address(d.router.LP_VENUE()), address(d.lpVenue));
        assertEq(address(d.router.SWAP()), address(d.swapAdapter));
        assertEq(d.router.USDC(), address(usdc));
        assertEq(address(d.router.CCTP_MESSENGER()), address(cctpMessenger), "the CCTP messenger, for closeLpAndBurn");
        assertEq(d.router.SOLANA_DOMAIN(), 5);
        assertEq(d.router.HYPEREVM_DOMAIN(), 19, "the perps rail's domain (D5)");
        assertEq(d.perpsRouter.PERP_FACTORY(), address(0), "the HyperEVM factory is not known at this deploy: the recipient is the owner's word");
        assertEq(address(d.pythAdapter), address(0), "v1.1 adapter not deployed by default");
        assertEq(address(d.cbzecGuard), address(0), "no cbZEC market here: no guard, and cbZEC stays at Aave");
        assertEq(z.note, "no collateral market on Base yet");
        // 2026-09-11: the direct Slipstream venue over the cbZEC/USDC pool, bound to the pool's own
        // manager and gauge, its adapter bound to the same pool, both handed to the router.
        assertEq(address(d.router.LP_VENUE_DIRECT()), address(d.directLpVenue));
        assertEq(address(d.router.SWAP_DIRECT()), address(d.poolSwapAdapter));
        assertEq(address(d.directLpVenue.POOL()), address(poolCbzecUsdc));
        assertEq(address(d.directLpVenue.NPM()), address(npmCbzec));
        assertEq(address(d.directLpVenue.GAUGE()), address(gaugeCbzec));
        assertEq(address(d.directLpVenue.SWAP()), address(d.poolSwapAdapter));
        assertEq(address(d.poolSwapAdapter.POOL()), address(poolCbzecUsdc));
        assertEq(d.directLpVenue.REWARD_TOKEN(), address(aero));
        assertEq(d.directLpVenue.treasury(), treasury);
        assertEq(d.directLpVenue.performanceBps(), 1000);
    }

    function test_deployWithoutCctpTurnsTheCrossChainLoopOff() public {
        Deploy.Config memory c = _config();
        c.cctpTokenMessenger = address(0);
        c.cctpDomainSolana = 0;
        c.cctpDomainHyperEvm = 0;
        script.guard(c);
        Deploy.Deployed memory d = script.deploy(c);
        assertEq(address(d.router.CCTP_MESSENGER()), address(0));
        assertEq(d.router.SOLANA_DOMAIN(), 0);
        assertEq(d.router.HYPEREVM_DOMAIN(), 0);
    }

    function test_guardRefusesAPerpFactoryWithoutItsImplementation() public {
        Deploy.Config memory c = _config();
        c.perpFactory = makeAddrView("hyperevm-factory");
        vm.expectRevert(abi.encodeWithSelector(Deploy.PerpFactoryIncomplete.selector, c.perpFactory, address(0)));
        script.guard(c);
    }

    function test_guardRequiresCodeAtANamedCctpMessenger() public {
        Deploy.Config memory c = _config();
        c.cctpTokenMessenger = makeAddrView("no-code-messenger");
        vm.expectRevert(abi.encodeWithSelector(Deploy.NoCode.selector, "CCTP TokenMessengerV2", c.cctpTokenMessenger));
        script.guard(c);
    }

    function test_deployWithoutTheDirectVenueLeavesTheRouterOnTheEngineOnly() public {
        Deploy.Config memory c = _config();
        c.deployDirectLpVenue = false;
        Deploy.Deployed memory d = script.deploy(c);
        assertEq(address(d.directLpVenue), address(0));
        assertEq(address(d.poolSwapAdapter), address(0));
        assertEq(address(d.router.LP_VENUE_DIRECT()), address(0));
        assertEq(address(d.router.SWAP_DIRECT()), address(0));
    }

    function test_guardNamesAPoolThatNoLongerNamesTheRecordedManagerOrGauge() public {
        Deploy.Config memory c = _config();
        c.cbzecUsdcGauge = makeAddrView("some-other-gauge");
        vm.etch(c.cbzecUsdcGauge, hex"6001");
        vm.expectRevert(abi.encodeWithSelector(Deploy.SlipstreamDrift.selector, "pool.gauge", c.cbzecUsdcGauge, address(gaugeCbzec)));
        script.guard(c);
        c = _config();
        c.deployDirectLpVenue = false;
        c.cbzecUsdcGauge = address(0);
        script.guard(c); // not deployed → not checked
    }

    /// 7b-1: a gauge its factory did not make, or one the LeafVoter has not activated, is named before
    /// anything is deployed over it (Aero's gauge has no `rewardToken()`; these are the reads it does have).
    function test_guardNamesAGaugeThatIsNotRegisteredOrNotActivated() public {
        Deploy.Config memory c = _config();
        vm.mockCall(address(gaugeCbzec), abi.encodeWithSignature("isGauge(address)", address(gaugeCbzec)), abi.encode(false));
        vm.expectRevert(
            abi.encodeWithSelector(Deploy.SlipstreamDrift.selector, "gaugeFactory.isGauge", address(gaugeCbzec), address(0))
        );
        script.guard(c);
        vm.clearMockedCalls();
        voter.setActivated(address(gaugeCbzec), false);
        vm.expectRevert(
            abi.encodeWithSelector(Deploy.SlipstreamDrift.selector, "voter.isActivated", address(gaugeCbzec), address(0))
        );
        script.guard(c);
    }

    /// 7b-1 review F5: the pool the direct venue binds to must be USDC/cbZEC — another Aero pool with a
    /// live gauge would pass every other check.
    function test_guardNamesAPoolThatIsNotUsdcCbzec() public {
        Deploy.Config memory c = _config();
        vm.mockCall(c.cbzecUsdcPool, abi.encodeWithSignature("token1()"), abi.encode(address(weth)));
        vm.expectRevert(abi.encodeWithSelector(Deploy.SlipstreamDrift.selector, "pool.token1", c.cbzec, address(weth)));
        script.guard(c);
        vm.clearMockedCalls();
        vm.mockCall(c.cbzecUsdcPool, abi.encodeWithSignature("token0()"), abi.encode(address(weth)));
        vm.expectRevert(abi.encodeWithSelector(Deploy.SlipstreamDrift.selector, "pool.token0", c.usdc, address(weth)));
        script.guard(c);
    }

    /// AUDIT-2026-11-22 RC-2: the keeper's price guard fails closed on a pool with no observation
    /// history over its window, so the guard names such a pool before anything is deployed over it.
    function test_guardRefusesAPoolThatCannotAnswerTheKeeperGuardsWindow() public {
        Deploy.Config memory c = _config();
        vm.mockCallRevert(c.cbzecUsdcPool, abi.encodeWithSelector(bytes4(keccak256("observe(uint32[])"))), "OLD");
        vm.expectRevert(
            abi.encodeWithSelector(Deploy.NoObservationHistory.selector, "cbZEC/USDC pool", c.cbzecUsdcPool, uint32(300))
        );
        script.guard(c);
    }

    function test_deployOptionalPythAdapter() public {
        Deploy.Config memory c = _config();
        c.deployPythAdapter = true;
        c.pythMaxAge = 60;
        c.pythMaxDeviationBps = 300;
        c.pythTwapWindow = 1800;
        Deploy.Deployed memory d = script.deploy(c);
        assertEq(address(d.pythAdapter.POOL()), address(poolCbzecUsdc));
        assertEq(d.pythAdapter.PRICE_ID(), BaseAddresses.PYTH_ZEC_USD);
    }
}

/// The cbZEC guard as the deploy script builds it (MASTER-PLAN D18, D20, D21): when a Morpho market lends
/// against cbZEC, the Morpho venue is the guarded one, the guard is Chainlink with the founder's numbers,
/// cbZEC is registered there switched off, and the pool's history is raised 800 records at a time.
contract DeployCbzecGuardTest is Fixture {
    Deploy script;
    MockChainlinkFeed zecFeed;
    MockSequencerUptimeFeed sequencer;
    MockMorphoOracle marketOracle;
    MockCLPool guardPool;
    bytes32 idCbzec;

    function setUp() public override {
        super.setUp();
        script = new Deploy();
        sequencer = new MockSequencerUptimeFeed();
        sequencer.setStatus(0, block.timestamp);
        vm.warp(block.timestamp + 2 hours); // past the 1 h grace: the fixture's clock starts at 1
        guardPool = new MockCLPool(address(usdc), address(cbzec), 200, 2000, TickMath.getSqrtRatioAtTick(TICK_CBZEC_USDC));
        guardPool.setTwapTick(TICK_CBZEC_USDC);
        zecFeed = new MockChainlinkFeed(18, "ZEC / USD");
        // A probe adapter over the same pool gives the on-peg price for the feed and Morpho's oracle.
        ChainlinkOracleAdapter probe = new ChainlinkOracleAdapter(
            IChainlinkAggregator(address(zecFeed)),
            IAerodromeCLPool(address(guardPool)),
            address(cbzec),
            address(usdc),
            90_000,
            300,
            1800,
            IChainlinkAggregator(address(sequencer)),
            3600
        );
        zecFeed.setAnswer(int256(probe.twapPriceE8() * 1e10), block.timestamp);
        marketOracle = new MockMorphoOracle(probe.price());
        idCbzec = morpho.createMarket(
            MarketParams({
                loanToken: address(usdc),
                collateralToken: address(cbzec),
                oracle: address(marketOracle),
                irm: address(morphoIrm),
                lltv: 0.625e18
            })
        );
    }

    function _config() internal view returns (Deploy.Config memory c) {
        c.usdc = address(usdc);
        c.weth = address(weth);
        c.cbbtc = address(cbbtc);
        c.cbzec = address(cbzec);
        c.aero = address(aero);
        c.engineRewardToken = address(aero);
        c.aaveProvider = address(aave);
        c.chainlinkCbbtcUsd = address(uint160(uint256(keccak256("feed-cbbtc"))));
        c.chainlinkEthUsd = address(uint160(uint256(keccak256("feed-eth"))));
        c.pyth = address(uint160(uint256(keccak256("pyth"))));
        c.pythZecUsd = BaseAddresses.PYTH_ZEC_USD;
        c.cbzecUsdcPool = address(poolCbzecUsdc);
        c.cbzecUsdcNpm = address(npmCbzec);
        c.cbzecUsdcGauge = address(gaugeCbzec);
        c.deployDirectLpVenue = true;
        c.morpho = address(morpho);
        bytes32[] memory ids = new bytes32[](3);
        ids[0] = morphoIdCbbtc;
        ids[1] = morphoIdWeth;
        ids[2] = idCbzec;
        c.morphoMarketIds = ids;
        c.permit2 = address(permit2);
        c.engine = address(engine);
        c.aerodromeSwapRouter = address(aeroRouter);
        c.treasury = treasury;
        c.registryOwner = registryOwner;
        c.deployer = address(script);
        c.performanceBps = 1000;
        c.entryHfFloorWad = 1.25e18;
        c.registryTimelockDelay = REGISTRY_TIMELOCK;
        c.cbzecGuardPool = address(guardPool);
        c.chainlinkZecUsd = address(zecFeed);
        c.sequencerUptimeFeed = address(sequencer);
        c.guardMaxAge = 90_000;
        c.guardPegBps = 300;
        c.guardTwapWindow = 1800;
        c.guardGracePeriod = 3600;
        c.guardOracleGapBps = 50;
        c.cbzecPoolHistory = 9000;
        c.cctpTokenMessenger = address(cctpMessenger);
        c.cctpDomainSolana = CCTP_DOMAIN_SOLANA;
        c.cctpDomainHyperEvm = CCTP_DOMAIN_HYPEREVM;
        c.allowAnyChain = true;
    }

    function test_theVerifiedCbzecConstantsAreTheFactsDocument() public {
        assertEq(BaseAddresses.MORPHO_MARKET_CBZEC_USDC, 0xe458a501c1103ca3b256f2bcb45d223263fb34b6349d82675494ce3a94ce1327);
        assertEq(BaseAddresses.AERO_USDC_CBZEC_POOL, 0xE7030bE388b8E247aBe0C9fa876673e83fBcBD3C);
        Deploy fresh = new Deploy();
        bytes32[] memory ids = fresh.defaultMorphoMarketIds();
        assertEq(ids.length, 3, "the default deploy includes the cbZEC market");
        assertEq(ids[2], BaseAddresses.MORPHO_MARKET_CBZEC_USDC);
    }

    function test_aCbzecMarketDeploysTheGuardWithTheFoundersNumbers() public {
        Deploy.Config memory c = _config();
        script.guard(c);
        Deploy.Deployed memory d = script.deploy(c);

        ChainlinkOracleAdapter g = d.cbzecGuard;
        assertTrue(address(g) != address(0));
        assertEq(address(g.FEED()), address(zecFeed));
        assertEq(address(g.POOL()), address(guardPool), "the Aero pool, not the dead-gauge one");
        assertEq(g.maxAge(), 90_000);
        assertEq(g.maxDeviationBps(), 300);
        assertEq(g.twapWindow(), 1800);
        assertEq(g.gracePeriod(), 3600);

        GuardedMorphoBlueVenue v = GuardedMorphoBlueVenue(address(d.morphoVenue));
        assertEq(v.entryGuardOf(address(cbzec)), address(g));
        assertEq(v.entryGuardOf(address(cbbtc)), address(0), "only cbZEC is guarded");
        assertEq(v.MAX_ORACLE_GAP_BPS(), 50);
        assertEq(v.marketIdOf(address(cbzec)), idCbzec);
        assertEq(v.marketIdOf(address(cbbtc)), morphoIdCbbtc);

        CollateralRegistry.AssetConfig memory z = d.registry.config(address(cbzec));
        assertEq(z.venue, address(v), "cbZEC is registered at the guarded venue");
        assertFalse(z.enabled, "and switched off until the registry owner turns it on");
        assertEq(z.priceFeed, address(zecFeed));
        assertEq(z.note, "registry owner switches it on (MASTER-PLAN D18)");
        assertEq(d.registry.venueOf(address(cbbtc)), address(d.aaveVenue), "cbBTC and WETH stay at Aave");
    }

    function test_thePoolsHistoryIsRaisedEightHundredAtATime() public {
        script.deploy(_config());
        assertEq(guardPool.cardinalityNext(), 9000);
        // 1 → 801 → 1601 → … → 8801 → 9000: twelve calls, each within one Base block's gas.
        assertEq(guardPool.cardinalityRaiseCount(), 12);
        assertEq(guardPool.cardinalityRaises(0), 801);
        assertEq(guardPool.cardinalityRaises(11), 9000);
    }

    function test_noHistoryRaiseWhenTheTargetIsZero() public {
        Deploy.Config memory c = _config();
        c.cbzecPoolHistory = 0;
        script.deploy(c);
        assertEq(guardPool.cardinalityRaiseCount(), 0);
    }

    function test_theDeployStopsIfTheGuardWouldRefuseAnEntryNow() public {
        Deploy.Config memory c = _config();
        vm.warp(block.timestamp + 90_001); // the feed is now older than the approved age
        vm.expectPartialRevert(ChainlinkOracleAdapter.StalePrice.selector);
        script.deploy(c);
    }

    function test_guardRefusesBadGuardNumbers() public {
        Deploy.Config memory c = _config();
        c.guardMaxAge = 0;
        vm.expectRevert(abi.encodeWithSelector(Deploy.InvalidGuardConfig.selector, "CBZEC_GUARD_MAX_AGE"));
        script.guard(c);
        c = _config();
        c.guardPegBps = 10_000;
        vm.expectRevert(abi.encodeWithSelector(Deploy.InvalidGuardConfig.selector, "CBZEC_GUARD_PEG_BPS"));
        script.guard(c);
        c = _config();
        c.guardGracePeriod = 1 days + 1;
        vm.expectRevert(abi.encodeWithSelector(Deploy.InvalidGuardConfig.selector, "CBZEC_GUARD_GRACE"));
        script.guard(c);
        c = _config();
        c.guardOracleGapBps = 0;
        vm.expectRevert(abi.encodeWithSelector(Deploy.InvalidGuardConfig.selector, "CBZEC_GUARD_ORACLE_GAP_BPS"));
        script.guard(c);
    }

    function test_guardRefusesAPoolThatCannotAnswerTheAverage() public {
        Deploy.Config memory c = _config();
        guardPool.setMode(MockCLPool.Mode.Revert);
        vm.expectRevert(abi.encodeWithSelector(Deploy.NoObservationHistory.selector, "cbZEC guard pool", address(guardPool), uint32(1800)));
        script.guard(c);
    }
}

/// @dev RT-20261126-24: a provider at a non-recorded address that answers every getter with the verified constants.
contract ImpostorProvider {
    function getPool() external pure returns (address) {
        return BaseAddresses.AAVE_POOL;
    }

    function getPoolDataProvider() external pure returns (address) {
        return BaseAddresses.AAVE_POOL_DATA_PROVIDER;
    }

    function getPriceOracle() external pure returns (address) {
        return BaseAddresses.AAVE_ORACLE;
    }
}
