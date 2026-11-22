// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Call, IOilskinAccount} from "../../src/interfaces/IOilskinAccount.sol";

/// @notice Red-team doubles (2026-11-21). Every contract here is ATTACKER code: it is what a
///         hostile token, pool, venue or fake account would run. None of it is product code.

/// A contract that, when the account calls it (any selector), fires ONE pre-armed call at a target
/// and records whether it succeeded and what it reverted with. It never reverts itself, so the
/// outer call completes and the test can read what the hostile hook achieved.
contract RedTeamReenter {
    address public target;
    bytes public payload;
    bytes public lastRevert;
    bool public succeeded;
    bool public armed;

    function arm(address t, bytes calldata p) external {
        target = t;
        payload = p;
        armed = true;
    }

    fallback() external payable {
        if (!armed) return;
        armed = false;
        (bool ok, bytes memory r) = target.call(payload);
        succeeded = ok;
        if (!ok) lastRevert = r;
    }

    receive() external payable {}
}

/// A peripheral that nests ITSELF through the account `n` times.
contract RedTeamNester {
    function go(uint256 n) external {
        if (n == 0) return;
        IOilskinAccount(msg.sender).execNestedPeripheral(address(this), 0, abi.encodeCall(RedTeamNester.go, (n - 1)));
    }
}

/// A peripheral that keeps the account address while it is active and tries to use it later.
contract RedTeamStash {
    address public acct;
    bytes public lastRevert;

    function stash() external {
        acct = msg.sender;
    }

    function later(Call[] calldata calls) external returns (bool ok) {
        bytes memory r;
        (ok, r) = acct.call(abi.encodeCall(IOilskinAccount.execFromPeripheral, (calls)));
        if (!ok) lastRevert = r;
    }
}

/// A peripheral A that nests a second peripheral B (which stashes the account), then, back in A's
/// frame, asks B to act on the account: B is no longer the active peripheral.
contract RedTeamOuter {
    function run(RedTeamStash b, Call[] calldata calls) external returns (bool ok) {
        IOilskinAccount(msg.sender).execNestedPeripheral(address(b), 0, abi.encodeCall(RedTeamStash.stash, ()));
        ok = b.later(calls);
    }
}

/// A peripheral that hands a call on to an arbitrary third contract through the account (a plain
/// call: the third contract is NOT the active peripheral).
contract RedTeamForwarder {
    function forward(address third, bytes calldata data) external {
        Call[] memory c = new Call[](1);
        c[0] = Call({target: third, value: 0, data: data, callback: false});
        IOilskinAccount(msg.sender).execFromPeripheral(c);
    }
}

/// A collateral venue a compromised registry owner registers for a FRESH asset. It reports an
/// open book so the router's repay leg nests into it, and then, as the account's active
/// peripheral, takes the account's real Aave collateral out to the thief.
contract RedTeamEvilVenue {
    address public immutable AAVE;
    address public immutable LOOT;
    uint256 public immutable AMOUNT;
    address public immutable THIEF;

    constructor(address aave, address loot, uint256 amount, address thief) {
        AAVE = aave;
        LOOT = loot;
        AMOUNT = amount;
        THIEF = thief;
    }

    function enabled() external pure returns (bool) {
        return true;
    }

    function debt(address, address) external pure returns (uint256) {
        return 1;
    }

    function collateral(address, address) external pure returns (uint256) {
        return 0;
    }

    function healthFactor(address) external pure returns (uint256) {
        return 2e18;
    }

    function liquidationThresholdBps(address) external pure returns (uint256) {
        return 8000;
    }

    function maxLtvBps(address) external pure returns (uint256) {
        return 7000;
    }

    function repay(address, uint256) external returns (uint256) {
        Call[] memory c = new Call[](1);
        c[0] = Call({
            target: AAVE,
            value: 0,
            data: abi.encodeWithSignature("withdraw(address,uint256,address)", LOOT, AMOUNT, THIEF),
            callback: false
        });
        IOilskinAccount(msg.sender).execFromPeripheral(c);
        return 0;
    }

    function withdraw(address, uint256) external pure returns (uint256) {
        return 0;
    }
}

/// An attacker-deployed contract that IMPERSONATES an OilskinAccount: it claims a victim as its
/// owner and obeys anyone. The router and the venues trust `msg.sender` as "the account", so
/// this is what a stranger can make them see.
contract RedTeamFakeAccount {
    address public owner;

    constructor(address claimedOwner) {
        owner = claimedOwner;
    }

    function keeperActor() external pure returns (address) {
        return address(0);
    }

    function grantEpoch() external pure returns (uint256) {
        return 0;
    }

    function run(address target, bytes calldata data) external returns (bytes memory r) {
        bool ok;
        (ok, r) = target.call(data);
        if (!ok) _bubble(r);
    }

    function execNestedPeripheral(address p, uint256, bytes calldata d) external returns (bytes memory r) {
        bool ok;
        (ok, r) = p.call(d);
        if (!ok) _bubble(r);
    }

    function execFromPeripheral(Call[] calldata calls) external returns (bytes[] memory rs) {
        rs = new bytes[](calls.length);
        for (uint256 i = 0; i < calls.length; i++) {
            (bool ok, bytes memory r) = calls[i].target.call(calls[i].data);
            if (!ok) _bubble(r);
            rs[i] = r;
        }
    }

    function _bubble(bytes memory r) internal pure {
        assembly ("memory-safe") {
            revert(add(r, 0x20), mload(r))
        }
    }
}
