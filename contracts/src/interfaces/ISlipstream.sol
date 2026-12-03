// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IAerodromeCLPool} from "./IAerodromeCLPool.sol";

/// @notice Aero's concentrated-liquidity deployment on Base — the one the USDC/cbZEC launch pool lives
///         on (D19): CLFactory `0x9CB2…7a76`, NonfungiblePositionManager `0x4857…C60b`, CLGauge
///         implementation `0x89E9…14E0` behind EIP-1167 clones from gauge factory `0xf437…589d`, LeafVoter
///         `0x3824…4078` (`VERIFIED-BASE-FACTS.md` Addenda 26 and 27). Aero's sources are under a
///         restricted licence (`LicenseRef-Dromos-Restricted-Use-1.0`), so every signature below is
///         written by hand from the PUBLIC ABI (Sourcify's ABI JSON, read 2026-11-26) and the facts
///         files — never copied from the source (MASTER-PLAN D23). The NPM, pool and callback shapes
///         are unchanged from the Aerodrome-era deployment (Addendum 19 §3, Addendum 27 §2).
///
///         Only the surface Oilskin binds to is declared: the venue mints, unstakes, decreases,
///         collects and burns through the NPM; stakes, claims and enumerates through the gauge;
///         swaps through the pool with the callback. Nothing here is a full interface.

/// @dev `INonfungiblePositionManager` subset. `mint` pulls both tokens from `msg.sender`
///      (`PeripheryPayments.pay` → `transferFrom`) and mints to `recipient` with a plain `_mint`;
///      `decreaseLiquidity`, `collect` and `burn` require `msg.sender` to own or be approved for
///      the id (`isAuthorizedForToken`); `burn` requires liquidity and both `tokensOwed` at zero.
///      The NPM is ERC-721 Enumerable (`supportsInterface(0x780e9d63)` = true, read live).
interface ISlipstreamNpm {
    struct MintParams {
        address token0;
        address token1;
        int24 tickSpacing;
        int24 tickLower;
        int24 tickUpper;
        uint256 amount0Desired;
        uint256 amount1Desired;
        uint256 amount0Min;
        uint256 amount1Min;
        address recipient;
        uint256 deadline;
        /// @dev Non-zero creates the pool; Oilskin always passes 0 (the pool exists).
        uint160 sqrtPriceX96;
    }

    struct IncreaseLiquidityParams {
        uint256 tokenId;
        uint256 amount0Desired;
        uint256 amount1Desired;
        uint256 amount0Min;
        uint256 amount1Min;
        uint256 deadline;
    }

    struct DecreaseLiquidityParams {
        uint256 tokenId;
        uint128 liquidity;
        uint256 amount0Min;
        uint256 amount1Min;
        uint256 deadline;
    }

    struct CollectParams {
        uint256 tokenId;
        address recipient;
        uint128 amount0Max;
        uint128 amount1Max;
    }

    function mint(MintParams calldata params)
        external
        payable
        returns (uint256 tokenId, uint128 liquidity, uint256 amount0, uint256 amount1);

    function increaseLiquidity(IncreaseLiquidityParams calldata params)
        external
        payable
        returns (uint128 liquidity, uint256 amount0, uint256 amount1);

    function decreaseLiquidity(DecreaseLiquidityParams calldata params)
        external
        payable
        returns (uint256 amount0, uint256 amount1);

    function collect(CollectParams calldata params) external payable returns (uint256 amount0, uint256 amount1);

    function burn(uint256 tokenId) external payable;

    function positions(uint256 tokenId)
        external
        view
        returns (
            uint96 nonce,
            address operator,
            address token0,
            address token1,
            int24 tickSpacing,
            int24 tickLower,
            int24 tickUpper,
            uint128 liquidity,
            uint256 feeGrowthInside0LastX128,
            uint256 feeGrowthInside1LastX128,
            uint128 tokensOwed0,
            uint128 tokensOwed1
        );

    // ERC-721 + Enumerable surface the venue reads and instructs.
    function ownerOf(uint256 tokenId) external view returns (address);
    function balanceOf(address owner) external view returns (uint256);
    function tokenOfOwnerByIndex(address owner, uint256 index) external view returns (uint256);
    function approve(address to, uint256 tokenId) external;
    function getApproved(uint256 tokenId) external view returns (address);
    function factory() external view returns (address);
}

