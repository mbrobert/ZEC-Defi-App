// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {RedTeamBase} from "../redteam/RedTeamBase.sol";
import {TestERC1155} from "../mocks/TestPeripherals.sol";
import {OilskinAccount} from "../../src/account/OilskinAccount.sol";
import {Call, Permission} from "../../src/interfaces/IOilskinAccount.sol";
import {ILpVenue, LpOpenParams} from "../../src/interfaces/ILpVenue.sol";
import {ISlipstreamGauge, ISlipstreamNpm} from "../../src/interfaces/ISlipstream.sol";
import {StrategyRouter} from "../../src/router/StrategyRouter.sol";
import {exitVenuesHash} from "../ExitVenuesHash.sol";

/// @notice RT-20261129-60, red team pass 13 (Suspected): the account's keeper path refused the lending calls, the batch
///         shapes and Aave's position manager, but still let through, uncharged, every call that moves or hands out the
///         account's NFTs — the Slipstream positions the LP leg mints into it — and the position manager's own payout:
///         ERC-721 `setApprovalForAll` (`0xa22cb465`, which is also ERC-1155's), both ERC-721 `safeTransferFrom`
///         overloads (`0x42842e0e`, `0xb88d4fde`), ERC-1155 `safeTransferFrom` (`0xf242432a`) and
///         `safeBatchTransferFrom` (`0x2eb2c2d6`), and the NPM's `collect` (`0xfc6f7865`) to any recipient, after a
///         `decreaseLiquidity` (`0x0c49ccbe`) that needs no approval at all. Its siblings on Aero's gauge pay the account's
///         emissions (`claimEmissions`, `0x09902477`, and its two-argument form `0x8ed86282`; review W11-R1), make
///         another key a standing claim operator (`approveForClaim`, `0x78273aca`; review W11-R2), pay a referral
///         balance (`claimReferralEmissions`, `0xc6da7f73`) or stake its NFT for another depositor (`depositFor`,
///         `0x36efd16f`). Every selector above is read from the live NPM `0x4857DB576eE0e45F10525eC59527BfD10beeC60b` and
///         the CLGauge implementation `0x89E91A960154b1ed6c093039a8F0725ab67D14E0` (Base, block 65,768,736, 2026-12-03).
///         No Oilskin grant is on any of them (the keeper holds `StrategyRouter.unwind`, `closeLpAndBurn` and the perp
///         venue's `protect`); a phished or tampered grant screen is the start the row assumes.
///         Fix: the NFT movers and approvals are refused on the keeper path whatever the target (`UnbudgetableSelector`),
///         and so is the gauge's `approveForClaim`; the NPM's `collect` and the gauge's `claimEmissions` (both forms),
///         `claimReferralEmissions` and `depositFor` pass only when they pay or credit the account. The
///         venue's own close — `decreaseLiquidity` → `collect` to the account → `burn`, run by the keeper's router
///         unwind — still works, and the owner path is untouched.
/// @notice The claim surface of Aero's CLGauge (implementation 0x89E91A960154b1ed6c093039a8F0725ab67D14E0, Sourcify
///         source `contracts/gauge/Gauge.sol` / `CLGauge.sol`, read 2026-12-03), require-and-pay logic only:
///         `claimEmissions(account, recipient)` (0x8ed86282) pays all of `account`'s staked and deferred emissions to
///         `recipient` when the caller is `account` or a claim operator it approved; `approveForClaim(operator, ok)`
///         (0x78273aca) sets that standing operator; `claimReferralEmissions(referral, recipient)` (0xc6da7f73) pays a
///         referral's deferred emissions to `recipient` under the same rule.
contract MockGaugeClaims {
    IERC20 public immutable REWARD;
    mapping(address => mapping(address => bool)) public approvedForClaim;
    mapping(address => uint256) public owed;
    mapping(address => uint256) public deferredReferralEmissions;

    constructor(IERC20 reward) {
        REWARD = reward;
    }

    function setOwed(address account, uint256 a) external {
        owed[account] = a;
    }

    function setReferralOwed(address referral, uint256 a) external {
        deferredReferralEmissions[referral] = a;
    }

    function approveForClaim(address operator, bool approved) external {
        require(operator != address(0), "ZA");
        approvedForClaim[msg.sender][operator] = approved;
    }

    function claimEmissions(address account, address recipient) external {
        require(msg.sender == account || approvedForClaim[account][msg.sender], "NA");
        uint256 a = owed[account];
        delete owed[account];
        if (a != 0) REWARD.transfer(recipient, a);
    }

    function claimReferralEmissions(address referral, address recipient) external {
        require(msg.sender == referral || approvedForClaim[referral][msg.sender], "NA");
        require(recipient != address(0), "ZA");
        uint256 a = deferredReferralEmissions[referral];
        delete deferredReferralEmissions[referral];
        if (a != 0) REWARD.transfer(recipient, a);
    }
}

