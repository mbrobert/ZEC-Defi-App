// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Fixture} from "../Fixture.sol";
import {ILpVenue} from "../../src/interfaces/ILpVenue.sol";
import {ISlipstreamGauge} from "../../src/interfaces/ISlipstream.sol";

/// Spends a little gas, as Aero's gauge tape does on every settle.
contract Tape {
    uint256 public n;

    fallback() external {
        n += 1;
    }
}

/// Aero's rule (VERIFIED-BASE-FACTS Addendum 26 §3): the gauge factory relays each settle to a "gauge tape" in a
/// call capped at clGaugeTapeGasLimit() = 200,000 and REQUIRES gasleft() above that cap. Forwarded to the fixture's
/// own gauge code by delegatecall, so the gauge's storage and behaviour are otherwise unchanged.
contract TapedGauge {
    address immutable impl;
    address immutable tape;
    uint256 constant TAPE_GAS = 200_000;

    constructor(address impl_, address tape_) {
        impl = impl_;
        tape = tape_;
    }

    fallback() external payable {
        bytes4 s = msg.sig;
        if (s == ISlipstreamGauge.deposit.selector || s == ISlipstreamGauge.withdraw.selector || s == ISlipstreamGauge.claimEmissions.selector) {
            require(gasleft() > TAPE_GAS, "gauge tape: not enough gas");
            (bool t,) = tape.call{gas: TAPE_GAS}("");
            t;
        }
        address i = impl;
        assembly {
            calldatacopy(0, 0, calldatasize())
            let ok := delegatecall(gas(), i, 0, calldatasize(), 0, 0)
            returndatacopy(0, 0, returndatasize())
            switch ok
            case 0 { revert(0, returndatasize()) }
            default { return(0, returndatasize()) }
        }
    }
}

/// @notice Red team RT-20261127-12 (Low): the direct venue wraps the gauge stake in try/catch with no gas floor
///         (SlipstreamLpVenue.sol `_stake` :709-715 → StakeSkipped; claim → `_tryCollectOne` :744-748 → ClaimRefused).
///         Aero's settle requires gasleft() > 200,000 inside the gauge, a REVERT the venue catches, so a transaction
///         sent with a gas limit a little above what the successful path used still SUCCEEDS — with the stake
///         skipped. eth_estimateGas searches for the lowest limit that does not revert, so it can land there: the
///         open mines unstaked and earns no AERO for its life (no re-stake entry point). SnuggleLpVenue guards the
///         same shape with PROBE_GAS_FLOOR (SnuggleLpVenue.sol:88/:419); this venue has none.
///         Whether Aero's DEPOSIT settles (as withdraw and claimEmissions do) is to be confirmed on the Aero fork;
///         the TapedGauge applies the rule to all three. Asserts the SAFE outcome: at a gas limit an estimator can
///         return, the open either reverts (so the estimator searches higher) or stakes.
contract RedTeamAeroGasStarvedStakeTest is Fixture {
    function setUp() public override {
        super.setUp();
        address implCopy = makeAddr("gauge-impl-copy");
        vm.etch(implCopy, address(gaugeCbzec).code);
        TapedGauge taped = new TapedGauge(implCopy, address(new Tape()));
        vm.etch(address(gaugeCbzec), address(taped).code);
    }

    function _openCall(uint256 a0) internal view returns (bytes memory) {
        return abi.encodeWithSignature(
            "execWithCallback(address,uint256,bytes)", address(directVenue), 0, abi.encodeCall(ILpVenue.open, (_openParams(POOL_ID_DIRECT, a0, 0, poolCbzecUsdc)))
        );
    }

    function _staked() internal view returns (bool) {
        uint256[] memory s = gaugeCbzec.stakedValues(address(acct));
        return s.length > 0;
    }

    function test_atAnEstimatorsGasLimit_theOpenRevertsOrStakes() public {
        usdc.mint(address(acct), 10_000e6);
        bytes memory data = _openCall(10_000e6);
        uint256 snap = vm.snapshotState();

        // Control: with plenty of gas the open stakes (the harness and the TapedGauge are sound).
        vm.prank(alice);
        uint256 g0 = gasleft();
        (bool ok,) = address(acct).call(data);
        uint256 used = g0 - gasleft();
        assertTrue(ok, "harness: the open succeeds with plenty of gas");
        assertTrue(_staked(), "harness: with plenty of gas the position is staked");

        // What eth_estimateGas converges to: the successful path's own use, plus geth's 64/63 optimism and its 1.5 %
        // stop tolerance — far less than the 200,000 the tape demands as headroom.
        vm.revertToState(snap);
        uint256 limit = (used * 64) / 63 + (used * 15) / 1000;
        vm.prank(alice);
        (ok,) = address(acct).call{gas: limit}(data);
        if (ok) {
            assertTrue(_staked(), "at an estimate-sized gas limit the open SUCCEEDED with the stake skipped: the position earns no AERO for its life");
        }
    }
}