/// @dev Aero's CLGauge, the calls the venue makes (Addendum 27 §1). `deposit(tokenId)` requires the
///      caller to own the NFT and to have approved the gauge; it collects the NFT's fees to the caller,
///      takes the NFT and records `depositBlock`. `withdraw(tokenId)` collects the fees to the caller,
///      then pays the position's emissions — or, when Aero's mint refuses, DEFERS them to
///      `deferredEmissions(caller)` — and returns the NFT (`safeTransferFrom`; the account implements
///      `onERC721Received`). It never reverts on the reward side. `claimEmissions(account, recipient,
///      ids)` must be called by `account` (or an operator it approved), every id must be staked by it,
///      and it also pays the deferred balance; it REVERTS when the mint refuses (Aero's ceiling, or a
///      paused chain). There is no id → depositor view, which is why `ILpVenue.ownedPool` takes the
///      account. Emissions are paid in Aero's AERO; there is no `rewardToken()` view to read it from.
interface ISlipstreamGauge {
    function deposit(uint256 tokenId) external;
    function withdraw(uint256 tokenId) external;
    function claimEmissions(address account, address recipient, uint256[] calldata tokenIds) external;
    function earned(address account, uint256[] calldata tokenIds) external view returns (uint256);
    function stakedValues(address depositor) external view returns (uint256[] memory);
    function stakedContains(address depositor, uint256 tokenId) external view returns (bool);
    function stakedLength(address depositor) external view returns (uint256);
    /// @dev The block `tokenId` was staked at; the early-withdraw window counts from here.
    function depositBlock(uint256 tokenId) external view returns (uint256);
    /// @dev Emissions a `withdraw` could not mint, waiting for `claimEmissions(account, …)`.
    function deferredEmissions(address account) external view returns (uint256);
    function nft() external view returns (address);
    function pool() external view returns (address);
    function voter() external view returns (address);
    /// @dev The factory whose `effectivePenaltyConfig(gauge)` and `emissionCap(gauge)` the venue reads.
    function gaugeFactory() external view returns (address);
}

/// @dev Aero's CLGaugeFactory, three views (Addenda 26 §2, 27 §1). A claim or withdrawal within
///      `minStakeBlocks` of the stake's `depositBlock` forfeits `penaltyRate / 1,000,000` of the
///      position's emissions (read (70, 1,000,000) on the USDC/cbZEC gauge; Aero's Safe may set the window
///      up to 90,000 blocks with no delay). A gauge whose `emissionCap` is 0 pays nothing.
interface ISlipstreamGaugeFactory {
    function effectivePenaltyConfig(address gauge) external view returns (uint256 minStakeBlocks, uint256 penaltyRate);
    function emissionCap(address gauge) external view returns (uint128);
    function isGauge(address gauge) external view returns (bool);
    /// @dev The gas cap of the factory's settle relay to the gauge tape; the relay requires `gasleft()` above it
    ///      (200,000 at blocks 62,668,608 and 65,378,966, selector `0xcf02bc2c`; Addendum 37 §2).
    function clGaugeTapeGasLimit() external view returns (uint256);
}

/// @dev Aero's LeafVoter, the one read the venue makes: whether a gauge is activated. (It has no
///      `isAlive`; that was Aerodrome's Voter.) No path in its source unregisters a gauge (Addendum 27 §1).
interface ISlipstreamVoter {
    function isActivated(address gauge) external view returns (bool);
}

/// @dev `ICLPool` subset over the read-only surface already in `IAerodromeCLPool`: the swap with
///      its callback, and the peripheral pointers Aero's pools expose (`gauge()`, `nft()` and
///      `factory()` answered live on the USDC/cbZEC pool 2026-11-26, Addendum 26 §1).
interface ISlipstreamPool is IAerodromeCLPool {
    /// @notice Exact-input when `amountSpecified > 0`. `sqrtPriceLimitX96` must lie strictly between
    ///         the current price and the tick bound in the swap's direction ("SPL" otherwise). The
    ///         output is sent to `recipient` BEFORE `uniswapV3SwapCallback` is called on
    ///         `msg.sender`, which must then pay the positive delta; the pool checks its balance.
    function swap(
        address recipient,
        bool zeroForOne,
        int256 amountSpecified,
        uint160 sqrtPriceLimitX96,
        bytes calldata data
    ) external returns (int256 amount0, int256 amount1);

    function gauge() external view returns (address);
    function nft() external view returns (address);
    function factory() external view returns (address);
}

/// @dev `ICLSwapCallback` (verified): called on `msg.sender` of `swap`; a positive delta is what
///      the callback must transfer to the pool.
interface ICLSwapCallback {
    function uniswapV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata data) external;
}
