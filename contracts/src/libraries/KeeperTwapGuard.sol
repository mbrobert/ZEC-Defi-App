// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IAerodromeCLPool} from "../interfaces/IAerodromeCLPool.sol";
import {IOilskinAccount} from "../interfaces/IOilskinAccount.sol";

/// @title KeeperTwapGuard
/// @notice On the KEEPER path, an LP venue acts only while the pool's live tick is close to its own
///         short time-weighted average tick (TWAP = time-weighted average price).
///
///         Why (AUDIT-2026-11-22 RC-2). The price band a venue checks is chosen by the caller and
///         compared against `slot0()` — the live price. For an owner that is their own bound on
///         their own trade. A keeper is not the owner: a keeper that moves the live price inside
///         its own transaction can then name a band around the moved price, and the band check
///         passes at a price the market never traded at for longer than that transaction. A TWAP
///         cannot be moved inside one transaction or one block — the pool writes an observation
///         with the price that stood BEFORE the first trade of a block — so tying the keeper's
///         action to it removes the same-transaction case and makes a multi-block one cost real
///         money held at risk.
///
///         What it costs. In a genuinely fast market the live tick can run ahead of the average by
///         more than the bound; the keeper's LP close then waits until the average catches up (at
///         most `WINDOW` seconds for a move that holds). A repay from idle USDC does not touch a
///         pool and is not affected. The owner's own calls are never checked here.
///
///         Fails closed: a pool that cannot answer `observe` for the window cannot be acted on by
///         a keeper. The deploy must therefore check that every pool a venue serves has enough
///         observation history; the owner can always act.
library KeeperTwapGuard {
    /// @notice Length of the average, seconds. A design choice, not a chain fact (2026-11-22).
    uint32 internal constant WINDOW = 300;
    /// @notice Largest distance between the live tick and the average tick, in ticks
    ///         (1 tick = 0.01 % in price, so 500 ticks is about 5.1 %). A design choice (2026-11-22).
    int24 internal constant MAX_DEVIATION_TICKS = 500;

    error TwapUnavailable(address pool);
    error SpotFarFromTwap(address pool, int24 spotTick, int24 twapTick, int24 maxDeviationTicks);

    /// @notice True when `account` is executing a keeper's call right now. A caller that is not an
    ///         Oilskin account (no `keeperActor()`) is not on the keeper path.
    function onKeeperPath(address account) internal view returns (bool) {
        (bool ok, bytes memory ret) = account.staticcall(abi.encodeCall(IOilskinAccount.keeperActor, ()));
        if (!ok || ret.length < 32) return false;
        return abi.decode(ret, (address)) != address(0);
    }

    /// @notice Revert unless `pool`'s live tick is within the bound of its `WINDOW` average.
    function requireSpotNearTwap(address pool) internal view {
        int24 spot = _spotTick(pool);
        int24 twap = _twapTick(pool);
        int24 distance = spot > twap ? spot - twap : twap - spot;
        if (distance > MAX_DEVIATION_TICKS) revert SpotFarFromTwap(pool, spot, twap, MAX_DEVIATION_TICKS);
    }

    function _spotTick(address pool) private view returns (int24) {
        (bool ok, bytes memory ret) = pool.staticcall(abi.encodeWithSelector(IAerodromeCLPool.slot0.selector));
        if (!ok || ret.length < 64) revert TwapUnavailable(pool);
        int256 word1;
        assembly ("memory-safe") {
            word1 := mload(add(ret, 0x40))
        }
        if (word1 < type(int24).min || word1 > type(int24).max) revert TwapUnavailable(pool);
        return int24(word1);
    }

    function _twapTick(address pool) private view returns (int24) {
        uint32[] memory ago = new uint32[](2);
        ago[0] = WINDOW;
        ago[1] = 0;
        (bool ok, bytes memory ret) = pool.staticcall(abi.encodeCall(IAerodromeCLPool.observe, (ago)));
        if (!ok || ret.length < 192) revert TwapUnavailable(pool);
        (int56[] memory cum,) = abi.decode(ret, (int56[], uint160[]));
        if (cum.length != 2) revert TwapUnavailable(pool);
        int56 delta = cum[1] - cum[0];
        int56 window = int56(uint56(WINDOW));
        int56 avg = delta / window;
        // Round toward negative infinity, as the pool's own tick does.
        if (delta < 0 && delta % window != 0) avg--;
        if (avg < type(int24).min || avg > type(int24).max) revert TwapUnavailable(pool);
        return int24(avg);
    }
}