contract KeeperNftGrantTest is RedTeamBase {
    uint256 constant Q96 = 2 ** 96;
    uint256 constant PIPS = 1_000_000;
    uint256 constant DEPOSIT = 10_000e6;

    /// A position the venue opened and staked in the gauge.
    function _openStaked() internal returns (uint256 id) {
        usdc.mint(address(acct), DEPOSIT);
        LpOpenParams memory p = _openParams(POOL_ID_DIRECT, DEPOSIT, 0, poolCbzecUsdc);
        id = abi.decode(_ownerExec(address(directVenue), abi.encodeCall(ILpVenue.open, (p))), (uint256));
        assertTrue(gaugeCbzec.stakedContains(address(acct), id), "setup: the venue staked the position");
    }

    /// A position the account holds itself: opened by the venue, then unstaked by the owner.
    function _openHeld() internal returns (uint256 id) {
        id = _openStaked();
        _ownerExecPlain(address(gaugeCbzec), abi.encodeCall(ISlipstreamGauge.withdraw, (id)));
        assertEq(npmCbzec.ownerOf(id), address(acct), "setup: the account holds the NFT");
    }

    function _liquidity(uint256 id) internal view returns (uint128 l) {
        (,,,,,,, l,,,,) = npmCbzec.positions(id);
    }

    function _grantRaw(address target, bytes4 sel) internal {
        vm.prank(alice);
        acct.grant(keeper, _permPlain(target, sel, _limits1(address(usdc), 1), 0));
    }

    function _refused(address target, bytes memory data, string memory what) internal {
        _grantRaw(target, bytes4(data));
        (bool ok, bytes4 sel) = _keeperTry(keeper, acct, _one(_call(target, data)));
        assertFalse(ok, what);
        assertEq(sel, OilskinAccount.UnbudgetableSelector.selector, what);
    }

    function _ids(uint256 id) internal pure returns (uint256[] memory a) {
        a = new uint256[](1);
        a[0] = id;
    }

    function _collect(uint256 id, address recipient) internal pure returns (bytes memory) {
        return abi.encodeCall(
            ISlipstreamNpm.collect,
            (ISlipstreamNpm.CollectParams({tokenId: id, recipient: recipient, amount0Max: type(uint128).max, amount1Max: type(uint128).max}))
        );
    }

    function _decrease(uint256 id) internal view returns (bytes memory) {
        return abi.encodeCall(
            ISlipstreamNpm.decreaseLiquidity,
            (ISlipstreamNpm.DecreaseLiquidityParams({tokenId: id, liquidity: _liquidity(id), amount0Min: 0, amount1Min: 0, deadline: block.timestamp}))
        );
    }

    // ------------------------------------------------------------------ ERC-721

    function test_RT60_keeperCannotApproveAnOperatorForTheAccountsNfts() public {
        _openHeld();
        _refused(address(npmCbzec), abi.encodeWithSignature("setApprovalForAll(address,bool)", keeper, true), "ERC-721 setApprovalForAll");
        assertFalse(npmCbzec.isApprovedForAll(address(acct), keeper), "the keeper is no operator of the account's NFTs");
    }

    function test_RT60_keeperCannotSafeTransferTheAccountsNft() public {
        uint256 id = _openHeld();
        _refused(
            address(npmCbzec),
            abi.encodeWithSignature("safeTransferFrom(address,address,uint256)", address(acct), keeper, id),
            "ERC-721 safeTransferFrom"
        );
        _refused(
            address(npmCbzec),
            abi.encodeWithSignature("safeTransferFrom(address,address,uint256,bytes)", address(acct), keeper, id, ""),
            "ERC-721 safeTransferFrom with data"
        );
        assertEq(npmCbzec.ownerOf(id), address(acct), "the NFT stays in the account");
    }

    /// `approve` and `transferFrom` share ERC-20's selectors, so the parser already reads them as token operations on the
    /// NFT contract: refused unless the grant budgets the position manager as a token, which no Oilskin grant does.
    function test_RT60_plainApproveAndTransferFromOnAnNftNeedABudgetNoGrantCarries() public {
        uint256 id = _openHeld();
        bytes memory approveData = abi.encodeWithSignature("approve(address,uint256)", keeper, id);
        _grantRaw(address(npmCbzec), bytes4(approveData));
        (bool ok, bytes4 sel) = _keeperTry(keeper, acct, _one(_call(address(npmCbzec), approveData)));
        assertFalse(ok, "ERC-721 approve");
        assertEq(sel, OilskinAccount.TokenNotBudgeted.selector);
        bytes memory moveData = abi.encodeWithSignature("transferFrom(address,address,uint256)", address(acct), keeper, id);
        _grantRaw(address(npmCbzec), bytes4(moveData));
        (ok, sel) = _keeperTry(keeper, acct, _one(_call(address(npmCbzec), moveData)));
        assertFalse(ok, "ERC-721 transferFrom");
        assertEq(sel, OilskinAccount.TokenNotBudgeted.selector);
        assertEq(npmCbzec.ownerOf(id), address(acct), "the NFT stays in the account");
    }

    // ----------------------------------------------------------------- ERC-1155

    function test_RT60_keeperCannotMoveOrHandOutTheAccountsErc1155() public {
        TestERC1155 multi = new TestERC1155();
        multi.mint(address(acct), 1, 100);
        multi.mint(address(acct), 2, 100);
        _refused(address(multi), abi.encodeWithSignature("setApprovalForAll(address,bool)", keeper, true), "ERC-1155 setApprovalForAll");
        _refused(
            address(multi),
            abi.encodeWithSignature("safeTransferFrom(address,address,uint256,uint256,bytes)", address(acct), keeper, 1, 100, ""),
            "ERC-1155 safeTransferFrom"
        );
        uint256[] memory ids = new uint256[](2);
        ids[0] = 1;
        ids[1] = 2;
        uint256[] memory amounts = new uint256[](2);
        amounts[0] = 100;
        amounts[1] = 100;
        _refused(
            address(multi),
            abi.encodeWithSignature("safeBatchTransferFrom(address,address,uint256[],uint256[],bytes)", address(acct), keeper, ids, amounts, ""),
            "ERC-1155 safeBatchTransferFrom"
        );
        assertEq(multi.balanceOf(address(acct), 1), 100);
        assertEq(multi.balanceOf(address(acct), 2), 100);
        assertFalse(multi.isApprovedForAll(address(acct), keeper));
    }

    // --------------------------------------------------- position manager and gauge

    /// The unproven sibling: `decreaseLiquidity` needs only that the account is the caller, and `collect` then pays the
    /// whole principal to any recipient. Without an operator approval, a grant on the two drained the position.
    function test_RT60_keeperCannotDrainLpPrincipalThroughTheNpm() public {
        uint256 id = _openHeld();
        uint128 liq = _liquidity(id);
        assertGt(liq, 0, "setup: the position holds liquidity");
        _grantRaw(address(npmCbzec), ISlipstreamNpm.decreaseLiquidity.selector);
        _grantRaw(address(npmCbzec), ISlipstreamNpm.collect.selector);
        Call[] memory calls = new Call[](2);
        calls[0] = _call(address(npmCbzec), _decrease(id));
        calls[1] = _call(address(npmCbzec), _collect(id, keeper));
        (bool ok, bytes4 sel) = _keeperTry(keeper, acct, calls);
        assertFalse(ok, "the keeper took the position's principal");
        assertEq(sel, OilskinAccount.UnbudgetableSelector.selector);
        // A zero recipient parks the tokens in the position manager, whose sweep is open to anyone (Uniswap v3 periphery).
        calls[1] = _call(address(npmCbzec), _collect(id, address(0)));
        (ok, sel) = _keeperTry(keeper, acct, calls);
        assertFalse(ok, "the keeper parked the principal in the position manager");
        assertEq(sel, OilskinAccount.UnbudgetableSelector.selector);
        assertEq(_liquidity(id), liq, "the position is untouched");
        assertEq(usdc.balanceOf(keeper) + cbzec.balanceOf(keeper), 0, "nothing reached the keeper");
    }

    function test_RT60_keeperCannotClaimTheAccountsEmissionsToItself() public {
        uint256 id = _openStaked();
        vm.roll(block.number + 1_000);
        gaugeCbzec.setPending(id, 50e18);
        _refused(
            address(gaugeCbzec),
            abi.encodeCall(ISlipstreamGauge.claimEmissions, (address(acct), keeper, _ids(id))),
            "gauge claimEmissions paid to the keeper"
        );
        assertEq(aero.balanceOf(keeper), 0, "no emissions reached the keeper");
    }

    function test_RT60_keeperCannotStakeTheAccountsNftForAnotherDepositor() public {
        uint256 id = _openHeld();
        // An approval the owner left for the gauge (the venue's own stake clears it in the same batch).
        _ownerExecPlain(address(npmCbzec), abi.encodeWithSignature("approve(address,uint256)", address(gaugeCbzec), id));
        _refused(
            address(gaugeCbzec),
            abi.encodeWithSignature("depositFor(uint256,address)", id, keeper),
            "gauge depositFor credited to the keeper"
        );
        assertEq(npmCbzec.ownerOf(id), address(acct), "the NFT stays in the account");
        assertFalse(gaugeCbzec.stakedContains(keeper, id));
    }

    // ------------------------------------------- gauge claim surface (review W11-R1, W11-R2)

    function _claimGauge() internal returns (MockGaugeClaims g) {
        g = new MockGaugeClaims(IERC20(address(aero)));
        aero.mint(address(g), 100e18);
        g.setOwed(address(acct), 50e18);
        g.setReferralOwed(address(acct), 7e18);
    }

    /// W11-R1: the two-argument `claimEmissions(account, recipient)` pays every staked and deferred emission of the
    /// account, and was neither refused nor recipient-checked.
    function test_W11R1_keeperCannotClaimAllTheAccountsEmissionsToItself() public {
        MockGaugeClaims g = _claimGauge();
        _refused(
            address(g),
            abi.encodeWithSignature("claimEmissions(address,address)", address(acct), keeper),
            "gauge claimEmissions(address,address) paid to the keeper"
        );
        assertEq(aero.balanceOf(keeper), 0, "no emissions reached the keeper");
        // Control: the same claim into the account goes through.
        (bool ok,) = _keeperTry(keeper, acct, _one(_call(address(g), abi.encodeWithSignature("claimEmissions(address,address)", address(acct), address(acct)))));
        assertTrue(ok, "a claim into the account goes through");
        assertEq(aero.balanceOf(address(acct)), 50e18);
    }

    /// W11-R2: `approveForClaim` leaves another key a standing claim operator over the account's emissions, which
    /// outlives `revokeAll` — the same class as `setApprovalForAll` / `setAuthorization` / `approvePositionManager`.
    function test_W11R2_keeperCannotMakeItselfTheAccountsClaimOperator() public {
        MockGaugeClaims g = _claimGauge();
        _refused(address(g), abi.encodeWithSignature("approveForClaim(address,bool)", keeper, true), "gauge approveForClaim");
        vm.prank(alice);
        acct.revokeAll();
        vm.prank(keeper);
        try g.claimEmissions(address(acct), keeper) {} catch {}
        assertFalse(g.approvedForClaim(address(acct), keeper), "the keeper is no claim operator of the account");
        assertEq(aero.balanceOf(keeper), 0, "no emissions reached the keeper after revokeAll");
    }

    /// The gauge's other payout with a free recipient: a referral's deferred emissions.
    function test_W11_keeperCannotClaimTheAccountsReferralEmissionsToItself() public {
        MockGaugeClaims g = _claimGauge();
        _refused(
            address(g),
            abi.encodeWithSignature("claimReferralEmissions(address,address)", address(acct), keeper),
            "gauge claimReferralEmissions paid to the keeper"
        );
        assertEq(aero.balanceOf(keeper), 0);
        assertEq(g.deferredReferralEmissions(address(acct)), 7e18, "the referral balance is untouched");
    }

    // ------------------------------------------------------------------ controls

    /// Precision: a collect that pays the account passes (what the grant allows is the owner's choice, as with a lending
    /// withdrawal into the account); a short recipient word fails closed.
    function test_control_keeperCollectIntoTheAccountPasses_shortCalldataFailsClosed() public {
        uint256 id = _openHeld();
        _grantRaw(address(npmCbzec), ISlipstreamNpm.decreaseLiquidity.selector);
        _grantRaw(address(npmCbzec), ISlipstreamNpm.collect.selector);
        uint256 before = usdc.balanceOf(address(acct));
        Call[] memory calls = new Call[](2);
        calls[0] = _call(address(npmCbzec), _decrease(id));
        calls[1] = _call(address(npmCbzec), _collect(id, address(acct)));
        (bool ok,) = _keeperTry(keeper, acct, calls);
        assertTrue(ok, "a collect into the account goes through");
        assertGt(usdc.balanceOf(address(acct)), before, "the principal came back to the account");
        bytes memory short_ = abi.encodePacked(ISlipstreamNpm.collect.selector, uint256(id));
        (ok,) = _keeperTry(keeper, acct, _one(_call(address(npmCbzec), short_)));
        assertFalse(ok, "a collect with no recipient word is refused");
    }

    function _mockOut(uint256 amountIn) internal view returns (uint256) {
        uint256 sqrtP = poolCbzecUsdc.sqrtPriceX96();
        uint256 net = Math.mulDiv(amountIn, PIPS - poolCbzecUsdc.fee(), PIPS);
        return Math.mulDiv(Math.mulDiv(net, Q96, sqrtP), Q96, sqrtP);
    }

    /// The product's own keeper close still runs: the router unwind closes the staked LP through the venue, whose
    /// `withdraw` / `decreaseLiquidity` / `collect` to the account / `burn` reach the account on the keeper path.
    function test_control_keepersRouterUnwindStillClosesTheLp() public {
        uint256 id = _openStaked();
        Permission memory p = _perm(address(router), StrategyRouter.unwind.selector, _limits2(address(usdc), 1e12, address(cbzec), 1e12), 0);
        vm.prank(alice);
        acct.grant(keeper, p);
        bytes32 listHash = exitVenuesHash(registry, address(cbbtc)); // read before the prank: a staticcall uses it up
        vm.prank(alice);
        acct.exec(address(router), 0, abi.encodeCall(StrategyRouter.setKeeperAsset, (address(cbbtc), listHash)));
        poolCbzecUsdc.setTwapTick(TICK_CBZEC_USDC);
        StrategyRouter.UnwindParams memory u = _unwindP(address(cbbtc), _ids(id), 0, 0);
        u.band = _band(poolCbzecUsdc, 1000);
        u.swap = StrategyRouter.SwapQuote({quotedIn: 1e8, quotedOut: _mockOut(1e8), maxSlippageBps: 100, routeData: abi.encode(int24(200))});
        _openBorrowOnly(1);
        _stressForKeeper();
        (bool ok, bytes4 sel) = _keeperTry(keeper, acct, _one(_callP(address(router), abi.encodeCall(StrategyRouter.unwind, (u)))));
        assertTrue(ok, "the keeper's router unwind must still close the LP");
        assertEq(sel, bytes4(0));
        assertFalse(gaugeCbzec.stakedContains(address(acct), id), "unstaked");
        assertEq(npmCbzec.balanceOf(address(acct)), 0, "the position was burned");
    }

    /// The owner path is untouched: the owner may hand out, move and collect their own NFTs as they like.
    function test_control_ownerStillMovesItsOwnNfts() public {
        uint256 id = _openHeld();
        uint256 aliceBefore = usdc.balanceOf(alice);
        _ownerExecPlain(address(npmCbzec), _decrease(id));
        _ownerExecPlain(address(npmCbzec), _collect(id, alice));
        assertGt(usdc.balanceOf(alice), aliceBefore, "the owner collected to their wallet");
        _ownerExecPlain(address(npmCbzec), abi.encodeWithSignature("setApprovalForAll(address,bool)", keeper, true));
        assertTrue(npmCbzec.isApprovedForAll(address(acct), keeper));
        _ownerExecPlain(address(npmCbzec), abi.encodeWithSignature("safeTransferFrom(address,address,uint256)", address(acct), alice, id));
        assertEq(npmCbzec.ownerOf(id), alice);
        TestERC1155 multi = new TestERC1155();
        multi.mint(address(acct), 1, 100);
        _ownerExecPlain(
            address(multi),
            abi.encodeWithSignature("safeTransferFrom(address,address,uint256,uint256,bytes)", address(acct), alice, 1, 100, "")
        );
        assertEq(multi.balanceOf(alice, 1), 100);
    }
}
