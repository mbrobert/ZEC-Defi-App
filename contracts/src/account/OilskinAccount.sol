// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC165} from "@openzeppelin/contracts/utils/introspection/IERC165.sol";
import {IERC721Receiver} from "@openzeppelin/contracts/token/ERC721/IERC721Receiver.sol";
import {IERC1155Receiver} from "@openzeppelin/contracts/token/ERC1155/IERC1155Receiver.sol";
import {Call, IOilskinAccount, Permission, TokenLimit} from "../interfaces/IOilskinAccount.sol";

/// @title OilskinAccount — EIP-1167 clone per user; the user's wallet is the immutable owner.
///
/// @notice See IOilskinAccount for the four rules. Implementation notes:
///   • All per-call context (reentrancy lock, actor, active peripheral, root grant) lives in
///     TRANSIENT storage (EIP-1153) so nothing about a call survives the transaction.
///   • Revert data from any failed call is bubbled untouched so keepers and the UI see the real
///     venue / engine error, never a wrapper.
///   • The implementation contract is bricked at construction (`owner = address(1)`); only clones
///     initialise, and only through the factory that deployed them, exactly once.
///   • Keeper budgets are enforced from CALLDATA (the amounts the account is asked to transfer /
///     approve), never from balance snapshots — a rebasing token (cbZEC B20) cannot fool them, and
///     the account never reads a balance across an external call. The parser reads six selectors;
///     token movers it cannot read (Permit2 batch movers, ERC-777 / ERC-677, and the NFT movers
///     `setApprovalForAll` / `safeTransferFrom` / `safeBatchTransferFrom`), the lending calls that
///     would put debt on the account or borrowing authority in another key's hands (RT-20261129-60),
///     the batching entry points that would carry them inside one call, and the NFT approvals, are
///     REFUSED on the keeper path (`UnbudgetableSelector`) rather than passing free; a lending
///     withdrawal, an LP collect and a gauge payout must pay the account.
///   • Peripheral rights are OPT-IN per call (`Call.callback`, and `Permission.allowCallback` on the
///     keeper path). A plain call — a token transfer, a pool call — grants the callee nothing.
contract OilskinAccount is IOilskinAccount, IERC721Receiver, IERC1155Receiver {
    // ---------------------------------------------------------------- immutables

    /// @notice The factory that clones and initialises accounts.
    address public immutable FACTORY;
    /// @notice Canonical Permit2 — its `approve` / `transferFrom` are counted as token operations.
    address public immutable PERMIT2;

    // ------------------------------------------------------------------- storage

    /// @inheritdoc IOilskinAccount
    address public override owner;
    /// @inheritdoc IOilskinAccount
    uint256 public override grantEpoch;

    struct GrantData {
        uint256 maxValuePerPeriod;
        uint256 valueSpent;
        uint256 epoch;
        uint40 period;
        uint40 expiry;
        uint40 periodStart;
        bool allowCallback;
        /// The spend generation: bumped whenever EVERY token spend becomes void at once (a period
        /// roll, or a re-grant that does not carry). A token's spend counts only while its stamp
        /// matches, so a spend stays on the books whether or not the token is still listed
        /// (wave 3, W3-LOW-7).
        uint64 spendGen;
        address[] tokens;
        mapping(address => uint256) tokenLimit;
        mapping(address => uint256) tokenSpent;
        mapping(address => uint64) tokenSpentGen;
    }

    mapping(bytes32 => GrantData) internal _grants;

    // ---------------------------------------------------------- transient slots

    // Transient (EIP-1153) slots — labelled hashes so they cannot collide with the storage layout.
    uint256 private constant T_LOCK = uint256(keccak256("oilskin.account.transient.lock")) - 1;
    uint256 private constant T_ACTOR = uint256(keccak256("oilskin.account.transient.actor")) - 1;
    uint256 private constant T_ACTIVE = uint256(keccak256("oilskin.account.transient.active")) - 1;
    uint256 private constant T_ROOT = uint256(keccak256("oilskin.account.transient.root")) - 1;
    uint256 private constant T_DEPTH = uint256(keccak256("oilskin.account.transient.depth")) - 1;

    // ------------------------------------------------------------------ limits

    /// @notice Hard cap on token budgets per grant — bounds the period-roll loop.
    uint256 public constant MAX_TOKEN_LIMITS = 8;

    /// @notice Hard cap on `execNestedPeripheral` depth. The real composition is two levels
    ///         (router → venue); a bound stops a peripheral nesting into itself without limit.
    uint256 public constant MAX_PERIPHERAL_DEPTH = 8;

    // ERC-20 / Permit2 selectors the budget logic recognises as token operations.
    bytes4 private constant SEL_TRANSFER = bytes4(keccak256("transfer(address,uint256)"));
    bytes4 private constant SEL_APPROVE = bytes4(keccak256("approve(address,uint256)"));
    bytes4 private constant SEL_INCREASE_ALLOWANCE =
        bytes4(keccak256("increaseAllowance(address,uint256)"));
    bytes4 private constant SEL_TRANSFER_FROM =
        bytes4(keccak256("transferFrom(address,address,uint256)"));
    bytes4 private constant SEL_PERMIT2_APPROVE =
        bytes4(keccak256("approve(address,address,uint160,uint48)"));
    bytes4 private constant SEL_PERMIT2_TRANSFER_FROM =
        bytes4(keccak256("transferFrom(address,address,uint160,address)"));

    // Token movers the budget parser CANNOT read. Refused on the keeper path rather than passing
    // free: budgeting them would mean decoding four more calldata shapes for no product need — no
    // Oilskin flow asks a keeper to batch-transfer through Permit2, spend an owner signature, or
    // call an ERC-777 / ERC-677 entry point. The owner path is untouched.
    bytes4 private constant SEL_PERMIT2_TRANSFER_FROM_BATCH =
        bytes4(keccak256("transferFrom((address,address,uint160,address)[])"));
    bytes4 private constant SEL_PERMIT2_PERMIT_TRANSFER_FROM = bytes4(
        keccak256(
            "permitTransferFrom(((address,uint256),uint256,uint256),(address,uint256),address,bytes)"
        )
    );
    bytes4 private constant SEL_PERMIT2_PERMIT_TRANSFER_FROM_BATCH = bytes4(
        keccak256(
            "permitTransferFrom(((address,uint256)[],uint256,uint256),(address,uint256)[],address,bytes)"
        )
    );
    bytes4 private constant SEL_ERC777_SEND = bytes4(keccak256("send(address,uint256,bytes)"));
    bytes4 private constant SEL_ERC677_TRANSFER_AND_CALL =
        bytes4(keccak256("transferAndCall(address,uint256,bytes)"));
    // Lending calls the budget cannot read (RT-20261129-60): a grant aimed straight at a lending protocol must not let
    // a keeper take on debt for the account (the debt is the account's, the USDC can go to any receiver), hand the
    // account's borrowing power to another key, or take its collateral out to anyone but the account. Refused on the
    // keeper path whatever the target; no Oilskin flow asks a keeper for any of them (the router itself refuses a
    // keeper's borrow, KeeperCannotBorrow, and its collateral withdraw). The owner path is untouched.
    // Aave v3 Pool `borrow` / `flashLoan` (a non-zero mode leaves the debt on `onBehalfOf`), the L2Pool's compact
    // `borrow(bytes32)` (Base's pool is an L2Pool: the debt lands on msg.sender, the account), its debt tokens'
    // `approveDelegation`; Morpho Blue `borrow` / `setAuthorization`.
    bytes4 private constant SEL_AAVE_BORROW = bytes4(keccak256("borrow(address,uint256,uint256,uint16,address)"));
    bytes4 private constant SEL_AAVE_L2_BORROW = bytes4(keccak256("borrow(bytes32)"));
    bytes4 private constant SEL_AAVE_FLASH_LOAN =
        bytes4(keccak256("flashLoan(address,address[],uint256[],uint256[],address,bytes,uint16)"));
    bytes4 private constant SEL_APPROVE_DELEGATION = bytes4(keccak256("approveDelegation(address,uint256)"));
    bytes4 private constant SEL_MORPHO_BORROW =
        bytes4(keccak256("borrow((address,address,address,address,uint256),uint256,uint256,address,address)"));
    bytes4 private constant SEL_MORPHO_SET_AUTHORIZATION = bytes4(keccak256("setAuthorization(address,bool)"));
    // Aave v3's position manager (Base's pool implementation carries it, read 2026-12-03): an approved key may change the
    // account's collateral flags and efficiency mode for good, after any grant ends.
    bytes4 private constant SEL_AAVE_APPROVE_POSITION_MANAGER = bytes4(keccak256("approvePositionManager(address,bool)"));
    // Batching entry points that run each inner call with the account still the caller (Base's Aave pool carries
    // `multicall(bytes[])`, a delegatecall to itself): the check above reads only the OUTER selector, so a grant on one
    // carried every refused call inside it (bypass of RT-20261129-60). No Oilskin flow grants a keeper a batch.
    bytes4 private constant SEL_MULTICALL = bytes4(keccak256("multicall(bytes[])"));
    bytes4 private constant SEL_MULTICALL_DEADLINE = bytes4(keccak256("multicall(uint256,bytes[])"));
    bytes4 private constant SEL_MULTICALL_BLOCKHASH = bytes4(keccak256("multicall(bytes32,bytes[])"));
    // Withdrawals allowed on the keeper path only TO the account: Aave v3 `withdraw(asset, amount, to)` (`to` is word 2),
    // Morpho Blue `withdrawCollateral(params, assets, onBehalf, receiver)` (word 7: the params are five words) and
    // `withdraw(params, assets, shares, onBehalf, receiver)` (word 8).
    bytes4 private constant SEL_AAVE_WITHDRAW = bytes4(keccak256("withdraw(address,uint256,address)"));
    bytes4 private constant SEL_MORPHO_WITHDRAW_COLLATERAL =
        bytes4(keccak256("withdrawCollateral((address,address,address,address,uint256),uint256,address,address)"));
    bytes4 private constant SEL_MORPHO_WITHDRAW =
        bytes4(keccak256("withdraw((address,address,address,address,uint256),uint256,uint256,address,address)"));
    // NFT movers and approvals (RT-20261129-60, red team pass 13): the account holds the LP leg's Slipstream positions
    // (ERC-721), and a keeper grant on any of these would hand them, or standing power over them, to another key.
    // `setApprovalForAll` is one selector for ERC-721 and ERC-1155; `approve` / `transferFrom` share ERC-20's and are
    // charged as token operations on the NFT contract, which no grant budgets. No Oilskin flow asks a keeper for any:
    // the keeper's LP close reaches the position manager through the venue's `execFromPeripheral`, where the VENUE is
    // the caller, and takes the token id, not an amount. Refused on the keeper path whatever the target; the owner
    // path is untouched.
    bytes4 private constant SEL_SET_APPROVAL_FOR_ALL = bytes4(keccak256("setApprovalForAll(address,bool)"));
    bytes4 private constant SEL_SAFE_TRANSFER_FROM = bytes4(keccak256("safeTransferFrom(address,address,uint256)"));
    bytes4 private constant SEL_SAFE_TRANSFER_FROM_DATA = bytes4(keccak256("safeTransferFrom(address,address,uint256,bytes)"));
    bytes4 private constant SEL_1155_SAFE_TRANSFER_FROM =
        bytes4(keccak256("safeTransferFrom(address,address,uint256,uint256,bytes)"));
    bytes4 private constant SEL_1155_SAFE_BATCH_TRANSFER_FROM =
        bytes4(keccak256("safeBatchTransferFrom(address,address,uint256[],uint256[],bytes)"));
    // Aero's gauge `approveForClaim(operator, ok)`: a standing claim operator over the account's emissions that outlives
    // any grant (review W11-R2).
    bytes4 private constant SEL_GAUGE_APPROVE_FOR_CLAIM = bytes4(keccak256("approveForClaim(address,bool)"));
    // Payouts allowed on the keeper path only TO the account, word 1 each: the position manager's
    // `collect((tokenId, recipient, amount0Max, amount1Max))` (the venue's close runs it with the account as recipient; a
    // grant on it after `decreaseLiquidity` paid a position's principal anywhere), and Aero's gauge
    // `claimEmissions(account, recipient, ids)`, `claimEmissions(account, recipient)` (review W11-R1),
    // `claimReferralEmissions(referral, recipient)` and `depositFor(tokenId, owner)`.
    bytes4 private constant SEL_NPM_COLLECT = bytes4(keccak256("collect((uint256,address,uint128,uint128))"));
    bytes4 private constant SEL_GAUGE_CLAIM_EMISSIONS = bytes4(keccak256("claimEmissions(address,address,uint256[])"));
    bytes4 private constant SEL_GAUGE_CLAIM_EMISSIONS_ALL = bytes4(keccak256("claimEmissions(address,address)"));
    bytes4 private constant SEL_GAUGE_CLAIM_REFERRAL = bytes4(keccak256("claimReferralEmissions(address,address)"));
    bytes4 private constant SEL_GAUGE_DEPOSIT_FOR = bytes4(keccak256("depositFor(uint256,address)"));

    // ------------------------------------------------------------------ events

    event Initialized(address indexed owner);
    /// @notice Every call that left the account. `actor` is who instructed it: the owner, a keeper,
    ///         or the active peripheral.
    event Executed(address indexed actor, address indexed target, uint256 value, bytes4 selector);
    event Granted(
        address indexed keeper,
        address indexed target,
        bytes4 indexed selector,
        uint40 expiry,
        uint40 period,
        uint256 maxValuePerPeriod
    );
    event Revoked(address indexed keeper, address indexed target, bytes4 indexed selector);
    event AllGrantsRevoked(uint256 epoch);
    /// @notice A keeper call tree consumed budget. `token == address(0)` is ETH value.
    event KeeperSpend(address indexed keeper, address indexed token, uint256 amount);

    // ------------------------------------------------------------------ errors

    error NotOwner();
    error NotFactory();
    error AlreadyInitialized();
    error ZeroOwner();
    error Reentrancy();
    error NotActivePeripheral();
    error NotGranted(address keeper, address target, bytes4 selector);
    error InvalidPermission();
    error ValueBudgetExceeded(uint256 wanted, uint256 remaining);
    error TokenNotBudgeted(address token);
    error TokenBudgetExceeded(address token, uint256 wanted, uint256 remaining);
    /// @notice A keeper call tree tried a token mover the budget cannot parse, or a lending call that would put debt or
    ///         borrowing authority on the account or pay its collateral out (RT-20261129-60). Refused, not free.
    error UnbudgetableSelector(address target, bytes4 selector);
    /// @notice `execFromPeripheral` never grants rights; a call there may not ask for them.
    error CallbackNotPermitted();
    error PeripheralDepthExceeded(uint256 cap);
    error NotRevocable(address keeper, address target, bytes4 selector);

    // -------------------------------------------------------------- construction

    constructor(address factory, address permit2) {
        FACTORY = factory;
        PERMIT2 = permit2;
        owner = address(1); // brick the implementation; clones start at owner == 0
    }

    /// @notice One-time initialiser called by the factory. `initialCalls` run as the owner in the
    ///         same transaction (the factory only forwards them when `msg.sender == owner_`).
    /// @dev Invariant: an account is initialised exactly once and only by FACTORY.
    function initialize(address owner_, Call[] calldata initialCalls)
        external
        payable
        returns (bytes[] memory results)
    {
        if (msg.sender != FACTORY) revert NotFactory();
        if (owner != address(0)) revert AlreadyInitialized();
        if (owner_ == address(0)) revert ZeroOwner();
        owner = owner_;
        emit Initialized(owner_);
        if (initialCalls.length != 0) {
            _lock();
            _tstore(T_ACTOR, 0);
            results = _runRootCalls(initialCalls, owner_, false);
            _unlock();
        }
    }

    /// @notice The factory's forwarder for an owner batch on an account that ALREADY exists — the
    ///         other half of `createAccountAndExec`, so a griefer who front-runs the clone cannot
    ///         take the one-transaction first-time flow away from the user.
    /// @dev Invariant: only FACTORY may call it, and only with `owner_ == owner`; the factory passes
    ///      its own `msg.sender`, so this executes for the owner and nobody else. Identical to
    ///      `execBatch` in every other respect.
    function execBatchFromFactory(address owner_, Call[] calldata calls)
        external
        payable
        returns (bytes[] memory results)
    {
        if (msg.sender != FACTORY) revert NotFactory();
        if (owner_ != owner) revert NotOwner();
        _lock();
        _tstore(T_ACTOR, 0);
        results = _runRootCalls(calls, owner_, false);
        _unlock();
    }

    // ------------------------------------------------------------- owner surface

    /// @inheritdoc IOilskinAccount
    /// @dev Invariant: only the owner can call; the target gets NO rights over the account (a plain
    ///      call — this is the exit door, and the exit door must not hand authority to a token whose
    ///      code the user does not control); revert data is bubbled.
    function exec(address target, uint256 value, bytes calldata data)
        external
        payable
        override
        returns (bytes memory result)
    {
        if (msg.sender != owner) revert NotOwner();
        _lock();
        _tstore(T_ACTOR, 0);
        result = _callAsRoot(target, value, data, msg.sender, false);
        _unlock();
    }

    /// @inheritdoc IOilskinAccount
    /// @dev Invariant: only the owner; the target IS the active peripheral for the duration of the
    ///      call. Use it for the router and the venues; never for a token or a pool.
    function execWithCallback(address target, uint256 value, bytes calldata data)
        external
        payable
        override
        returns (bytes memory result)
    {
        if (msg.sender != owner) revert NotOwner();
        _lock();
        _tstore(T_ACTOR, 0);
        result = _callAsRoot(target, value, data, msg.sender, true);
        _unlock();
    }

    /// @inheritdoc IOilskinAccount
    /// @dev Invariant: only the owner; a call's target is the active peripheral while it runs ONLY
    ///      if that call sets `callback`.
    function execBatch(Call[] calldata calls)
        external
        payable
        override
        returns (bytes[] memory results)
    {
        if (msg.sender != owner) revert NotOwner();
        _lock();
        _tstore(T_ACTOR, 0);
        results = _runRootCalls(calls, msg.sender, false);
        _unlock();
    }

    // ------------------------------------------------------------ keeper surface

    /// @inheritdoc IOilskinAccount
    /// @dev Invariant: every call must match an active grant for `msg.sender`; ETH value and token
    ///      operations in the WHOLE call tree of call i are charged to grant i's budgets; nothing
    ///      outside a budget can move.
    function execAsKeeper(Call[] calldata calls) external override returns (bytes[] memory results) {
        _lock();
        _tstore(T_ACTOR, uint256(uint160(msg.sender)));
        results = _runRootCalls(calls, msg.sender, true);
        _tstore(T_ACTOR, 0);
        _unlock();
    }

    // -------------------------------------------------------- peripheral surface

    /// @inheritdoc IOilskinAccount
    /// @dev Invariant: only the currently active peripheral, only while an exec is in flight; the
    ///      targets called here get NO callback rights; keeper budgets apply if a keeper is the actor.
    /// @dev Slither `reentrancy-eth` / `reentrancy-no-eth`, triaged 2026-09-12 (AUDIT-2026-09-12.md): only the one active peripheral (T_ACTIVE == msg.sender) can enter while a root call is in flight, its calls are charged against the root grant before they run, and nesting is depth-bounded — audit-regressions/PeripheralCallback.t.sol.
    // slither-disable-next-line reentrancy-eth,reentrancy-no-eth
    function execFromPeripheral(Call[] calldata calls)
        external
        override
        returns (bytes[] memory results)
    {
        _requireActivePeripheral();
        bool keeper = _tload(T_ACTOR) != 0;
        bytes32 root = bytes32(_tload(T_ROOT));
        results = new bytes[](calls.length);
        for (uint256 i = 0; i < calls.length; i++) {
            Call calldata c = calls[i];
            if (c.callback) revert CallbackNotPermitted();
            if (keeper) _charge(root, c.target, c.value, c.data);
            results[i] = _rawCall(c.target, c.value, c.data);
            emit Executed(msg.sender, c.target, c.value, _selector(c.data));
        }
    }

    /// @inheritdoc IOilskinAccount
    /// @dev Invariant: only the active peripheral; `peripheral` becomes the active peripheral for the
    ///      nested call and the caller is restored afterwards (a bounded, explicit delegation of
    ///      callback rights — how the router composes venues).
    function execNestedPeripheral(address peripheral, uint256 value, bytes calldata data)
        external
        override
        returns (bytes memory result)
    {
        _requireActivePeripheral();
        bool keeper = _tload(T_ACTOR) != 0;
        if (keeper) _charge(bytes32(_tload(T_ROOT)), peripheral, value, data);
        uint256 depth = _tload(T_DEPTH) + 1;
        if (depth > MAX_PERIPHERAL_DEPTH) revert PeripheralDepthExceeded(MAX_PERIPHERAL_DEPTH);
        _tstore(T_DEPTH, depth);
        address previous = msg.sender;
        _tstore(T_ACTIVE, uint256(uint160(peripheral)));
        result = _rawCall(peripheral, value, data);
        _tstore(T_ACTIVE, uint256(uint160(previous)));
        _tstore(T_DEPTH, depth - 1);
        emit Executed(msg.sender, peripheral, value, _selector(data));
    }

    // ------------------------------------------------------------------ grants

    /// @inheritdoc IOilskinAccount
    /// @dev Invariant: owner-only; overwrites any existing grant for the same (keeper, target,
    ///      selector); inside a live period every spend already charged stays on the books,
    ///      listed again or not; a token budget must be listed to be spendable.
    function grant(address keeper, Permission calldata p) external override {
        if (msg.sender != owner) revert NotOwner();
        if (
            keeper == address(0) || p.target == address(0) || p.period == 0
                || p.expiry <= block.timestamp || p.tokenLimits.length > MAX_TOKEN_LIMITS
                // selector 0 would be a blanket permit for any call carrying fewer than four bytes
                // of data, including a bare ETH send. Nothing in the product needs it.
                || p.selector == bytes4(0)
        ) revert InvalidPermission();

        bytes32 key = _grantKey(keeper, p.target, p.selector);
        GrantData storage g = _grants[key];

        // A re-grant must not refill an exhausted window: inside a live period the spend of EVERY
        // token charged so far stays on the books, listed again or not, until the period rolls.
        // (Until wave 3's W3-LOW-7 only tokens present in both the old and the new list kept
        // theirs; a token dropped in one re-grant and re-added in the next came back at zero.)
        // When the period has already rolled, or the grant is dead / from an older epoch, there is
        // nothing to carry and the generation moves on, which voids every stamped spend at once.
        bool carry = g.expiry != 0 && g.epoch == grantEpoch
            && block.timestamp < uint256(g.periodStart) + uint256(g.period);
        uint256 n = g.tokens.length;
        for (uint256 i = 0; i < n; i++) {
            delete g.tokenLimit[g.tokens[i]];
        }
        delete g.tokens;

        g.maxValuePerPeriod = p.maxValuePerPeriod;
        g.epoch = grantEpoch;
        g.period = p.period;
        g.expiry = p.expiry;
        g.allowCallback = p.allowCallback;
        if (!carry) {
            g.valueSpent = 0;
            g.periodStart = uint40(block.timestamp);
            g.spendGen++;
        }
        for (uint256 i = 0; i < p.tokenLimits.length; i++) {
            TokenLimit calldata tl = p.tokenLimits[i];
            // A zero budget reads to a user as "listed" but behaves as "not budgeted", and it also
            // defeats the duplicate guard below. Refuse it.
            if (tl.token == address(0) || tl.amountPerPeriod == 0 || g.tokenLimit[tl.token] != 0) {
                revert InvalidPermission();
            }
            g.tokens.push(tl.token);
            g.tokenLimit[tl.token] = tl.amountPerPeriod;
        }
        emit Granted(keeper, p.target, p.selector, p.expiry, p.period, p.maxValuePerPeriod);
    }

    /// @inheritdoc IOilskinAccount
    /// @dev Invariant: owner-only; the grant is dead immediately.
    function revoke(address keeper, address target, bytes4 selector) external override {
        if (msg.sender != owner) revert NotOwner();
        GrantData storage g = _grants[_grantKey(keeper, target, selector)];
        // Revoking nothing must not look like a kill switch firing.
        if (g.expiry == 0) revert NotRevocable(keeper, target, selector);
        g.expiry = 0;
        emit Revoked(keeper, target, selector);
    }

    /// @inheritdoc IOilskinAccount
    /// @dev Invariant: owner-only; every grant issued before this call is dead (epoch bump) — the
    ///      one-transaction kill switch for a compromised keeper key.
    function revokeAll() external override {
        if (msg.sender != owner) revert NotOwner();
        grantEpoch += 1;
        emit AllGrantsRevoked(grantEpoch);
    }

    // ------------------------------------------------------------------- views

    /// @inheritdoc IOilskinAccount
    /// @dev The transient actor slot: set to the keeper for the duration of `execAsKeeper`, zero on
    ///      every owner path (`exec`, `execWithCallback`, `execBatch`, `initialize`,
    ///      `execBatchFromFactory`) and zero again the moment the call tree ends. `StrategyRouter`
    ///      reads it to decide whether an `unwind` is the owner's own exit — which re-records the
    ///      position's entry health factor — or the keeper's protective rung, which must NOT, since
    ///      a keeper that could rewrite the ladder it is judged against would be marking its own
    ///      homework.
    function keeperActor() external view override returns (address) {
        return address(uint160(_tload(T_ACTOR)));
    }

    /// @inheritdoc IOilskinAccount
    function grantOf(address keeper, address target, bytes4 selector)
        external
        view
        override
        returns (
            bool active,
            uint256 maxValuePerPeriod,
            uint256 valueSpent,
            uint40 period,
            uint40 expiry,
            uint40 periodStart,
            bool allowCallback
        )
    {
        GrantData storage g = _grants[_grantKey(keeper, target, selector)];
        active = _isActive(g);
        // The period roll happens inside `_charge`; apply it here too so a client never renders an
        // exhausted budget the chain would in fact refill on the keeper's next call.
        uint256 spent = _rolled(g) ? 0 : g.valueSpent;
        return (active, g.maxValuePerPeriod, spent, g.period, g.expiry, g.periodStart, g.allowCallback);
    }

    /// @inheritdoc IOilskinAccount
    function tokenBudgetOf(address keeper, address target, bytes4 selector, address token)
        external
        view
        override
        returns (uint256 amountPerPeriod, uint256 spent)
    {
        GrantData storage g = _grants[_grantKey(keeper, target, selector)];
        // A revoked or expired grant has no budget: the one grant view that did not consult expiry kept
        // reporting a dead keeper's full allowance while `grantOf` said `active: false` (backlog G-1).
        if (!_isActive(g)) return (0, 0);
        return (g.tokenLimit[token], _rolled(g) ? 0 : _tokenSpent(g, token));
    }

    /// @inheritdoc IOilskinAccount
    function grantTokens(address keeper, address target, bytes4 selector)
        external
        view
        override
        returns (address[] memory)
    {
        return _grants[_grantKey(keeper, target, selector)].tokens;
    }

    // --------------------------------------------------------------- receivers

    /// @notice Plain ETH is always accepted (no guard: a payment must never revert).
    receive() external payable {}

    function onERC721Received(address, address, uint256, bytes calldata)
        external
        pure
        override
        returns (bytes4)
    {
        return IERC721Receiver.onERC721Received.selector;
    }

    function onERC1155Received(address, address, uint256, uint256, bytes calldata)
        external
        pure
        override
        returns (bytes4)
    {
        return IERC1155Receiver.onERC1155Received.selector;
    }

    function onERC1155BatchReceived(
        address,
        address,
        uint256[] calldata,
        uint256[] calldata,
        bytes calldata
    ) external pure override returns (bytes4) {
        return IERC1155Receiver.onERC1155BatchReceived.selector;
    }

    function supportsInterface(bytes4 id) external pure override returns (bool) {
        return id == type(IERC165).interfaceId || id == type(IERC721Receiver).interfaceId
            || id == type(IERC1155Receiver).interfaceId;
    }

    // ---------------------------------------------------------------- internal

    /// @dev Slither `reentrancy-eth` / `reentrancy-no-eth`, triaged 2026-09-12 (AUDIT-2026-09-12.md): the budget is charged BEFORE each call it bounds; what Slither sees written after a call is the next call's charge in the same batch. Re-entry into any root door is `Reentrancy()` (T_LOCK) — Account.t.sol `test_reentrancy_*`.
    // slither-disable-next-line reentrancy-eth,reentrancy-no-eth
    function _runRootCalls(Call[] calldata calls, address actor, bool keeper)
        internal
        returns (bytes[] memory results)
    {
        results = new bytes[](calls.length);
        for (uint256 i = 0; i < calls.length; i++) {
            Call calldata c = calls[i];
            bool callback = c.callback;
            if (keeper) {
                bytes32 key = _grantKey(actor, c.target, _selector(c.data));
                GrantData storage g = _grants[key];
                if (!_isActive(g)) revert NotGranted(actor, c.target, _selector(c.data));
                // The OWNER decides whether a granted target may act back on the account, not the
                // keeper: a grant on a token can never escalate into peripheral rights.
                callback = g.allowCallback;
                _tstore(T_ROOT, uint256(key));
                _charge(key, c.target, c.value, c.data);
            }
            results[i] = _callAsRoot(c.target, c.value, c.data, actor, callback);
        }
        if (keeper) _tstore(T_ROOT, 0);
    }

    function _callAsRoot(
        address target,
        uint256 value,
        bytes calldata data,
        address actor,
        bool callback
    ) internal returns (bytes memory result) {
        // A plain call leaves T_ACTIVE at zero: the callee has no door back into the account.
        if (callback) _tstore(T_ACTIVE, uint256(uint160(target)));
        result = _rawCall(target, value, data);
        if (callback) _tstore(T_ACTIVE, 0);
        emit Executed(actor, target, value, _selector(data));
    }

    /// @dev Slither `arbitrary-send-eth`, triaged 2026-09-12 (AUDIT-2026-09-12.md, static analysis):
    ///      this IS the owner's own account sending what it was told to send. Every path here is
    ///      the owner's (`exec*`, owner-only), a keeper's inside its grant (`execAsKeeper`, value
    ///      charged against `maxValuePerPeriod` before the call — `ValueBudgetExceeded`), or the one
    ///      active peripheral's (`execFromPeripheral`, charged against the root grant). Proved by
    ///      Account.t.sol (owner-only doors, value budget) and audit-regressions/GrantEscape.t.sol.
    // slither-disable-next-line arbitrary-send-eth
    function _rawCall(address target, uint256 value, bytes calldata data)
        internal
        returns (bytes memory result)
    {
        bool ok;
        (ok, result) = target.call{value: value}(data);
        if (!ok) {
            assembly ("memory-safe") {
                revert(add(result, 0x20), mload(result))
            }
        }
    }

    /// @dev Charge ETH value and any recognised token operation in `data` to the root grant.
    function _charge(bytes32 root, address target, uint256 value, bytes calldata data) internal {
        GrantData storage g = _grants[root];
        _rollPeriod(g);
        address keeper = address(uint160(_tload(T_ACTOR)));
        if (value != 0) {
            uint256 remaining = g.maxValuePerPeriod - _min(g.valueSpent, g.maxValuePerPeriod);
            if (value > remaining) revert ValueBudgetExceeded(value, remaining);
            g.valueSpent += value;
            emit KeeperSpend(keeper, address(0), value);
        }
        (address token, uint256 amount) = _decodeTokenOp(target, data);
        if (token != address(0)) {
            uint256 limit = g.tokenLimit[token];
            if (limit == 0) revert TokenNotBudgeted(token);
            uint256 spent = _tokenSpent(g, token);
            uint256 remaining = limit - _min(spent, limit);
            if (amount > remaining) revert TokenBudgetExceeded(token, amount, remaining);
            g.tokenSpent[token] = spent + amount;
            g.tokenSpentGen[token] = g.spendGen;
            emit KeeperSpend(keeper, token, amount);
        }
    }

    /// @dev Recognise a token operation. Returns (token, amount) or (0, 0) when `data` is not one.
    ///      Malformed calldata for a recognised selector reverts (abi.decode) — fail closed.
    function _decodeTokenOp(address target, bytes calldata data)
        internal
        view
        returns (address token, uint256 amount)
    {
        if (data.length < 4) return (address(0), 0);
        bytes4 sel = bytes4(data[:4]);
        // Token movers the parser cannot read (Permit2 batch movers, ERC-777 / ERC-677, and the NFT movers), and debt
        // or borrowing authority it cannot bound (RT-20261129-60), fail CLOSED on the keeper path.
        if (
            sel == SEL_ERC777_SEND || sel == SEL_ERC677_TRANSFER_AND_CALL
                || sel == SEL_PERMIT2_TRANSFER_FROM_BATCH
                || sel == SEL_PERMIT2_PERMIT_TRANSFER_FROM
                || sel == SEL_PERMIT2_PERMIT_TRANSFER_FROM_BATCH
                || sel == SEL_AAVE_BORROW || sel == SEL_AAVE_L2_BORROW || sel == SEL_AAVE_FLASH_LOAN
                || sel == SEL_APPROVE_DELEGATION
                || sel == SEL_MORPHO_BORROW || sel == SEL_MORPHO_SET_AUTHORIZATION
                || sel == SEL_AAVE_APPROVE_POSITION_MANAGER
                || sel == SEL_MULTICALL || sel == SEL_MULTICALL_DEADLINE || sel == SEL_MULTICALL_BLOCKHASH
                || sel == SEL_SET_APPROVAL_FOR_ALL || sel == SEL_SAFE_TRANSFER_FROM || sel == SEL_SAFE_TRANSFER_FROM_DATA
                || sel == SEL_1155_SAFE_TRANSFER_FROM || sel == SEL_1155_SAFE_BATCH_TRANSFER_FROM
                || sel == SEL_GAUGE_APPROVE_FOR_CLAIM
        ) revert UnbudgetableSelector(target, sel);
        // A lending withdrawal, an LP collect or a gauge payout pays out to the account or not at all (RT-20261129-60). A
        // short or dirty receiver word reverts in abi.decode: fail closed.
        uint256 receiverWord = sel == SEL_AAVE_WITHDRAW ? 2 : sel == SEL_MORPHO_WITHDRAW_COLLATERAL ? 7 : sel == SEL_MORPHO_WITHDRAW ? 8
            : sel == SEL_NPM_COLLECT || sel == SEL_GAUGE_CLAIM_EMISSIONS || sel == SEL_GAUGE_CLAIM_EMISSIONS_ALL
                || sel == SEL_GAUGE_CLAIM_REFERRAL || sel == SEL_GAUGE_DEPOSIT_FOR ? 1 : 0;
        if (receiverWord != 0 && abi.decode(data[4 + 32 * receiverWord:], (address)) != address(this)) {
            revert UnbudgetableSelector(target, sel);
        }
        if (target == PERMIT2) {
            if (sel == SEL_PERMIT2_APPROVE) {
                (address t,, uint160 a,) = abi.decode(data[4:], (address, address, uint160, uint48));
                return (t, uint256(a));
            }
            if (sel == SEL_PERMIT2_TRANSFER_FROM) {
                (,, uint160 a, address t) = abi.decode(data[4:], (address, address, uint160, address));
                return (t, uint256(a));
            }
            return (address(0), 0);
        }
        if (sel == SEL_TRANSFER || sel == SEL_APPROVE || sel == SEL_INCREASE_ALLOWANCE) {
            (, uint256 a) = abi.decode(data[4:], (address, uint256));
            return (target, a);
        }
        if (sel == SEL_TRANSFER_FROM) {
            (,, uint256 a) = abi.decode(data[4:], (address, address, uint256));
            return (target, a);
        }
        return (address(0), 0);
    }

    function _rollPeriod(GrantData storage g) internal {
        if (block.timestamp >= uint256(g.periodStart) + uint256(g.period)) {
            g.periodStart = uint40(block.timestamp);
            g.valueSpent = 0;
            g.spendGen++; // voids every token spend at once, listed or not
        }
    }

    /// @dev A token's spend in the live generation; a stamp from an older generation reads as zero.
    function _tokenSpent(GrantData storage g, address token) internal view returns (uint256) {
        return g.tokenSpentGen[token] == g.spendGen ? g.tokenSpent[token] : 0;
    }

    function _rolled(GrantData storage g) internal view returns (bool) {
        return g.period != 0 && block.timestamp >= uint256(g.periodStart) + uint256(g.period);
    }

    function _isActive(GrantData storage g) internal view returns (bool) {
        return g.expiry != 0 && block.timestamp < g.expiry && g.epoch == grantEpoch;
    }

    function _requireActivePeripheral() internal view {
        if (_tload(T_LOCK) == 0) revert NotActivePeripheral();
        if (_tload(T_ACTIVE) != uint256(uint160(msg.sender))) revert NotActivePeripheral();
    }

    function _lock() internal {
        if (_tload(T_LOCK) != 0) revert Reentrancy();
        _tstore(T_LOCK, 1);
    }

    function _unlock() internal {
        _tstore(T_LOCK, 0);
    }

    function _grantKey(address keeper, address target, bytes4 selector)
        internal
        pure
        returns (bytes32)
    {
        return keccak256(abi.encode(keeper, target, selector));
    }

    function _selector(bytes calldata data) internal pure returns (bytes4) {
        return data.length >= 4 ? bytes4(data[:4]) : bytes4(0);
    }

    function _min(uint256 a, uint256 b) internal pure returns (uint256) {
        return a < b ? a : b;
    }

    function _tstore(uint256 slot, uint256 value) internal {
        assembly ("memory-safe") {
            tstore(slot, value)
        }
    }

    function _tload(uint256 slot) internal view returns (uint256 value) {
        assembly ("memory-safe") {
            value := tload(slot)
        }
    }
}
