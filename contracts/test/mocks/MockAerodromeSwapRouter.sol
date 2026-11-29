// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {MOCK_SWAP_FACTORY} from "./MockCLPool.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IAerodromeSwapRouter} from "../../src/interfaces/IAerodromeSwapRouter.sol";

/// @notice Slipstream SwapRouter double: fixed-rate `exactInputSingle`, pulls tokenIn from
///         msg.sender, pays `recipient`, honours deadline and amountOutMinimum. Must be funded with
///         tokenOut by the test.
contract MockAerodromeSwapRouter is IAerodromeSwapRouter {
    using SafeERC20 for IERC20;

    error Expired();
    error TooLittleReceived();
    error NoRate();

    struct Rate {
        uint256 num;
        uint256 den;
    }

    mapping(address => mapping(address => Rate)) public rates;
    /// @dev Basis points of `amountOut` the router RETURNS but does not PAY — a router that lies
    ///      about what it delivered (wave 3, W3-LOW-6). The verified SwapRouter does not; a floor
    ///      checked on a return value would not know.
    uint256 public shortPayBps;
    /// @dev When set, a fill under `amountOutMinimum` reverts exactly as the verified Slipstream SwapRouter
    ///      does on Base — `Error("Too little received")` (VERIFIED-BASE-FACTS Addendum 28, read 2026-11-26) —
    ///      instead of this mock's own `TooLittleReceived()`.
    bool public realRevert;
    /// @dev What `factory()` answers (the deploy's Next up 11 check); the verified router's is the CLFactory.
    address public factory = MOCK_SWAP_FACTORY;

    function setFactory(address f) external {
        factory = f;
    }

    function setRealRevert(bool on) external {
        realRevert = on;
    }

    function setRate(address tokenIn, address tokenOut, uint256 num, uint256 den) external {
        rates[tokenIn][tokenOut] = Rate(num, den);
    }

    function setShortPayBps(uint256 bps) external {
        shortPayBps = bps;
    }

    function quote(address tokenIn, address tokenOut, uint256 amountIn) public view returns (uint256) {
        Rate memory r = rates[tokenIn][tokenOut];
        if (r.den == 0) revert NoRate();
        return (amountIn * r.num) / r.den;
    }

    function exactInputSingle(ExactInputSingleParams calldata p)
        external
        payable
        returns (uint256 amountOut)
    {
        if (block.timestamp > p.deadline) revert Expired();
        amountOut = quote(p.tokenIn, p.tokenOut, p.amountIn);
        if (amountOut < p.amountOutMinimum) {
            if (realRevert) revert("Too little received");
            revert TooLittleReceived();
        }
        IERC20(p.tokenIn).safeTransferFrom(msg.sender, address(this), p.amountIn);
        IERC20(p.tokenOut).safeTransfer(p.recipient, amountOut - (amountOut * shortPayBps) / 10_000);
    }
}
