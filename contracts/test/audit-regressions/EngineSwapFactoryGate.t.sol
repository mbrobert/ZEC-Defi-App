// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {RedTeamBase} from "../redteam/RedTeamBase.sol";
import {ILpVenue, LpOpenParams, PriceBand} from "../../src/interfaces/ILpVenue.sol";
import {ISnuggleVault} from "../../src/interfaces/ISnuggleVault.sol";
import {SnuggleLpVenue} from "../../src/venues/SnuggleLpVenue.sol";
import {StrategyRouter} from "../../src/router/StrategyRouter.sol";
import {MockCLPool, MockCLFactory, MOCK_SWAP_FACTORY} from "../mocks/MockCLPool.sol";
import {TickMath} from "../../src/libraries/TickMath.sol";

/// @dev A "pool" an engine admin listed that answers no `factory()` at all.
contract NoFactoryPool {
    int24 public tickSpacing = 100;
    uint160 immutable sqrtP;

    constructor(uint160 s) {
        sqrtP = s;
    }

    /// @dev The band read the venue makes first; the price is the WETH/USDC mock's.
    function slot0() external view returns (uint160, int24, uint16, uint16, uint16, bool) {
        return (sqrtP, 0, 0, 1, 1, true);
    }
}

/// @dev Answers `factory()` with the swap factory's address plus a stray high bit.
contract DirtyFactoryPool {
    int24 public tickSpacing = 100;
    uint160 immutable sqrtP;
    address immutable f;

    constructor(uint160 s, address f_) {
        sqrtP = s;
        f = f_;
    }

    function slot0() external view returns (uint160, int24, uint16, uint16, uint16, bool) {
        return (sqrtP, 0, 0, 1, 1, true);
    }

    function factory() external view returns (uint256) {
        return uint256(uint160(f)) | (uint256(1) << 200);
    }
}

