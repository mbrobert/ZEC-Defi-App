// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {Peripheral} from "../account/Peripheral.sol";
import {Call, IOilskinAccount} from "../interfaces/IOilskinAccount.sol";
import {ITokenMessengerV2, ITokenMinterV2} from "../interfaces/ICctpV2.sol";

/// @title PerpsRouter — the perps rail's Base half (BUILD-PLAN Stream D step D5; `PERPS-DESIGN-2026-09-25.md` §6
///        "In"), moved out of `StrategyRouter` on 2026-12-07.
///
/// @notice Why a second contract: `StrategyRouter` sat 38 bytes under EIP-170 on main (24,538 of 24,576), and Next up
///         70's two-book record did not fit beside the perps leg. MASTER-PLAN D15 names the perps leg as router
///         pressure; this is its landing. The leg is independent — a user's own HyperEVM account, a burn of USDC to
///         it by CCTP, nothing shared with a loan or an LP — and the router it left keeps no line of it: the one
///         `_burnable` it and `closeLpAndBurn` shared moved here with it.
///
/// @dev The account calls this router (`account.execWithCallback(perpsRouter, setPerpRecipient(...))` or
///      `account.exec(perpsRouter, 0, burnToPerp(...))`); every instruction goes back through the account, so the
///      account is `msg.sender` to Circle and this contract never holds anything. The two CCTP-mode error names are
///      the same as `StrategyRouter`'s (`CrossChainDisabled`) so a caller that handles either handles both.
contract PerpsRouter is Peripheral {
    address public immutable USDC;
    /// @notice CCTP's TokenMessengerV2 on this chain (Base): the only contract a burn is sent to.
    ITokenMessengerV2 public immutable CCTP_MESSENGER;
    /// @notice HyperEVM's CCTP domain as recorded (`VERIFIED-PERPS-FACTS-2026-09-14.md` §7.4, read 2026-09-25). 0 = the
    ///         perps rail is off on this deployment: `burnToPerp` reverts `CrossChainDisabled`.
    uint32 public immutable HYPEREVM_DOMAIN;
    /// @notice The OilskinAccountFactory on HyperEVM and its implementation: together they let `setPerpRecipient` check
    ///         a mistyped or foreign recipient by CREATE2 derivation. Zero = the owner's word, as the Solana recipient.
    address public immutable PERP_FACTORY;
    address public immutable PERP_ACCOUNT_IMPLEMENTATION;

    /// @notice Circle's CCTP V2 per-message fee ceiling the burn checks against (same value as `StrategyRouter`).
    uint256 public constant MAX_CCTP_FEE_BPS = 100;

    /// @notice The account's own `OilskinAccount` on HyperEVM as CCTP's `mintRecipient` for `burnToPerp` (a 20-byte
    ///         address, left-padded on the wire). Written by the owner through the account (`setPerpRecipient`); a burn
    ///         goes only to it. Zero = none: a burn reverts `NoPerpRecipient`. Kept here, not on the `StrategyRouter`
    ///         the LP paths record on: the two routers own different legs of one account's product.
    mapping(address account => address perpAccount) public perpRecipient;

    /// @notice `BurnToPerpParams` — USDC to burn to HyperEVM. `amount = type(uint256).max` = the whole balance, capped
    ///         at Circle's per-message ceiling.
    struct BurnToPerpParams {
        uint256 amount;
        uint256 maxFee;
        uint32 minFinalityThreshold;
        uint256 deadline;
    }

    error ZeroAddress();
    error Expired(uint256 deadline);
    error ZeroAmount();
    error UsdcShort(uint256 asked, uint256 held);
    /// @notice A fixed burn above Circle's per-message ceiling (AUDIT-2026-11-16 C-L3), refused by name before Circle's
    ///         own revert. A `max` burn is capped at the ceiling instead; the rest stays in the account.
    error BurnAboveMessageLimit(uint256 asked, uint256 limit);
    error CrossChainDisabled();
    error NoPerpRecipient(address account);
    error MaxFeeNotBelowAmount(uint256 maxFee, uint256 amount);
    error MaxFeeTooLarge(uint256 maxFee, uint256 cap);
    /// @notice RT-20261124-26: the account's owner has code on Base (a Safe, a smart wallet). Its HyperEVM account could
    ///         be operated only by the same contract address on chain 999, where it has no code, so a margin burned
    ///         there would be stranded. A perps recipient is recorded only for an owner whose key signs on every chain.
    error PerpOwnerIsContract(address owner);
    error PerpRecipientMismatch(address given, address expected);

    event PerpRecipientSet(address indexed account, address indexed perpAccount);
    event BurnedToPerp(
        address indexed account, uint256 amount, address indexed perpAccount, uint256 maxFee, uint32 minFinalityThreshold
    );

    constructor(
        address usdc,
        ITokenMessengerV2 cctpMessenger,
        uint32 hyperEvmDomain,
        address perpFactory,
        address perpAccountImplementation
    ) {
        // The rail may be OFF on a deployment without perps (a Solana-only test deploy, the fixture): a messenger with
        // no HyperEVM domain, or no messenger at all, then refuses every burn by name (`CrossChainDisabled`). USDC is the
        // account's token and is always known.
        if (usdc == address(0)) revert ZeroAddress();
        // The HyperEVM factory and its implementation derive an address together or not at all.
        if ((perpFactory == address(0)) != (perpAccountImplementation == address(0))) revert ZeroAddress();
        USDC = usdc;
        CCTP_MESSENGER = cctpMessenger;
        HYPEREVM_DOMAIN = hyperEvmDomain;
        PERP_FACTORY = perpFactory;
        PERP_ACCOUNT_IMPLEMENTATION = perpAccountImplementation;
    }

    // ---------------------------------------------------------------- perps rail

    /// @notice Record (or clear, with zero) the calling account's own `OilskinAccount` on HyperEVM — the only destination
    ///         `burnToPerp` may name. When the HyperEVM factory and implementation are known the address must be the one
    ///         the SAME owner's account has there — an EIP-1167 clone's CREATE2 address is a pure function of the three,
    ///         and the factory's salt is `keccak256(abi.encode(owner))` — so a mistyped or foreign address is refused by
    ///         name; otherwise it is the owner's word, as the Solana recipient is.
    ///         An owner with code on Base (a Safe, a smart wallet) is refused `PerpOwnerIsContract` whatever
    ///         `PERP_FACTORY` says (RT-20261124-26). The owner is fixed at the account's creation, so checking it here
    ///         covers every later burn.
    /// @dev Called BY the account with a plain `exec`. No product flow grants this selector to a keeper.
    function setPerpRecipient(address perpAccount) external {
        if (perpAccount != address(0)) {
            // Aderyn `reentrancy-state-change`: `owner()` is a `view` on the caller's own account, so it runs as a
            // STATICCALL — nothing can change state, let alone re-enter, during it (CI, 2026-11-30).
            // aderyn-ignore-next-line(reentrancy-state-change)
            address owner_ = IOilskinAccount(msg.sender).owner();
            if (owner_.code.length != 0) revert PerpOwnerIsContract(owner_);
            if (PERP_FACTORY != address(0)) {
                address expected =
                    Clones.predictDeterministicAddress(PERP_ACCOUNT_IMPLEMENTATION, keccak256(abi.encode(owner_)), PERP_FACTORY);
                if (perpAccount != expected) revert PerpRecipientMismatch(perpAccount, expected);
            }
        }
        perpRecipient[msg.sender] = perpAccount;
        emit PerpRecipientSet(msg.sender, perpAccount);
    }

    /// @notice USDC the account holds → approve TokenMessengerV2 for exactly the amount → `depositForBurn` to the
    ///         account's recorded HyperEVM account on the HyperEVM domain → approve zero, all as the account: a short's
    ///         margin on its way to HyperCore (design §6 "In").
    /// @dev Invariant: the account has a recorded recipient; `amount = max` burns the whole balance up to Circle's
    ///      per-message ceiling and a fixed amount reverts `UsdcShort` when the account holds less or
    ///      `BurnAboveMessageLimit` above it; `maxFee` is below the amount AND within `MAX_CCTP_FEE_BPS` of it; the
    ///      approval is exact and reset, so a grant's USDC budget bounds what leaves; this contract's USDC is unchanged.
    function burnToPerp(BurnToPerpParams calldata p) external returns (uint256 burned) {
        if (p.deadline < block.timestamp) revert Expired(p.deadline);
        if (address(CCTP_MESSENGER) == address(0) || HYPEREVM_DOMAIN == 0) revert CrossChainDisabled();
        address account = msg.sender;
        address usdc = USDC;
        address recipient = perpRecipient[account];
        if (recipient == address(0)) revert NoPerpRecipient(account);

        uint256 beforeUsdc = IERC20(usdc).balanceOf(address(this));
        burned = _burnable(account, p.amount, usdc);
        if (p.maxFee >= burned) revert MaxFeeNotBelowAmount(p.maxFee, burned);
        uint256 feeCap = (burned * MAX_CCTP_FEE_BPS) / 10_000;
        if (p.maxFee > feeCap) revert MaxFeeTooLarge(p.maxFee, feeCap);

        _approveCallReset(
            usdc,
            address(CCTP_MESSENGER),
            burned,
            Call({
                target: address(CCTP_MESSENGER),
                value: 0,
                data: abi.encodeCall(
                    ITokenMessengerV2.depositForBurn,
                    (burned, HYPEREVM_DOMAIN, bytes32(uint256(uint160(recipient))), usdc, bytes32(0), p.maxFee, p.minFinalityThreshold)
                ),
                callback: false
            })
        );

        _assertUnchanged(usdc, beforeUsdc);
        emit BurnedToPerp(account, burned, recipient, p.maxFee, p.minFinalityThreshold);
    }

    // ---------------------------------------------------------------- internal

    /// @dev What one CCTP message may burn of `account`'s USDC (AUDIT-2026-11-16 C-L3). `max` = the whole balance, CAPPED
    ///      at Circle's per-message ceiling read live from the messenger's minter — so the emergency rung above the
    ///      ceiling burns the ceiling and leaves the rest for the next rung. A fixed amount above the ceiling is refused by
    ///      name; one above the balance is `UsdcShort`; nothing to burn is `ZeroAmount`.
    function _burnable(address account, uint256 asked, address usdc) internal view returns (uint256 burned) {
        uint256 held = IERC20(usdc).balanceOf(account);
        uint256 limit = ITokenMinterV2(CCTP_MESSENGER.localMinter()).burnLimitsPerMessage(usdc);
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

    /// @notice This contract's own balance of `token` moved across the call (`before` → `current`): only reachable if it
    ///         actually acquired or lost a token, never by a donation.
    error RouterBalanceChanged(address token, uint256 balanceBefore, uint256 balanceAfter);

    function _assertUnchanged(address token, uint256 balanceBefore) internal view {
        uint256 current = IERC20(token).balanceOf(address(this));
        if (current != balanceBefore) revert RouterBalanceChanged(token, balanceBefore, current);
    }
}
