// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {HyperliquidPerpVenue} from "../../src/venues/HyperliquidPerpVenue.sol";
import {PerpVenueRig} from "./PerpEntryLifetime.t.sol";

/// @notice AUDIT-2026-11-22 SC-1 (Medium). Every owner gate on the perps venue reads HyperCore through the
///         precompiles, and an action sent through CoreWriter lands later — so within one block the reads cannot
///         see an `open` just sent. An `open` at the floor followed by `withdrawToEvm` in the same block took the
///         flat branch (no distance check, no reserve check) and sent both: a 10× short at HF 1.05 with the
///         reserve gone, while the record said 1.75. Two `open`s did twice the notional on the same balance. One
///         HyperCore-moving owner action per account per block now; the second is refused by name.
contract PerpOneOwnerActionPerBlockRegressionTest is PerpVenueRig {
    uint64 constant MARK = 10_000_000; // 1000.0000
    uint64 constant SZ = 1_000; // 10 ZEC: $10,000
    // the floor exactly at the worst fill the 50 bp band allows (SC-2): $5,000 (d 4285 on $10,000) plus
    // ceil($10,000 x 50 / 10^4) = $50
    int64 constant A = 5_050_000_000;

    function _sameBlock(bytes memory data) internal returns (bool ok, bytes memory ret) {
        vm.prank(alice);
        (ok, ret) = address(acct).call(abi.encodeWithSignature("execWithCallback(address,uint256,bytes)", address(venue), 0, data));
    }

    function _openParams() internal view returns (bytes memory) {
        return abi.encodeCall(HyperliquidPerpVenue.open, (HyperliquidPerpVenue.OpenParams({sz: SZ, maxSlippageBps: 50, deadline: uint40(block.timestamp + 600)})));
    }

    function test_SC1_openThenWithdrawInOneBlock_theWithdrawIsRefused() public {
        _scene(MARK, 0, A);
        _spot(10_000e6);
        bytes memory openCall = _openParams();
        bytes memory withdraw = abi.encodeCall(HyperliquidPerpVenue.withdrawToEvm, (4_000e6, 0));
        (bool ok,) = _sameBlock(openCall);
        assertTrue(ok, "the open itself goes through");
        uint256 sent = coreWriter.count();
        (ok,) = _sameBlock(withdraw);
        assertFalse(ok, "before SC-1 the withdraw read the account as flat and sent 4,000 of the margin away");
        assertEq(coreWriter.count(), sent, "nothing more reached HyperCore");
        assertEq(venue.lastOwnerActionBlock(address(acct)), block.number);
    }

    function test_SC1_twoOpensInOneBlock_theSecondIsRefused() public {
        _scene(MARK, 0, A);
        _spot(10_000e6);
        bytes memory openCall = _openParams();
        (bool ok,) = _sameBlock(openCall);
        assertTrue(ok);
        (bool ok2, bytes memory ret) = _sameBlock(openCall);
        assertFalse(ok2, "twice the notional on one balance");
        assertEq(bytes4(ret), HyperliquidPerpVenue.OwnerActionPendingThisBlock.selector);
    }

    function test_SC1_theNextBlockIsAllowed_andTheKeeperIsNotBlocked() public {
        _scene(MARK, 0, A);
        _spot(10_000e6);
        bytes memory openCall = _openParams();
        (bool ok,) = _sameBlock(openCall);
        assertTrue(ok);
        _scene(MARK, -int64(SZ), A);
        vm.roll(block.number + 1);
        (ok,) = _sameBlock(abi.encodeCall(HyperliquidPerpVenue.addMargin, (100e6)));
        assertTrue(ok, "a later block reads the world the open made");
    }
}
