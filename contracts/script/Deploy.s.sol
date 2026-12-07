// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script, console2} from "forge-std/Script.sol";
import {OilskinAccountFactory} from "../src/account/OilskinAccountFactory.sol";
import {AaveV3Venue} from "../src/venues/AaveV3Venue.sol";
import {MorphoBlueVenue} from "../src/venues/MorphoBlueVenue.sol";
import {GuardedMorphoBlueVenue} from "../src/venues/GuardedMorphoBlueVenue.sol";
import {ChainlinkOracleAdapter} from "../src/oracle/ChainlinkOracleAdapter.sol";
import {IChainlinkAggregator} from "../src/interfaces/IChainlinkAggregator.sol";
import {SnuggleLpVenue} from "../src/venues/SnuggleLpVenue.sol";
import {CollateralRegistry} from "../src/registry/CollateralRegistry.sol";
import {AerodromeSwapAdapter} from "../src/swap/AerodromeSwapAdapter.sol";
import {StrategyRouter} from "../src/router/StrategyRouter.sol";
import {PerpsRouter} from "../src/router/PerpsRouter.sol";
import {IMessageTransmitterV2, ITokenMessengerV2} from "../src/interfaces/ICctpV2.sol";
import {PythOracleAdapter} from "../src/oracle/PythOracleAdapter.sol";
import {IPoolAddressesProvider} from "../src/interfaces/IAaveV3.sol";
import {IMorphoBlue, IMorphoOracle, MarketParams} from "../src/interfaces/IMorphoBlue.sol";
import {ICollateralRegistry} from "../src/interfaces/ICollateralRegistry.sol";
import {ISnuggleVault} from "../src/interfaces/ISnuggleVault.sol";
import {IAerodromeSwapRouter} from "../src/interfaces/IAerodromeSwapRouter.sol";
import {IAerodromeCLPool} from "../src/interfaces/IAerodromeCLPool.sol";
import {IPermit2} from "../src/interfaces/IPermit2.sol";
import {IPyth} from "../src/interfaces/IPyth.sol";
import {ILpVenue} from "../src/interfaces/ILpVenue.sol";
import {ISwapAdapter} from "../src/interfaces/ISwapAdapter.sol";
import {
    ISlipstreamGauge, ISlipstreamGaugeFactory, ISlipstreamNpm, ISlipstreamPool, ISlipstreamVoter
} from "../src/interfaces/ISlipstream.sol";

/// @dev The five pointers from Aero's LeafVoter to the token its claims pay, one per contract, written from
///      their public ABIs (VERIFIED-BASE-FACTS Addendum 27 §4). Script-only: no contract calls these.
interface IAeroRootChain {
    function ORCHESTRATOR() external view returns (address);
    function adapter() external view returns (address);
    function ROOT_MESSAGE_ORCHESTRATOR() external view returns (address);
    function VOTER() external view returns (address);
    function TOKEN() external view returns (address);
}
import {SlipstreamLpVenue} from "../src/venues/SlipstreamLpVenue.sol";
import {SlipstreamPoolSwapAdapter} from "../src/swap/SlipstreamPoolSwapAdapter.sol";
import {KeeperTwapGuard} from "../src/libraries/KeeperTwapGuard.sol";

