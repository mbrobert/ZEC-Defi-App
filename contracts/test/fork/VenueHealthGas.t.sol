// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test, console2} from "forge-std/Test.sol";
import {BaseAddresses} from "../../script/Deploy.s.sol";
import {OilskinAccount} from "../../src/account/OilskinAccount.sol";
import {OilskinAccountFactory} from "../../src/account/OilskinAccountFactory.sol";
import {AaveV3Venue} from "../../src/venues/AaveV3Venue.sol";
import {MorphoBlueVenue} from "../../src/venues/MorphoBlueVenue.sol";
import {IMorphoBlue} from "../../src/interfaces/IMorphoBlue.sol";
import {ICollateralVenue} from "../../src/interfaces/ICollateralVenue.sol";
import {IPoolAddressesProvider} from "../../src/interfaces/IAaveV3.sol";
import {CollateralRegistry} from "../../src/registry/CollateralRegistry.sol";
import {ICollateralRegistry} from "../../src/interfaces/ICollateralRegistry.sol";

/// @dev Meters one view twice inside ONE transaction: the first read pays the cold account and slot
///      accesses (EIP-2929), the second is warm. A keeper's unwind reads each venue once, so the cold figure is
///      the one its gate pays (slots another step of the same transaction already touched would be cheaper).
contract ViewMeter {
    function meter(address target, bytes calldata data) external view returns (uint256 cold, uint256 warm, bool ok) {
        uint256 g = gasleft();
        (ok,) = target.staticcall(data);
        cold = g - gasleft();
        g = gasleft();
        (bool ok2,) = target.staticcall(data);
        warm = g - gasleft();
        ok = ok && ok2;
    }
}

