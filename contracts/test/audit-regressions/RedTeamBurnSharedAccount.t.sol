// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {RedTeamBase} from "../redteam/RedTeamBase.sol";
import {Call} from "../../src/interfaces/IOilskinAccount.sol";
import {StrategyRouter} from "../../src/router/StrategyRouter.sol";

/// @notice Red team RT-20261127-4 (Medium): the cross-chain rung burns the LP that backs a Base loan.
///         One EVM owner has ONE OilskinAccount (OilskinAccountFactory salt = keccak(owner)), so the loop's Base
///         account is also the account the Base wizard opens leveraged positions in. `closeLpAndBurn`
///         (StrategyRouter.sol:637-680) closes whatever ids the keeper names and burns the USDC to Solana with no
///         check that this account still owes on Base, and the agent's `planBurn` (agent/src/dispatch/policy.ts:312-370)
///         names every LP id `readLpState` lists, the leveraged open's included. The Base keeper's only remedy for
///         that loan is LP proceeds or idle USDC (a keeper never withdraws collateral), so after the burn the Base
///         loan is unprotected. Asserts the SAFE outcome: a keeper's burn never closes LP backing a debt the account
///         still owes on Base — it is refused, or the debt is repaid first.
contract RedTeamBurnSharedAccountTest is RedTeamBase {
    bytes32 constant SOLANA_USDC_ATA = 0x2222222222222222222222222222222222222222222222222222222222222222;

    function setUp() public override {
        super.setUp();
        usdc.mint(address(engine), 1_000_000e6);
        weth.mint(address(engine), 1_000e18);
    }

    function _openLeveraged() internal returns (uint256 id) {
        StrategyRouter.OpenParams memory p;
        p.collateralAsset = address(cbbtc);
        p.collateralAmount = COLLATERAL;
        p.permit = StrategyRouter.Permit2Pull({
            nonce: 1,
            deadline: block.timestamp + 10 minutes,
            signature: _signPermit(address(cbbtc), COLLATERAL, 1, block.timestamp + 10 minutes, address(acct))
        });
        p.borrowAmount = 30_000e6;
        p.poolId = POOL_WETH_USDC;
        p.rangeWidthBps = 1500;
        p.rebalanceDelay = 12 hours;
        p.autoCompound = true;
        p.band = _band(poolWethUsdc, 1000);
        p.deadline = block.timestamp + 10 minutes;
        (id,) = abi.decode(_ownerExec(address(router), abi.encodeCall(StrategyRouter.openLeveragedLp, (p))), (uint256, uint256));
    }

    function _burnParams(uint256 id) internal view returns (StrategyRouter.BurnParams memory b) {
        uint256[] memory ids = new uint256[](1);
        ids[0] = id;
        b.positionIds = ids;
        b.band = _band(poolWethUsdc, 1000);
        // A real quote at the mock router's live rate (1 WETH = 2,453.45 USDC), 1 % tolerance — as StrategyRouterCrossChain.t.sol.
        b.swap = StrategyRouter.SwapQuote({quotedIn: 1e18, quotedOut: 2453_450000, maxSlippageBps: 100, routeData: abi.encode(int24(100))});
        b.burnAmount = type(uint256).max; // what planBurn sends (policy.ts: burnAmount = MAX_UINT256)
        b.maxFee = 0;
        b.minFinalityThreshold = 2000;
        b.deadline = block.timestamp + 10 minutes;
    }

    function test_keeperBurn_neverClosesTheLpBackingABaseLoanOnTheSameAccount() public {
        // The Base book: cbBTC on Aave, 30,000 USDC borrowed into a WETH/USDC LP (the Base wizard's open).
        uint256 id = _openLeveraged();
        uint256 debtBefore = aaveVenue.debt(address(acct), address(usdc));
        assertGt(debtBefore, 0, "harness: the account owes USDC on Base");
        // The cross-chain loop on the same account: the owner records the Solana recipient and grants the burn.
        _ownerExecPlain(address(router), abi.encodeCall(StrategyRouter.setSolanaRecipient, (SOLANA_USDC_ATA)));
        vm.prank(alice);
        acct.grant(keeper, _perm(address(router), StrategyRouter.closeLpAndBurn.selector, _limits2(address(usdc), 1_000_000e6, address(weth), 1_000e18), 0));

        // A Solana rung asks for a crossing: the keeper names the account's LP ids, as planBurn does.
        Call[] memory calls = _one(_callP(address(router), abi.encodeCall(StrategyRouter.closeLpAndBurn, (_burnParams(id)))));
        uint256 burnsBefore = cctpMessenger.burnCount();
        vm.prank(keeper);
        bool ok;
        try acct.execAsKeeper(calls) {
            ok = true;
        } catch {
            ok = false;
        }
        if (ok) {
            assertGt(cctpMessenger.burnCount(), burnsBefore, "harness: the burn went out");
            assertLt(
                aaveVenue.debt(address(acct), address(usdc)),
                debtBefore,
                "the keeper burned the LP backing this account's Base loan to Solana: the Base debt is untouched and the Base keeper's only remedy (the LP) is gone"
            );
        }
    }
}