/// @notice MASTER-PLAN Next up 102 (fresh-eyes review of `b21aaf9`; founder's answers 2026-11-29): the engine lists
///         Uniswap v3 pools beside the Aerodrome ones, and the unwind's swap resolves its pool on the Aerodrome
///         Slipstream factory — so a position in an engine pool from any other factory would have no swap close. The
///         engine venue refuses such a pool at OPEN (`PoolNotOnSwapFactory`), whoever calls; nothing else reads it.
contract EngineSwapFactoryGateTest is RedTeamBase {
    bytes32 constant POOL_UNI = keccak256("uniswap-v3-WETH-USDC-500");
    bytes32 constant POOL_NOFACTORY = keccak256("no-factory-WETH-USDC");
    address uniFactory = makeAddr("uniswap-v3-factory");
    MockCLPool uni;
    NoFactoryPool bare;

    function setUp() public override {
        super.setUp();
        usdc.mint(address(engine), 1_000_000e6);
        weth.mint(address(engine), 1_000e18);
        uni = new MockCLPool(address(weth), address(usdc), 100, 871, TickMath.getSqrtRatioAtTick(TICK_WETH_USDC));
        uni.setTick(TICK_WETH_USDC);
        uni.setFactory(uniFactory);
        engine.addPool(POOL_UNI, address(uni), address(weth), address(usdc), 871);
        bare = new NoFactoryPool(poolWethUsdc.sqrtPriceX96());
        engine.addPool(POOL_NOFACTORY, address(bare), address(weth), address(usdc), 871);
    }

    function _openParams(bytes32 poolId, MockCLPool pool, uint256 nonce) internal view returns (StrategyRouter.OpenParams memory p) {
        p.collateralAsset = address(cbbtc);
        p.collateralAmount = COLLATERAL;
        p.permit = StrategyRouter.Permit2Pull({
            nonce: nonce,
            deadline: block.timestamp + 10 minutes,
            signature: _signPermit(address(cbbtc), COLLATERAL, nonce, block.timestamp + 10 minutes, address(acct))
        });
        p.borrowAmount = 10_000e6;
        p.poolId = poolId;
        p.rangeWidthBps = 1500;
        p.rebalanceDelay = 12 hours;
        p.autoCompound = true;
        p.band = _band(pool, 1000);
        p.deadline = block.timestamp + 10 minutes;
    }

    function _venueOpen(bytes32 poolId, PriceBand memory band) internal view returns (bytes memory) {
        return abi.encodeCall(
            ILpVenue.open,
            (LpOpenParams({poolId: poolId, amount0: 0, amount1: 1_000e6, rangeWidthBps: 1500, rebalanceDelay: 12 hours, autoCompound: true, band: band, deadline: block.timestamp + 10 minutes}))
        );
    }

    function _try(bytes memory data) internal returns (bytes memory err) {
        vm.prank(alice);
        try acct.execWithCallback(address(router), 0, data) {} catch (bytes memory r) {
            err = r;
        }
    }

    function test_routerOpen_inAnotherFactorysPool_isRefusedByName() public {
        bytes memory want = abi.encodeWithSelector(SnuggleLpVenue.PoolNotOnSwapFactory.selector, POOL_UNI, address(uni), uniFactory);
        assertEq(_try(abi.encodeCall(StrategyRouter.openLeveragedLp, (_openParams(POOL_UNI, uni, 1)))), want);
        usdc.mint(address(acct), 1_000e6);
        StrategyRouter.LpOnlyParams memory q;
        q.usdcAmount = 1_000e6;
        q.poolId = POOL_UNI;
        q.rangeWidthBps = 1500;
        q.rebalanceDelay = 12 hours;
        q.autoCompound = true;
        q.band = _band(uni, 1000);
        q.deadline = block.timestamp + 10 minutes;
        assertEq(_try(abi.encodeCall(StrategyRouter.openLpOnly, (q))), want);
    }

    function test_ownersRawVenueOpen_isRefusedToo_andAPoolWithoutFactoryFailsClosed() public {
        usdc.mint(address(acct), 2_000e6);
        // Calldata first: `_band` reads the pool, and that call would spend the prank and the expectation.
        bytes memory toUni = _venueOpen(POOL_UNI, _band(uni, 1000));
        bytes memory toBare = _venueOpen(POOL_NOFACTORY, _band(poolWethUsdc, 1000));
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(SnuggleLpVenue.PoolNotOnSwapFactory.selector, POOL_UNI, address(uni), uniFactory));
        acct.exec(address(lpVenue), 0, toUni);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(SnuggleLpVenue.PoolNotOnSwapFactory.selector, POOL_NOFACTORY, address(bare), address(0)));
        acct.exec(address(lpVenue), 0, toBare);
    }

    function test_theSwapFactorysPoolOpensAsBefore() public {
        assertEq(poolWethUsdc.factory(), lpVenue.SWAP_FACTORY());
        assertEq(MockCLFactory(MOCK_SWAP_FACTORY).getPool(address(usdc), address(weth), 100), address(poolWethUsdc), "the factory's own pool");
        _ownerExec(address(router), abi.encodeCall(StrategyRouter.openLeveragedLp, (_openParams(POOL_WETH_USDC, poolWethUsdc, 1))));
        assertEq(lpVenue.positionsOf(address(acct)).length, 1);
    }

    /// Only `open` reads the gate. `increase` is an ENTRY too (it mints a new engine id) but is ungated by the founder's
    /// answer (2026-11-29, opens only; RISKS §12 says so); `claim` and the router's `unwind` are exits.
    function test_onlyOpenReadsIt_increaseUngatedByChoice_claimAndUnwindStillWork() public {
        uint256 id = abi.decode(
            _ownerExec(address(router), abi.encodeCall(StrategyRouter.openLeveragedLp, (_openParams(POOL_WETH_USDC, poolWethUsdc, 1)))),
            (uint256)
        );
        // The pool "moves" off the swap factory after the position exists: no exit may refuse, and `increase` (an entry
        // left ungated by choice) does not either.
        poolWethUsdc.setFactory(uniFactory);
        MockCLFactory(MOCK_SWAP_FACTORY).unregister(address(poolWethUsdc)); // and the factory forgets it (Next up 116)
        usdc.mint(address(acct), 500e6);
        _ownerExec(address(lpVenue), abi.encodeCall(ILpVenue.increase, (id, 0, 500e6, _band(poolWethUsdc, 1000), block.timestamp + 60)));
        uint256[] memory ids = lpVenue.positionsOf(address(acct));
        assertEq(ids.length, 2);
        _ownerExec(address(lpVenue), abi.encodeCall(ILpVenue.claim, (ids, _band(poolWethUsdc, 1000), block.timestamp + 60)));
        StrategyRouter.UnwindParams memory u = _unwindP(address(cbbtc), ids, type(uint256).max, 0);
        u.band = _band(poolWethUsdc, 1000);
        _ownerExec(address(router), abi.encodeCall(StrategyRouter.unwind, (u)));
        assertEq(lpVenue.positionsOf(address(acct)).length, 0, "both positions closed");
    }

    // ------------------------------------------------ Next up 116: the factory's own answer, not the pool's word

    /// A twin of the WETH/USDC pool (same tokens and spacing) that CLAIMS the swap factory: the factory maps that pair to
    /// the original, so the twin is refused by name — through the router and a raw call — naming the factory's pool.
    function test_aPoolClaimingTheFactoryButNotItsPool_isRefused() public {
        MockCLPool twin = new MockCLPool(address(weth), address(usdc), 100, 871, TickMath.getSqrtRatioAtTick(TICK_WETH_USDC));
        twin.setTick(TICK_WETH_USDC);
        assertEq(twin.factory(), lpVenue.SWAP_FACTORY(), "it claims the swap factory");
        bytes32 id = keccak256("twin-WETH-USDC");
        engine.addPool(id, address(twin), address(weth), address(usdc), 871);
        bytes memory want = abi.encodeWithSelector(SnuggleLpVenue.PoolNotTheFactorysPool.selector, id, address(twin), address(poolWethUsdc));
        assertEq(_try(abi.encodeCall(StrategyRouter.openLeveragedLp, (_openParams(id, twin, 1)))), want);
        usdc.mint(address(acct), 1_000e6);
        bytes memory data = _venueOpen(id, _band(twin, 1000));
        vm.prank(alice);
        vm.expectRevert(want);
        acct.exec(address(lpVenue), 0, data);
    }

    /// A pool the factory has no record of at all (its tokens and spacing map to nothing): `factoryPool` is 0.
    function test_aPoolTheFactoryDoesNotKnow_isRefusedWithZero() public {
        MockCLPool odd = new MockCLPool(address(weth), address(usdc), 7, 871, TickMath.getSqrtRatioAtTick(TICK_WETH_USDC));
        odd.setTick(TICK_WETH_USDC);
        MockCLFactory(MOCK_SWAP_FACTORY).unregister(address(odd));
        bytes32 id = keccak256("odd-spacing-WETH-USDC");
        engine.addPool(id, address(odd), address(weth), address(usdc), 871);
        usdc.mint(address(acct), 1_000e6);
        bytes memory data = _venueOpen(id, _band(odd, 1000));
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(SnuggleLpVenue.PoolNotTheFactorysPool.selector, id, address(odd), address(0)));
        acct.exec(address(lpVenue), 0, data);
    }

    /// The Sepolia factory (a deployed MockCLFactory): a pool registers only itself, and only the deployer may forget one.
    function test_aDeployedMockFactory_cannotBeRewrittenByAStranger() public {
        vm.prank(alice);
        MockCLFactory f = new MockCLFactory();
        vm.prank(address(poolWethUsdc));
        f.register(address(weth), address(usdc), 100);
        assertEq(f.getPool(address(usdc), address(weth), 100), address(poolWethUsdc));
        vm.prank(mallory);
        vm.expectRevert(bytes("MockCLFactory: deployer only"));
        f.unregister(address(poolWethUsdc));
        vm.prank(mallory);
        f.register(address(weth), address(usdc), 100); // first-wins: a stranger cannot take the triple
        assertEq(f.getPool(address(weth), address(usdc), 100), address(poolWethUsdc));
    }

    function test_aFactoryAnswerWithStrayHighBitsIsRefusedByName() public {
        bytes32 id = keccak256("dirty-factory-WETH-USDC");
        DirtyFactoryPool dirty = new DirtyFactoryPool(poolWethUsdc.sqrtPriceX96(), MOCK_SWAP_FACTORY);
        engine.addPool(id, address(dirty), address(weth), address(usdc), 871);
        usdc.mint(address(acct), 1_000e6);
        bytes memory data = _venueOpen(id, _band(poolWethUsdc, 1000));
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(SnuggleLpVenue.PoolNotOnSwapFactory.selector, id, address(dirty), address(0)));
        acct.exec(address(lpVenue), 0, data);
    }

    function test_constructorRefusesAZeroFactory() public {
        vm.expectRevert(SnuggleLpVenue.ZeroAddress.selector);
        new SnuggleLpVenue(ISnuggleVault(address(engine)), address(aero), treasury, 1000, address(0));
        assertEq(MOCK_SWAP_FACTORY, lpVenue.SWAP_FACTORY());
    }
}
