// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Fixture} from "../Fixture.sol";
import {ILpVenue} from "../../src/interfaces/ILpVenue.sol";
import {ISlipstreamGauge, ISlipstreamGaugeFactory} from "../../src/interfaces/ISlipstream.sol";
import {SlipstreamLpVenue} from "../../src/venues/SlipstreamLpVenue.sol";

/// Aero's gauge-factory rule, with the cap a test sets: a settle REQUIRES gasleft() above the factory's
/// clGaugeTapeGasLimit() (VERIFIED-BASE-FACTS Addendum 37 §2). Forwarded to the fixture's own gauge code by
/// delegatecall, so the gauge's storage and behaviour are otherwise unchanged.
contract CappedTapeGauge {
    address immutable impl;
    uint256 immutable tapeGas;

    constructor(address impl_, uint256 tapeGas_) {
        impl = impl_;
        tapeGas = tapeGas_;
    }

    fallback() external payable {
        if (msg.sig == ISlipstreamGauge.deposit.selector) require(gasleft() > tapeGas, "GL");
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

/// @notice Review of RT-20261127-12's fix (9ce993b): the venue kept a tape cap as a gas guard whenever it was below
///         `block.gaslimit` (40,000,000 on Base), but no Base transaction carries more than 16,777,216 gas (EIP-7825,
///         VERIFIED-BASE-FACTS Addendum 33 §1). A cap Aero's Safe set anywhere between what a transaction can deliver
///         to the factory and the block gas limit made every gauge deposit fail 'GL' at every gas limit, and the guard
///         turned each such failure into `StakeGasShort`: every open and increase through the direct venue reverted,
///         where before the fix it went through unstaked. A cap no transaction can meet is no guard: the stake is
///         skipped and reported. A cap a transaction can meet still guards the open.
contract AeroUnmeetableTapeTest is Fixture {
    uint256 constant TX_GAS_CAP = 16_777_216; // EIP-7825, Base since Azul (Addendum 33 §1)

    function _tape(uint256 cap) internal {
        address implCopy = makeAddr("gauge-impl-copy");
        vm.etch(implCopy, address(gaugeCbzec).code);
        vm.etch(address(gaugeCbzec), address(new CappedTapeGauge(implCopy, cap)).code);
        vm.mockCall(
            gaugeCbzec.gaugeFactory(),
            abi.encodeWithSelector(ISlipstreamGaugeFactory.clGaugeTapeGasLimit.selector),
            abi.encode(cap)
        );
    }

    function _openCall(uint256 a0) internal view returns (bytes memory) {
        return abi.encodeWithSignature(
            "execWithCallback(address,uint256,bytes)",
            address(directVenue),
            0,
            abi.encodeCall(ILpVenue.open, (_openParams(POOL_ID_DIRECT, a0, 0, poolCbzecUsdc)))
        );
    }

    function _staked() internal view returns (bool) {
        return gaugeCbzec.stakedValues(address(acct)).length > 0;
    }

    /// The largest transaction Base accepts: the stake is skipped, the open goes through.
    function _assertSkippedAtTxCap(uint256 cap) internal {
        assertGt(block.gaslimit, cap, "setup: the cap sits below the block gas limit, as on Base");
        _tape(cap);
        usdc.mint(address(acct), 10_000e6);
        bytes memory data = _openCall(10_000e6); // reads the pool: built before the prank
        vm.prank(alice);
        (bool ok, bytes memory r) = address(acct).call{gas: TX_GAS_CAP}(data);
        assertTrue(ok, string(abi.encodePacked("a cap no transaction can meet reverted the open: ", r)));
        assertFalse(_staked(), "the gauge refuses every deposit under this cap");
    }

    function test_aCapAboveThePerTransactionCap_skipsTheStake() public {
        _assertSkippedAtTxCap(20_000_000);
    }

    function test_aCapJustBelowThePerTransactionCap_skipsTheStake() public {
        // Below 2^24 but above what reaches the factory once the frames on the way down hold back their 1/64.
        _assertSkippedAtTxCap(16_000_000);
    }

    /// A cap a transaction can meet still guards: at a gas limit too small for it the open reverts
    /// `StakeGasShort` (so an estimator searches higher); at the per-transaction cap it stakes.
    function test_aMeetableLargeCap_stillGuardsTheOpen() public {
        _tape(8_000_000);
        usdc.mint(address(acct), 10_000e6);
        bytes memory data = _openCall(10_000e6); // reads the pool: built before the prank
        uint256 snap = vm.snapshotState();

        vm.prank(alice);
        (bool ok, bytes memory r) = address(acct).call{gas: 6_000_000}(data);
        assertFalse(ok, "a gas limit below the cap mined the open unstaked");
        assertEq(bytes4(r), SlipstreamLpVenue.StakeGasShort.selector, "the open reverts StakeGasShort");

        vm.revertToState(snap);
        vm.prank(alice);
        (ok,) = address(acct).call{gas: TX_GAS_CAP}(data);
        assertTrue(ok, "the open goes through at the per-transaction cap");
        assertTrue(_staked(), "and stakes");
    }
}