/// @notice Base mainnet (chain id 8453) addresses — EVERY one from docs/VERIFIED-BASE-FACTS.md
///         (read live 2026-09-05) or AUDIT-FINDINGS Part 1 (engine, 2026-09-03). Nothing else may
///         appear here. On Base the deploy refuses any env value that differs from these
///         (`Deploy.requireBasePins`, RT-20261124-4 / RT-20261126-24).
library BaseAddresses {
    uint256 internal constant CHAIN_ID = 8453;

    address internal constant USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    address internal constant WETH = 0x4200000000000000000000000000000000000006;
    address internal constant CBBTC = 0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf;
    address internal constant CBZEC = 0xB2000000000000000000008501b13360000cb2EC;
    /// @dev Aero's AERO — what Aero's gauges pay (VERIFIED-BASE-FACTS Addendum 26 §3; the root Voter's
    ///      `TOKEN()`, read through the LeafVoter's chain in Addendum 27 §4). The direct venue's reward token.
    address internal constant AERO = 0x3f5bF3EdAc59d650D8fDf9657a71F2f904A3a4Ee;
    /// @dev AERODROME's old AERO token, which Aerodrome's gauges paid until they stopped on 2026-10-22. Kept
    ///      only as the MaxFi/Snuggle engine venue's reward token; nothing pays it to an Oilskin position now.
    address internal constant AERODROME_AERO = 0x940181a94A35A4569E4529A3CDfB74e38FD98631;

    address internal constant AAVE_POOL_ADDRESSES_PROVIDER = 0xe20fCBdBfFC4Dd138cE8b2E6FBb6CB49777ad64D;
    address internal constant AAVE_POOL = 0xA238Dd80C259a72e81d7e4664a9801593F98d1c5;
    address internal constant AAVE_POOL_DATA_PROVIDER = 0x0F43731EB8d45A581f4a36DD74F5f358bc90C73A;
    address internal constant AAVE_ORACLE = 0x2Cc0Fc26eD4563A5ce5e8bdcfe1A2878676Ae156;

    address internal constant CHAINLINK_CBBTC_USD = 0x07DA0E54543a844a80ABE69c8A12F22B3aA59f9D;
    address internal constant CHAINLINK_ETH_USD = 0x71041dddad3595F9CEd3DcCFBe3D1F4b0a16Bb70;
    address internal constant CHAINLINK_USDC_USD = 0x7e860098F58bBFC8648a4311b374B1D669a2bc6B;
    /// Live since 2026-09-13 (`VERIFIED-BASE-FACTS.md` Addendum 16). **18 decimals**, unlike every
    /// constant above it, and it prices ZEC rather than cbZEC — see `ChainlinkOracleAdapter`.
    address internal constant CHAINLINK_ZEC_USD = 0x69e5BC4988a9AF30Ec827C5609c0D41028446ec0;
    /// Chainlink's L2 Sequencer Uptime Feed proxy for Base mainnet (answer 0 = up, 1 = down), the
    /// `SEQUENCER_FEED` a `ChainlinkOracleAdapter` deploy takes. Source: docs.chain.link/data-feeds/
    /// l2-sequencer-feeds ("BASE Mainnet"), read 2026-11-22; probed the same day at block 61,101,561
    /// (code present, description "L2 Sequencer Uptime Status Feed", decimals 0, answer 0, startedAt
    /// 1782491507). Recorded in `VERIFIED-BASE-FACTS.md` Addendum 22.
    address internal constant CHAINLINK_L2_SEQUENCER_UPTIME = 0xBCF85224fc0756B9Fa45aA7892530B47e10b6433;

    address internal constant PYTH = 0x8250f4aF4B972684F7b336503E2D6dFeDeB1487a;
    bytes32 internal constant PYTH_ZEC_USD = 0xbe9b59d178f0d6a97ab4c343bff2aa69caa1eaae3e9048a65788c529b125bb24;

    /// @dev The Aerodrome-era cbZEC/USDC pool (gauge dead since 2026-10-22). Read only by the September fork
    ///      suite's historical reads; the direct venue binds to Aero's pool (`AERO_USDC_CBZEC_POOL`).
    address internal constant AERODROME_CBZEC_USDC_POOL = 0x0Fc47C17AF86078d809358db1b4db2DeBC988566;
    /// @dev The Slipstream CLFactory the SwapRouter `0xBE6D…18a5` is bound to: read as `factory()` from the
    ///      router and the NonfungiblePositionManager 2026-09-06, and from the WETH/USDC CL100 pool
    ///      `0xb2cc…DC59` 2026-09-10 at block 51,145,283 (VERIFIED-BASE-FACTS, the 2026-09-06 addendum and Addendum 5).
    address internal constant AERODROME_CL_FACTORY = 0x5e7BB104d84c7CB9B682AaC2F3d509f5F406809A;
    /// @dev The Slipstream SwapRouter bound to that factory: code present (9,908 B by `cast codesize`, re-read 2026-12-03 at block 65,534,159), `factory()` = the factory above,
    ///      `WETH9()` = the WETH predeploy (VERIFIED-BASE-FACTS, the 2026-09-06 addendum); its minimum-out refusal
    ///      re-read at block 62,681,992 (Addendum 28). Still required from `AERODROME_SWAP_ROUTER`, and on Base pinned to this.
    address internal constant AERODROME_SWAP_ROUTER = 0xBE6D8f0d05cC4be24d5167a3eF062215bE6D18a5;
    /// @dev Aero's concentrated-liquidity deployment, the one the direct venue binds to (D19; VERIFIED-BASE-FACTS
    ///      Addenda 26 and 27, read 2026-11-26, block 62,668,608): the CLFactory the USDC/cbZEC pool, the NPM and
    ///      the SwapRouter all answer as `factory()`; the NPM (`pool.nft()` = `gauge.nft()`); the pool's gauge
    ///      (`pool.gauge()`, `isGauge` and `isActivated` true); its gauge factory; and the LeafVoter.
    address internal constant AERO_CL_FACTORY = 0x9CB220581b91b0C83223012FE69688b92aD07a76;
    address internal constant AERO_NPM = 0x4857DB576eE0e45F10525eC59527BfD10beeC60b;
    address internal constant AERO_USDC_CBZEC_GAUGE = 0xCBa7452690663D6789C0115fe889C9da85Bf8c56;
    address internal constant AERO_GAUGE_FACTORY = 0xf437f62053ACB121665b8fDBfeA8F214FB8E589d;
    address internal constant AERO_LEAF_VOTER = 0x382409fad8503FbCdbB27A4211551fa03e884078;
    /// @dev The engine menu's USDC pools — the pools a keeper's unwind sells a leg of through the SwapRouter
    ///      (`packages/shared` `offerablePools()` with a USDC leg: aero-cbbtc-usdc, aero-usdc-weth-5,
    ///      aero-usdt-usdc). Each answered `factory()` = AERODROME_CL_FACTORY at Base block 62,654,381,
    ///      2026-11-26 (VERIFIED-BASE-FACTS Addendum 25). Next up 11: the router binds a swap route to the LP
    ///      pool by (tokens, spacing), and the SwapRouter resolves that pair on its own factory.
    address internal constant ENGINE_POOL_CBBTC_USDC = 0x4e962BB3889Bf030368F56810A9c96B83CB3E778;
    address internal constant ENGINE_POOL_WETH_USDC = 0xb2cc224c1c9feE385f8ad6a55b4d94E92359DC59;
    address internal constant ENGINE_POOL_USDT_USDC = 0xa41Bc0AFfbA7Fd420d186b84899d7ab2aC57fcD1;

    address internal constant MORPHO_BLUE = 0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb;
    /// @dev Morpho Blue markets, read from `idToMarketParams` 2026-09-07 at block 51,003,524
    ///      (VERIFIED-BASE-FACTS, Morpho addendum): USDC loan, 86 % LLTV, AdaptiveCurve IRM,
    ///      Chainlink-fed oracles. The venue re-derives each id from its params at construction.
    bytes32 internal constant MORPHO_MARKET_CBBTC_USDC =
        0x9103c3b4e834476c9a62ea009ba2c884ee42e94e6e314a26f04d312434191836;
    bytes32 internal constant MORPHO_MARKET_WETH_USDC =
        0x8793cf302b8ffd655ab97bd1c695dbd967807e8367a65cb2f4edaf1380ba1bda;
    /// @dev The cbZEC/USDC Morpho Blue market (VERIFIED-BASE-FACTS Addendum 18, block 58,213,735; its oracle
    ///      read in Addendum 20, block 60,856,431): USDC loan, cbZEC collateral, LLTV 62.5 %, oracle
    ///      `0xa3CB…A272` (immutable MorphoChainlinkOracleV2 over Chainlink ZEC/USD). Oilskin enters it only
    ///      through `GuardedMorphoBlueVenue` (MASTER-PLAN D18).
    bytes32 internal constant MORPHO_MARKET_CBZEC_USDC =
        0xe458a501c1103ca3b256f2bcb45d223263fb34b6349d82675494ce3a94ce1327;
    /// @dev Aero's USDC/cbZEC concentrated-liquidity pool, spacing 200 (VERIFIED-BASE-FACTS Addendum 19;
    ///      token0 USDC, token1 cbZEC, 900 observations holding ~97 minutes of history on 2026-11-23,
    ///      Addendum 24). The cbZEC guard's peg check reads its 30-minute average. Not the Aerodrome pool
    ///      above, whose gauge died on 2026-10-22.
    address internal constant AERO_USDC_CBZEC_POOL = 0xE7030bE388b8E247aBe0C9fa876673e83fBcBD3C;
    address internal constant PERMIT2 = 0x000000000022D473030F116dDEE9F6B43aC78BA3;
    /// @dev MaxFi / Snuggle engine proxy (AUDIT-FINDINGS-2026-09-03 Part 1, re-verified 2026-09-03).
    address internal constant SNUGGLE_ENGINE = 0x7D27CDfBFcC878F7E7349e216d44204BFd2AFd55;
    /// @dev Circle's CCTP V2 on Base (VERIFIED-SOLANA-FACTS Addendum 1, block 51,227,239, 2026-09-12; the
    ///      implementations behind the proxies, the ABI and the domains in Addendum 3, blocks 51,239,874–965,
    ///      2026-09-13): the messenger the router burns through and its transmitter (`localDomain()` 6),
    ///      plus Solana's domain — the destination of every `closeLpAndBurn`.
    address internal constant CCTP_TOKEN_MESSENGER_V2 = 0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d;
    address internal constant CCTP_MESSAGE_TRANSMITTER_V2 = 0x81D40F21F12A8F0E3252Bccb954D722d4c464B64;
    uint32 internal constant CCTP_DOMAIN_BASE = 6;
    uint32 internal constant CCTP_DOMAIN_SOLANA = 5;
    /// @dev HyperEVM's CCTP domain: `MessageTransmitterV2.localDomain()` on chain 999 and Base's own
    ///      `remoteTokenMessengers(19)`, both read 2026-09-25 (VERIFIED-PERPS-FACTS §7.4).
    uint32 internal constant CCTP_DOMAIN_HYPEREVM = 19;
}

