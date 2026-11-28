// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {RedTeamBase} from "../redteam/RedTeamBase.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {StrategyRouter} from "../../src/router/StrategyRouter.sol";

/// A venue that says every account owes it (the registry never lists a DISABLED registration's venue).
contract ClaimsEveryoneOwes {
    function debt(address, address) external pure returns (uint256) {
        return 1e9;
    }

    function collateral(address, address) external pure returns (uint256) {
        return 1;
    }
}

/// @notice Red team RT-20261127-23 (Medium): the no-Base-debt burn rule (Next up 10, 33a8711) gives the registry owner
///         an INSTANT lever around the timelock. `_requireNoBaseDebt` (StrategyRouter.sol:1330-1349) walks every
///         registered asset and reads `REGISTRY.config(asset).venue` — on purpose including a registration still waiting
///         out its delay — and `register` (CollateralRegistry.sol:154-176) adds a DISABLED asset at once with no
///         `_requireListed` check on its venue. One `register(anyToken, junkVenue, feed, false, "")` therefore makes every
///         keeper `closeLpAndBurn` on every account revert `KeeperBurnWithBaseDebt` from that block — the cross-chain
///         loop's Base-to-Solana rescue is off for everyone — and `cancelRegistration` removes the trace as fast. A
///         pending asset cannot hold any position (`activeConfig`/`venueOf` treat it as inactive), so reading it adds no
///         safety. Asserts the SAFE outcome: a pending registration never switches the keeper burn off. Fix: skip an
///         asset whose `activeFrom` is still in the future (or read `venueOf` plus `previousVenues`).
contract RedTeamPendingRegistrationBurnLeverTest is RedTeamBase {
    bytes32 constant RECIPIENT = bytes32(uint256(0xbeef));

    function _ids(uint256 a) internal pure returns (uint256[] memory arr) {
        arr = new uint256[](1);
        arr[0] = a;
    }

    function _burnP(uint256 id) internal view returns (StrategyRouter.BurnParams memory b) {
        b.positionIds = _ids(id);
        b.band = _band(poolWethUsdc, 1000);
        uint256 s = poolWethUsdc.sqrtPriceX96();
        b.swap = StrategyRouter.SwapQuote({
            quotedIn: 1e18,
            quotedOut: Math.mulDiv(Math.mulDiv(1e18, s, 2 ** 96), s, 2 ** 96),
            maxSlippageBps: 200,
            routeData: abi.encode(int24(100))
        });
        b.burnAmount = type(uint256).max;
        b.maxFee = 0;
        b.minFinalityThreshold = 2000;
        b.deadline = block.timestamp + 10 minutes;
    }

    function _lpOnly() internal returns (uint256 id) {
        usdc.mint(address(engine), 1_000_000e6);
        weth.mint(address(engine), 1_000e18);
        usdc.mint(address(acct), 10_000e6);
        StrategyRouter.LpOnlyParams memory p;
        p.usdcAmount = 10_000e6;
        p.poolId = POOL_WETH_USDC;
        p.rangeWidthBps = 1500;
        p.rebalanceDelay = 12 hours;
        p.autoCompound = true;
        p.band = _band(poolWethUsdc, 1000);
        p.deadline = block.timestamp + 10 minutes;
        id = abi.decode(_ownerExec(address(router), abi.encodeCall(StrategyRouter.openLpOnly, (p))), (uint256));
    }

    function _burnGrant() internal {
        _ownerExecPlain(address(router), abi.encodeCall(StrategyRouter.setSolanaRecipient, (RECIPIENT)));
        vm.prank(alice);
        acct.grant(keeper, _perm(address(router), StrategyRouter.closeLpAndBurn.selector, _limits2(address(usdc), 60_000e6, address(weth), 10e18), 0));
    }

    function _keeperBurn(uint256 id) internal returns (bool ok, bytes4 sel) {
        return _keeperTry(keeper, acct, _one(_callP(address(router), abi.encodeCall(StrategyRouter.closeLpAndBurn, (_burnP(id))))));
    }

    function test_control_anLpOnlyLoopAccountsKeeperBurnGoesOut() public {
        uint256 id = _lpOnly();
        _burnGrant();
        (bool ok, bytes4 sel) = _keeperBurn(id);
        assertTrue(ok, string(abi.encodePacked("harness: refused ", sel)));
    }

    function test_aPendingRegistrationOfAJunkVenue_neverSwitchesTheKeeperBurnOff() public {
        uint256 id = _lpOnly();
        _burnGrant();
        // the registry owner's one instant action: no timelock, no listing check for a disabled registration
        address junk = address(new ClaimsEveryoneOwes());
        vm.prank(registryOwner);
        registry.register(address(aero), junk, makeAddr("feed-junk"), false, "");
        assertGt(registry.activeFrom(address(aero)), block.timestamp, "harness: the registration is still pending");
        assertEq(aaveVenue.debt(address(acct), address(usdc)), 0, "harness: the account owes nothing on Base");
        (bool ok, bytes4 sel) = _keeperBurn(id);
        assertTrue(ok, "a registration still waiting out its delay switched off every account's keeper burn (KeeperBurnWithBaseDebt)");
        sel;
    }
}
