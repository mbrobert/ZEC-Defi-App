// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {ICollateralVenue} from "../interfaces/ICollateralVenue.sol";
import {ICollateralRegistry} from "../interfaces/ICollateralRegistry.sol";

/// @title CollateralRegistry — which assets may be collateral, at which venue, and the top LTV we
///        OFFER for each — derived on chain, never typed.
///
/// @notice `maxOfferedLtvBps(asset)` = min(liquidationThresholdBps / entryHfFloor, maxLtvBps): the
///         registry's entry floor and the venue's own max LTV are the ONLY two ceilings on the offer
///         (the 50 % product cap was removed 2026-09-12, BUILD-PLAN D7), with BOTH venue risk
///         parameters read at call time: Aave retires a collateral by setting LTV → 0 while keeping
///         the liquidation threshold, and a registry that reads only the threshold would keep
///         advertising the floor's LTV while every open reverted.
///         A disabled asset offers 0. The venue itself refuses any new debt that would leave the
///         account below `entryHfFloorWad`, so what the registry advertises is exactly what the
///         chain enforces on every path, not just through one router function. cbZEC is registered
///         DISABLED with the reason shown to users.
///
/// @dev **Which powers the owner has, stated plainly.** Pointing an asset at a different venue is
///      the one power that could redirect user funds, so it is TIMELOCKED: `proposeVenue` →
///      `TIMELOCK_DELAY` seconds → `acceptVenue`, with an event at each step carrying the old and
///      new venue, so an off-chain watcher sees a pending change before it can take effect. First
///      registration of an asset is immediate (no position exists to redirect) and `setEnabled` is
///      immediate in BOTH directions (turning an asset off is the ops safety valve and must not
///      wait; turning it on redirects nothing). `setLpEntriesClosed` (D26) is immediate in both
///      directions too: it closes new liquidity positions, never an exit. A timelocked owner is still
///      an owner: it can still disable an asset, still change the entry floor within its bounds, still
///      close new liquidity positions, and still replace a venue after the delay. Until that owner is a multisig with a published delay, the product must not
///      claim "no operator custody" — see docs.
contract CollateralRegistry is Ownable2Step, ICollateralRegistry {
    struct AssetConfig {
        address venue;
        uint8 decimals;
        /// @dev Display / keeper feed (Chainlink). The venue prices risk with its own oracle.
        address priceFeed;
        bool enabled;
        /// @dev Shown verbatim in the UI when `enabled` is false.
        string note;
    }

    /// @notice A venue replacement waiting out the timelock.
    struct PendingVenue {
        address venue;
        address priceFeed;
        uint40 eta;
    }

    uint256 public constant BPS = 10_000;
    uint256 public constant WAD = 1e18;

    /// @notice Bounds on the immutable timelock delay chosen at construction.
    uint256 public constant MIN_TIMELOCK_DELAY = 1 hours;
    uint256 public constant MAX_TIMELOCK_DELAY = 30 days;
    /// @notice The most assets the registry lists, pending registrations included (founder, 2026-12-03, Next up 90).
    ///         Every walk of `assets()` pays per entry — the keeper's burn guard and every open and owner unwind that
    ///         re-records the entry HF (`StrategyRouter._walkAccount`) — and `register` needs no timelock for a disabled
    ///         asset, so without a cap the owner could list enough junk at once to push an owner's unwind past Base's
    ///         2^24 per-transaction gas limit (~10.7k gas per pending entry, ~48.7k per active one on a well-behaved
    ///         venue, measured on mocks in `RegistryAssetListGas.t.sol`: ~1,500 pending entries, extrapolated). The cap
    ///         bounds HOW MANY entries this untimelocked path can add — at 16, ~0.8M gas with well-behaved venues — not
    ///         what one entry costs: a venue whose views burn gas, or `previousVenues` grown one timelocked change at a
    ///         time, are the timelock's to catch (`_walkAccount`'s NatSpec). `cancelRegistration` frees a pending slot;
    ///         nothing removes an active asset, so 16 active is a hard ceiling. Raising it is a new registry — and,
    ///         since the router and venues pin the registry immutably, new venues and a new router, keeper grants
    ///         re-signed; the old stack keeps serving exits, so nothing is stranded.
    uint256 public constant MAX_ASSETS = 16;

    /// @notice Seconds between proposing a venue replacement and being able to accept it. Immutable.
    uint256 public immutable TIMELOCK_DELAY;

    /// @notice Minimum health factor at entry (WAD). Set from packages/shared `ENTRY_HF_FLOOR`.
    uint256 public override entryHfFloorWad;

    mapping(address => AssetConfig) internal _configs;
    mapping(address => PendingVenue) internal _pending;
    /// @dev Every venue `asset` has been pointed at before the current one (audit wave 2,
    ///      M-HIGH-1). The router's EXIT path walks this list so a position opened on a previous
    ///      venue can still be repaid and withdrawn through the product after a switch. A venue
    ///      that becomes current again leaves the list; nothing is ever listed twice.
    /// @dev Slither `uninitialized-state`, triaged 2026-09-12: a mapping of arrays is only ever
    ///      `push`ed to (`_rememberPrevious`), which the detector does not count as a write.
    // slither-disable-next-line uninitialized-state
    mapping(address => address[]) internal _previousVenues;
    address[] internal _assets;

    /// @notice A previous venue waiting out the timelock before it leaves an asset's exit list.
    struct PendingRemoval {
        address venue;
        uint40 eta;
    }

    mapping(address => PendingRemoval) internal _pendingRemoval;

    /// @notice One-way. While false the deployer may register the launch assets with immediate
    ///         effect; once true every new registration waits out `TIMELOCK_DELAY` like a venue
    ///         change does. Closed by `closeBootstrap()` and, so that it cannot be forgotten, by the
    ///         first `transferOwnership` (the hand-over to the real owner).
    /// @dev    AUDIT-2026-11-22 RC-1. Registering an asset names the venue the router will run as
    ///         the account's peripheral for that asset, on exits too — so an instant registration
    ///         was an instant way to point accounts at new code, which is exactly what the venue
    ///         timelock exists to prevent.
    bool public bootstrapClosed;
    /// @notice Earliest second a post-bootstrap registration takes effect; 0 for a launch asset.
    mapping(address => uint40) public activeFrom;
    /// @notice D26: the owner's switch that closes NEW liquidity positions — every LP entry the
    ///         router offers (`openLeveragedLp`, `openLpOnly`). Entry only: borrow-only opens,
    ///         unwinds, closes, burns, sweeps and every keeper action are never gated by it.
    bool public lpEntriesClosed;
    /// @notice Why LP entries are closed, as a CODE the site maps to its own fixed sentence (RT-20261129-8: a free-text
    ///         note put any words the owner key, or a lying read RPC, chose on the site at once). 0 = no reason given
    ///         (the site's default line); 1 = the pools' rewards stopped paying; 2 = a protocol the positions use is
    ///         paused; 3 = the pools are under review. The site reads any other value as 0.
    uint8 public lpEntriesReason;

    event AssetRegistered(
        address indexed asset, address indexed venue, uint8 decimals, address priceFeed, bool enabled
    );
    event AssetEnabled(address indexed asset, bool enabled, string note);
    event LpEntriesClosed(bool closed, uint8 reason);
    event BootstrapClosed();
    /// @notice A previous venue was proposed for removal from `asset`'s exit list; `eta` is the
    ///         earliest second it may be removed. Anyone still holding a position on it has until
    ///         then to exit through the router.
    event PreviousVenueRemovalProposed(address indexed asset, address indexed venue, uint40 eta);
    event PreviousVenueRemovalCancelled(address indexed asset, address indexed venue);
    event PreviousVenueRemoved(address indexed asset, address indexed venue);
    /// @notice A registration made after bootstrap. `eta` is the first second the asset is usable.
    event AssetActivationScheduled(address indexed asset, address indexed venue, uint40 eta);
    event AssetRegistrationCancelled(address indexed asset, address indexed venue);
    event EntryHfFloorSet(uint256 wad);
    /// @notice A venue replacement was proposed. `eta` is the earliest second it may be accepted.
    event VenueChangeProposed(
        address indexed asset,
        address indexed currentVenue,
        address indexed proposedVenue,
        address priceFeed,
        uint40 eta
    );
    event VenueChangeCancelled(address indexed asset, address indexed proposedVenue);
    event VenueChangeAccepted(
        address indexed asset, address indexed previousVenue, address indexed newVenue
    );

    error ZeroAddress();
    error AssetNotActive(address asset, uint40 activeFrom);
    error RegistrationNotPending(address asset);
    error NotAPreviousVenue(address asset, address venue);
    error VenueDisabled(address venue);
    error UnknownAsset(address asset);
    error AssetNotEnabled(address asset);
    error InvalidHfFloor(uint256 wad);
    error InvalidTimelock(uint256 delay);
    error VenueDoesNotKnowAsset(address asset);
    error AssetAlreadyRegistered(address asset);
    error TooManyAssets(uint256 max);
    error NoPendingChange(address asset);
    error TimelockNotElapsed(uint40 eta);

    constructor(address initialOwner, uint256 entryHfFloorWad_, uint256 timelockDelay)
        Ownable(initialOwner)
    {
        if (timelockDelay < MIN_TIMELOCK_DELAY || timelockDelay > MAX_TIMELOCK_DELAY) {
            revert InvalidTimelock(timelockDelay);
        }
        TIMELOCK_DELAY = timelockDelay;
        _setEntryHfFloor(entryHfFloorWad_);
    }

    // ---------------------------------------------------------------- admin

    /// @notice Register an asset for the FIRST time. Decimals are read from the token, not typed.
    /// @dev Invariant: owner-only; the asset must be unknown (changing an existing asset's venue is
    ///      `proposeVenue` / `acceptVenue`); an enabled asset's venue must itself be enabled and must
    ///      report a non-zero liquidation threshold AND a non-zero max LTV for the asset.
    function register(address asset, address venue, address priceFeed, bool enabled, string calldata note)
        external
        onlyOwner
    {
        if (asset == address(0) || venue == address(0)) revert ZeroAddress();
        if (_configs[asset].venue != address(0)) revert AssetAlreadyRegistered(asset);
        if (_assets.length >= MAX_ASSETS) revert TooManyAssets(MAX_ASSETS);
        if (enabled) _requireListed(asset, venue);
        // Aderyn `reentrancy-state-change`, triaged 2026-09-12 (AUDIT-2026-09-12.md): owner-only, and the
        // only external calls are views on the token and venue the owner is registering.
        // aderyn-ignore-next-line(reentrancy-state-change)
        uint8 decimals = IERC20Metadata(asset).decimals();
        _assets.push(asset);
        _configs[asset] = AssetConfig({
            venue: venue, decimals: decimals, priceFeed: priceFeed, enabled: enabled, note: note
        });
        emit AssetRegistered(asset, venue, decimals, priceFeed, enabled);
        emit AssetEnabled(asset, enabled, note);
        if (bootstrapClosed) {
            uint40 eta = uint40(block.timestamp + TIMELOCK_DELAY);
            activeFrom[asset] = eta;
            emit AssetActivationScheduled(asset, venue, eta);
        }
    }

    /// @notice End the launch window: from here every registration is timelocked. One-way.
    function closeBootstrap() external onlyOwner {
        _closeBootstrap();
    }

    /// @notice Withdraw a registration that has not yet taken effect. Owner-only, immediate —
    ///         cancelling is always safe, and an asset that never became active holds no position.
    function cancelRegistration(address asset) external onlyOwner {
        uint40 eta = activeFrom[asset];
        if (eta == 0 || block.timestamp >= eta) revert RegistrationNotPending(asset);
        address venue = _configs[asset].venue;
        delete _configs[asset];
        delete _pending[asset];
        delete activeFrom[asset];
        uint256 n = _assets.length;
        for (uint256 i = 0; i < n; i++) {
            if (_assets[i] == asset) {
                _assets[i] = _assets[n - 1];
                _assets.pop();
                break;
            }
        }
        emit AssetRegistrationCancelled(asset, venue);
    }

    /// @dev The hand-over to the real owner ends the launch window, whether or not the deployer
    ///      remembered to call `closeBootstrap()`.
    function transferOwnership(address newOwner) public override onlyOwner {
        _closeBootstrap();
        super.transferOwnership(newOwner);
    }

    /// @notice Start the clock on pointing `asset` at a different venue (or at a new price feed).
    /// @dev Invariant: owner-only; the asset must already exist; the new venue must list it. The
    ///      change cannot take effect before `block.timestamp + TIMELOCK_DELAY`, and both the
    ///      proposal and the acceptance are events an off-chain watcher can act on.
    function proposeVenue(address asset, address venue, address priceFeed) external onlyOwner {
        if (venue == address(0)) revert ZeroAddress();
        AssetConfig storage c = _configs[asset];
        if (c.venue == address(0)) revert UnknownAsset(asset);
        _requireListed(asset, venue);
        uint40 eta = uint40(block.timestamp + TIMELOCK_DELAY);
        _pending[asset] = PendingVenue({venue: venue, priceFeed: priceFeed, eta: eta});
        emit VenueChangeProposed(asset, c.venue, venue, priceFeed, eta);
    }

    /// @notice Drop a pending venue change. Owner-only, immediate — cancelling is always safe.
    function cancelVenueChange(address asset) external onlyOwner {
        PendingVenue memory pv = _pending[asset];
        if (pv.venue == address(0)) revert NoPendingChange(asset);
        delete _pending[asset];
        emit VenueChangeCancelled(asset, pv.venue);
    }

    /// @notice Apply a venue change whose timelock has elapsed.
    /// @dev Invariant: owner-only; `eta` must have passed; the new venue is re-checked at this
    ///      moment, not only when it was proposed; the venue being replaced is remembered in
    ///      `previousVenues(asset)` so positions opened on it stay reachable through the router; a removal pending for
    ///      the venue that becomes previous again restarts its timelock (bypass of RT-20261124-29).
    function acceptVenue(address asset) external onlyOwner {
        PendingVenue memory pv = _pending[asset];
        if (pv.venue == address(0)) revert NoPendingChange(asset);
        if (block.timestamp < pv.eta) revert TimelockNotElapsed(pv.eta);
        AssetConfig storage c = _configs[asset];
        if (c.enabled) _requireListed(asset, pv.venue);
        address previous = c.venue;
        delete _pending[asset];
        if (previous != pv.venue) _rememberPrevious(asset, previous, pv.venue);
        c.venue = pv.venue;
        c.priceFeed = pv.priceFeed;
        c.decimals = IERC20Metadata(asset).decimals();
        emit VenueChangeAccepted(asset, previous, pv.venue);
        emit AssetRegistered(asset, pv.venue, c.decimals, pv.priceFeed, c.enabled);
    }

    /// @notice Start the clock on dropping `venue` from `asset`'s exit list.
    /// @dev `previousVenues` only ever grew (audit wave 2, M-HIGH-1, so a switch strands nothing).
    ///      The cost of never shrinking it: a venue that was once current is run as the account's
    ///      peripheral on every exit of that asset for ever — also after it is known to be broken
    ///      or hostile (AUDIT-2026-11-22, hardening). Removal is the same shape as a venue change:
    ///      announced, delayed by `TIMELOCK_DELAY`, cancellable. A position still on the venue when
    ///      it is removed is no longer reachable through the router's exit; the owner can still
    ///      reach the venue through their own account. That is why the delay exists.
    function proposePreviousVenueRemoval(address asset, address venue) external onlyOwner {
        if (!_isPrevious(asset, venue)) revert NotAPreviousVenue(asset, venue);
        uint40 eta = uint40(block.timestamp + TIMELOCK_DELAY);
        _pendingRemoval[asset] = PendingRemoval({venue: venue, eta: eta});
        emit PreviousVenueRemovalProposed(asset, venue, eta);
    }

    function cancelPreviousVenueRemoval(address asset) external onlyOwner {
        PendingRemoval memory pr = _pendingRemoval[asset];
        if (pr.venue == address(0)) revert NoPendingChange(asset);
        delete _pendingRemoval[asset];
        emit PreviousVenueRemovalCancelled(asset, pr.venue);
    }

    function acceptPreviousVenueRemoval(address asset) external onlyOwner {
        PendingRemoval memory pr = _pendingRemoval[asset];
        if (pr.venue == address(0)) revert NoPendingChange(asset);
        if (block.timestamp < pr.eta) revert TimelockNotElapsed(pr.eta);
        delete _pendingRemoval[asset];
        // It may have become current again meanwhile (`acceptVenue` takes it off the list): then there is nothing to
        // remove, and removing the CURRENT venue is not what this is for. When it is previous again, its clock restarted
        // at that swap (`_rememberPrevious`).
        if (!_isPrevious(asset, pr.venue)) revert NotAPreviousVenue(asset, pr.venue);
        address[] storage list = _previousVenues[asset];
        for (uint256 i = 0; i < list.length; i++) {
            if (list[i] == pr.venue) {
                list[i] = list[list.length - 1];
                list.pop();
                break;
            }
        }
        emit PreviousVenueRemoved(asset, pr.venue);
    }

    /// @notice The previous-venue removal waiting on the timelock, if any (`venue == 0` = none).
    function pendingPreviousVenueRemoval(address asset) external view returns (PendingRemoval memory) {
        return _pendingRemoval[asset];
    }

    /// @notice Flip an asset on or off, with the reason users will see.
    /// @dev Invariant: owner-only; enabling re-checks that the venue lists the asset. Immediate in
    ///      both directions: this cannot redirect anything, and disabling is the safety valve.
    function setEnabled(address asset, bool enabled, string calldata note) external onlyOwner {
        AssetConfig storage c = _configs[asset];
        if (c.venue == address(0)) revert UnknownAsset(asset);
        if (enabled) _requireListed(asset, c.venue);
        c.enabled = enabled;
        c.note = note;
        emit AssetEnabled(asset, enabled, note);
    }

    /// @notice Close (or reopen) new liquidity positions for every account, with the reason CODE users see as fixed
    ///         copy (`lpEntriesReason`).
    /// @dev Invariant: owner-only; immediate in both directions, like `setEnabled`. An owner power with
    ///      no timelock: it can stop new LP entries at once, never an exit — the router checks it in
    ///      its two LP entries only, so every close, unwind, burn and sweep runs whatever it says. It puts
    ///      no text of the owner's on the site (RT-20261129-8).
    function setLpEntriesClosed(bool closed, uint8 reason) external onlyOwner {
        lpEntriesClosed = closed;
        lpEntriesReason = reason;
        emit LpEntriesClosed(closed, reason);
    }

    /// @notice Set the entry health-factor floor (WAD, 1.13 ≤ floor ≤ 10.0; 1.13 is the keeper's lowest ladder entry, RT-20261126-13, Next up 89).
    /// @dev Invariant: owner-only; bounded so the offered LTV can never exceed the venue's
    ///      threshold or collapse to zero by a typo.
    function setEntryHfFloor(uint256 wad) external onlyOwner {
        _setEntryHfFloor(wad);
    }

    // ---------------------------------------------------------------- views

    /// @notice The top LTV (bps) the product offers for `asset`: min(LT / entryHfFloor, the venue's
    ///         own max LTV), 0 if disabled. No product cap sits above those two.
    /// @dev Reads BOTH of the venue's risk parameters. An LTV→0 deprecation therefore takes the
    ///      offer to 0 immediately instead of advertising a loan that reverts inside the protocol.
    function maxOfferedLtvBps(address asset) external view returns (uint256) {
        AssetConfig storage c = _configs[asset];
        if (c.venue == address(0) || !c.enabled) return 0;
        ICollateralVenue v = ICollateralVenue(c.venue);
        uint256 derived = (v.liquidationThresholdBps(asset) * WAD) / entryHfFloorWad;
        uint256 venueLtv = v.maxLtvBps(asset);
        return venueLtv < derived ? venueLtv : derived;
    }

    /// @notice Entry health factor (WAD) a position opened at `ltvBps` would have: LT / LTV.
    /// @dev Answers only for an asset the product actually offers, so a client reading this and
    ///      `maxOfferedLtvBps` gets one coherent story instead of a number from one and an
    ///      exception from the other: a disabled asset is `AssetNotEnabled`, an asset the venue no
    ///      longer lists is `VenueDoesNotKnowAsset`, never a health factor of zero.
    function entryHfForLtv(address asset, uint256 ltvBps) external view returns (uint256) {
        AssetConfig storage c = _configs[asset];
        if (c.venue == address(0)) revert UnknownAsset(asset);
        if (!c.enabled) revert AssetNotEnabled(asset);
        if (ltvBps == 0) return type(uint256).max;
        uint256 lt = ICollateralVenue(c.venue).liquidationThresholdBps(asset);
        if (lt == 0) revert VenueDoesNotKnowAsset(asset);
        return (lt * WAD) / ltvBps;
    }

    function config(address asset) external view returns (AssetConfig memory) {
        return _configs[asset];
    }

    /// @notice The venue replacement waiting on the timelock, if any (`venue == 0` = none).
    function pendingVenue(address asset) external view returns (PendingVenue memory) {
        return _pending[asset];
    }

    /// @notice The asset's configuration, for code that is about to ACT on it: reverts while a
    ///         post-bootstrap registration is still waiting out its delay. `config()` stays the raw
    ///         read for displays.
    function activeConfig(address asset) external view returns (AssetConfig memory) {
        uint40 eta = activeFrom[asset];
        if (eta != 0 && block.timestamp < eta) revert AssetNotActive(asset, eta);
        return _configs[asset];
    }

    /// @dev Zero while a post-bootstrap registration is waiting: a venue asking "am I this asset's
    ///      venue" must hear no.
    function venueOf(address asset) external view override returns (address) {
        return _isActive(asset) ? _configs[asset].venue : address(0);
    }

    /// @notice Every venue `asset` was pointed at before the current one, most recent last. The
    ///         router's exit path resolves a position from `[venueOf(asset), ...previousVenues]`,
    ///         so a switch never strands what was opened on the old venue (audit wave 2, M-HIGH-1).
    function previousVenues(address asset) external view returns (address[] memory) {
        return _previousVenues[asset];
    }

    function isEnabled(address asset) external view override returns (bool) {
        return _isActive(asset) && _configs[asset].enabled;
    }

    function assets() external view returns (address[] memory) {
        return _assets;
    }

    // ------------------------------------------------------------- internal

    function _isPrevious(address asset, address venue) internal view returns (bool) {
        if (venue == address(0)) return false;
        address[] storage list = _previousVenues[asset];
        for (uint256 i = 0; i < list.length; i++) {
            if (list[i] == venue) return true;
        }
        return false;
    }

    function _isActive(address asset) internal view returns (bool) {
        uint40 eta = activeFrom[asset];
        return eta == 0 || block.timestamp >= eta;
    }

    function _closeBootstrap() internal {
        if (bootstrapClosed) return;
        bootstrapClosed = true;
        emit BootstrapClosed();
    }

    function _requireListed(address asset, address venue) internal view {
        if (!ICollateralVenue(venue).enabled()) revert VenueDisabled(venue);
        ICollateralVenue v = ICollateralVenue(venue);
        // A venue that reports either risk parameter as zero does not really list the asset: Aave
        // deprecates by zeroing the LTV alone, and an enabled asset with LTV 0 cannot be borrowed
        // against at all.
        if (v.liquidationThresholdBps(asset) == 0 || v.maxLtvBps(asset) == 0) {
            revert VenueDoesNotKnowAsset(asset);
        }
    }

    /// @dev `previous` joins the asset's history (once); `next`, now current, leaves it. A removal pending for `previous`
    ///      restarts its clock: proposed while that venue was previous and kept while it was current again, it would
    ///      otherwise apply in the same block as the swap that makes it previous again, with no window in which the web
    ///      (which shows a removal of a previous venue) could warn (bypass of RT-20261124-29).
    function _rememberPrevious(address asset, address previous, address next) internal {
        address[] storage list = _previousVenues[asset];
        for (uint256 i = 0; i < list.length; i++) {
            if (list[i] == next) {
                list[i] = list[list.length - 1];
                list.pop();
                break;
            }
        }
        if (_pendingRemoval[asset].venue == previous) {
            uint40 eta = uint40(block.timestamp + TIMELOCK_DELAY);
            _pendingRemoval[asset].eta = eta;
            emit PreviousVenueRemovalProposed(asset, previous, eta);
        }
        for (uint256 i = 0; i < list.length; i++) {
            if (list[i] == previous) return;
        }
        list.push(previous);
    }

    /// @dev The lowest entry floor the owner may set (RT-20261126-13): the lowest entry HF the keeper can derive a
    ///      ladder for, `MIN_LADDER_ENTRY_HF` = 1.13 in `packages/shared/src/health.ts` (pinned by
    ///      `packages/shared/test/entry-floor-bound.test.ts`). Under it users could enter where the keeper's least
    ///      ladder cannot protect them, and it was the lever RT-20261126-12 used. The constructor goes through the
    ///      same setter, so a deploy cannot start under it either.
    uint256 internal constant MIN_ENTRY_HF_FLOOR_WAD = 1.13e18;

    function _setEntryHfFloor(uint256 wad) internal {
        if (wad < MIN_ENTRY_HF_FLOOR_WAD || wad > 10 * WAD) revert InvalidHfFloor(wad);
        entryHfFloorWad = wad;
        emit EntryHfFloorSet(wad);
    }
}
