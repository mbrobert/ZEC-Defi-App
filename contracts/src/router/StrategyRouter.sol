// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {Peripheral} from "../account/Peripheral.sol";
import {Call, IOilskinAccount} from "../interfaces/IOilskinAccount.sol";
import {ITokenMessengerV2, ITokenMinterV2} from "../interfaces/ICctpV2.sol";
import {ICollateralVenue} from "../interfaces/ICollateralVenue.sol";
import {LoanDust} from "../libraries/LoanDust.sol";
import {PerpHealthLib} from "../libraries/PerpHealthLib.sol";
import {ILpVenue, LpOpenParams, PriceBand} from "../interfaces/ILpVenue.sol";
import {ISwapAdapter} from "../interfaces/ISwapAdapter.sol";
import {IAerodromeCLPool} from "../interfaces/IAerodromeCLPool.sol";
import {IPermit2} from "../interfaces/IPermit2.sol";
import {CollateralRegistry} from "../registry/CollateralRegistry.sol";

/// @title StrategyRouter — stateless "supply → borrow → (swap) → LP" and its mirror, executed BY the
///        caller's OilskinAccount.
///
/// @notice The account calls the router (`account.execWithCallback(router, openLeveragedLp(...))`, or
///         the factory's `createAccountAndExec` for a first-time user); the router then instructs the
///         account through the venues, so every position is the account's and the router never holds
///         anything: its balance of every token it touches is UNCHANGED across every call. It has no
///         storage, no owner, no fee. Every hop carries a deadline and a floor: Permit2 deadline, the
///         pool price band on the LP deposit/close, a quote-derived slippage floor on each swap, and
///         the entry health-factor floor after any borrow (enforced by the venue itself, so no entry
///         point can skip it). The LP pool must contain USDC in v1 (the borrowed USDC goes in
///         single-sided, which the engine mints as a ONE-SIDED range below the price without swapping
///         — measured 2026-09-10, `ISnuggleVault` FACT 4 — so no swap is needed on open); a non-USDC pool token is swapped
///         back to USDC on unwind.
///
/// @dev **The non-holder property is a DELTA, not an absolute.** Anyone can send tokens to any
///      address, and this contract is immutable with no rescue: asserting `balanceOf(this) == 0`
///      would let one base unit of USDC, from anybody, permanently disable every open and every
///      unwind for every user — including the keeper's only protective grant. So each entry point
///      snapshots its balance of every token it will touch and requires it UNCHANGED at exit. A
///      donation is inert; a token that actually stuck to the router still reverts.
contract StrategyRouter is Peripheral {
    CollateralRegistry public immutable REGISTRY;
    /// @notice The engine venue (`SnuggleLpVenue`) and the swap adapter its pools' non-USDC legs go
    ///         through (`AerodromeSwapAdapter`, the verified SwapRouter).
    ILpVenue public immutable LP_VENUE;
    ISwapAdapter public immutable SWAP;
    /// @notice The direct Slipstream venue (`SlipstreamLpVenue`, the cbZEC/USDC pool on the second
    ///         deployment — `CBZEC-PATH-2026-09.md` option 1, decided 2026-09-10) and the pool-direct
    ///         adapter its leg swaps through, because the SwapRouter cannot reach that pool.
    ///         `address(0)` on a deployment without them (Base Sepolia). A pool id is looked up on the
    ///         engine venue first, then here; an unwind's ids are resolved the same way, by which
    ///         venue says the calling account owns the first of them.
    ILpVenue public immutable LP_VENUE_DIRECT;
    ISwapAdapter public immutable SWAP_DIRECT;
    IPermit2 public immutable PERMIT2;
    /// @notice The debt asset (USDC on Base).
    address public immutable USDC;
    /// @notice The most of a burn a caller may authorise Circle to take as its delivery fee, in basis points
    ///         (1 %). Circle's own Fast Transfer minimum on this route was 1.3 bp when it was read
    ///         (`VERIFIED-SOLANA-FACTS.md` Addendum 1), so this is generous — it exists only so that
    ///         "below the amount" cannot mean "nearly all of it". Without it a keeper acting inside its USDC
    ///         budget could authorise a fee of the whole burn less one unit and the user would receive
    ///         almost nothing on the other chain (audit 2026-09-13, S-2).
    uint256 public constant MAX_CCTP_FEE_BPS = 100;
    /// @notice On the KEEPER path, how far from the LP pool's live price the quote for a leg may sit, in
    ///         basis points of price (RT-20261124-6; both sides since Next up 9, 2026-11-26). The live price is the
    ///         one the venue's TWAP guard approved in the same call. A design constant (2026-11-24), not a
    ///         chain fact: it refuses only when the price rose after the keeper quoted, and the keeper's
    ///         next dispatch re-quotes. The owner's own calls are not bound by it.
    uint256 public constant KEEPER_QUOTE_MAX_SKEW_BPS = 100;
    /// @notice On the KEEPER path, the most slippage a leg's swap may allow below its quote (RT-20261124-6;
    ///         the adapter's own cap of 500 bps still binds everyone), and the ONLY slippage at which a leg whose
    ///         swap refuses on price is kept unsold (RT-20261126-40, design A chosen by the founder 2026-11-27):
    ///         with less, a keeper key could set a floor a pool that can absorb the leg does not pay, and strand
    ///         its leg on purpose.
    ///         The keeper always asks for it (`agent/src/config.ts`). A design constant (2026-11-24).
    uint16 public constant KEEPER_MAX_SLIPPAGE_BPS = 200;
    /// @notice Circle's CCTP V2 TokenMessengerV2 on this chain (`docs/VERIFIED-SOLANA-FACTS.md` Addenda 1
    ///         and 3) and Solana's CCTP domain (5) — the rail `closeLpAndBurn` sends USDC home on
    ///         (BUILD-PLAN D6 / A5). `address(0)` on a deployment without the cross-chain loop (Base
    ///         Sepolia, whose CCTP addresses are not in the facts file): the burn then refuses
    ///         `CrossChainDisabled` by name.
    ITokenMessengerV2 public immutable CCTP_MESSENGER;
    uint32 public immutable SOLANA_DOMAIN;
    /// @notice HyperEVM's CCTP domain — 19: `MessageTransmitterV2.localDomain()` on chain 999 and Base's own
    ///         `remoteTokenMessengers(19)` (`VERIFIED-PERPS-FACTS-2026-09-14.md` §7.4, read 2026-09-25) — the rail
    ///         `burnToPerp` sends a short's margin out on (BUILD-PLAN Stream D step D5;
    ///         `PERPS-DESIGN-2026-09-25.md` §6). 0 = the perps rail is off on this deployment: `burnToPerp`
    ///         refuses `CrossChainDisabled` by name. Each rail is switched by its own domain.
    uint32 public immutable HYPEREVM_DOMAIN;
    /// @notice The `OilskinAccountFactory` on HyperEVM and its account implementation, as deployed there. Base
    ///         cannot read HyperEVM state, but an EIP-1167 clone's CREATE2 address is a pure function of
    ///         (factory, implementation, owner), so with both known `setPerpRecipient` accepts only the address
    ///         the SAME owner's account has on HyperEVM — a mistyped or foreign address is refused by name.
    ///         Both zero = unchecked: the owner's word, as the Solana recipient is (BACKLOG O-4).
    address public immutable PERP_FACTORY;
    address public immutable PERP_ACCOUNT_IMPLEMENTATION;

    struct Permit2Pull {
        uint256 nonce;
        uint256 deadline;
        /// @dev Empty = no pull: the account already holds `collateralAmount`.
        bytes signature;
    }

    struct OpenParams {
        address collateralAsset;
        /// @dev 0 = borrow against collateral already supplied by this account.
        uint256 collateralAmount;
        Permit2Pull permit;
        /// @dev USDC to borrow and deploy. Must be > 0.
        uint256 borrowAmount;
        /// @dev The lowest health factor (WAD) the owner accepts the open landing at — what Review showed, less a
        ///      feed-move cushion (RT-20261126-23). 0 = the registry floor alone. See `_supplyAndBorrow`.
        uint256 minHealthFactor;
        bytes32 poolId;
        uint24 rangeWidthBps;
        uint64 rebalanceDelay;
        bool autoCompound;
        PriceBand band;
        uint256 deadline;
    }

    /// @notice The "borrow and hold" shape: collateral in, USDC out, nothing deployed.
    struct BorrowOnlyParams {
        address collateralAsset;
        /// @dev 0 = borrow against collateral already supplied by this account.
        uint256 collateralAmount;
        Permit2Pull permit;
        /// @dev USDC to borrow. Must be > 0. Lands in the account.
        uint256 borrowAmount;
        /// @dev As `OpenParams.minHealthFactor` (RT-20261126-23).
        uint256 minHealthFactor;
        uint256 deadline;
    }

    /// @notice The caller's swap quote for the non-USDC LP leg, scaled and bounded by the adapter.
    struct SwapQuote {
        /// @dev Input amount the quote was taken for (raw units of the non-USDC pool token).
        uint256 quotedIn;
        /// @dev USDC that quote promised for `quotedIn`.
        uint256 quotedOut;
        /// @dev Tolerance below the quoted rate; the adapter caps it (MAX_SLIPPAGE_BPS).
        uint16 maxSlippageBps;
        bytes routeData;
    }

    struct UnwindParams {
        address collateralAsset;
        /// @dev LP ids to close (all in one pool). May be empty (repay / withdraw only).
        uint256[] positionIds;
        PriceBand band;
        /// @dev Quote for swapping the non-USDC pool token proceeds to USDC. Required when the pool
        ///      has a non-USDC leg and that leg pays out; ignored otherwise.
        SwapQuote swap;
        /// @dev USDC to repay. type(uint256).max = everything the account holds up to its debt.
        ///      0 = none. A fixed amount against zero debt is a no-op, never a revert.
        uint256 repayAmount;
        /// @dev Collateral to withdraw to the account. type(uint256).max = all. 0 = none.
        uint256 withdrawAmount;
        uint256 deadline;
    }

    /// @notice The LP-only shape (BUILD-PLAN D6 / A5): USDC the account ALREADY holds — arrived by
    ///         CCTP from the user's own Solana account, or any idle USDC — into one Aerodrome position.
    ///         No collateral, no borrow and no health factor on this chain: the debt, if there is one,
    ///         is the Solana obligation's, and the keeper's cross-chain class runs its ladder.
    struct LpOnlyParams {
        /// @dev USDC to deploy. Must be > 0 and at most the account's balance.
        uint256 usdcAmount;
        bytes32 poolId;
        uint24 rangeWidthBps;
        uint64 rebalanceDelay;
        bool autoCompound;
        PriceBand band;
        uint256 deadline;
    }

    /// @notice The protective mirror for a cross-chain position: close ids, swap the non-USDC leg,
    ///         burn USDC through CCTP to the account's RECORDED Solana recipient (never a parameter).
    struct BurnParams {
        /// @dev LP ids to close (all in one pool). May be empty (burn idle USDC only).
        uint256[] positionIds;
        PriceBand band;
        /// @dev Quote for swapping the non-USDC pool token proceeds to USDC; as in `unwind`.
        SwapQuote swap;
        /// @dev USDC to burn. type(uint256).max = everything the account holds after the close.
        uint256 burnAmount;
        /// @dev Circle's fee bound at delivery, USDC units; must be below the amount burned. The caller
        ///      reads Circle's fee API at send time — the router carries no fee number of its own.
        uint256 maxFee;
        /// @dev 1000 = Fast Transfer (seconds, fee-bearing), 2000 = Standard (source-chain finality).
        uint32 minFinalityThreshold;
        uint256 deadline;
    }

    /// @notice A short's margin out to HyperEVM (BUILD-PLAN Stream D step D5; design §6 "In"): USDC the account
    ///         holds — its own, or delivered by the loop from a Kamino borrow — burned to the account's RECORDED
    ///         HyperEVM account (never a parameter).
    struct BurnToPerpParams {
        /// @dev USDC to burn. type(uint256).max = everything the account holds.
        uint256 amount;
        /// @dev Circle's fee bound at delivery, USDC units; below the amount and within `MAX_CCTP_FEE_BPS`.
        uint256 maxFee;
        /// @dev 1000 = Fast Transfer (offered INTO HyperEVM at 1.3 bp when Circle's allowance allows), 2000 = Standard.
        uint32 minFinalityThreshold;
        uint256 deadline;
    }

    event LpOnlyOpened(address indexed account, uint256 usdcAmount, bytes32 indexed poolId, uint256 positionId);
    event SolanaRecipientSet(address indexed account, bytes32 recipient);
    /// @notice The account's owner allowed (or stopped allowing) a keeper's `unwind` to name `asset`.
    event KeeperAssetSet(address indexed account, address indexed asset, bool allowed);
    event PerpRecipientSet(address indexed account, address indexed perpAccount);
    event BurnedToPerp(address indexed account, uint256 amount, address indexed perpAccount, uint256 maxFee, uint32 minFinalityThreshold);
    event BurnedToSolana(
        address indexed account,
        uint256 amount,
        bytes32 indexed recipient,
        uint256 maxFee,
        uint32 minFinalityThreshold,
        uint256 closed,
        uint256 failedCount,
        uint256 usdcFromLp
    );
    event LeveragedLpOpened(
        address indexed account,
        address indexed collateralAsset,
        uint256 collateralAmount,
        uint256 borrowed,
        bytes32 indexed poolId,
        uint256 positionId,
        uint256 healthFactor
    );
    /// @notice A borrow-only ("hold") open. Carries the same floor as every other entry point.
    event BorrowOnlyOpened(
        address indexed account,
        address indexed collateralAsset,
        uint256 collateralAmount,
        uint256 borrowed,
        uint256 healthFactor
    );
    event LeveragedLpUnwound(
        address indexed account,
        address indexed collateralAsset,
        uint256 closedCount,
        uint256 failedCount,
        uint256 usdcFromLp,
        uint256 repaid,
        uint256 withdrawn,
        uint256 healthFactor
    );
    /// @notice The repay leg of `unwind` reached `venue`: `repaid` USDC of the calling account's
    ///         debt there. One per venue repaid, worst health factor first. The keeper reads these
    ///         from the receipt and refuses to confirm a protective unwind that left a venue the
    ///         account still owes untouched — `LeveragedLpUnwound.repaid` is a total and cannot say
    ///         WHICH book was paid (`RISKS.md` §8, 2026-09-09).
    event VenueRepaid(address indexed account, address indexed venue, uint256 repaid);
    /// @notice The withdraw leg of `unwind` reached `venue`: `withdrawn` of the collateral asset
    ///         returned to the calling account from there. One per venue holding the account's
    ///         collateral, current pointer first — a two-book account is cleared in ONE Close
    ///         (`RISKS.md` §8 "two-book Close", option (1), decided 2026-09-10). `LeveragedLpUnwound
    ///         .withdrawn` is the sum.
    event VenueWithdrawn(address indexed account, address indexed venue, uint256 withdrawn);
    /// @notice A non-USDC leg the LP close paid out was smaller than the caller's quote can price:
    ///         the adapter's floor for it (`minOutFor`) is zero USDC, so a swap could not be
    ///         protected at all. The leg stays in the account, still the user's, and the unwind
    ///         goes on (NI-HIGH-1, 2026-09-12: the deep invariant run found a 6,192-wei WETH fee
    ///         reverting the whole Close — and the keeper's protection with it — as `ZeroQuote`).
    event DustLegKept(address indexed account, address indexed token, uint256 amount);
    /// @notice KEEPER PATH ONLY (Next up 9, founder's choice 2026-11-26): the leg's swap failed — in
    ///         practice a leg too large for a thin pool to absorb inside KEEPER_MAX_SLIPPAGE_BPS — so the leg
    ///         stays in the account, unsold, and the protective unwind repays with the USDC it has instead
    ///         of reverting on every retry. `reason` is the swap's own revert selector. Every price check
    ///         runs before the swap and still refuses by name; the owner's own Close is never caught.
    event KeeperLegKept(address indexed account, address indexed token, uint256 amount, bytes4 reason);
    /// @notice The account's health factor right after an open (leveraged or borrow-only) — the
    ///         entry HF the user chose on the slider, as the venue measured it. The keeper derives
    ///         the account's ladder from it (`packages/shared` `ladderFor`), not from a global
    ///         table (BUILD-PLAN-2026-09-12 D7, step A4). A top-up records the new value.
    event EntryHfRecorded(address indexed account, uint256 healthFactorWad);
    event Swept(address indexed account, address indexed token, address indexed to, uint256 amount);

    error ZeroAddress();
    /// @notice A keeper's `unwind` named a collateral asset the account's owner has not allowed it to.
    error KeeperAssetNotAllowed(address account, address asset);
    /// @notice `setKeeperAsset` was reached on the keeper path; only the owner widens what a keeper may name.
    error KeeperCannotSetAsset(address account);
    /// @notice `setKeeperAsset` named a hash that is not the asset's exit-venue list now: the list changed after the owner
    ///         read it (Next up 149). No arguments: the caller named the asset, and EIP-170 leaves no room for one.
    error KeeperVenuesChanged();
    error Expired(uint256 deadline);
    error AssetNotRegistered(address asset);
    error AssetDisabled(address asset, string note);
    error VenueDisabled(address venue);
    error ZeroBorrow();
    error ZeroAmount();
    error UsdcShort(uint256 asked, uint256 held);
    /// @notice A fixed burn above Circle's per-message ceiling (AUDIT-2026-11-16 C-L3), refused by name before
    ///         Circle's own revert. A `max` burn is capped at the ceiling instead; the rest stays in the account.
    error BurnAboveMessageLimit(uint256 asked, uint256 limit);
    error CrossChainDisabled();
    error NoSolanaRecipient(address account);
    error NoPerpRecipient(address account);
    error PerpRecipientMismatch(address given, address expected);
    /// @notice RT-20261124-26: the account's owner has code on Base (a Safe, a smart wallet). Its HyperEVM account could
    ///         be operated only by the same contract address on chain 999, where it has no code, so a margin burned there
    ///         would be stranded. A perps recipient is recorded only for an owner whose key signs on every chain.
    error PerpOwnerIsContract(address owner);
    error MaxFeeNotBelowAmount(uint256 maxFee, uint256 amount);
    error MaxFeeTooLarge(uint256 maxFee, uint256 cap);
    error PoolWithoutUsdc(bytes32 poolId);
    /// @notice Neither LP venue serves `poolId`.
    error UnknownPool(bytes32 poolId);
    /// @notice A fixed `withdrawAmount` could not be met from the venues holding the account's
    ///         collateral: `withdrawn` of `asked` came back. `max` never raises this.
    error CollateralShort(uint256 asked, uint256 withdrawn);
    /// @notice Both LP venues say the calling account owns `positionId` (the engine's and the
    ///         position manager's id counters are independent): the batch cannot be routed by
    ///         name, so it is refused instead of closing the engine's by default (wave 3, W3-LOW-1).
    error AmbiguousPositionId(uint256 positionId);
    error EntryHfTooLow(uint256 healthFactor, uint256 floor);
    error ExitHfTooLow(uint256 healthFactor, uint256 floor);
    /// @notice The router's own balance of `token` moved across the call: `before` → `current`.
    ///         Only reachable if the router actually acquired or lost a token, never by a donation.
    error RouterBalanceChanged(address token, uint256 balanceBefore, uint256 balanceAfter);
    /// @notice The swap quote implies a pool price outside the close's own price band: the caller
    ///         committed to `[min, max]` on the pool's sqrt price for the close and then quoted the
    ///         leg as if the price were elsewhere (audit wave 2, G-MED-1).
    error QuoteOutsideBand(uint256 impliedSqrtPriceX96, uint160 minSqrtPriceX96, uint160 maxSqrtPriceX96);
    /// @notice On EVERY close the swap of a leg must run in the LP pool itself: the pool must report the
    ///         tokens the venue reported, paired with USDC, and `routeData` must name the pool's own tick
    ///         spacing (RT-20261124-6 for the keeper; the same route reached the owner's Close through a
    ///         lying read RPC, founder's decision 2026-11-24). `given`/`expected` are the spacings (both 0
    ///         when the tokens disagree or there is no pool).
    error RouteNotLpPool(address pool, int24 given, int24 expected);
    /// @notice On the keeper path the quote's price (token1 per token0, Q96) is worse for the seller than
    ///         the LP pool's live price by more than KEEPER_QUOTE_MAX_SKEW_BPS (RT-20261124-6).
    error KeeperQuoteOffSpot(uint256 impliedPriceX96, uint256 spotPriceX96, uint256 maxSkewBps);
    /// @notice On the keeper path the swap's slippage is above KEEPER_MAX_SLIPPAGE_BPS (RT-20261124-6).
    error KeeperSlippageAboveCap(uint16 given, uint16 cap);
    /// @notice A keeper's `unwind` named a collateral withdraw. The keeper never withdraws collateral (its planner
    ///         sends 0); the bound it used to have, the registry's entry-HF floor, is a lever the registry owner can
    ///         move at once, so keeper key + owner could pull every protected account to HF ~1.0 (RT-20261126-12).
    error KeeperCannotWithdraw(address account);
    /// @notice A keeper drove an open that borrows (RT-20261129-1). The keeper never borrows through the router or a
    ///         venue: a borrow it drove would move the owner's HF and re-record the entry HF its own ladder is judged
    ///         against. The venues refuse it first. (A grant aimed straight at a lending protocol is outside both.)
    error KeeperCannotBorrow(address account);
    /// @notice A keeper's `unwind` named LP positions while the account's lending HF on the asset's exit venues is
    ///         at or over the repay rung's disarm of the ladder its record derives (`keeperGateThresholdWad`). A keeper
    ///         closes LP only on an account that needs it (MASTER-PLAN Next up 10, founder's decisions 2026-11-27).
    error KeeperAccountHealthy(address account, uint256 healthFactorWad, uint256 thresholdWad);
    /// @notice A keeper's `closeLpAndBurn` on an account that owes more than dust on a Base venue (or whose debt there
    ///         cannot be read, `owed` = max). The burn would send the LP or idle USDC that backs the Base loan to Solana
    ///         and leave that loan without its keeper's remedy; the Base keeper protects it instead (Next up 10, the
    ///         founder's rule of 2026-11-27; RT-20261127-4). The owner's own burn is unchanged.
    error KeeperBurnWithBaseDebt(address account, address venue, uint256 owed);
    /// @notice D26: the registry owner has closed new liquidity positions (`REGISTRY.lpEntriesReason` says why, as a code).
    error LpEntriesClosed();

    constructor(
        CollateralRegistry registry,
        ILpVenue lpVenue,
        ISwapAdapter swapAdapter,
        IPermit2 permit2,
        address usdc,
        ILpVenue lpVenueDirect,
        ISwapAdapter swapAdapterDirect,
        ITokenMessengerV2 cctpMessenger,
        uint32 solanaDomain,
        uint32 hyperEvmDomain,
        address perpFactory,
        address perpAccountImplementation
    ) {
        if (
            address(registry) == address(0) || address(lpVenue) == address(0)
                || address(swapAdapter) == address(0) || address(permit2) == address(0)
                || usdc == address(0)
        ) revert ZeroAddress();
        // Both or neither: a direct venue whose leg has no adapter could open and never close.
        if ((address(lpVenueDirect) == address(0)) != (address(swapAdapterDirect) == address(0))) revert ZeroAddress();
        REGISTRY = registry;
        LP_VENUE = lpVenue;
        SWAP = swapAdapter;
        PERMIT2 = permit2;
        USDC = usdc;
        LP_VENUE_DIRECT = lpVenueDirect;
        SWAP_DIRECT = swapAdapterDirect;
        // A messenger without a destination domain could burn to Ethereum (domain 0) by default; each
        // rail then checks its OWN domain before burning.
        if (address(cctpMessenger) != address(0) && solanaDomain == 0 && hyperEvmDomain == 0) revert ZeroAddress();
        // The HyperEVM factory and its implementation derive an address together or not at all.
        if ((perpFactory == address(0)) != (perpAccountImplementation == address(0))) revert ZeroAddress();
        CCTP_MESSENGER = cctpMessenger;
        SOLANA_DOMAIN = solanaDomain;
        HYPEREVM_DOMAIN = hyperEvmDomain;
        PERP_FACTORY = perpFactory;
        PERP_ACCOUNT_IMPLEMENTATION = perpAccountImplementation;
    }

    // ------------------------------------------------------------------ open

    /// @notice Permit2 pull → venue.supply → venue.borrow(USDC) → lpVenue.open, all as the account.
    /// @dev Invariant: the asset is enabled in the registry and its venue is enabled; after the
    ///      borrow the account's health factor is ≥ the registry's entry floor (the VENUE enforces
    ///      it, this is the second, named check); the LP id is minted to the account; the router's
    ///      own balance of every token involved is unchanged.
    function openLeveragedLp(OpenParams calldata p)
        external
        returns (uint256 positionId, uint256 healthFactor)
    {
        _requireLpEntryOpen();
        if (p.deadline < block.timestamp) revert Expired(p.deadline);
        if (p.borrowAmount == 0) revert ZeroBorrow();
        if (_onKeeperPath(msg.sender)) revert KeeperCannotBorrow(msg.sender);
        ICollateralVenue venue = _entryVenueFor(p.collateralAsset);
        (ILpVenue lp, address t0, address t1) = _lpVenueForPool(p.poolId);
        if (t0 != USDC && t1 != USDC) revert PoolWithoutUsdc(p.poolId);

        address account = msg.sender;
        _allowOnOwnerOpen(account, p.collateralAsset);
        uint256 beforeCollateral = _balance(p.collateralAsset);
        uint256 beforeUsdc = _balance(USDC);
        uint256 beforeT0 = _balance(t0);
        uint256 beforeT1 = _balance(t1);

        healthFactor = _supplyAndBorrow(venue, account, p.collateralAsset, p.collateralAmount, p.permit, p.borrowAmount, p.minHealthFactor);

        LpOpenParams memory lpParams = LpOpenParams({
            poolId: p.poolId,
            amount0: t0 == USDC ? p.borrowAmount : 0,
            amount1: t1 == USDC ? p.borrowAmount : 0,
            rangeWidthBps: p.rangeWidthBps,
            rebalanceDelay: p.rebalanceDelay,
            autoCompound: p.autoCompound,
            band: p.band,
            deadline: p.deadline
        });
        positionId = abi.decode(_nested(address(lp), abi.encodeCall(ILpVenue.open, (lpParams))), (uint256));

        _assertUnchanged(p.collateralAsset, beforeCollateral);
        _assertUnchanged(USDC, beforeUsdc);
        _assertUnchanged(t0, beforeT0);
        _assertUnchanged(t1, beforeT1);
        emit LeveragedLpOpened(
            account, p.collateralAsset, p.collateralAmount, p.borrowAmount, p.poolId, positionId, healthFactor
        );
    }

    /// @notice Permit2 pull → venue.supply → venue.borrow(USDC), and stop. The "hold" shape: the
    ///         borrowed USDC lands in the account and is not deployed.
    /// @dev Invariant: identical entry conditions to `openLeveragedLp` — registry-enabled asset,
    ///      enabled venue, deadline, and the entry health-factor floor after the borrow. It exists
    ///      so no product flow ever has a reason to hand-build a supply/borrow batch that skips
    ///      those checks.
    function openBorrowOnly(BorrowOnlyParams calldata p) external returns (uint256 healthFactor) {
        if (p.deadline < block.timestamp) revert Expired(p.deadline);
        if (p.borrowAmount == 0) revert ZeroBorrow();
        if (_onKeeperPath(msg.sender)) revert KeeperCannotBorrow(msg.sender);
        ICollateralVenue venue = _entryVenueFor(p.collateralAsset);

        address account = msg.sender;
        _allowOnOwnerOpen(account, p.collateralAsset);
        uint256 beforeCollateral = _balance(p.collateralAsset);
        uint256 beforeUsdc = _balance(USDC);

        healthFactor = _supplyAndBorrow(venue, account, p.collateralAsset, p.collateralAmount, p.permit, p.borrowAmount, p.minHealthFactor);

        _assertUnchanged(p.collateralAsset, beforeCollateral);
        _assertUnchanged(USDC, beforeUsdc);
        emit BorrowOnlyOpened(account, p.collateralAsset, p.collateralAmount, p.borrowAmount, healthFactor);
    }

    // ---------------------------------------------------------------- unwind

    /// @notice The mirror: lpVenue.closeMany → swap non-USDC proceeds to USDC → venue.repay on
    ///         EVERY venue the account still owes, worst health factor first → venue.withdraw from
    ///         EVERY venue holding the account's collateral, current pointer first, each gated by
    ///         its own exit floor (one `VenueWithdrawn` each), all as the account. Works for DISABLED assets (exits
    ///         are never gated on the asset flag) but not through a DISABLED venue, which is a
    ///         different thing: a venue that reports itself off is code we will not delegate to,
    ///         and the owner's raw `exec` to the protocol still works when it happens.
    /// @dev Invariant: an un-closable id is skipped, never blocking — at index 0 like anywhere else;
    ///      a swap of a non-USDC leg is bounded by the caller's quote and the adapter's cap; the
    ///      repay reaches every venue named for the asset that the account owes USDC on, the book
    ///      with the lowest health factor first, and a fixed repay against zero debt is a no-op,
    ///      not a revert; after a collateral withdraw with ANY debt outstanding EACH withdrawn-from
    ///      venue's global health factor is ≥ the entry floor; `withdrawAmount = max` returns
    ///      everything from every venue, a fixed amount is a TOTAL taken in venue order and reverts
    ///      `CollateralShort` if the venues cannot meet it; the ids may be the engine venue's or the
    ///      direct venue's, never both in one call; the router's balance of every token it touched
    ///      is unchanged.
    function unwind(UnwindParams calldata p)
        external
        returns (uint256 usdcFromLp, uint256 repaid, uint256 withdrawn, uint256 healthFactor)
    {
        if (p.deadline < block.timestamp) revert Expired(p.deadline);
        address account = msg.sender;
        bool keeper = _onKeeperPath(account);
        // Every venue the registry has ever named for this asset, current pointer first. The REPAY
        // leg visits all of them the account owes (`_repayAcross`); the WITHDRAW leg visits all of
        // them holding the account's collateral (`_withdrawAcross`); the refusal through a venue
        // that is off is decided on the first one holding the account's position — as before.
        address[] memory venues = _exitVenues(p.collateralAsset);
        // RT-20261124-7 (Next up 44): a keeper runs only the venue list the owner allowed — any accepted change to it
        // (a new venue, a swap and back, a removal) refuses the keeper until the owner allows the asset again.
        if (keeper && keeperVenuesHash[account][p.collateralAsset] != keccak256(abi.encode(venues))) {
            revert KeeperAssetNotAllowed(account, p.collateralAsset);
        }
        ICollateralVenue venue = _exitVenueFor(venues, p.collateralAsset, account);
        // Next up 10: a keeper closes LP only below the repay rung's disarm. A repay-only keeper call (no ids) pays
        // the account's own debt from its own USDC and is not gated; the owner is never gated.
        if (keeper && p.positionIds.length != 0) {
            uint256 hfNow = _gateHealthFactor(venues, account);
            uint256 threshold = keeperGateThresholdWad(account);
            if (hfNow >= threshold) revert KeeperAccountHealthy(account, hfNow, threshold);
        }

        uint256 beforeCollateral = _balance(p.collateralAsset);
        uint256 beforeUsdc = _balance(USDC);

        uint256 closed;
        uint256 failedCount;
        if (p.positionIds.length != 0) {
            (usdcFromLp, closed, failedCount) = _closeAndSettle(p.positionIds, p.band, p.swap, p.deadline);
        }

        if (p.repayAmount != 0) repaid = _repayAcross(venues, account, p.repayAmount);

        if (p.withdrawAmount != 0) {
            withdrawn = _withdrawAcross(venues, venue, p.collateralAsset, account, p.withdrawAmount);
            // RT-20261126-12: a keeper never withdraws collateral. Since Next up 22 the venues refuse a keeper-driven
            // withdraw themselves (`ICollateralVenue.KeeperCannotWithdraw`, the same selector), so with the in-repo
            // venues this line is not reached; it stays as the backstop for any venue the registry later points at
            // that does not. Either way the whole call reverts and nothing moves. The owner's withdraw is unchanged.
            if (keeper) revert KeeperCannotWithdraw(account);
        }

        // Reported: the account's WORST health factor across every venue named for the asset — the
        // number the keeper's ladder runs on — not just the venue withdrawn from.
        healthFactor = _worstHealthFactor(venues, account);

        _assertUnchanged(p.collateralAsset, beforeCollateral);
        _assertUnchanged(USDC, beforeUsdc);
        emit LeveragedLpUnwound(
            account, p.collateralAsset, closed, failedCount, usdcFromLp, repaid, withdrawn, healthFactor
        );
        // D9 (founder, 2026-09-13): an OWNER action that moves debt or collateral re-records the
        // entry health factor, so the ladder always describes where the owner has put the position.
        // Without this, a withdrawal down to the registry floor left the ladder of a much higher
        // open in force and the keeper unwound a position the owner had deliberately moved — two
        // identical positions at HF 1.26 were treated oppositely because of how they were opened.
        if (repaid != 0 || withdrawn != 0) _rerecordEntryHf(account);
    }

    /// @dev Re-record after an owner action. Three things this must NOT do:
    ///      (1) fire for the KEEPER — its protective rungs move debt too, and a keeper that could
    ///          rewrite the ladder it is judged against would loosen its own bounds on every rung;
    ///      (2) fire when the owner only closed liquidity positions, which moves no debt and no
    ///          collateral: the health factor is then simply wherever the market has taken it, and
    ///          recording it would quietly relax the protection the owner chose, at the worst time;
    ///      (3) record a no-debt position, which has no entry to speak of — the record is cleared only when no venue
    ///          ANYWHERE owes more than dust, and the next open writes a fresh one.
    ///      What it records is the account's worst book (`_accountWorstHf`), not the unwound asset's: the keeper runs
    ///      the one ladder on the account's worst venue, so closing one asset's book must leave the record on the book
    ///      that still owes (RT-20261126-19).
    function _rerecordEntryHf(address account) internal {
        if (IOilskinAccount(account).keeperActor() != address(0)) return;
        (uint256 recorded,,, bool blind) = _walkAccount(account);
        if (blind) {
            // A book owes but cannot be read (HF 0 from a reverting oracle, a debt view that fails while collateral is
            // held): the record may fall, never rise. Cleared, the keeper would run the floor's ladder on that book once
            // it reads again (review of Next up 36, M-2); lifted by a readable book's repay, it would run that book's
            // ladder on the unread one (bypass of RT-20261126-19).
            uint256 old = entryHfWad[account];
            if (old < recorded) recorded = old;
        } else if (recorded == type(uint256).max) {
            recorded = 0; // nothing owes anywhere
        }
        if (recorded == entryHfWad[account]) return;
        entryHfWad[account] = recorded;
        emit EntryHfRecorded(account, recorded);
    }

    /// @notice Send the account's whole balance of each token to the account's OWNER (earnings to
    ///         the wallet). Only the account can invoke it, only its owner can receive.
    /// @dev Invariant: destination is `IOilskinAccount(msg.sender).owner()`, nothing else.
    function sweep(address[] calldata tokens) external {
        address account = msg.sender;
        address to = IOilskinAccount(account).owner();
        for (uint256 i = 0; i < tokens.length; i++) {
            uint256 amount = IERC20(tokens[i]).balanceOf(account);
            if (amount == 0) continue;
            _exec(tokens[i], abi.encodeCall(IERC20.transfer, (to, amount)));
            emit Swept(account, tokens[i], to, amount);
        }
    }

    /// @notice The entry health factor recorded at the account's last open or owner re-record: the account's WORST book
    ///         across every venue it owes on, the book the keeper's one ladder runs on (RT-20261126-19) (WAD; 0 = never opened
    ///         through this router, or opened before this record existed — the keeper then runs the
    ///         fixed floor ladder and says so, as `keeperGateThresholdWad` does). Read by the keeper and the dashboard.
    mapping(address account => uint256 healthFactorWad) public entryHfWad;

    /// @notice The fixed floor ladder's entry, in bps: the founder's 1.13 (2026-11-28, Next up 89; 1.25 before), whose
    ///         ladder is 1.12 / 1.09 / 1.07 / 1.05 (shared `HF_LADDER`). Used when the record is 0 or under
    ///         `MIN_LADDER_ENTRY_HF_BPS`, never the registry's live floor, which its owner can move at once. It must be
    ///         the ladder minimum: a higher fallback would put an unrecorded 1.13 position's gate above its own entry.
    uint256 public constant FLOOR_LADDER_ENTRY_HF_BPS = 11_300;

    /// @notice The HF (WAD) at or over which the keeper may not close this account's LP: the repay rung's DISARM of
    ///         the ladder the record derives — the keeper's own rule (`healthMonitor.ts` `resolveLadder`): the record
    ///         truncated to 4 decimals, the floor ladder when it is 0 or under 1.13. The disarm, not the trigger, so a
    ///         retry or resume the keeper sends while HF recovers toward it still lands (decision of 2026-11-27).
    function keeperGateThresholdWad(address account) public view returns (uint256) {
        uint256 bps = entryHfWad[account] / 1e14;
        if (bps < PerpHealthLib.MIN_LADDER_ENTRY_HF_BPS) bps = FLOOR_LADDER_ENTRY_HF_BPS;
        return uint256(PerpHealthLib.ladderFor(bps).disarm[PerpHealthLib.RUNG_REPAY]) * 1e14;
    }

    /// @notice The account's USDC TOKEN ACCOUNT on Solana as CCTP's `mintRecipient` (bytes32), written by
    ///         the owner through the account (`setSolanaRecipient`); `closeLpAndBurn` burns only to it.
    ///         Zero = none: a burn reverts `NoSolanaRecipient`. Whoever holds the key that triggers a
    ///         burn — the owner, or a keeper inside a grant — cannot point it anywhere else
    ///         (`SOLANA-ARCHITECTURE.md` §14.5; the Solana program records the Base account the same way).
    mapping(address account => bytes32 recipient) public solanaRecipient;

    /// @notice The account's own `OilskinAccount` on HyperEVM as CCTP's `mintRecipient` for `burnToPerp` (a
    ///         20-byte address, left-padded on the wire — `PERPS-DESIGN-2026-09-25.md` §6), written by the owner
    ///         through the account (`setPerpRecipient`); `burnToPerp` burns only to it. Zero = none: a burn
    ///         reverts `NoPerpRecipient`.
    mapping(address account => address perpAccount) public perpRecipient;

    /// @notice account => collateral asset => a KEEPER's `unwind` may name it (AUDIT-2026-11-22 RC-1, the part the
    ///         registration delay does not cover). `unwind` runs the named asset's venue as the account's peripheral,
    ///         so which asset a keeper may name is the owner's choice, not whatever the registry lists. Set by the
    ///         owner (`setKeeperAsset`, through the account) and, for convenience, by the owner's own opens through
    ///         this router. An asset the owner never allowed is refused to a keeper by name; the owner's own calls
    ///         are not bound by it. A position opened directly on a venue needs the owner to allow its asset once.
    ///         Since Next up 44 (RT-20261124-7) this bool alone does NOT decide: a keeper's `unwind` is bound to
    ///         `keeperVenuesHash`, the asset's exit-venue list as it stood when the owner allowed it.
    mapping(address account => mapping(address asset => bool)) public keeperAssetAllowed;
    /// @dev account => asset => keccak256 of `_exitVenues(asset)` when the owner allowed it (zero = never, or revoked).
    ///      Set by `setKeeperAsset(asset, hash)` to the hash the owner read (it must be the list's now, Next up 149);
    ///      an owner open records it only when none is recorded (founder,
    ///      2026-12-01: an open never accepts a changed list for the keeper). Internal: a getter does not fit EIP-170.
    mapping(address account => mapping(address asset => bytes32)) internal keeperVenuesHash;

    // ------------------------------------------------------ cross-chain (BUILD-PLAN D6 / A5)

    /// @notice Allow (or stop allowing) a keeper's `unwind` to name `asset` for the calling account.
    /// @dev Called BY the account. Refused on the keeper path, so a keeper cannot widen its own reach even
    ///      under a grant that names this selector. `venuesHash` is keccak256(abi.encode(list)) of the exit-venue
    ///      list the owner READ (current venue first, then each previous one): zero revokes and never reads the
    ///      registry; any other value must equal the list's hash when this lands, or `KeeperVenuesChanged` — a list
    ///      changed after the owner read it (a venue swap accepted inside the signing window, a stuck allow mined
    ///      after a timelock ran, a lying RPC) is never bound (Next up 149).
    function setKeeperAsset(address asset, bytes32 venuesHash) external {
        if (_onKeeperPath(msg.sender)) revert KeeperCannotSetAsset(msg.sender);
        if (asset == address(0)) revert ZeroAddress();
        bool allowed = venuesHash != bytes32(0);
        if (allowed && venuesHash != keccak256(abi.encode(_exitVenues(asset)))) revert KeeperVenuesChanged();
        keeperAssetAllowed[msg.sender][asset] = allowed;
        keeperVenuesHash[msg.sender][asset] = venuesHash;
        emit KeeperAssetSet(msg.sender, asset, allowed);
    }

    /// @notice Record (or clear, with zero) the calling account's Solana USDC token account.
    /// @dev Called BY the account with a plain `exec` (no callback needed). Only the owner can make the
    ///      account call this unless a grant names this selector, which no product flow issues: a
    ///      keeper grant for `closeLpAndBurn` alone cannot move the destination.
    function setSolanaRecipient(bytes32 recipient) external {
        solanaRecipient[msg.sender] = recipient;
        emit SolanaRecipientSet(msg.sender, recipient);
    }

    /// @notice USDC the account already holds → lpVenue.open, as the account. Nothing is supplied or
    ///         borrowed on this chain and `entryHfWad` is untouched.
    /// @dev Invariant: the pool contains USDC; the account holds at least `usdcAmount`; the id is
    ///      minted to the account; the router's balance of every token involved is unchanged.
    function openLpOnly(LpOnlyParams calldata p) external returns (uint256 positionId) {
        _requireLpEntryOpen();
        if (p.deadline < block.timestamp) revert Expired(p.deadline);
        if (p.usdcAmount == 0) revert ZeroAmount();
        (ILpVenue lp, address t0, address t1) = _lpVenueForPool(p.poolId);
        if (t0 != USDC && t1 != USDC) revert PoolWithoutUsdc(p.poolId);

        address account = msg.sender;
        uint256 held = IERC20(USDC).balanceOf(account);
        if (held < p.usdcAmount) revert UsdcShort(p.usdcAmount, held);
        uint256 beforeUsdc = _balance(USDC);
        uint256 beforeT0 = _balance(t0);
        uint256 beforeT1 = _balance(t1);

        LpOpenParams memory lpParams = LpOpenParams({
            poolId: p.poolId,
            amount0: t0 == USDC ? p.usdcAmount : 0,
            amount1: t1 == USDC ? p.usdcAmount : 0,
            rangeWidthBps: p.rangeWidthBps,
            rebalanceDelay: p.rebalanceDelay,
            autoCompound: p.autoCompound,
            band: p.band,
            deadline: p.deadline
        });
        positionId = abi.decode(_nested(address(lp), abi.encodeCall(ILpVenue.open, (lpParams))), (uint256));

        _assertUnchanged(USDC, beforeUsdc);
        _assertUnchanged(t0, beforeT0);
        _assertUnchanged(t1, beforeT1);
        emit LpOnlyOpened(account, p.usdcAmount, p.poolId, positionId);
    }

    /// @notice lpVenue.closeMany → swap the non-USDC leg to USDC → approve TokenMessengerV2 for exactly
    ///         the burn amount → `depositForBurn` to the account's recorded Solana recipient → approve
    ///         zero, all as the account. The keeper's rung action for a cross-chain position (rungs 3–4,
    ///         and rung 2 when the Solana-side reserve is short) and the owner's way home.
    /// @dev Invariant: the deployment has a messenger and the account a recorded recipient; the close
    ///      and the swap follow `unwind`'s rules exactly (an un-closable id is skipped, the swap is
    ///      bounded by the quote and the band, a dust leg is kept and reported); `burnAmount = max`
    ///      burns the account's whole USDC balance after the close, capped at Circle's per-message
    ///      ceiling (C-L3), and a fixed amount reverts `UsdcShort` when the account holds less or
    ///      `BurnAboveMessageLimit` above the ceiling; `maxFee` is below the amount AND within
    ///      `MAX_CCTP_FEE_BPS` of it; the approval is
    ///      exact and reset, so a keeper grant's USDC budget bounds what leaves; the router's balance
    ///      of every token touched is unchanged.
    function closeLpAndBurn(BurnParams calldata p) external returns (uint256 usdcFromLp, uint256 burned) {
        if (p.deadline < block.timestamp) revert Expired(p.deadline);
        if (address(CCTP_MESSENGER) == address(0) || SOLANA_DOMAIN == 0) revert CrossChainDisabled();
        address account = msg.sender;
        bytes32 recipient = solanaRecipient[account];
        if (recipient == bytes32(0)) revert NoSolanaRecipient(account);

        uint256 beforeUsdc = _balance(USDC);
        uint256 closed;
        uint256 failedCount;
        // Next up 10: a keeper burns nothing — no LP, no idle USDC — while the account owes on Base. A leveraged Base
        // position is closed through `unwind` and its health gate; the owner's own burn is unchanged.
        if (_onKeeperPath(account)) _requireNoBaseDebt(account);
        if (p.positionIds.length != 0) {
            (usdcFromLp, closed, failedCount) = _closeAndSettle(p.positionIds, p.band, p.swap, p.deadline);
        }

        // A `max` burn after a close that returned nothing — every id in this call failed to close — burns
        // nothing and says so, instead of reverting `ZeroAmount` and taking the keeper's other pools' burns
        // (the same `execAsKeeper` batch) down with it (AUDIT-2026-11-22 KB-1).
        if (p.burnAmount == type(uint256).max && p.positionIds.length != 0 && IERC20(USDC).balanceOf(account) == 0) {
            emit BurnedToSolana(account, 0, recipient, p.maxFee, p.minFinalityThreshold, closed, failedCount, usdcFromLp);
            return (usdcFromLp, 0);
        }
        burned = _burnable(account, p.burnAmount);
        if (p.maxFee >= burned) revert MaxFeeNotBelowAmount(p.maxFee, burned);
        uint256 feeCap = (burned * MAX_CCTP_FEE_BPS) / 10_000;
        if (p.maxFee > feeCap) revert MaxFeeTooLarge(p.maxFee, feeCap);

        _approveCallReset(
            USDC,
            address(CCTP_MESSENGER),
            burned,
            Call({
                target: address(CCTP_MESSENGER),
                value: 0,
                data: abi.encodeCall(
                    ITokenMessengerV2.depositForBurn,
                    (burned, SOLANA_DOMAIN, recipient, USDC, bytes32(0), p.maxFee, p.minFinalityThreshold)
                ),
                callback: false
            })
        );

        _assertUnchanged(USDC, beforeUsdc);
        emit BurnedToSolana(account, burned, recipient, p.maxFee, p.minFinalityThreshold, closed, failedCount, usdcFromLp);
    }

    // ------------------------------------------------- perps (BUILD-PLAN Stream D / D5)

    /// @notice Record (or clear, with zero) the calling account's own `OilskinAccount` on HyperEVM — the only
    ///         destination `burnToPerp` may name. When the HyperEVM factory and implementation are known
    ///         (`PERP_FACTORY`, `PERP_ACCOUNT_IMPLEMENTATION`) the address must be the one the SAME owner's
    ///         account has there — an EIP-1167 clone's CREATE2 address is a pure function of the three, and the
    ///         factory's salt is `keccak256(abi.encode(owner))` — so a mistyped or foreign address is refused by
    ///         name; otherwise it is the owner's word, as the Solana recipient is.
    ///         An owner with code on Base (a Safe, a smart wallet) is refused `PerpOwnerIsContract` whatever
    ///         `PERP_FACTORY` says (RT-20261124-26): only that contract address could operate the HyperEVM account, and
    ///         it has no code there, so `burnToPerp` would strand the margin. The owner is fixed at the account's
    ///         creation, so checking it here covers every later burn. (An EIP-7702-delegated wallet has code too and is
    ///         refused the same way; it can clear its delegation first.)
    /// @dev Called BY the account with a plain `exec`. No product flow grants this selector to a keeper: a
    ///      keeper grant for `burnToPerp` alone cannot move the destination.
    function setPerpRecipient(address perpAccount) external {
        if (perpAccount != address(0)) {
            // Aderyn `reentrancy-state-change` (reported at this statement's first line): `owner()` is a `view` on the
            // caller's own account, so it runs as a STATICCALL — nothing can change state, let alone re-enter, during it
            // (CI, 2026-11-30).
            // aderyn-ignore-next-line(reentrancy-state-change)
            address owner_ = IOilskinAccount(msg.sender).owner();
            if (owner_.code.length != 0) revert PerpOwnerIsContract(owner_);
            if (PERP_FACTORY != address(0)) {
                address expected = Clones.predictDeterministicAddress(
                    PERP_ACCOUNT_IMPLEMENTATION, keccak256(abi.encode(owner_)), PERP_FACTORY
                );
                if (perpAccount != expected) revert PerpRecipientMismatch(perpAccount, expected);
            }
        }
        perpRecipient[msg.sender] = perpAccount;
        emit PerpRecipientSet(msg.sender, perpAccount);
    }

    /// @notice USDC the account holds → approve TokenMessengerV2 for exactly the amount → `depositForBurn` to
    ///         the account's recorded HyperEVM account on domain 19 → approve zero, all as the account: a
    ///         short's margin on its way to HyperCore (design §6 "In"). On HyperEVM the arrival is a plain
    ///         `receiveMessage` anyone may send; the account then moves the USDC onto HyperCore with
    ///         `HyperliquidPerpVenue.fundCore`. Fast (1000) is offered into HyperEVM when Circle's allowance
    ///         allows; the caller reads Circle's schedule at send time — the router carries no fee number.
    /// @dev Invariant: the deployment has a messenger AND the HyperEVM domain, and the account a recorded
    ///      recipient; `amount = max` burns the whole balance up to Circle's per-message ceiling (C-L3) and a fixed
    ///      amount reverts `UsdcShort` when the account holds less or `BurnAboveMessageLimit` above it; `maxFee` is below the amount AND within `MAX_CCTP_FEE_BPS` of it; the approval
    ///      is exact and reset, so a grant's USDC budget bounds what leaves; the router's USDC is unchanged.
    function burnToPerp(BurnToPerpParams calldata p) external returns (uint256 burned) {
        if (p.deadline < block.timestamp) revert Expired(p.deadline);
        if (address(CCTP_MESSENGER) == address(0) || HYPEREVM_DOMAIN == 0) revert CrossChainDisabled();
        address account = msg.sender;
        address recipient = perpRecipient[account];
        if (recipient == address(0)) revert NoPerpRecipient(account);

        uint256 beforeUsdc = _balance(USDC);
        burned = _burnable(account, p.amount);
        if (p.maxFee >= burned) revert MaxFeeNotBelowAmount(p.maxFee, burned);
        uint256 feeCap = (burned * MAX_CCTP_FEE_BPS) / 10_000;
        if (p.maxFee > feeCap) revert MaxFeeTooLarge(p.maxFee, feeCap);

        _approveCallReset(
            USDC,
            address(CCTP_MESSENGER),
            burned,
            Call({
                target: address(CCTP_MESSENGER),
                value: 0,
                data: abi.encodeCall(
                    ITokenMessengerV2.depositForBurn,
                    (burned, HYPEREVM_DOMAIN, bytes32(uint256(uint160(recipient))), USDC, bytes32(0), p.maxFee, p.minFinalityThreshold)
                ),
                callback: false
            })
        );

        _assertUnchanged(USDC, beforeUsdc);
        emit BurnedToPerp(account, burned, recipient, p.maxFee, p.minFinalityThreshold);
    }

    // -------------------------------------------------------------- internal

    /// @dev What one CCTP message may burn of `account`'s USDC (AUDIT-2026-11-16 C-L3). `max` = the whole
    ///      balance, CAPPED at Circle's per-message ceiling read live from the messenger's minter — so the
    ///      emergency rung of a position above the ceiling burns the ceiling and leaves the rest for the next
    ///      rung, where it used to revert inside Circle on every attempt. A fixed amount above the ceiling is
    ///      refused by name; one above the balance is `UsdcShort`; nothing to burn is `ZeroAmount`.
    function _burnable(address account, uint256 asked) internal view returns (uint256 burned) {
        uint256 held = IERC20(USDC).balanceOf(account);
        uint256 limit = ITokenMinterV2(CCTP_MESSENGER.localMinter()).burnLimitsPerMessage(USDC);
        if (asked == type(uint256).max) {
            burned = held < limit ? held : limit;
            if (burned == 0) {
                if (held == 0) revert ZeroAmount();
                revert BurnAboveMessageLimit(held, limit);
            }
            return burned;
        }
        burned = asked;
        if (burned == 0) revert ZeroAmount();
        if (held < burned) revert UsdcShort(burned, held);
        if (burned > limit) revert BurnAboveMessageLimit(burned, limit);
    }

    function _supplyAndBorrow(
        ICollateralVenue venue,
        address account,
        address collateralAsset,
        uint256 collateralAmount,
        Permit2Pull calldata permit,
        uint256 borrowAmount,
        uint256 minHf
    ) internal returns (uint256 healthFactor) {
        // RT-20261126-23: the owner's signed minimum, so the HF Review showed is the HF the open lands at (within the
        // cushion the site signs) whatever the page's price read said or the price did since. Held to the BOOK the
        // loan goes into (`_bookHf`), and capped at that book's HF BEFORE this borrow: a loan added to a book that
        // already owes lands between the two, so a top-up of a lower book is not refused for being lower than the new
        // loan alone. On an isolated-market venue another market owing lower neither caps nor trips it (review).
        address bookAsset = collateralAmount != 0 ? collateralAsset : address(0);
        uint256 hfBefore = _bookHf(address(venue), account, bookAsset);
        if (hfBefore < minHf) minHf = hfBefore;
        if (collateralAmount != 0) {
            if (permit.signature.length != 0) _pull(account, collateralAsset, collateralAmount, permit);
            _nested(address(venue), abi.encodeCall(ICollateralVenue.supply, (collateralAsset, collateralAmount)));
            // The debt goes against the collateral the user just chose — on an isolated-market
            // venue the alternative put it wherever the headroom was biggest, and the review
            // screen's liquidation price then named the wrong asset (audit wave 2, M-MED-1).
            _nested(address(venue), abi.encodeCall(ICollateralVenue.borrowAgainst, (collateralAsset, USDC, borrowAmount)));
        } else {
            // Borrow against whatever is already here: the venue picks the market, among those the registry
            // offers at that venue (Next up 126: never a market the registry does not offer there, however a
            // stranger filled it).
            _nested(address(venue), abi.encodeCall(ICollateralVenue.borrow, (USDC, borrowAmount)));
        }
        // The venue itself refuses a borrow that breaks the floor; this re-reads it so the router's
        // own named error is what a caller sees when the router is the one composing the call.
        healthFactor = venue.healthFactor(account);
        uint256 floor = REGISTRY.entryHfFloorWad();
        if (healthFactor < floor) revert EntryHfTooLow(healthFactor, floor);
        uint256 bookHf = _bookHf(address(venue), account, bookAsset);
        if (bookHf < minHf) revert EntryHfTooLow(bookHf, minHf);
        // The one record the per-position ladder derives from. A keeper never gets here
        // (the opens refuse it first); this backstop reverts rather than borrowing for it, should a future path forget
        // (RT-20261129-1, review of da93088).
        if (_onKeeperPath(account)) revert KeeperCannotBorrow(account);
        // The record is the account's worst book, this venue's reading included: a second open on another venue must
        // not lift the ladder above a book that already owes lower (RT-20261126-19). The return value stays this venue's.
        (uint256 recorded,,, bool blind) = _walkAccount(account);
        if (healthFactor < recorded) recorded = healthFactor;
        // An owing book the walk cannot read is not in `recorded`: the open may lower the record, never lift it above
        // that book's (bypass of RT-20261126-19).
        if (blind && entryHfWad[account] < recorded) recorded = entryHfWad[account];
        entryHfWad[account] = recorded;
        emit EntryHfRecorded(account, recorded);
    }

    /// @dev Close the ids, swap any non-USDC proceeds, and report what closed. Separated so the
    ///      pool tokens' balance snapshots live in one frame.
    function _closeAndSettle(uint256[] calldata ids, PriceBand calldata band, SwapQuote calldata swap, uint256 deadline)
        internal
        returns (uint256 usdcFromLp, uint256 closed, uint256 failedCount)
    {
        // A stale id at index 0 no longer decides the batch's pool: the venue reports it in `failed`
        // like any other. Use the first id this account actually owns — the same rule the venue
        // uses, so the tokens the router swaps are always the tokens the venue paid out.
        // The venue is the one that says the account owns that id (`ownedPool`): a position staked
        // in a Slipstream gauge is the gauge's on the NFT's books and the account's on the gauge's.
        (ILpVenue lp, ISwapAdapter adapter, bytes32 poolId) = _lpVenueForIds(ids, msg.sender);
        if (poolId == bytes32(0)) return (0, 0, ids.length);

        (address t0, address t1, address pool) = lp.poolTokens(poolId);
        // RT-20261124-6: a leg is sold only in the LP pool itself (every caller), and a keeper's quote is
        // also held to that pool's live price. A keeper cannot close a pool with no USDC leg at all: there
        // is no leg the router can price, and its band is in the wrong units for a USDC quote.
        bool keeper = _onKeeperPath(msg.sender);
        if (keeper && t0 != USDC && t1 != USDC) revert PoolWithoutUsdc(poolId);
        uint256 beforeT0 = _balance(t0);
        uint256 beforeT1 = _balance(t1);

        (uint256 out0, uint256 out1,, uint256[] memory failed) = abi.decode(
            _nested(address(lp), abi.encodeCall(ILpVenue.closeMany, (ids, band))),
            (uint256, uint256, uint256, uint256[])
        );
        failedCount = failed.length;
        closed = ids.length - failedCount;
        usdcFromLp = _toUsdc(adapter, t0, out0, swap, band, deadline, true, pool, keeper)
            + _toUsdc(adapter, t1, out1, swap, band, deadline, false, pool, keeper);

        _assertUnchanged(t0, beforeT0);
        _assertUnchanged(t1, beforeT1);
    }

    function _pull(
        address account,
        address collateralAsset,
        uint256 collateralAmount,
        Permit2Pull calldata pp
    ) internal {
        IPermit2.PermitTransferFrom memory permit = IPermit2.PermitTransferFrom({
            permitted: IPermit2.TokenPermissions({token: collateralAsset, amount: collateralAmount}),
            nonce: pp.nonce,
            deadline: pp.deadline
        });
        IPermit2.SignatureTransferDetails memory details =
            IPermit2.SignatureTransferDetails({to: account, requestedAmount: collateralAmount});
        address signer = IOilskinAccount(account).owner();
        _exec(
            address(PERMIT2),
            abi.encodeCall(IPermit2.permitTransferFrom, (permit, details, signer, pp.signature))
        );
    }

    function _toUsdc(
        ISwapAdapter adapter,
        address token,
        uint256 amount,
        SwapQuote calldata swap,
        PriceBand calldata band,
        uint256 deadline,
        bool tokenIsToken0,
        address pool,
        bool keeper
    ) internal returns (uint256) {
        if (amount == 0) return 0;
        if (token == USDC) return amount;
        // Order matters: the band check keeps its own name for a quote outside the caller's band; the route
        // is then bound to the LP pool for every caller, and a keeper's price to its live one (RT-20261124-6).
        _requireQuoteInBand(tokenIsToken0, swap, band);
        _requireRouteIsLpPool(pool, token, tokenIsToken0, swap);
        // A keeper's quote above spot is clamped down to it (RT-20261127-21), so the floor below is at most
        // KEEPER_MAX_SLIPPAGE_BPS under the LIVE price and a leg the pool absorbs inside that is sold, not kept.
        uint256 quotedOut = swap.quotedOut;
        bool keepable;
        if (keeper) (keepable, quotedOut) = _requireKeeperQuoteBound(pool, tokenIsToken0, swap);
        // The adapter's own floor for THIS leg, computed by the code that enforces it. A quote with
        // no numbers is still the adapter's `ZeroQuote` (it reverts here, as it did inside `swap`);
        // a real quote whose floor for a tiny leg rounds to zero USDC means the swap could not be
        // protected — the adapter would refuse it by name and the whole unwind, the keeper's
        // protective one included, would revert for a fee worth less than one USDC unit. The leg
        // is left in the account instead, reported, and the unwind carries on (NI-HIGH-1).
        if (adapter.minOutFor(amount, swap.quotedIn, quotedOut, swap.maxSlippageBps) == 0) {
            emit DustLegKept(msg.sender, token, amount);
            return 0;
        }
        bytes memory data = abi.encodeCall(
            ISwapAdapter.swap,
            (token, USDC, amount, swap.quotedIn, quotedOut, swap.maxSlippageBps, deadline, swap.routeData)
        );
        if (!keeper) return abi.decode(_nested(address(adapter), data), (uint256));
        // Keeper path (Next up 9): a swap that fails — a leg a thin pool cannot absorb inside the keeper's
        // slippage cap reverts on every retry — keeps the leg in the account instead of reverting the
        // protective unwind. The account charges the grant and sets its call-depth markers inside the
        // reverted frame, so a caught revert leaves no charge, marker, approval or balance behind.
        try _account().execNestedPeripheral(address(adapter), 0, data) returns (bytes memory r) {
            return abi.decode(r, (uint256));
        } catch (bytes memory err) {
            // Only the market refusing the PRICE keeps the leg. Every other failure — the account's own
            // refusals (a grant or budget that does not cover the swap, GrantShape G1b/G1c), a paused token,
            // a wrong route, an expired deadline — re-raises unchanged and reverts the unwind as before.
            // And only when `_requireKeeperQuoteBound` called the sale keepable (RT-20261126-40): the full
            // KEEPER_MAX_SLIPPAGE_BPS. A narrower slippage is the keeper choosing a floor a pool that can absorb
            // the leg may not pay (0 bps strands any pool with a fee), so a price refusal under it re-raises and
            // the unwind reverts, as an idle keeper would leave it.
            if (!_isSlippageRefusal(err) || !keepable) {
                assembly ("memory-safe") {
                    revert(add(err, 32), mload(err))
                }
            }
            emit KeeperLegKept(msg.sender, token, amount, bytes4(err));
            return 0;
        }
    }

    /// @dev The swap failed because the pool could not pay the floor: the adapters' `InsufficientOutput`,
    ///      the direct adapter's `PartialFill` (the pool ran out of liquidity inside the price limit), or the
    ///      verified Slipstream SwapRouter's own minimum check, `Error("Too little received")`, matched
    ///      byte for byte (read on Base 2026-11-26, VERIFIED-BASE-FACTS Addendum 28).
    function _isSlippageRefusal(bytes memory err) internal pure returns (bool) {
        if (err.length < 4) return false;
        bytes4 s = bytes4(err);
        if (s == INSUFFICIENT_OUTPUT || s == PARTIAL_FILL) return true;
        return keccak256(err) == TOO_LITTLE_RECEIVED_HASH;
    }

    /// @dev `InsufficientOutput(uint256,uint256)` — the same signature in both swap adapters.
    bytes4 private constant MARKET_HEALTH_FACTOR = bytes4(keccak256("marketHealthFactor(address,address)"));
    bytes4 private constant INSUFFICIENT_OUTPUT = bytes4(keccak256("InsufficientOutput(uint256,uint256)"));
    /// @dev `SlipstreamPoolSwapAdapter.PartialFill(uint256,uint256)`.
    bytes4 private constant PARTIAL_FILL = bytes4(keccak256("PartialFill(uint256,uint256)"));
    /// @dev keccak256 of the whole revert data `Error("Too little received")`.
    bytes32 private constant TOO_LITTLE_RECEIVED_HASH = keccak256(abi.encodeWithSignature("Error(string)", "Too little received"));
    uint256 private constant Q192 = 2 ** 192;
    uint256 private constant Q96 = 2 ** 96;
    uint256 private constant BPS = 10_000;

    /// @dev The quote must agree with the band. The adapter's floor is RELATIVE to the caller's
    ///      quote, so a dishonest quote drives the floor wherever it likes (`quotedIn = amountIn ×
    ///      quotedOut × 0.95` makes it one base unit). But the same caller has already committed
    ///      to a price band for the close — `[minSqrtPriceX96, maxSqrtPriceX96]` on the pool's own
    ///      sqrt price, checked against `slot0()` at execution and bounded at MAX_BAND_BPS — so the
    ///      price the quote implies must sit inside it. A dishonest quote and an honest band cannot
    ///      coexist; an honest quote taken from the same live price always passes (audit wave 2,
    ///      G-MED-1). Pool price = token1 per token0 in raw units = (sqrtP / 2^96)²; the quote is
    ///      `quotedOut` USDC for `quotedIn` of the other token. A zero quote is the adapter's
    ///      `ZeroQuote`, not this check's.
    function _requireQuoteInBand(bool tokenInIsToken0, SwapQuote calldata q, PriceBand calldata band)
        internal
        pure
    {
        if (q.quotedIn == 0 || q.quotedOut == 0) return;
        (uint256 num, uint256 den) = tokenInIsToken0 ? (q.quotedOut, q.quotedIn) : (q.quotedIn, q.quotedOut);
        // sqrt(num / den) × 2^96 = sqrt(num × 2^192 / den); an absurd ratio overflows and reverts.
        uint256 impliedSqrt = Math.sqrt(Math.mulDiv(num, Q192, den));
        if (impliedSqrt < band.minSqrtPriceX96 || impliedSqrt > band.maxSqrtPriceX96) {
            revert QuoteOutsideBand(impliedSqrt, band.minSqrtPriceX96, band.maxSqrtPriceX96);
        }
    }

    /// @dev EVERY CALLER (RT-20261124-6, Critical). The adapter takes the pool the leg is sold in from
    ///      `routeData`, and the TWAP guard watches only the LP pool: a stolen keeper key named a pool it
    ///      owned and sold a healthy account's leg at ~61 % of fair; a lying read RPC could do the same to
    ///      the owner's own Close through the spacing the web reads (founder, 2026-11-24: bind both). The
    ///      swap now runs in the LP pool itself: the pool reports the tokens the venue reported (`token`
    ///      on its side, USDC on the other) and `routeData` names the pool's own tick spacing. A Slipstream
    ///      router resolves its pool from (tokens, spacing) on its factory, and every USDC engine pool
    ///      offered was read on that factory (2026-11-24, block 61,875,829); the direct adapter refuses any
    ///      other spacing itself (`WrongRoute`). A zero quote is the adapter's `ZeroQuote`, not this
    ///      check's: nothing is swapped on it. Every read fails closed (a revert bubbles up).
    function _requireRouteIsLpPool(address pool, address token, bool tokenIsToken0, SwapQuote calldata q)
        internal
        view
    {
        if (q.quotedIn == 0 || q.quotedOut == 0) return;
        if (pool == address(0)) revert RouteNotLpPool(pool, 0, 0);
        IAerodromeCLPool p = IAerodromeCLPool(pool);
        (address want0, address want1) = tokenIsToken0 ? (token, USDC) : (USDC, token);
        if (p.token0() != want0 || p.token1() != want1) revert RouteNotLpPool(pool, 0, 0);
        int24 spacing = p.tickSpacing();
        if (q.routeData.length != 32) revert RouteNotLpPool(pool, 0, spacing);
        int24 given = abi.decode(q.routeData, (int24));
        if (given != spacing) revert RouteNotLpPool(pool, given, spacing);
    }

    /// @dev KEEPER PATH ONLY (RT-20261124-6). A keeper names its own band and quote, and
    ///      `_requireQuoteInBand` holds the quote only to that band — which the venue accepts up to
    ///      MAX_BAND_BPS wide with spot at its edge. So, for a keeper: (1) the quote is no worse for the
    ///      seller than KEEPER_QUOTE_MAX_SKEW_BPS under the LP pool's live price (the venue's TWAP guard
    ///      keeps that price within ~5 % of the pool's 300 s average, not at it: RISKS §10 states the
    ///      resulting worst case, ~92 % of fair); (2) the slippage below the quote is at most
    ///      KEEPER_MAX_SLIPPAGE_BPS. Rounding favours the seller (against the caller). The route is
    ///      already the LP pool (`_requireRouteIsLpPool`).
    /// @return keepable Whether a price refusal of this sale may keep the leg (RT-20261126-40): only at the full
    ///         KEEPER_MAX_SLIPPAGE_BPS.
    /// @return quotedOut The quote the swap's floor is computed from: the keeper's own, or — when it is better for
    ///         the seller than the live spot — the spot-implied quote for the same `quotedIn` (RT-20261127-21). The
    ///         quote is not REFUSED above spot: in the falling market that fires a rung the honest keeper's quote is
    ///         above spot by the time it lands, and refusing would revert a thin pool's protective unwind (Next up 9's
    ///         lock). Clamped instead, the floor is at most 0.98 of the live spot, so a leg the pool absorbs inside
    ///         the keeper's 2 % is sold (before, a quote 0.3 % stale, or a keeper key at the +skew edge, kept a leg
    ///         whose sale cost ~1-2 %), and only a pool that truly cannot absorb it keeps the leg.
    function _requireKeeperQuoteBound(address pool, bool tokenIsToken0, SwapQuote calldata q)
        internal
        view
        returns (bool keepable, uint256 quotedOut)
    {
        quotedOut = q.quotedOut;
        if (q.quotedIn == 0 || quotedOut == 0) return (false, quotedOut);
        (uint160 sqrtP,,,,,) = IAerodromeCLPool(pool).slot0();
        uint256 spotX96 = Math.mulDiv(sqrtP, sqrtP, Q96);
        if (spotX96 == 0) revert KeeperQuoteOffSpot(0, 0, KEEPER_QUOTE_MAX_SKEW_BPS);
        // Pool price = token1 per token0. Selling token0 for USDC (token1), the seller is hurt by a LOW
        // quoted price; selling token1 for USDC (token0), by a HIGH one.
        // Both sides (Next up 9 review): a quote far ABOVE spot cannot hurt the seller's price, but its floor
        // cannot be met, and since a failed keeper swap keeps the leg, an overpriced quote would let a keeper
        // close a deep pool's position and leave its leg unsold on purpose.
        uint256 floor = Math.mulDiv(spotX96, BPS - KEEPER_QUOTE_MAX_SKEW_BPS, BPS, Math.Rounding.Ceil);
        uint256 ceiling = Math.mulDiv(spotX96, BPS + KEEPER_QUOTE_MAX_SKEW_BPS, BPS);
        uint256 implied = tokenIsToken0
            ? Math.mulDiv(q.quotedOut, Q96, q.quotedIn)
            : Math.mulDiv(q.quotedIn, Q96, q.quotedOut, Math.Rounding.Ceil);
        if (implied < floor || implied > ceiling) revert KeeperQuoteOffSpot(implied, spotX96, KEEPER_QUOTE_MAX_SKEW_BPS);
        if (q.maxSlippageBps > KEEPER_MAX_SLIPPAGE_BPS) {
            revert KeeperSlippageAboveCap(q.maxSlippageBps, KEEPER_MAX_SLIPPAGE_BPS);
        }
        keepable = q.maxSlippageBps == KEEPER_MAX_SLIPPAGE_BPS;
        // Clamp a seller-favourable quote to spot. Selling token0 the seller gains from a HIGH implied price, selling
        // token1 from a LOW one; rounding up keeps the floor on the seller's side.
        if (tokenIsToken0 ? implied > spotX96 : implied < spotX96) {
            quotedOut = tokenIsToken0
                ? Math.mulDiv(q.quotedIn, spotX96, Q96, Math.Rounding.Ceil)
                : Math.mulDiv(q.quotedIn, Q96, spotX96, Math.Rounding.Ceil);
        }
    }

    /// @dev The LP venue serving `poolId` and the pool's tokens: the engine venue first, then the
    ///      direct venue. A pool neither serves is refused by name.
    function _lpVenueForPool(bytes32 poolId) internal view returns (ILpVenue lp, address t0, address t1) {
        address pool;
        (t0, t1, pool) = LP_VENUE.poolTokens(poolId);
        if (pool != address(0)) return (LP_VENUE, t0, t1);
        if (address(LP_VENUE_DIRECT) != address(0)) {
            (t0, t1, pool) = LP_VENUE_DIRECT.poolTokens(poolId);
            if (pool != address(0)) return (LP_VENUE_DIRECT, t0, t1);
        }
        revert UnknownPool(poolId);
    }

    /// @dev The LP venue, its swap adapter and the pool of the first id in `ids` that `account`
    ///      owns. A stale id at index 0 no longer decides the batch's pool: the venue reports it in
    ///      `failed` like any other, and the tokens the router swaps are always the tokens the venue
    ///      paid out. The two id spaces are independent counters, so BOTH venues are asked about
    ///      the first owned id: an id both claim is refused by name (`AmbiguousPositionId`, wave 3
    ///      W3-LOW-1) rather than routed to the engine's by default — the caller then closes that
    ///      id through the venue's own `close`, where there is no ambiguity.
    function _lpVenueForIds(uint256[] calldata ids, address account)
        internal
        view
        returns (ILpVenue lp, ISwapAdapter adapter, bytes32 poolId)
    {
        bool direct = address(LP_VENUE_DIRECT) != address(0);
        for (uint256 i = 0; i < ids.length; i++) {
            (bytes32 pid, bool owned) = LP_VENUE.ownedPool(ids[i], account);
            bytes32 pidDirect;
            bool ownedDirect;
            if (direct) (pidDirect, ownedDirect) = LP_VENUE_DIRECT.ownedPool(ids[i], account);
            bool engineOwns = owned && pid != bytes32(0);
            bool directOwns = ownedDirect && pidDirect != bytes32(0);
            if (engineOwns && directOwns) revert AmbiguousPositionId(ids[i]);
            if (engineOwns) return (LP_VENUE, SWAP, pid);
            if (directOwns) return (LP_VENUE_DIRECT, SWAP_DIRECT, pidDirect);
        }
        return (LP_VENUE, SWAP, bytes32(0));
    }

    /// @dev The withdraw leg visits EVERY venue in `venues` holding the account's collateral, current
    ///      pointer first — one `VenueWithdrawn` per venue reached, each gated by that venue's own
    ///      GLOBAL health factor (it covers every reserve the venue holds; a debt under the floor on
    ///      ANOTHER venue must not trap collateral that was never behind it). Until 2026-09-11 the
    ///      leg stopped at the first venue holding anything, so an account with books on both
    ///      venues after a registry switch got one venue's collateral back per Close and the other
    ///      stayed, debt-free, where it was (`RISKS.md` §8 "two-book Close", option (1)).
    ///      `max` = everything on every venue. A fixed amount is a TOTAL: taken in venue order, at
    ///      most what each venue holds, and `CollateralShort` if the venues cannot meet it — never
    ///      silently less than asked. With nothing held anywhere the current pointer (`fallback`, the
    ///      venue `_exitVenueFor` resolved) is asked as before, so its own named refusal is what the
    ///      caller sees.
    function _withdrawAcross(
        address[] memory venues,
        ICollateralVenue fallback_,
        address asset,
        address account,
        uint256 amount
    ) internal returns (uint256 withdrawn) {
        bool all = amount == type(uint256).max;
        uint256 remaining = amount;
        uint256 visited;
        for (uint256 i = 0; i < venues.length && remaining != 0; i++) {
            uint256 held = _collateralOf(venues[i], asset, account);
            if (held == 0) continue;
            ICollateralVenue v = _requireVenueEnabled(venues[i]);
            uint256 ask = all ? type(uint256).max : (remaining < held ? remaining : held);
            uint256 got = _withdrawGated(v, asset, account, ask);
            withdrawn += got;
            if (!all) remaining = got >= remaining ? 0 : remaining - got;
            visited++;
            emit VenueWithdrawn(account, address(v), got);
        }
        if (visited == 0) {
            withdrawn = _withdrawGated(fallback_, asset, account, amount);
            emit VenueWithdrawn(account, address(fallback_), withdrawn);
        } else if (!all && remaining != 0) {
            revert CollateralShort(amount, withdrawn);
        }
    }

    function _withdrawGated(ICollateralVenue v, address asset, address account, uint256 amount)
        internal
        returns (uint256 got)
    {
        got = abi.decode(_nested(address(v), abi.encodeCall(ICollateralVenue.withdraw, (asset, amount))), (uint256));
        uint256 hfAfter = v.healthFactor(account);
        if (hfAfter != type(uint256).max) {
            uint256 floor = REGISTRY.entryHfFloorWad();
            if (hfAfter < floor) revert ExitHfTooLow(hfAfter, floor);
        }
    }

    /// @dev 0 when the view fails (a revert, no code, or a short answer: `_viewWord`).
    function _collateralOf(address venue, address asset, address account) internal view returns (uint256 held) {
        (, held) = _viewWord(venue, abi.encodeCall(ICollateralVenue.collateral, (account, asset)));
    }

    /// @dev True when `account` is running a keeper's call right now. A caller that is not an Oilskin account
    ///      (no `keeperActor()`) is not on the keeper path.
    function _onKeeperPath(address account) internal view returns (bool) {
        (bool ok, bytes memory ret) = account.staticcall(abi.encodeCall(IOilskinAccount.keeperActor, ()));
        return ok && ret.length >= 32 && abi.decode(ret, (address)) != address(0);
    }

    /// @dev The owner opening on an asset through this router is the owner choosing it; a keeper cannot widen
    ///      what it may name this way (a keeper does not open).
    function _allowOnOwnerOpen(address account, address asset) internal {
        // Next up 44: records the list only when none is recorded — after a venue change, only an explicit
        // `setKeeperAsset` re-consents (an open could otherwise accept a hostile venue left in `previousVenues`).
        if (keeperVenuesHash[account][asset] != bytes32(0) || _onKeeperPath(account)) return;
        // Review of 5c6aa04: an open consents only to the venue it used. A list that still holds a previous venue (a swap
        // and back the owner never saw) needs the explicit, list-showing `setKeeperAsset`; until then the keeper is refused.
        address[] memory venues = _exitVenues(asset);
        if (venues.length != 1) return;
        keeperAssetAllowed[account][asset] = true;
        keeperVenuesHash[account][asset] = keccak256(abi.encode(venues));
        emit KeeperAssetSet(account, asset, true);
    }

    /// @dev Opens resolve the registry's CURRENT venue and require both the venue's and the asset's
    ///      flag. Exits follow the POSITION (audit wave 2, M-HIGH-1), see `_exitVenues`.
    function _entryVenueFor(address asset) internal view returns (ICollateralVenue) {
        // `activeConfig`, not `config`: an asset registered after launch is not usable until its
        // delay has run (AUDIT-2026-11-22 RC-1) — the registry reverts `AssetNotActive` by name.
        CollateralRegistry.AssetConfig memory cfg = REGISTRY.activeConfig(asset);
        if (cfg.venue == address(0)) revert AssetNotRegistered(asset);
        if (!ICollateralVenue(cfg.venue).enabled()) revert VenueDisabled(cfg.venue);
        if (!cfg.enabled) revert AssetDisabled(asset, cfg.note);
        return ICollateralVenue(cfg.venue);
    }

    /// @dev Every venue the registry names for `asset`: the current pointer first, then each entry
    ///      of `previousVenues` (audit wave 2, M-HIGH-1: a switch must never strand what was opened
    ///      before it). The registry keeps that list free of the current venue and of duplicates;
    ///      both are skipped here regardless, so no venue is ever visited twice.
    function _exitVenues(address asset) internal view returns (address[] memory list) {
        // `activeConfig` here too: the exit path runs the venue as the account's peripheral, and a
        // keeper may name the asset. An asset still waiting out its delay has no position to exit.
        CollateralRegistry.AssetConfig memory cfg = REGISTRY.activeConfig(asset);
        if (cfg.venue == address(0)) revert AssetNotRegistered(asset);
        address[] memory previous = REGISTRY.previousVenues(asset);
        list = new address[](previous.length + 1);
        list[0] = cfg.venue;
        uint256 n = 1;
        for (uint256 i = 0; i < previous.length; i++) {
            address v = previous[i];
            if (v == address(0)) continue;
            bool seen;
            for (uint256 j = 0; j < n; j++) {
                if (list[j] == v) {
                    seen = true;
                    break;
                }
            }
            if (!seen) list[n++] = v;
        }
        assembly ("memory-safe") {
            mstore(list, n)
        }
    }

    /// @dev The venue an exit is refused through when it is off, and the one a withdrawal falls back
    ///      to when no venue holds the account's collateral: the first of `venues` holding anything
    ///      of the account's (debt or collateral), else the current pointer. The VENUE's own switch
    ///      is honoured on every path, entry and exit: a venue that says it is off is not code the
    ///      account should be handed to. Only the ASSET flag is bypassed on exit. Neither the REPAY
    ///      leg nor the WITHDRAW leg stops at this venue — `_repayAcross`, `_withdrawAcross`.
    function _exitVenueFor(address[] memory venues, address asset, address account)
        internal
        view
        returns (ICollateralVenue)
    {
        for (uint256 i = 0; i < venues.length; i++) {
            if (_holdsPosition(venues[i], asset, account)) return _requireVenueEnabled(venues[i]);
        }
        return _requireVenueEnabled(venues[0]);
    }

    /// @dev The repay leg visits EVERY venue in `venues` that the account still owes USDC on, worst
    ///      health factor first, until `repayAmount` (max = all the USDC the account holds) is
    ///      spent — one `VenueRepaid` per venue reached. The exit used to stop at the first venue
    ///      holding anything of the account's, so dust collateral, or a small healthy debt, on the
    ///      registry's new pointer absorbed the keeper's repay while the debt that fired the rung
    ///      rode on (`RISKS.md` §8 residual (a), closed 2026-09-09). Worst-first is the rule
    ///      `MorphoBlueVenue.repay` already applies across its markets: with USDC to spare every
    ///      book is cleared; with USDC short, the book in most trouble gets it. A venue that says
    ///      it is off reverts `VenueDisabled` here as everywhere else, and a venue whose repay
    ///      reverts reverts the whole call — a repay that fails is never silently skipped, so the
    ///      keeper's simulation names the reason instead of a receipt hiding it. The one skip is a
    ///      venue whose debt reads 0 just before its turn (an earlier venue in the loop cleared the
    ///      one book both read, MASTER-PLAN Next up 125): there is nothing left to pay there.
    function _repayAcross(address[] memory venues, address account, uint256 repayAmount)
        internal
        returns (uint256 repaid)
    {
        (address[] memory owing,, uint256 n) = _owingWorstFirst(venues, account);
        uint256 remaining = repayAmount;
        for (uint256 i = 0; i < n && remaining != 0; i++) {
            uint256 held = IERC20(USDC).balanceOf(account);
            if (held == 0) break;
            // Next up 125: two venues can read ONE book (Morpho keys a position by market id and account, so a
            // redeployed venue over the same market reports what the old one does). Re-read the debt now: a book an
            // earlier venue in this loop already cleared reads 0 and is skipped, before the enabled check.
            uint256 live = _debtOf(owing[i], account);
            if (live == 0) continue;
            uint256 amount = live < held ? live : held;
            if (amount > remaining) amount = remaining;
            _requireVenueEnabled(owing[i]);
            uint256 got = abi.decode(
                _nested(owing[i], abi.encodeCall(ICollateralVenue.repay, (USDC, amount))), (uint256)
            );
            repaid += got;
            remaining = got >= remaining ? 0 : remaining - got;
            emit VenueRepaid(account, owing[i], got);
        }
    }

    /// @dev The venues where `account` owes USDC, ordered by health factor ascending — the book in
    ///      most trouble first; equal factors keep registry order (insertion sort, the list is a
    ///      handful of addresses). A venue whose `debt` view reverts is treated as owing nothing,
    ///      exactly as `_holdsPosition` treats it; one whose `healthFactor` reverts sorts first.
    function _owingWorstFirst(address[] memory venues, address account)
        internal
        view
        returns (address[] memory owing, uint256[] memory owed, uint256 n)
    {
        owing = new address[](venues.length);
        owed = new uint256[](venues.length);
        uint256[] memory hfs = new uint256[](venues.length);
        for (uint256 i = 0; i < venues.length; i++) {
            uint256 debt_ = _debtOf(venues[i], account);
            if (debt_ == 0) continue;
            uint256 hf = _healthFactorOf(venues[i], account);
            uint256 j = n;
            while (j > 0 && hfs[j - 1] > hf) {
                owing[j] = owing[j - 1];
                owed[j] = owed[j - 1];
                hfs[j] = hfs[j - 1];
                j--;
            }
            owing[j] = venues[i];
            owed[j] = debt_;
            hfs[j] = hf;
            n++;
        }
    }

    /// @dev The lowest health factor the account has on any venue in `venues`; max when it owes
    ///      nothing anywhere. A venue whose view reverts is skipped, as `_holdsPosition` skips it.
    function _worstHealthFactor(address[] memory venues, address account)
        internal
        view
        returns (uint256 worst)
    {
        worst = type(uint256).max;
        for (uint256 i = 0; i < venues.length; i++) {
            (bool ok, uint256 hf) = _viewWord(venues[i], abi.encodeCall(ICollateralVenue.healthFactor, (account)));
            if (ok && hf < worst) worst = hf;
        }
    }

    /// @dev The health gate's HF (Next up 10): the lowest over `venues`, skipping a venue that cannot be read — its view
    ///      reverts, or it reads 0 (a Morpho market whose oracle reverts, `MorphoBlueVenue._marketHealth`) — or that owes
    ///      only dust (`LoanDust`), whose rounded-up debt can read any HF. Max when nothing is left: the gate refuses. The
    ///      keeper refuses on the same readings (`venueValuation.ts`), so only a stolen key gained from reading them as low.
    function _gateHealthFactor(address[] memory venues, address account) internal view returns (uint256 worst) {
        worst = type(uint256).max;
        for (uint256 i = 0; i < venues.length; i++) {
            // A failed read is 0 (`_healthFactorOf`), skipped with the venue that reads 0.
            uint256 hf = _healthFactorOf(venues[i], account);
            if (hf == 0 || LoanDust.isDust(_debtOf(venues[i], account))) continue;
            if (hf < worst) worst = hf;
        }
    }

    /// @dev D26: the registry owner's switch, checked first in the two LP entries and nowhere else —
    ///      an exit never reads it.
    function _requireLpEntryOpen() internal view {
        if (REGISTRY.lpEntriesClosed()) revert LpEntriesClosed();
    }

    /// @dev Next up 10: refuse when the account owes more than dust (`LoanDust`) on any venue any registered asset names
    ///      now or ever did (`venueOf` and `previousVenues`, the venues `unwind` repays across). `venueOf` is zero while
    ///      a registration still waits out its delay and never reverts: such an asset can hold no router position, and
    ///      reading its venue would let the registry owner switch every burn off at once (RT-20261127-23). A debt view that reverts
    ///      or answers fewer than 32 bytes is refused too (`owed` = max) unless the account holds nothing of that asset
    ///      there: a keeper burn is never allowed on a debt it cannot see, and a broken venue the account never used does
    ///      not switch it off. The walk is `_walkAccount`'s, shared with the entry record (Next up 36).
    function _requireNoBaseDebt(address account) internal view {
        (, address v, uint256 owed,) = _walkAccount(account);
        if (v != address(0)) revert KeeperBurnWithBaseDebt(account, v, owed);
    }

    /// @dev One walk over every venue any registered asset names now or ever did (`venueOf` + `previousVenues`; zero
    ///      while a registration waits). It returns
    ///      - `worst`: the lowest HF by the gate's rule (`_gateHealthFactor`) — a venue whose debt or HF cannot be read,
    ///        that reads HF 0 or that owes only dust is skipped; max when nothing readable owes (RT-20261126-19);
    ///      - `owingVenue`/`owing`: the first venue owing more than dust, for `_requireNoBaseDebt` (Next up 10). A debt
    ///        that cannot be read counts as owing (`owing` = max) unless the account holds none of that asset there;
    ///      - `blind`: a venue owes more than dust, or holds the account's collateral while its debt cannot be read, and its
    ///        HF could not be read (or reads 0), so `worst` does not cover that book; the record's writers then never lift
    ///        it (bypass of RT-20261126-19). A venue whose debt AND collateral views both fail (one answering junk) is
    ///        not a book anyone can read or open on: owing for the burn gate, skipped for the record, as before.
    ///      A venue two assets share is read twice (neither answer changes). Reads are raw staticcalls that copy at most
    ///      32 bytes (`_viewWord`), never `try`: this runs in every open and the owner's exit, and a venue answering short
    ///      data would revert a `try` past its catch, one answering a huge payload would exhaust memory. Not guarded: a
    ///      venue, or a contract behind one (an oracle, a pool proxy), that burns the gas it is given takes 63/64 of what
    ///      is left, so an exit then needs a high gas limit (or the account's own `exec` to the venue); a gas cap was not
    ///      used because a venue skipped for want of gas would lift the record. Reach (review of Next up 36, Low-2): a
    ///      venue the registry owner names, after its timelock, that reads low for everyone lowers every account's
    ///      record at its next open or re-record — within the timelocked owner's power, stated here.
    function _walkAccount(address account)
        internal
        view
        returns (uint256 worst, address owingVenue, uint256 owing, bool blind)
    {
        worst = type(uint256).max;
        address[] memory assets_ = REGISTRY.assets();
        for (uint256 a = 0; a < assets_.length; a++) {
            address asset = assets_[a];
            address[] memory previous = REGISTRY.previousVenues(asset);
            for (uint256 i = 0; i <= previous.length; i++) {
                address v = i == 0 ? REGISTRY.venueOf(asset) : previous[i - 1];
                if (v == address(0)) continue;
                (bool ok, uint256 owed) = _viewWord(v, abi.encodeCall(ICollateralVenue.debt, (account, USDC)));
                bool read = true;
                if (!ok) {
                    uint256 held;
                    (read, held) = _viewWord(v, abi.encodeCall(ICollateralVenue.collateral, (account, asset)));
                    if (read && held == 0) continue;
                    owed = type(uint256).max;
                }
                if (LoanDust.isDust(owed)) continue;
                if (owingVenue == address(0)) (owingVenue, owing) = (v, owed);
                uint256 hf;
                if (ok) (ok, hf) = _viewWord(v, abi.encodeCall(ICollateralVenue.healthFactor, (account)));
                if (ok && hf != 0) {
                    if (hf < worst) worst = hf;
                } else if (read) {
                    blind = true;
                }
            }
        }
    }

    /// @dev One word from a view, or `ok` false (and `word` 0): a revert, no code or fewer than 32 bytes back. Only the
    ///      first 32 bytes are copied, into scratch space, whatever the callee returns.
    function _viewWord(address target, bytes memory data) internal view returns (bool ok, uint256 word) {
        assembly ("memory-safe") {
            // Two statements, not one `and(staticcall(..), gt(returndatasize(), 31))`: Yul evaluates arguments right to
            // left, so that size check would read the PREVIOUS call's return data.
            ok := staticcall(gas(), target, add(data, 32), mload(data), 0, 32)
            ok := and(ok, gt(returndatasize(), 31))
            word := mul(mload(0), ok)
        }
    }

    /// @dev 0 when the view fails (a revert, no code, or a short answer: `_viewWord`).
    function _debtOf(address venue, address account) internal view returns (uint256 owed) {
        (, owed) = _viewWord(venue, abi.encodeCall(ICollateralVenue.debt, (account, USDC)));
    }

    /// @dev 0 when the view fails, as `_debtOf`.
    function _healthFactorOf(address venue, address account) internal view returns (uint256 hf) {
        (, hf) = _viewWord(venue, abi.encodeCall(ICollateralVenue.healthFactor, (account)));
    }

    /// @dev The HF of the book a borrow against `asset` goes into: a Morpho-style venue's one market for `asset`
    ///      (`marketHealthFactor`), else (Aave's single book, `asset` 0 when the venue picks the market, a venue
    ///      without that view) the venue's own `healthFactor`. 0 when that read fails too, as `_healthFactorOf`.
    function _bookHf(address venue, address account, address asset) internal view returns (uint256 hf) {
        bool ok;
        (ok, hf) = _viewWord(venue, abi.encodeWithSelector(MARKET_HEALTH_FACTOR, account, asset));
        if (!ok) hf = _healthFactorOf(venue, account);
    }

    /// @dev Whether `venue` holds anything of `account`'s for `asset`. A venue whose views revert
    ///      is treated as holding nothing — the keeper reads `LeveragedLpUnwound.repaid` from the
    ///      receipt and refuses to call a repay that moved nothing a success. Loan-token debt at or
    ///      below `LoanDust.UNITS` is rounding, not a position (slice C, `RISKS.md` §8): a book that
    ///      holds only such a residual must not attract the withdraw leg, or a Close on a two-book
    ///      account would be sent to the venue with nothing to withdraw. The REPAY leg still visits
    ///      it (`_owingWorstFirst`), so the residual is cleared whenever USDC is available.
    function _holdsPosition(address venue, address asset, address account) internal view returns (bool) {
        // A failed read is 0 (`_viewWord`): no debt beyond dust, no collateral.
        return !LoanDust.isDust(_debtOf(venue, account)) || _collateralOf(venue, asset, account) != 0;
    }

    function _requireVenueEnabled(address venue) internal view returns (ICollateralVenue v) {
        v = ICollateralVenue(venue);
        if (!v.enabled()) revert VenueDisabled(venue);
    }

    function _nested(address peripheral, bytes memory data) internal returns (bytes memory) {
        return _account().execNestedPeripheral(peripheral, 0, data);
    }

    function _balance(address token) internal view returns (uint256) {
        return IERC20(token).balanceOf(address(this));
    }

    /// @dev The router is not a holder: what it had at entry it still has at exit. A pre-existing
    ///      donation is inert — see the contract-level note on why this is a delta, not a zero.
    function _assertUnchanged(address token, uint256 balanceBefore) internal view {
        uint256 current = _balance(token);
        if (current != balanceBefore) revert RouterBalanceChanged(token, balanceBefore, current);
    }
}