/// @title Deploy — the v1 surface on Base.
///
/// Env:
///   CONFIRM_BASE_MAINNET     "true" to allow chain id 8453 (the guard)
///   TREASURY                 fee destination (required on mainnet; must not be the broadcaster)
///   REGISTRY_OWNER           CollateralRegistry owner — a Safe on mainnet (required on mainnet)
///   AERODROME_SWAP_ROUTER    Slipstream SwapRouter (required; on Base it must be BaseAddresses.AERODROME_SWAP_ROUTER)
///   PERFORMANCE_BPS          default 1000  (packages/shared FEES.performanceBps; capped on chain)
///   ENTRY_HF_FLOOR_WAD       default 1.13e18 (packages/shared ENTRY_HF_FLOOR; 1.13 since 2026-11-28, Next up 89)
///   CCTP_TOKEN_MESSENGER_V2  default BaseAddresses (Circle's messenger; 0 turns closeLpAndBurn off)
///   CCTP_DOMAIN_SOLANA       default 5 (Solana's CCTP domain, VERIFIED-SOLANA-FACTS Addendum 1)
///   CCTP_DOMAIN_HYPEREVM     default 19 (HyperEVM's CCTP domain, VERIFIED-PERPS-FACTS §7.4; 0 turns burnToPerp off)
///   PERP_FACTORY             default 0 — the OilskinAccountFactory on HyperEVM, with
///   PERP_ACCOUNT_IMPLEMENTATION  its IMPLEMENTATION(): together they let setPerpRecipient check a
///                            recipient by CREATE2 derivation; both zero = unchecked (the owner's word).
///                            On Base both must be zero until a HyperEVM deployment is pinned in BaseAddresses
///   REGISTRY_TIMELOCK_DELAY  default 172800 (2 days) — the IMMUTABLE delay on replacing an
///                            asset's venue. Bounded [1 hours, 30 days] by the registry.
///   MORPHO_MARKET_IDS        comma-separated bytes32 market ids for MorphoBlueVenue (default: the
///                            three verified Base markets, cbBTC, WETH and cbZEC; on Base every id must be
///                            one of those three, `requireBasePins`). Empty on a chain with no market → the
///                            venue deploys DISABLED. The registry keeps pointing at Aave either
///                            way; moving an asset to Morpho is proposeVenue → timelock → acceptVenue.
///   DEPLOY_DIRECT_LP_VENUE   default true: deploy the direct venue for Aero's USDC/cbZEC pool
///                            (`SlipstreamLpVenue` + `SlipstreamPoolSwapAdapter`) and hand both
///                            to the router; "false" (Base Sepolia, no such pool) leaves the
///                            router with the engine venue only
///   AERO_CBZEC_USDC_POOL / AERO_CBZEC_USDC_NPM / AERO_CBZEC_USDC_GAUGE  Aero's pool, position
///                            manager and gauge (defaults: the verified addresses; the guard checks
///                            the pool names both, the factory, the gauge's registration and the
///                            reward token)
///   AERO                     the direct venue's reward token (default: Aero's AERO)
///   ENGINE_REWARD_TOKEN      the engine venue's reward token (default: Aerodrome's old AERO)
///   CBZEC GUARD (MASTER-PLAN D18, D20, D21) — deployed when MORPHO_MARKET_IDS includes a market whose
///   collateral is cbZEC (the default does). The Morpho venue is then a GuardedMorphoBlueVenue, cbZEC is
///   registered at it DISABLED, and the registry owner switches it on later (`setEnabled`, one call).
///   On Base the market id, the guard pool and both feeds must be the `BaseAddresses` ones (RT-20261124-4).
///   The numbers are the founder's, approved 2026-11-23 (D21); each is immutable once deployed:
///   CBZEC_GUARD_POOL           default Aero USDC/cbZEC (the peg check's 30-minute average)
///   CHAINLINK_ZEC_USD          default the verified ZEC/USD proxy (18 decimals)
///   CHAINLINK_SEQUENCER_UPTIME default Base's L2 sequencer uptime feed (Addendum 22)
///   CBZEC_GUARD_MAX_AGE        default 90000 s (the feed's 24 h heartbeat + 1 h)
///   CBZEC_GUARD_PEG_BPS        default 300 (3 %)
///   CBZEC_GUARD_TWAP_WINDOW    default 1800 s
///   CBZEC_GUARD_GRACE          default 3600 s after a sequencer restart
///   CBZEC_GUARD_ORACLE_GAP_BPS default 50 (Morpho's own oracle vs the guard)
///   CBZEC_POOL_HISTORY         default 9000: raise the pool's observation cardinality to this many,
///                              800 at a time (about 18 million gas per step); 0 skips it
///   DEPLOY_PYTH_ADAPTER      "true" to also deploy the v1.1 PythOracleAdapter (unused in v1)
///   PYTH_MAX_AGE / PYTH_MAX_DEVIATION_BPS / PYTH_TWAP_WINDOW  adapter params (defaults 60 / 300 / 1800)
///   ALLOW_ANY_CHAIN          "true" to run on a non-Base chain with ALL addresses given by env
///                            (local / test only; every constant above can be overridden by an env
///                            var of the same name OFF Base. On Base every dependency must equal its
///                            BaseAddresses constant — `requireBasePins` — and the CCTP messenger and
///                            domains may only be the constant or 0, which turns that rail off)
///
/// Usage:
///   CONFIRM_BASE_MAINNET=true TREASURY=0x… REGISTRY_OWNER=0x… AERODROME_SWAP_ROUTER=0x… \
///   forge script script/Deploy.s.sol --rpc-url $BASE_RPC_URL --broadcast --verify
contract Deploy is Script {
    struct Config {
        address usdc;
        address weth;
        address cbbtc;
        address cbzec;
        /// @dev The direct venue's reward token (Aero's AERO).
        address aero;
        /// @dev The engine venue's reward token (Aerodrome's old AERO).
        address engineRewardToken;
        address aaveProvider;
        address chainlinkCbbtcUsd;
        address chainlinkEthUsd;
        address pyth;
        bytes32 pythZecUsd;
        address cbzecUsdcPool;
        /// @dev Aero's position manager and the pool's gauge (direct venue).
        address cbzecUsdcNpm;
        address cbzecUsdcGauge;
        bool deployDirectLpVenue;
        address morpho;
        bytes32[] morphoMarketIds;
        address permit2;
        address engine;
        address aerodromeSwapRouter;
        address treasury;
        address registryOwner;
        /// @dev Who sends the setup transactions: the broadcaster in `run()`, the caller in tests.
        address deployer;
        uint256 performanceBps;
        uint256 entryHfFloorWad;
        uint256 registryTimelockDelay;
        /// @dev The cbZEC guard (D18, D20, D21); used only when a Morpho market's collateral is cbZEC.
        address cbzecGuardPool;
        address chainlinkZecUsd;
        address sequencerUptimeFeed;
        uint256 guardMaxAge;
        uint256 guardPegBps;
        uint32 guardTwapWindow;
        uint256 guardGracePeriod;
        uint256 guardOracleGapBps;
        uint16 cbzecPoolHistory;
        bool deployPythAdapter;
        uint256 pythMaxAge;
        uint256 pythMaxDeviationBps;
        uint32 pythTwapWindow;
        /// @dev Circle's TokenMessengerV2 for `StrategyRouter.closeLpAndBurn`; zero = the cross-chain loop
        ///      is off on this deployment (the router refuses the burn by name). And Solana's CCTP domain.
        address cctpTokenMessenger;
        uint32 cctpDomainSolana;
        /// @dev HyperEVM's CCTP domain (0 = the perps rail is off) and, when the HyperEVM deployment is known, its
        ///      account factory and implementation for the recipient derivation check (both or neither).
        uint32 cctpDomainHyperEvm;
        address perpFactory;
        address perpAccountImplementation;
        /// @dev CONFIRM_BASE_MAINNET — the explicit opt-in the guard requires on chain id 8453.
        bool confirmBaseMainnet;
        /// @dev ALLOW_ANY_CHAIN — run on a non-Base chain with every address given by env (tests).
        bool allowAnyChain;
    }

    struct Deployed {
        OilskinAccountFactory factory;
        AaveV3Venue aaveVenue;
        MorphoBlueVenue morphoVenue;
        SnuggleLpVenue lpVenue;
        CollateralRegistry registry;
        AerodromeSwapAdapter swapAdapter;
        /// @dev The direct Slipstream venue and its pool-direct adapter; zero when not deployed.
        SlipstreamPoolSwapAdapter poolSwapAdapter;
        SlipstreamLpVenue directLpVenue;
        StrategyRouter router;
        PerpsRouter perpsRouter;
        PythOracleAdapter pythAdapter;
        /// @dev The cbZEC entry guard; zero when no Morpho market here takes cbZEC.
        ChainlinkOracleAdapter cbzecGuard;
    }

    error UnsupportedChain(uint256 chainId);
    error MainnetNotConfirmed();
    error MissingEnv(string name);
    error NoCode(string name, address addr);
    error AaveProviderDrift(string what, address expected, address actual);
    /// @notice The cbZEC/USDC pool no longer names the position manager, gauge or factory recorded
    ///         in VERIFIED-BASE-FACTS: re-read before deploying the direct venue.
    error SlipstreamDrift(string what, address expected, address actual);
    /// @notice A pool the direct venue would serve cannot answer `observe` over the keeper guard's window.
    error NoObservationHistory(string name, address pool, uint32 window);
    error UnexpectedToken(string what);
    /// @notice The CCTP messenger no longer names the transmitter recorded in VERIFIED-SOLANA-FACTS, or the
    ///         transmitter's domain / the Solana route is not what was recorded: re-read before deploying.
    error CctpDrift(string what, address expected, address actual);
    error CctpDomainDrift(string what, uint32 domain);
    /// @notice The HyperEVM factory and its implementation were given one without the other.
    error PerpFactoryIncomplete(address factory, address implementation);
    /// @notice On mainnet the fee destination must not be the broadcasting key (audit wave 2, S-LOW-1).
    error TreasuryIsBroadcaster(address treasury);
    /// @notice On mainnet the registry owner must be a contract (a Safe), never an EOA (audit wave 2, S-LOW-1).
    error RegistryOwnerNotAContract(address registryOwner);
    /// @notice A guard number is zero or outside what the adapter / venue accept.
    error InvalidGuardConfig(string what);
    /// @notice On Base mainnet a dependency the env named is not the address `BaseAddresses` records from
    ///         VERIFIED-BASE-FACTS (RT-20261124-4, RT-20261126-24). A poisoned or careless deploy env must not
    ///         be able to swap in a lookalike; to change one, change the constant in a reviewed commit.
    error NotPinned(string what, address expected, address actual);
    /// @notice On Base mainnet `MORPHO_MARKET_IDS` names a market that is not one of the verified ones. A market
    ///         id is the hash of its loan token, collateral, oracle, IRM and LLTV, so pinning the id (with Morpho
    ///         itself pinned) pins the oracle and the LLTV too (RT-20261124-4).
    error MarketNotPinned(bytes32 id);
    /// @notice On Base mainnet the Pyth feed id is not the recorded one.
    error FeedIdNotPinned(bytes32 expected, bytes32 actual);
    /// @notice On Base mainnet a CCTP destination domain is neither the recorded one nor 0 (that rail off): a swap
    ///         of Solana's 5 and HyperEVM's 19 would send every Base-to-Solana burn to HyperEVM (RT-20261126-24).
    error CctpDomainNotPinned(string what, uint32 expected, uint32 actual);
    /// @notice On Base mainnet a NUMBER the env can name is not the recorded one (RT-20261203-7). `NotPinned` covers
    ///         addresses; the registry's immutable venue-change delay and the entry floor are what the copy promises
    ///         ("two days", HF 1.13), so an env must not be able to cut them in an unreviewed deploy.
    error NumberNotPinned(string what, uint256 expected, uint256 actual);

    /// @dev Observation slots added per call when raising the pool's history: ~23,000 gas each
    ///      (simulated 2026-11-23), so ~18.4 million gas a call, under Base's 40 million per block.
    uint16 internal constant POOL_HISTORY_STEP = 800;

    string internal constant CBZEC_NOTE = "no collateral market on Base yet";
    string internal constant CBZEC_GUARDED_NOTE = "registry owner switches it on (MASTER-PLAN D18)";

    function run() external virtual returns (Deployed memory d) {
        Config memory c = configFromEnv();
        guard(c);
        vm.startBroadcast();
        d = deploy(c);
        vm.stopBroadcast();
        _log(d);
    }

    // ---------------------------------------------------------------- config

    function defaultMorphoMarketIds() public pure returns (bytes32[] memory ids) {
        ids = new bytes32[](3);
        ids[0] = BaseAddresses.MORPHO_MARKET_CBBTC_USDC;
        ids[1] = BaseAddresses.MORPHO_MARKET_WETH_USDC;
        ids[2] = BaseAddresses.MORPHO_MARKET_CBZEC_USDC;
    }

    function configFromEnv() public view returns (Config memory c) {
        c.usdc = vm.envOr("USDC", BaseAddresses.USDC);
        c.weth = vm.envOr("WETH", BaseAddresses.WETH);
        c.cbbtc = vm.envOr("CBBTC", BaseAddresses.CBBTC);
        c.cbzec = vm.envOr("CBZEC", BaseAddresses.CBZEC);
        c.aero = vm.envOr("AERO", BaseAddresses.AERO);
        c.engineRewardToken = vm.envOr("ENGINE_REWARD_TOKEN", BaseAddresses.AERODROME_AERO);
        c.aaveProvider = vm.envOr("AAVE_POOL_ADDRESSES_PROVIDER", BaseAddresses.AAVE_POOL_ADDRESSES_PROVIDER);
        c.chainlinkCbbtcUsd = vm.envOr("CHAINLINK_CBBTC_USD", BaseAddresses.CHAINLINK_CBBTC_USD);
        c.chainlinkEthUsd = vm.envOr("CHAINLINK_ETH_USD", BaseAddresses.CHAINLINK_ETH_USD);
        c.pyth = vm.envOr("PYTH", BaseAddresses.PYTH);
        c.pythZecUsd = vm.envOr("PYTH_ZEC_USD", BaseAddresses.PYTH_ZEC_USD);
        c.cbzecUsdcPool = vm.envOr("AERO_CBZEC_USDC_POOL", BaseAddresses.AERO_USDC_CBZEC_POOL);
        c.cbzecUsdcNpm = vm.envOr("AERO_CBZEC_USDC_NPM", BaseAddresses.AERO_NPM);
        c.cbzecUsdcGauge = vm.envOr("AERO_CBZEC_USDC_GAUGE", BaseAddresses.AERO_USDC_CBZEC_GAUGE);
        c.deployDirectLpVenue = vm.envOr("DEPLOY_DIRECT_LP_VENUE", true);
        c.morpho = vm.envOr("MORPHO_BLUE", BaseAddresses.MORPHO_BLUE);
        c.morphoMarketIds = vm.envOr("MORPHO_MARKET_IDS", ",", defaultMorphoMarketIds());
        c.permit2 = vm.envOr("PERMIT2", BaseAddresses.PERMIT2);
        c.engine = vm.envOr("SNUGGLE_ENGINE", BaseAddresses.SNUGGLE_ENGINE);
        c.aerodromeSwapRouter = vm.envOr("AERODROME_SWAP_ROUTER", address(0));
        c.treasury = vm.envOr("TREASURY", address(0));
        c.registryOwner = vm.envOr("REGISTRY_OWNER", address(0));
        c.deployer = msg.sender;
        c.performanceBps = vm.envOr("PERFORMANCE_BPS", uint256(1000));
        c.entryHfFloorWad = vm.envOr("ENTRY_HF_FLOOR_WAD", uint256(1.13e18));
        c.registryTimelockDelay = vm.envOr("REGISTRY_TIMELOCK_DELAY", uint256(2 days));
        c.cbzecGuardPool = vm.envOr("CBZEC_GUARD_POOL", BaseAddresses.AERO_USDC_CBZEC_POOL);
        c.chainlinkZecUsd = vm.envOr("CHAINLINK_ZEC_USD", BaseAddresses.CHAINLINK_ZEC_USD);
        c.sequencerUptimeFeed = vm.envOr("CHAINLINK_SEQUENCER_UPTIME", BaseAddresses.CHAINLINK_L2_SEQUENCER_UPTIME);
        c.guardMaxAge = vm.envOr("CBZEC_GUARD_MAX_AGE", uint256(90_000));
        c.guardPegBps = vm.envOr("CBZEC_GUARD_PEG_BPS", uint256(300));
        c.guardTwapWindow = uint32(vm.envOr("CBZEC_GUARD_TWAP_WINDOW", uint256(1800)));
        c.guardGracePeriod = vm.envOr("CBZEC_GUARD_GRACE", uint256(3600));
        c.guardOracleGapBps = vm.envOr("CBZEC_GUARD_ORACLE_GAP_BPS", uint256(50));
        c.cbzecPoolHistory = uint16(vm.envOr("CBZEC_POOL_HISTORY", uint256(9000)));
        c.deployPythAdapter = vm.envOr("DEPLOY_PYTH_ADAPTER", false);
        c.pythMaxAge = vm.envOr("PYTH_MAX_AGE", uint256(60));
        c.pythMaxDeviationBps = vm.envOr("PYTH_MAX_DEVIATION_BPS", uint256(300));
        c.pythTwapWindow = uint32(vm.envOr("PYTH_TWAP_WINDOW", uint256(1800)));
        c.cctpTokenMessenger = vm.envOr("CCTP_TOKEN_MESSENGER_V2", BaseAddresses.CCTP_TOKEN_MESSENGER_V2);
        c.cctpDomainSolana = uint32(vm.envOr("CCTP_DOMAIN_SOLANA", uint256(BaseAddresses.CCTP_DOMAIN_SOLANA)));
        c.cctpDomainHyperEvm = uint32(vm.envOr("CCTP_DOMAIN_HYPEREVM", uint256(BaseAddresses.CCTP_DOMAIN_HYPEREVM)));
        c.perpFactory = vm.envOr("PERP_FACTORY", address(0));
        c.perpAccountImplementation = vm.envOr("PERP_ACCOUNT_IMPLEMENTATION", address(0));
        c.confirmBaseMainnet = vm.envOr("CONFIRM_BASE_MAINNET", false);
        c.allowAnyChain = vm.envOr("ALLOW_ANY_CHAIN", false);
    }

    // ----------------------------------------------------------------- guard

    /// @notice Refuses to deploy unless the chain is Base with explicit confirmation (or a
    ///         non-Base chain with ALLOW_ANY_CHAIN), every required env is set, every dependency
    ///         holds code, and Aave's provider still resolves to the verified pool / data provider
    ///         / oracle. A drift means VERIFIED-BASE-FACTS must be re-read before deploying.
    function guard(Config memory c) public view {
        bool isBase = block.chainid == BaseAddresses.CHAIN_ID;
        // The two opt-ins travel in the config (read from env by `configFromEnv`), so this guard is
        // a pure function of its argument: tests no longer race on process-wide `vm.setEnv`.
        if (isBase) {
            if (!c.confirmBaseMainnet) revert MainnetNotConfirmed();
        } else if (!c.allowAnyChain) {
            revert UnsupportedChain(block.chainid);
        }
        if (c.treasury == address(0)) revert MissingEnv("TREASURY");
        if (c.registryOwner == address(0)) revert MissingEnv("REGISTRY_OWNER");
        if (c.aerodromeSwapRouter == address(0)) revert MissingEnv("AERODROME_SWAP_ROUTER");
        if (isBase) {
            // What the header above promises, enforced (audit wave 2, S-LOW-1): the treasury is
            // immutable in SnuggleLpVenue and must not be the key that broadcasts; the registry
            // owner must be a contract — a Safe — never a personal key left in the shell by the
            // Sepolia runbook. Off mainnet both are allowed (a local chain, Sepolia's own script).
            if (c.treasury == c.deployer) revert TreasuryIsBroadcaster(c.treasury);
            if (c.registryOwner.code.length == 0) revert RegistryOwnerNotAContract(c.registryOwner);
            // Every dependency the env can name must be the recorded one; only then ask it about itself.
            requireBasePins(c);
        }

        _requireCode("USDC", c.usdc);
        _requireCode("WETH", c.weth);
        _requireCode("cbBTC", c.cbbtc);
        _requireCode("AERO", c.aero);
        _requireCode("engine reward token", c.engineRewardToken);
        _requireCode("Aave PoolAddressesProvider", c.aaveProvider);
        _requireCode("Permit2", c.permit2);
        _requireCode("Snuggle engine", c.engine);
        _requireCode("Aerodrome SwapRouter", c.aerodromeSwapRouter);
        _requireCode("Morpho Blue", c.morpho);
        // cbZEC is a B20 precompile: eth_getCode returns 0xef (1 byte) — presence, not size.
        if (c.cbzec.code.length == 0) revert NoCode("cbZEC", c.cbzec);

        if (isBase) {
            IPoolAddressesProvider p = IPoolAddressesProvider(c.aaveProvider);
            if (p.getPool() != BaseAddresses.AAVE_POOL) {
                revert AaveProviderDrift("pool", BaseAddresses.AAVE_POOL, p.getPool());
            }
            if (p.getPoolDataProvider() != BaseAddresses.AAVE_POOL_DATA_PROVIDER) {
                revert AaveProviderDrift("dataProvider", BaseAddresses.AAVE_POOL_DATA_PROVIDER, p.getPoolDataProvider());
            }
            if (p.getPriceOracle() != BaseAddresses.AAVE_ORACLE) {
                revert AaveProviderDrift("oracle", BaseAddresses.AAVE_ORACLE, p.getPriceOracle());
            }
            // The engine must answer the index getter shape we build on (FACT 1): a fresh address
            // has no positions, so index 0 must REVERT (an array-returning getter would not).
            (bool ok,) = c.engine.staticcall(
                abi.encodeCall(ISnuggleVault.userPositions, (address(0xdead), 0))
            );
            if (ok) revert UnexpectedToken("engine userPositions(address,uint256) did not revert past end");
            // Next up 11: the SwapRouter, and every engine USDC pool a keeper sells a leg of, on one factory.
            address[] memory enginePools = new address[](3);
            enginePools[0] = BaseAddresses.ENGINE_POOL_CBBTC_USDC;
            enginePools[1] = BaseAddresses.ENGINE_POOL_WETH_USDC;
            enginePools[2] = BaseAddresses.ENGINE_POOL_USDT_USDC;
            requireEngineRouteFactories(c.aerodromeSwapRouter, BaseAddresses.AERODROME_CL_FACTORY, enginePools);
        }

        // The direct venue's three contracts, after the Aave checks so an Aave drift is named first.
        if (c.deployDirectLpVenue) {
            _requireCode("cbZEC/USDC pool", c.cbzecUsdcPool);
            _requireCode("Aero NPM", c.cbzecUsdcNpm);
            _requireCode("cbZEC/USDC gauge", c.cbzecUsdcGauge);
            // The pool must name the manager and the gauge the venue binds to; the gauge must be one its
            // factory made and the LeafVoter has activated — the venue's constructor re-checks the
            // pointers, this names the drift first.
            ISlipstreamPool pool = ISlipstreamPool(c.cbzecUsdcPool);
            ISlipstreamGauge gauge = ISlipstreamGauge(c.cbzecUsdcGauge);
            if (pool.nft() != c.cbzecUsdcNpm) revert SlipstreamDrift("pool.nft", c.cbzecUsdcNpm, pool.nft());
            if (pool.gauge() != c.cbzecUsdcGauge) revert SlipstreamDrift("pool.gauge", c.cbzecUsdcGauge, pool.gauge());
            // The launch pool is USDC/cbZEC (token0 USDC, token1 cbZEC, Addendum 26 §1): another pool with a
            // live gauge would pass every check above (7b-1 review F5).
            if (pool.token0() != c.usdc) revert SlipstreamDrift("pool.token0", c.usdc, pool.token0());
            if (pool.token1() != c.cbzec) revert SlipstreamDrift("pool.token1", c.cbzec, pool.token1());
            if (!ISlipstreamGaugeFactory(gauge.gaugeFactory()).isGauge(c.cbzecUsdcGauge)) {
                revert SlipstreamDrift("gaugeFactory.isGauge", c.cbzecUsdcGauge, address(0));
            }
            if (!ISlipstreamVoter(gauge.voter()).isActivated(c.cbzecUsdcGauge)) {
                revert SlipstreamDrift("voter.isActivated", c.cbzecUsdcGauge, address(0));
            }
            if (isBase) {
                if (pool.factory() != BaseAddresses.AERO_CL_FACTORY) {
                    revert SlipstreamDrift("pool.factory", BaseAddresses.AERO_CL_FACTORY, pool.factory());
                }
                address npmFactory = ISlipstreamNpm(c.cbzecUsdcNpm).factory();
                if (npmFactory != BaseAddresses.AERO_CL_FACTORY) {
                    revert SlipstreamDrift("npm.factory", BaseAddresses.AERO_CL_FACTORY, npmFactory);
                }
                if (gauge.gaugeFactory() != BaseAddresses.AERO_GAUGE_FACTORY) {
                    revert SlipstreamDrift("gauge.gaugeFactory", BaseAddresses.AERO_GAUGE_FACTORY, gauge.gaugeFactory());
                }
                if (gauge.voter() != BaseAddresses.AERO_LEAF_VOTER) {
                    revert SlipstreamDrift("gauge.voter", BaseAddresses.AERO_LEAF_VOTER, gauge.voter());
                }
                // Aero's gauge has no `rewardToken()`: what a claim pays is the root Voter's `TOKEN()`,
                // reached through the LeafVoter's own pointers (Addendum 27 §4). Read the whole chain.
                address paid = _aeroRewardToken(gauge.voter());
                if (paid != c.aero) revert SlipstreamDrift("rootVoter.TOKEN", c.aero, paid);
            }
            // The keeper's price guard (AUDIT-2026-11-22 RC-2) fails closed on a pool that cannot answer
            // `observe` over its window: a venue over such a pool would deploy and then never let a keeper
            // act. Named here, before anything is deployed. The engine's pools cannot be enumerated from
            // this script; for those the guard itself refuses, per pool, at the moment a keeper acts.
            _requireObservationHistory("cbZEC/USDC pool", c.cbzecUsdcPool);
        }
        // CCTP, last (an Aave or Slipstream drift is named first): optional — zero = the loop is off — and
        // when named it must hold code; on Base it must still be the deployment the facts file records
        // and know the Solana route.
        if (c.cctpTokenMessenger != address(0)) {
            _requireCode("CCTP TokenMessengerV2", c.cctpTokenMessenger);
            if (isBase) {
                address t = ITokenMessengerV2(c.cctpTokenMessenger).localMessageTransmitter();
                if (t != BaseAddresses.CCTP_MESSAGE_TRANSMITTER_V2) {
                    revert CctpDrift("messenger.localMessageTransmitter", BaseAddresses.CCTP_MESSAGE_TRANSMITTER_V2, t);
                }
                uint32 dom = IMessageTransmitterV2(t).localDomain();
                if (dom != BaseAddresses.CCTP_DOMAIN_BASE) revert CctpDomainDrift("transmitter.localDomain", dom);
                if (c.cctpDomainSolana != 0 && ITokenMessengerV2(c.cctpTokenMessenger).remoteTokenMessengers(c.cctpDomainSolana) == bytes32(0)) {
                    revert CctpDomainDrift("messenger.remoteTokenMessengers", c.cctpDomainSolana);
                }
                // The perps rail (D5): Base's messenger must know the route to HyperEVM (facts §7.4 read it).
                if (c.cctpDomainHyperEvm != 0 && ITokenMessengerV2(c.cctpTokenMessenger).remoteTokenMessengers(c.cctpDomainHyperEvm) == bytes32(0)) {
                    revert CctpDomainDrift("messenger.remoteTokenMessengers", c.cctpDomainHyperEvm);
                }
            }
        }
        if ((c.perpFactory == address(0)) != (c.perpAccountImplementation == address(0))) {
            revert PerpFactoryIncomplete(c.perpFactory, c.perpAccountImplementation);
        }
        // The cbZEC guard, when a Morpho market here takes cbZEC: its feeds and pool hold code, its numbers
        // are in range, and the pool can already answer the guard's 30-minute average (a guard that could
        // not would refuse every entry from the day it deployed).
        if (_cbzecMarketPresent(c)) {
            _requireCode("Chainlink ZEC/USD", c.chainlinkZecUsd);
            _requireCode("Chainlink sequencer uptime feed", c.sequencerUptimeFeed);
            _requireCode("cbZEC guard pool", c.cbzecGuardPool);
            if (c.guardMaxAge == 0) revert InvalidGuardConfig("CBZEC_GUARD_MAX_AGE");
            if (c.guardPegBps == 0 || c.guardPegBps >= 10_000) revert InvalidGuardConfig("CBZEC_GUARD_PEG_BPS");
            if (c.guardTwapWindow == 0) revert InvalidGuardConfig("CBZEC_GUARD_TWAP_WINDOW");
            if (c.guardGracePeriod == 0 || c.guardGracePeriod > 1 days) revert InvalidGuardConfig("CBZEC_GUARD_GRACE");
            if (c.guardOracleGapBps == 0 || c.guardOracleGapBps >= 10_000) {
                revert InvalidGuardConfig("CBZEC_GUARD_ORACLE_GAP_BPS");
            }
            _requireObservationHistoryOver("cbZEC guard pool", c.cbzecGuardPool, c.guardTwapWindow);
        }
    }

    /// @notice Base mainnet only (called by `guard`): every dependency the env may override equals its
    ///         `BaseAddresses` constant. Asking an env-named contract to describe itself proves nothing — an
    ///         impostor answers with the real constants — so the addresses themselves are compared. There is
    ///         no opt-out: an env switch to skip this would be as poisonable as the values it guards.
    function requireBasePins(Config memory c) public pure {
        _pin("USDC", BaseAddresses.USDC, c.usdc);
        _pin("CBZEC", BaseAddresses.CBZEC, c.cbzec);
        _pin("MORPHO_BLUE", BaseAddresses.MORPHO_BLUE, c.morpho);
        // RT-20261124-4: the cbZEC market, its guard pool and both feeds are what the facts file read.
        for (uint256 i = 0; i < c.morphoMarketIds.length; i++) {
            bytes32 id = c.morphoMarketIds[i];
            if (
                id != BaseAddresses.MORPHO_MARKET_CBBTC_USDC && id != BaseAddresses.MORPHO_MARKET_WETH_USDC
                    && id != BaseAddresses.MORPHO_MARKET_CBZEC_USDC
            ) revert MarketNotPinned(id);
        }
        _pin("CBZEC_GUARD_POOL", BaseAddresses.AERO_USDC_CBZEC_POOL, c.cbzecGuardPool);
        _pin("CHAINLINK_ZEC_USD", BaseAddresses.CHAINLINK_ZEC_USD, c.chainlinkZecUsd);
        _pin("CHAINLINK_SEQUENCER_UPTIME", BaseAddresses.CHAINLINK_L2_SEQUENCER_UPTIME, c.sequencerUptimeFeed);
        // RT-20261126-24: everything else the env can name. The drift checks that follow in `guard` (Aave's
        // provider getters, the messenger's transmitter, the pool's pointers) still run: they catch the RECORDED
        // contracts changing under us, which a pin cannot.
        _pin("WETH", BaseAddresses.WETH, c.weth);
        _pin("CBBTC", BaseAddresses.CBBTC, c.cbbtc);
        _pin("AERO", BaseAddresses.AERO, c.aero);
        _pin("ENGINE_REWARD_TOKEN", BaseAddresses.AERODROME_AERO, c.engineRewardToken);
        _pin("AAVE_POOL_ADDRESSES_PROVIDER", BaseAddresses.AAVE_POOL_ADDRESSES_PROVIDER, c.aaveProvider);
        _pin("CHAINLINK_CBBTC_USD", BaseAddresses.CHAINLINK_CBBTC_USD, c.chainlinkCbbtcUsd);
        _pin("CHAINLINK_ETH_USD", BaseAddresses.CHAINLINK_ETH_USD, c.chainlinkEthUsd);
        _pin("PYTH", BaseAddresses.PYTH, c.pyth);
        if (c.pythZecUsd != BaseAddresses.PYTH_ZEC_USD) revert FeedIdNotPinned(BaseAddresses.PYTH_ZEC_USD, c.pythZecUsd);
        _pin("AERO_CBZEC_USDC_POOL", BaseAddresses.AERO_USDC_CBZEC_POOL, c.cbzecUsdcPool);
        _pin("AERO_CBZEC_USDC_NPM", BaseAddresses.AERO_NPM, c.cbzecUsdcNpm);
        _pin("AERO_CBZEC_USDC_GAUGE", BaseAddresses.AERO_USDC_CBZEC_GAUGE, c.cbzecUsdcGauge);
        _pin("PERMIT2", BaseAddresses.PERMIT2, c.permit2);
        _pin("SNUGGLE_ENGINE", BaseAddresses.SNUGGLE_ENGINE, c.engine);
        _pin("AERODROME_SWAP_ROUTER", BaseAddresses.AERODROME_SWAP_ROUTER, c.aerodromeSwapRouter);
        // The CCTP rail may be switched off (0), never pointed elsewhere.
        if (c.cctpTokenMessenger != address(0)) {
            _pin("CCTP_TOKEN_MESSENGER_V2", BaseAddresses.CCTP_TOKEN_MESSENGER_V2, c.cctpTokenMessenger);
        }
        if (c.cctpDomainSolana != 0 && c.cctpDomainSolana != BaseAddresses.CCTP_DOMAIN_SOLANA) {
            revert CctpDomainNotPinned("CCTP_DOMAIN_SOLANA", BaseAddresses.CCTP_DOMAIN_SOLANA, c.cctpDomainSolana);
        }
        if (c.cctpDomainHyperEvm != 0 && c.cctpDomainHyperEvm != BaseAddresses.CCTP_DOMAIN_HYPEREVM) {
            revert CctpDomainNotPinned("CCTP_DOMAIN_HYPEREVM", BaseAddresses.CCTP_DOMAIN_HYPEREVM, c.cctpDomainHyperEvm);
        }
        // RT-20261203-7: the NUMBERS the copy promises, pinned like the addresses. The registry keeps the delay
        // immutably (it accepts anything in [1 hours, 30 days]) and the web hard-codes "two days" without reading
        // it, so a careless env must not be able to deploy a one-hour exit window. The entry floor is the risk floor
        // the product states (HF 1.13 since 2026-11-28). `PERFORMANCE_BPS` and `TREASURY` are business inputs the
        // founder sets per deployment, not promises, and are checked for presence by `guard` instead.
        if (c.registryTimelockDelay != 2 days) {
            revert NumberNotPinned("REGISTRY_TIMELOCK_DELAY", 2 days, c.registryTimelockDelay);
        }
        if (c.entryHfFloorWad != 1.13e18) revert NumberNotPinned("ENTRY_HF_FLOOR_WAD", 1.13e18, c.entryHfFloorWad);
        // The HyperEVM factory and its implementation become `PerpsRouter` immutables that `setPerpRecipient` derives
        // the expected perps clone from (2026-12-07: the perps rail moved off StrategyRouter). No HyperEVM deployment is recorded in BaseAddresses yet, so on Base both stay
        // zero (unchecked: the owner's word) until one is pinned here; an env naming any pair is refused.
        _pin("PERP_FACTORY", address(0), c.perpFactory);
        _pin("PERP_ACCOUNT_IMPLEMENTATION", address(0), c.perpAccountImplementation);
    }

    function _pin(string memory what, address expected, address actual) internal pure {
        if (actual != expected) revert NotPinned(what, expected, actual);
    }

    /// @notice True when one of `c.morphoMarketIds` lends against cbZEC — read from Morpho, not assumed.
    function _cbzecMarketPresent(Config memory c) internal view returns (bool) {
        return _cbzecMarketIndex(c) < c.morphoMarketIds.length;
    }

    function _cbzecMarketIndex(Config memory c) internal view returns (uint256 i) {
        for (i = 0; i < c.morphoMarketIds.length; i++) {
            (, address collateral,,,) = IMorphoBlue(c.morpho).idToMarketParams(c.morphoMarketIds[i]);
            if (collateral == c.cbzec) return i;
        }
    }

    // ---------------------------------------------------------------- deploy

    function deploy(Config memory c) public returns (Deployed memory d) {
        d.factory = new OilskinAccountFactory(c.permit2);
        // Next up 102: the factory the swap adapter's router resolves pools on (on Base mainnet, asserted above to be
        // BaseAddresses.AERODROME_CL_FACTORY by `requireEngineRouteFactories`), so venue and adapter agree by construction.
        d.lpVenue = new SnuggleLpVenue(
            ISnuggleVault(c.engine), c.engineRewardToken, c.treasury, c.performanceBps, IFactoryView(c.aerodromeSwapRouter).factory()
        );
        // Registry FIRST: the collateral venue enforces the registry's entry floor and offer flags
        // itself, so it needs the registry address at construction (and the registry only needs the
        // venue when an asset is registered, after both exist).
        // Owned by the deployer during setup, then handed to REGISTRY_OWNER (2-step).
        d.registry = new CollateralRegistry(c.deployer, c.entryHfFloorWad, c.registryTimelockDelay);
        d.aaveVenue = new AaveV3Venue(IPoolAddressesProvider(c.aaveProvider), ICollateralRegistry(address(d.registry)));
        // Built over the verified markets and enforcing the same registry, but NOT the registry's
        // venue for anything at deploy time: the owner moves an asset here with proposeVenue →
        // TIMELOCK_DELAY → acceptVenue, never in one transaction.
        // With a cbZEC market among them, the venue is the GUARDED one (D18): every supply or borrow in the
        // cbZEC market first asks the Chainlink guard (fresh price, sequencer up, cbZEC on its peg) and checks
        // Morpho's own oracle against it. Withdraw and repay are never gated. Other markets are unguarded.
        bool guarded = _cbzecMarketPresent(c);
        if (guarded) {
            d.cbzecGuard = new ChainlinkOracleAdapter(
                IChainlinkAggregator(c.chainlinkZecUsd),
                IAerodromeCLPool(c.cbzecGuardPool),
                c.cbzec,
                c.usdc,
                c.guardMaxAge,
                c.guardPegBps,
                c.guardTwapWindow,
                IChainlinkAggregator(c.sequencerUptimeFeed),
                c.guardGracePeriod
            );
            address[] memory guardedAssets = new address[](1);
            guardedAssets[0] = c.cbzec;
            IMorphoOracle[] memory guards = new IMorphoOracle[](1);
            guards[0] = IMorphoOracle(address(d.cbzecGuard));
            d.morphoVenue = new GuardedMorphoBlueVenue(
                IMorphoBlue(c.morpho),
                ICollateralRegistry(address(d.registry)),
                c.usdc,
                c.morphoMarketIds,
                guardedAssets,
                guards,
                c.guardOracleGapBps
            );
            // Fail the whole deploy, before anything is used, if the guard would refuse an entry right now.
            GuardedMorphoBlueVenue(address(d.morphoVenue)).checkEntry(c.cbzec);
            _raisePoolHistory(c.cbzecGuardPool, c.cbzecPoolHistory);
        } else {
            d.morphoVenue = new MorphoBlueVenue(
                IMorphoBlue(c.morpho), ICollateralRegistry(address(d.registry)), c.usdc, c.morphoMarketIds
            );
        }
        d.registry.register(c.cbbtc, address(d.aaveVenue), c.chainlinkCbbtcUsd, true, "");
        d.registry.register(c.weth, address(d.aaveVenue), c.chainlinkEthUsd, true, "");
        if (guarded) {
            // At the guarded venue, switched OFF: the registry owner turns it on with one `setEnabled` call.
            d.registry.register(c.cbzec, address(d.morphoVenue), c.chainlinkZecUsd, false, CBZEC_GUARDED_NOTE);
        } else {
            d.registry.register(c.cbzec, address(d.aaveVenue), c.pyth, false, CBZEC_NOTE);
        }
        d.registry.transferOwnership(c.registryOwner);
        d.swapAdapter = new AerodromeSwapAdapter(IAerodromeSwapRouter(c.aerodromeSwapRouter));
        // The direct Slipstream venue over the cbZEC/USDC pool, bypassing the engine
        // (`CBZEC-PATH-2026-09.md` option 1, decided 2026-09-10): the pool-direct adapter first
        // (the venue checks it is bound to the same pool), then the venue, then both to the router.
        ILpVenue direct;
        ISwapAdapter directSwap;
        if (c.deployDirectLpVenue) {
            d.poolSwapAdapter = new SlipstreamPoolSwapAdapter(ISlipstreamPool(c.cbzecUsdcPool));
            d.directLpVenue = new SlipstreamLpVenue(
                ISlipstreamPool(c.cbzecUsdcPool),
                ISlipstreamNpm(c.cbzecUsdcNpm),
                ISlipstreamGauge(c.cbzecUsdcGauge),
                ISwapAdapter(address(d.poolSwapAdapter)),
                c.aero,
                c.treasury,
                c.performanceBps
            );
            direct = ILpVenue(address(d.directLpVenue));
            directSwap = ISwapAdapter(address(d.poolSwapAdapter));
        }
        d.router = new StrategyRouter(
            d.registry,
            d.lpVenue,
            d.swapAdapter,
            IPermit2(c.permit2),
            c.usdc,
            direct,
            directSwap,
            ITokenMessengerV2(c.cctpTokenMessenger),
            c.cctpDomainSolana,
            c.cctpDomainHyperEvm
        );
        // 2026-12-07 (Next up 70): the perps rail's Base half, its own contract — the StrategyRouter sat 38 bytes under
        // EIP-170 and the two-book record did not fit beside it. Same messenger, same HyperEVM domain, same factory pair.
        // Deployed only when the rail is ON — a messenger AND the HyperEVM domain, the same switch the old router read.
        // Off, `perpsRouter` stays zero: the deployment has no perps contract rather than one that refuses every burn.
        if (c.cctpTokenMessenger != address(0) && c.cctpDomainHyperEvm != 0) {
            d.perpsRouter = new PerpsRouter(c.usdc, ITokenMessengerV2(c.cctpTokenMessenger), c.cctpDomainHyperEvm, c.perpFactory, c.perpAccountImplementation);
        }
        if (c.deployPythAdapter) {
            d.pythAdapter = new PythOracleAdapter(
                IPyth(c.pyth),
                c.pythZecUsd,
                IAerodromeCLPool(c.cbzecUsdcPool),
                c.cbzec,
                c.usdc,
                c.pythMaxAge,
                c.pythMaxDeviationBps,
                c.pythTwapWindow
            );
        }
    }

    // ------------------------------------------------------------- internal

    /// @dev LeafVoter → `ORCHESTRATOR()` → `adapter()` → `ROOT_MESSAGE_ORCHESTRATOR()` → `VOTER()` →
    ///      `TOKEN()`: the token `processRedeem` pays every Aero claim in (VERIFIED-BASE-FACTS Addendum 26 §3).
    function _aeroRewardToken(address leafVoter) internal view returns (address) {
        address orchestrator = IAeroRootChain(leafVoter).ORCHESTRATOR();
        address adapter = IAeroRootChain(orchestrator).adapter();
        address rootOrchestrator = IAeroRootChain(adapter).ROOT_MESSAGE_ORCHESTRATOR();
        address rootVoter = IAeroRootChain(rootOrchestrator).VOTER();
        return IAeroRootChain(rootVoter).TOKEN();
    }

    /// @notice Next up 11. The router binds a leg's swap route to the LP pool by its tokens and tick spacing,
    ///         and the Slipstream SwapRouter resolves the pool it swaps in from that pair on ITS factory: an
    ///         engine pool from another factory would pass the router's check while the swap ran in the
    ///         twin. So the SwapRouter must answer `factory()` = `expected`, and so must every pool.
    function requireEngineRouteFactories(address swapRouter, address expected, address[] memory pools) public view {
        address f = IFactoryView(swapRouter).factory();
        if (f != expected) revert SlipstreamDrift("swapRouter.factory", expected, f);
        for (uint256 i = 0; i < pools.length; i++) {
            _requireCode("engine USDC pool", pools[i]);
            f = IFactoryView(pools[i]).factory();
            if (f != expected) revert SlipstreamDrift("engine pool.factory", expected, f);
        }
    }

    function _requireCode(string memory name, address a) internal view {
        if (a.code.length == 0) revert NoCode(name, a);
    }

    /// @dev Raises `pool`'s observation cardinality to `target`, POOL_HISTORY_STEP slots per call so each call
    ///      fits a Base block. Anyone may call this on a pool; it only costs the sender gas. A no-op when
    ///      `target` is 0 or the pool is already there.
    function _raisePoolHistory(address pool, uint16 target) internal {
        if (target == 0) return;
        (,,,, uint16 next,) = IAeroPoolSlot0(pool).slot0();
        while (next < target) {
            uint256 want = uint256(next) + POOL_HISTORY_STEP;
            next = want > target ? target : uint16(want);
            IAeroPoolSlot0(pool).increaseObservationCardinalityNext(next);
        }
    }

    function _requireObservationHistoryOver(string memory name, address pool, uint32 window) internal view {
        uint32[] memory ago = new uint32[](2);
        ago[0] = window;
        ago[1] = 0;
        (bool ok, bytes memory ret) = pool.staticcall(abi.encodeCall(IAerodromeCLPool.observe, (ago)));
        if (!ok || ret.length < 192) revert NoObservationHistory(name, pool, window);
    }

    function _requireObservationHistory(string memory name, address pool) internal view {
        uint32[] memory ago = new uint32[](2);
        ago[0] = KeeperTwapGuard.WINDOW;
        ago[1] = 0;
        (bool ok, bytes memory ret) = pool.staticcall(abi.encodeCall(IAerodromeCLPool.observe, (ago)));
        if (!ok || ret.length < 192) revert NoObservationHistory(name, pool, KeeperTwapGuard.WINDOW);
    }

    function _log(Deployed memory d) internal view {
        console2.log("OilskinAccountFactory ", address(d.factory));
        console2.log("  implementation      ", d.factory.IMPLEMENTATION());
        console2.log("AaveV3Venue           ", address(d.aaveVenue));
        console2.log("MorphoBlueVenue       ", address(d.morphoVenue));
        console2.log("  enabled (has markets)", d.morphoVenue.enabled());
        console2.log("  registry venue for cbBTC/WETH stays AaveV3Venue; move = proposeVenue -> timelock -> acceptVenue");
        console2.log("SnuggleLpVenue        ", address(d.lpVenue));
        console2.log("CollateralRegistry    ", address(d.registry));
        console2.log("AerodromeSwapAdapter  ", address(d.swapAdapter));
        console2.log("SlipstreamPoolSwapAdapter", address(d.poolSwapAdapter));
        console2.log("SlipstreamLpVenue     ", address(d.directLpVenue));
        console2.log("StrategyRouter        ", address(d.router));
        if (address(d.perpsRouter) != address(0)) console2.log("PerpsRouter           ", address(d.perpsRouter));
        console2.log("PythOracleAdapter     ", address(d.pythAdapter));
        console2.log("cbZEC guard (Chainlink)", address(d.cbzecGuard));
        if (address(d.cbzecGuard) != address(0)) {
            console2.log("  cbZEC is registered at the guarded Morpho venue, DISABLED; switch on with setEnabled");
        }
        console2.log("NOTE: REGISTRY_OWNER must call registry.acceptOwnership()");
        console2.log("Registry venue-change timelock (s)", d.registry.TIMELOCK_DELAY());
    }
}

/// @notice The two calls the deploy makes on an Aero concentrated-liquidity pool to raise its price history.
///         `slot0` returns six fields on Aero (no fee-protocol byte); the fifth is the next cardinality.
interface IFactoryView {
    function factory() external view returns (address);
}

interface IAeroPoolSlot0 {
    function slot0() external view returns (uint160, int24, uint16, uint16, uint16, bool);
    function increaseObservationCardinalityNext(uint16 next) external;
}
