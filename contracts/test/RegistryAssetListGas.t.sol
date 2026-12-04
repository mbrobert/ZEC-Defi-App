// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// Next up 90 — measurement, not a fix. After bootstrap the registry owner can `register` any number of disabled
/// assets at once (no cap, no listing check when disabled), and every caller that walks `REGISTRY.assets()` pays for each
/// entry: the keeper's burn guard and — since Next up 36 (`_walkAccount`) — every open and every owner unwind that
/// re-records the entry HF. This measures the marginal gas per junk entry on an OWNER UNWIND (a partial repay, which
/// re-records), for entries still pending their timelock (`venueOf` reads 0) and once active (each venue then read), and
/// prints how many fit under Base's per-transaction gas limit (2^24 = 16,777,216 since Azul, VERIFIED-BASE-FACTS
/// Addendum 33). The cap itself is the founder's number. Local mocks: real-chain venue reads cost more.

import {console2} from "forge-std/console2.sol";
import {RedTeamBase} from "./redteam/RedTeamBase.sol";
import {StrategyRouter} from "../src/router/StrategyRouter.sol";
import {MockERC20} from "./mocks/MockERC20.sol";

contract RegistryAssetListGasTest is RedTeamBase {
    uint256 constant BASE_TX_GAS_LIMIT = 16_777_216;

    function _junk(uint256 n, address venue_) internal {
        vm.pauseGasMetering();
        for (uint256 i = 0; i < n; i++) {
            MockERC20 t = new MockERC20("Junk", "JNK", 18);
            vm.prank(registryOwner);
            registry.register(address(t), venue_, address(0xBEEF), false, "");
        }
        vm.resumeGasMetering();
    }

    function _ownerRepayGas() internal returns (uint256 used) {
        StrategyRouter.UnwindParams memory u = _unwindP(address(cbbtc), new uint256[](0), 1e6, 0);
        bytes memory data = abi.encodeCall(StrategyRouter.unwind, (u));
        vm.roll(block.number + 1);
        vm.prank(alice);
        uint256 g = gasleft();
        acct.execWithCallback(address(router), 0, data);
        used = g - gasleft();
    }

    function _run(uint256 n, bool activate, address venue_) internal returns (uint256) {
        _openBorrowOnly(0);
        _junk(n, venue_);
        if (activate) vm.warp(block.timestamp + REGISTRY_TIMELOCK + 1);
        assertEq(registry.assets().length, 3 + n, "setup: the junk entries are listed");
        return _ownerRepayGas();
    }

    function _report(string memory label, uint256 base, uint256 big, uint256 n) internal pure {
        uint256 per = (big - base) / n;
        console2.log(label);
        console2.log("  owner unwind gas, no junk / with junk:", base, big);
        console2.log("  marginal gas per junk entry:", per);
        console2.log("  junk entries until the unwind exceeds 2^24:", (BASE_TX_GAS_LIMIT - base) / per);
    }

    function test_measure_pendingJunk() public {
        uint256 snap = vm.snapshotState();
        uint256 base = _run(0, false, address(aaveVenue));
        vm.revertToState(snap);
        uint256 big = _run(300, false, address(aaveVenue));
        _report("pending junk (venueOf reads 0):", base, big, 300);
    }

    function test_measure_activeJunk_onARealVenue() public {
        uint256 snap = vm.snapshotState();
        uint256 base = _run(0, true, address(aaveVenue));
        vm.revertToState(snap);
        uint256 big = _run(300, true, address(aaveVenue));
        _report("active junk, venue = the Aave venue (two views each):", base, big, 300);
    }

    function test_measure_registerAndCancelCost() public {
        _junk(300, address(aaveVenue));
        MockERC20 t = new MockERC20("One", "ONE", 18);
        vm.prank(registryOwner);
        uint256 g = gasleft();
        registry.register(address(t), address(aaveVenue), address(0xBEEF), false, "");
        uint256 reg = g - gasleft();
        vm.prank(registryOwner);
        g = gasleft();
        registry.cancelRegistration(address(t));
        uint256 cancel = g - gasleft();
        console2.log("register one more at n = 303:", reg);
        console2.log("cancel the last of n = 304 (O(n) scan):", cancel);
    }
}
