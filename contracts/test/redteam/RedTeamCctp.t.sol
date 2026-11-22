// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {RedTeamBase} from "./RedTeamBase.sol";
import {OilskinAccountFactory} from "../../src/account/OilskinAccountFactory.sol";
import {StrategyRouter} from "../../src/router/StrategyRouter.sol";
import {ILpVenue, PriceBand} from "../../src/interfaces/ILpVenue.sol";
import {ISwapAdapter} from "../../src/interfaces/ISwapAdapter.sol";
import {IPermit2} from "../../src/interfaces/IPermit2.sol";
import {ITokenMessengerV2} from "../../src/interfaces/ICctpV2.sol";

/// @notice Red team 2026-11-21, theme 4: the CCTP burn rails (Solana and HyperEVM).
contract RedTeamCctpTest is RedTeamBase {
    bytes32 constant RECIPIENT = bytes32(uint256(0x50a1));

    function setUp() public override {
        super.setUp();
        usdc.mint(address(acct), 50_000e6);
    }

    function _burnP(uint256 amount, uint256 maxFee) internal view returns (StrategyRouter.BurnParams memory p) {
        p.positionIds = new uint256[](0);
        p.band = PriceBand({minSqrtPriceX96: 0, maxSqrtPriceX96: 0});
        p.burnAmount = amount;
        p.maxFee = maxFee;
        p.minFinalityThreshold = 2000;
        p.deadline = block.timestamp + 10 minutes;
    }

    function _ownerBurnSel(StrategyRouter.BurnParams memory p) internal returns (bytes4 s) {
        vm.prank(alice);
        try acct.execWithCallback(address(router), 0, abi.encodeCall(StrategyRouter.closeLpAndBurn, (p))) {
            s = bytes4(0);
        } catch (bytes memory r) {
            s = _sel(r);
        }
    }

    function _setRecipient() internal {
        _ownerExecPlain(address(router), abi.encodeCall(StrategyRouter.setSolanaRecipient, (RECIPIENT)));
    }

    function test_burn_withoutRecipient_refused() public {
        assertEq(_ownerBurnSel(_burnP(1_000e6, 0)), StrategyRouter.NoSolanaRecipient.selector);
    }

    function test_burn_feeOneUnitAboveTheOnePercentCap_refused() public {
        _setRecipient();
        assertEq(_ownerBurnSel(_burnP(10_000e6, 100e6 + 1)), StrategyRouter.MaxFeeTooLarge.selector);
    }

    function test_burn_dustAmountCannotCarryAnyFee() public {
        _setRecipient();
        // 99 units: cap rounds to 0, so maxFee 1 (which is < amount) is still refused
        assertEq(_ownerBurnSel(_burnP(99, 1)), StrategyRouter.MaxFeeTooLarge.selector);
    }

    function test_burn_moreThanHeld_refused() public {
        _setRecipient();
        assertEq(_ownerBurnSel(_burnP(50_000e6 + 1, 0)), StrategyRouter.UsdcShort.selector);
    }

    function test_stranger_setSolanaRecipient_onlyWritesItsOwnSlot() public {
        _setRecipient();
        vm.prank(mallory);
        router.setSolanaRecipient(bytes32(uint256(0xbad)));
        assertEq(router.solanaRecipient(address(acct)), RECIPIENT);
    }

    function test_keeperBurn_goesOnlyToTheRecordedRecipient_andLeavesNoAllowance() public {
        _setRecipient();
        _routerGrant(StrategyRouter.closeLpAndBurn.selector, 5_000e6);
        uint256 before = usdc.balanceOf(address(acct));
        vm.prank(keeper);
        acct.execAsKeeper(_one(_callP(address(router), abi.encodeCall(StrategyRouter.closeLpAndBurn, (_burnP(5_000e6, 0))))));
        assertEq(usdc.balanceOf(address(acct)), before - 5_000e6);
        assertEq(usdc.allowance(address(acct), address(cctpMessenger)), 0, "no standing allowance for the messenger");
        assertEq(usdc.balanceOf(keeper), 0);
        // and a second burn the same day is over the grant's USDC budget
        (bool ok,) = _keeperTry(keeper, acct, _one(_callP(address(router), abi.encodeCall(StrategyRouter.closeLpAndBurn, (_burnP(1e6, 0))))));
        assertFalse(ok);
    }

    function test_keeperBurnMax_isStillBoundedByTheBudget() public {
        _setRecipient();
        _routerGrant(StrategyRouter.closeLpAndBurn.selector, 5_000e6);
        (bool ok, bytes4 s) = _keeperTry(keeper, acct, _one(_callP(address(router), abi.encodeCall(StrategyRouter.closeLpAndBurn, (_burnP(type(uint256).max, 0))))));
        assertFalse(ok);
        assertEq(s, bytes4(keccak256("TokenBudgetExceeded(address,uint256,uint256)")));
        assertEq(usdc.balanceOf(address(acct)), 50_000e6);
    }

    function test_perpRecipient_foreignHyperEvmAccount_refusedByDerivation() public {
        OilskinAccountFactory perpFactory = new OilskinAccountFactory(address(permit2));
        StrategyRouter checked = new StrategyRouter(
            registry,
            lpVenue,
            swapAdapter,
            IPermit2(address(permit2)),
            address(usdc),
            ILpVenue(address(directVenue)),
            ISwapAdapter(address(poolSwapAdapter)),
            ITokenMessengerV2(address(cctpMessenger)),
            CCTP_DOMAIN_SOLANA,
            CCTP_DOMAIN_HYPEREVM,
            address(perpFactory),
            perpFactory.IMPLEMENTATION()
        );
        address attackers = perpFactory.accountOf(mallory);
        vm.prank(alice);
        try acct.exec(address(checked), 0, abi.encodeCall(StrategyRouter.setPerpRecipient, (attackers))) {
            fail();
        } catch (bytes memory r) {
            assertEq(_sel(r), StrategyRouter.PerpRecipientMismatch.selector);
        }
        // alice's own derivation is accepted
        _ownerExecPlain(address(checked), abi.encodeCall(StrategyRouter.setPerpRecipient, (perpFactory.accountOf(alice))));
        assertEq(checked.perpRecipient(address(acct)), perpFactory.accountOf(alice));
    }

    function test_burnToPerp_withoutRecipient_refused() public {
        StrategyRouter.BurnToPerpParams memory p =
            StrategyRouter.BurnToPerpParams({amount: 1_000e6, maxFee: 0, minFinalityThreshold: 2000, deadline: block.timestamp + 1 hours});
        vm.prank(alice);
        try acct.execWithCallback(address(router), 0, abi.encodeCall(StrategyRouter.burnToPerp, (p))) {
            fail();
        } catch (bytes memory r) {
            assertEq(_sel(r), StrategyRouter.NoPerpRecipient.selector);
        }
    }

    function test_burn_expiredDeadline_refused() public {
        _setRecipient();
        StrategyRouter.BurnParams memory p = _burnP(1_000e6, 0);
        p.deadline = block.timestamp - 1;
        assertEq(_ownerBurnSel(p), StrategyRouter.Expired.selector);
    }
}
