// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice A Chainlink L2 Sequencer Uptime Feed double. `answer` 0 = up, 1 = down; `startedAt` is when
///         the status last changed (0 = an uninitialised feed, per Chainlink's documentation).
contract MockSequencerUptimeFeed {
    uint8 public constant decimals = 0;
    string public constant description = "L2 Sequencer Uptime Status Feed";

    int256 public answer;
    uint256 public startedAt;

    function setStatus(int256 answer_, uint256 startedAt_) external {
        answer = answer_;
        startedAt = startedAt_;
    }

    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
        return (1, answer, startedAt, startedAt, 1);
    }
}
