// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {ICollateralRegistry} from "../interfaces/ICollateralRegistry.sol";
import {IMorphoBlue, IMorphoOracle} from "../interfaces/IMorphoBlue.sol";
import {MorphoBlueVenue} from "./MorphoBlueVenue.sol";

/// @title GuardedMorphoBlueVenue — `MorphoBlueVenue` with a price guard on the way IN.
///
/// @notice Written for the cbZEC/USDC market on Base (`docs/MASTER-PLAN.md` D18;
///         VERIFIED-BASE-FACTS Addendum 20). That market's own oracle is immutable, prices ZEC rather
///         than cbZEC, and does not look at how old its price is. Nobody can change that oracle, so
///         this venue does not try to: it refuses to let an Oilskin account ENTER the market while a
///         second, stricter read disagrees.
///
///         For each guarded collateral the venue holds one guard — a contract with Morpho's
///         `price()` shape that REVERTS when its price cannot be trusted. `ChainlinkOracleAdapter`
///         is that contract for cbZEC: it reverts on a feed older than its `maxAge` and on a
///         cbZEC/USDC pool average that has moved away from the ZEC feed (a broken peg). Before a
///         `supply` or any borrow in a guarded market, this venue:
///           1. calls the guard, and lets its revert through with its own reason;
///           2. reads the market's own oracle and refuses if the two differ by more than
///              `MAX_ORACLE_GAP_BPS` — the case where the market's feed has been repointed or has
///              stalled while the guard's has not.
///
///         WHAT THIS DOES NOT DO. Morpho still liquidates on the market's own oracle. A position
///         already open is not protected by this guard from a stale or wrong price there; the guard
///         only stops new exposure. `withdraw` and `repay` are never gated, so a tripped guard can
///         never trap an exit, and the keeper's protective repay is unaffected.
///
/// @dev Library-style, like its parent: guards and the gap are fixed at construction; there is no
///      admin and no setter. A different guard means a new venue and the registry's timelock.
///      A collateral with no guard behaves exactly as in `MorphoBlueVenue`.
contract GuardedMorphoBlueVenue is MorphoBlueVenue {
    uint256 private constant BPS = 10_000;

    /// @notice The most the market's own oracle may differ from the guard's price, in basis points
    ///         of the guard's price, for an entry to be allowed.
    uint256 public immutable MAX_ORACLE_GAP_BPS;

    mapping(address collateralToken => IMorphoOracle) internal _guardOf;

    /// @notice `collaterals` and `guards` differ in length, or the gap is 0 or ≥ 100 %.
    error InvalidGuardConfig();
    /// @notice A guard was given for a collateral this venue has no market for.
    error GuardWithoutMarket(address collateralToken);
    /// @notice Two guards for the same collateral.
    error DuplicateGuard(address collateralToken);
    /// @notice The guard answered a zero price.
    error GuardPriceZero(address collateralToken);
    /// @notice The market's own oracle is further from the guard's price than the venue allows.
    error MarketOracleDiverges(address collateralToken, uint256 marketPrice, uint256 guardPrice, uint256 gapBps);

    /// @param guardedCollaterals Collateral tokens that get a guard; each must have a market here.
    /// @param guards One guard per entry of `guardedCollaterals`, same order. `price()` must be
    ///        scaled like the market oracle's (1 collateral unit in loan units × 1e36).
    /// @param maxOracleGapBps See `MAX_ORACLE_GAP_BPS`.
    constructor(
        IMorphoBlue morpho,
        ICollateralRegistry registry,
        address loanToken,
        bytes32[] memory marketIds,
        address[] memory guardedCollaterals,
        IMorphoOracle[] memory guards,
        uint256 maxOracleGapBps
    ) MorphoBlueVenue(morpho, registry, loanToken, marketIds) {
        if (guardedCollaterals.length != guards.length || maxOracleGapBps == 0 || maxOracleGapBps >= BPS) {
            revert InvalidGuardConfig();
        }
        for (uint256 i = 0; i < guards.length; i++) {
            address c = guardedCollaterals[i];
            if (address(guards[i]) == address(0)) revert ZeroAddress();
            if (_marketOf[c] == bytes32(0)) revert GuardWithoutMarket(c);
            if (address(_guardOf[c]) != address(0)) revert DuplicateGuard(c);
            _guardOf[c] = guards[i];
        }
        MAX_ORACLE_GAP_BPS = maxOracleGapBps;
    }

    /// @notice The guard for `collateralToken`, or the zero address when it has none.
    function entryGuardOf(address collateralToken) external view returns (address) {
        return address(_guardOf[collateralToken]);
    }

    /// @notice Reverts exactly as a `supply` or borrow in `collateralToken`'s market would revert on
    ///         its price guard right now; returns quietly when an entry would pass it. For the web
    ///         app and the keeper to ask before a user signs.
    function checkEntry(address collateralToken) external view {
        _beforeEntry(collateralToken);
    }

    /// @dev Invariant: for a guarded collateral, an entry proceeds only if the guard answers a
    ///      non-zero price without reverting AND the market oracle answers within the gap of it.
    function _beforeEntry(address collateralToken) internal view override {
        IMorphoOracle guard = _guardOf[collateralToken];
        if (address(guard) == address(0)) return;
        uint256 guardPrice = guard.price();
        if (guardPrice == 0) revert GuardPriceZero(collateralToken);
        uint256 marketPrice = IMorphoOracle(_params(_marketOf[collateralToken]).oracle).price();
        uint256 diff = marketPrice > guardPrice ? marketPrice - guardPrice : guardPrice - marketPrice;
        uint256 gapBps = Math.mulDiv(diff, BPS, guardPrice);
        if (gapBps > MAX_ORACLE_GAP_BPS) {
            revert MarketOracleDiverges(collateralToken, marketPrice, guardPrice, gapBps);
        }
    }
}