/// @title VenueHealthGas — what the keeper health gate's reads cost on Base (Next up 79, item 10's plan).
///
/// `StrategyRouter.unwind` on the keeper path reads every exit venue's `healthFactor` (and its `debt`, for the dust
/// skip) before an LP close (`_gateHealthFactor`); `_walkAccount` does the same over every venue any asset names.
/// On the deploy's wiring that is `AaveV3Venue` (one `getUserAccountData`) and the Morpho venue over the three
/// deploy markets (cbBTC, WETH, cbZEC: `Deploy.s.sol` `defaultMorphoMarketIds`), which walks every market and
/// reads the oracle only where the account owes. Measured on a pinned fork; recorded in VERIFIED-BASE-FACTS
/// Addendum 37 §3, beside Addendum 7's per-venue `debt` + `collateral` figures. Reading only: nothing signed.
///
/// A cbZEC position cannot be built in a fork EVM (cbZEC is a B20 precompile, Addendum 18), so the cbZEC market's
/// share of an owing account's Morpho read is metered as its oracle's `price()` alone.
///
/// Run:   FORK_URL=https://mainnet.base.org forge test --match-path test/fork/VenueHealthGas.t.sol -vv
/// Without FORK_URL every test is SKIPPED, never passed.
contract VenueHealthGasTest is Test {
    /// The block `AeroFork.t.sol` pins (2026-11-26); the cbZEC Morpho market exists there (`AERO_FORK_BLOCK` overrides).
    uint256 constant FORK_BLOCK = 62_668_608;

    bool forked;
    OilskinAccount acct;
    CollateralRegistry registry;
    AaveV3Venue aave;
    MorphoBlueVenue morpho;
    ViewMeter meterC;
    address alice = makeAddr("alice-hf-gas");

    function setUp() public {
        string memory url = vm.envOr("FORK_URL", string(""));
        if (bytes(url).length == 0) return;
        vm.createSelectFork(url, vm.envOr("AERO_FORK_BLOCK", FORK_BLOCK));
        forked = true;
        require(block.chainid == BaseAddresses.CHAIN_ID, "FORK_URL is not Base");
        OilskinAccountFactory factory = new OilskinAccountFactory(BaseAddresses.PERMIT2);
        acct = OilskinAccount(payable(factory.createAccount(alice)));
        registry = new CollateralRegistry(address(this), 1.13e18, 2 days);
        aave = new AaveV3Venue(IPoolAddressesProvider(BaseAddresses.AAVE_POOL_ADDRESSES_PROVIDER), ICollateralRegistry(address(registry)));
        bytes32[] memory ids = new bytes32[](3);
        ids[0] = BaseAddresses.MORPHO_MARKET_CBBTC_USDC;
        ids[1] = BaseAddresses.MORPHO_MARKET_WETH_USDC;
        ids[2] = BaseAddresses.MORPHO_MARKET_CBZEC_USDC;
        morpho = new MorphoBlueVenue(IMorphoBlue(BaseAddresses.MORPHO_BLUE), ICollateralRegistry(address(registry)), BaseAddresses.USDC, ids);
        registry.register(BaseAddresses.CBBTC, address(aave), address(0), true, "");
        registry.register(BaseAddresses.WETH, address(aave), address(0), true, "");
        meterC = new ViewMeter();
    }

    modifier onlyForked() {
        vm.skip(!forked);
        _;
    }

    function _hf(address venue, string memory what) internal view returns (uint256 cold) {
        (uint256 c, uint256 w, bool ok) = meterC.meter(venue, abi.encodeCall(ICollateralVenue.healthFactor, (address(acct))));
        assertTrue(ok, what);
        console2.log(what);
        console2.log("  healthFactor cold / warm", c, w);
        (uint256 dc, uint256 dw, bool dok) = meterC.meter(venue, abi.encodeCall(ICollateralVenue.debt, (address(acct), BaseAddresses.USDC)));
        assertTrue(dok);
        console2.log("  debt(USDC)   cold / warm", dc, dw);
        cold = c;
    }

    function _book(address venue, address asset, uint256 amount, uint256 borrow) internal {
        deal(asset, address(acct), amount);
        vm.startPrank(alice);
        acct.execWithCallback(venue, 0, abi.encodeCall(ICollateralVenue.supply, (asset, amount)));
        acct.execWithCallback(venue, 0, abi.encodeCall(ICollateralVenue.borrow, (BaseAddresses.USDC, borrow)));
        vm.stopPrank();
    }

    function _borrowShares(bytes32 id) internal view returns (uint256 shares) {
        (, shares,) = IMorphoBlue(BaseAddresses.MORPHO_BLUE).position(id, address(acct));
    }

    function _toMorpho(address asset) internal {
        registry.proposeVenue(asset, address(morpho), address(0));
        vm.warp(block.timestamp + 2 days);
        registry.acceptVenue(asset);
    }

    function test_fork_gateReadsGas() public onlyForked {
        // Nothing owed anywhere: what the gate pays for an account that never borrowed.
        uint256 aaveEmpty = _hf(address(aave), "Aave, no position");
        uint256 morphoEmpty = _hf(address(morpho), "Morpho (3 markets), no position");

        // Aave: one collateral, then two, each with USDC borrowed.
        _book(address(aave), BaseAddresses.CBBTC, 5e7, 5_000e6);
        uint256 aave1 = _hf(address(aave), "Aave, cbBTC collateral + USDC debt");
        _book(address(aave), BaseAddresses.WETH, 2e18, 1_000e6);
        uint256 aave2 = _hf(address(aave), "Aave, cbBTC + WETH collateral + USDC debt");

        // Morpho over the deploy's three markets: owing in one market, then two. The venue borrows in the offered
        // market with the most room, so WETH moves first (its market is then the only one offered here) and cbBTC's
        // larger book takes the second borrow; both markets' debts are asserted.
        bytes32 wethId = BaseAddresses.MORPHO_MARKET_WETH_USDC;
        bytes32 cbbtcId = BaseAddresses.MORPHO_MARKET_CBBTC_USDC;
        _toMorpho(BaseAddresses.WETH);
        _book(address(morpho), BaseAddresses.WETH, 2e18, 1_000e6);
        assertGt(_borrowShares(wethId), 0, "harness: owes in the WETH market");
        uint256 morpho1 = _hf(address(morpho), "Morpho (3 markets), owing in the WETH market");
        _toMorpho(BaseAddresses.CBBTC);
        _book(address(morpho), BaseAddresses.CBBTC, 5e7, 5_000e6);
        assertGt(_borrowShares(cbbtcId), 0, "harness: owes in the cbBTC market too");
        uint256 morpho2 = _hf(address(morpho), "Morpho (3 markets), owing in the WETH and cbBTC markets");

        // The cbZEC market's oracle, the one read an owing cbZEC position would add.
        (,, address zecOracle,,) = IMorphoBlue(BaseAddresses.MORPHO_BLUE).idToMarketParams(BaseAddresses.MORPHO_MARKET_CBZEC_USDC);
        (uint256 oc, uint256 ow, bool ook) = meterC.meter(zecOracle, abi.encodeWithSignature("price()"));
        assertTrue(ook, "the cbZEC market's oracle answers");
        console2.log("cbZEC market oracle", zecOracle);
        console2.log("  price() cold / warm", oc, ow);
        (,, address wethOracle,,) = IMorphoBlue(BaseAddresses.MORPHO_BLUE).idToMarketParams(BaseAddresses.MORPHO_MARKET_WETH_USDC);
        (uint256 wc, uint256 ww,) = meterC.meter(wethOracle, abi.encodeWithSignature("price()"));
        console2.log("WETH market oracle price() cold / warm", wc, ww);

        assertGt(aave1, aaveEmpty);
        assertGt(morpho1, morphoEmpty, "an owing market reads its oracle");
        assertGt(morpho2, morpho1);
        assertGt(aave2, 0);
    }
}
