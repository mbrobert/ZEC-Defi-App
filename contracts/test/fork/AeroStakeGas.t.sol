// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test, Vm, console2} from "forge-std/Test.sol";
import {BaseAddresses} from "../../script/Deploy.s.sol";
import {OilskinAccount} from "../../src/account/OilskinAccount.sol";
import {OilskinAccountFactory} from "../../src/account/OilskinAccountFactory.sol";
import {ILpVenue, LpOpenParams, PriceBand} from "../../src/interfaces/ILpVenue.sol";
import {ISwapAdapter} from "../../src/interfaces/ISwapAdapter.sol";
import {IAerodromeCLPool} from "../../src/interfaces/IAerodromeCLPool.sol";
import {ISlipstreamGauge, ISlipstreamGaugeFactory, ISlipstreamNpm, ISlipstreamPool} from "../../src/interfaces/ISlipstream.sol";
import {SlipstreamLpVenue} from "../../src/venues/SlipstreamLpVenue.sol";
import {SlipstreamPoolSwapAdapter} from "../../src/swap/SlipstreamPoolSwapAdapter.sol";

/// @title AeroStakeGas — an open's gauge deposit on Aero's live contracts at every gas limit around the
///        smallest that succeeds (RT-20261127-12, Next up 73).
///
/// Aero's gauge settles on `deposit` (`pool.stake` → `CLGauge.settleGauge` → the gauge factory's
/// `recordClGaugeTape`), and the factory requires `gasleft()` above `clGaugeTapeGasLimit()` (200,000) before its
/// capped relay: a deposit sent too little gas reverts `GL`, which the venue's best-effort stake used to catch,
/// so a gas limit a little above the open's own use mined the open UNSTAKED (no AERO for its life). The venue now
/// reverts such an open (`StakeGasShort`) so an estimator searches higher. This walks the gas limit from the
/// smallest that succeeds upward and asserts no limit mines the open unstaked; `-vv` logs the window and,
/// against a venue without the guard, the caught reason (`GL`). Numbers: VERIFIED-BASE-FACTS Addendum 37.
///
/// Run:   FORK_URL=https://mainnet.base.org forge test --match-path test/fork/AeroStakeGas.t.sol -vv
/// Without FORK_URL every test is SKIPPED, never passed. Same pinned block and pool as `AeroFork.t.sol` (the
/// USDC/cbZEC pool cannot be traded in a fork EVM: cbZEC is a B20 precompile, Addendum 18).
contract AeroStakeGasTest is Test {
    uint256 constant AERO_FORK_BLOCK = 62_668_608;
    address constant AERO_WETH_USDC_POOL = 0x2A430bEbD2082d8e05D56d64DEDE8944279bbC24;
    /// The walk's step, and how far it runs past the smallest limit that stakes (gas units; test parameters, not facts).
    uint256 constant STEP = 2_000;
    uint256 constant PAST = 50_000;

    bool forked;
    OilskinAccount acct;
    SlipstreamLpVenue venue;
    ISlipstreamGauge gauge;
    address alice = makeAddr("alice-aero-stake-gas");
    address treasury = makeAddr("treasury-aero-stake-gas");

    function setUp() public {
        string memory url = vm.envOr("FORK_URL", string(""));
        if (bytes(url).length == 0) return;
        vm.createSelectFork(url, vm.envOr("AERO_FORK_BLOCK", AERO_FORK_BLOCK));
        forked = true;
        require(block.chainid == BaseAddresses.CHAIN_ID, "FORK_URL is not Base");
        OilskinAccountFactory factory = new OilskinAccountFactory(BaseAddresses.PERMIT2);
        acct = OilskinAccount(payable(factory.createAccount(alice)));
        ISlipstreamPool p = ISlipstreamPool(AERO_WETH_USDC_POOL);
        gauge = ISlipstreamGauge(p.gauge());
        SlipstreamPoolSwapAdapter adapter = new SlipstreamPoolSwapAdapter(p);
        venue = new SlipstreamLpVenue(p, ISlipstreamNpm(p.nft()), gauge, ISwapAdapter(address(adapter)), BaseAddresses.AERO, treasury, 1000);
        deal(BaseAddresses.USDC, address(acct), 400e6);
    }

    modifier onlyForked() {
        vm.skip(!forked);
        _;
    }

    function _openCall() internal view returns (bytes memory) {
        (uint160 sp,,,,,) = IAerodromeCLPool(AERO_WETH_USDC_POOL).slot0();
        LpOpenParams memory p = LpOpenParams({
            poolId: venue.POOL_ID(),
            amount0: 0,
            amount1: 400e6, // token1 is USDC on this pool
            rangeWidthBps: 1500,
            rebalanceDelay: 0,
            autoCompound: false,
            band: PriceBand({minSqrtPriceX96: uint160((uint256(sp) * 9_000) / 10_000), maxSqrtPriceX96: uint160((uint256(sp) * 11_000) / 10_000)}),
            deadline: block.timestamp + 10 minutes
        });
        return abi.encodeWithSignature("execWithCallback(address,uint256,bytes)", address(venue), 0, abi.encodeCall(ILpVenue.open, (p)));
    }

    /// One open at `limit`, then the state put back. `skipReason` is the caught deposit revert when it mined unstaked.
    function _at(uint256 limit) internal returns (bool ok, bool staked, bytes memory skipReason) {
        bytes memory data = _openCall();
        uint256 snap = vm.snapshotState();
        vm.recordLogs();
        vm.prank(alice);
        bytes memory ret;
        (ok, ret) = address(acct).call{gas: limit}(data);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        if (ok) {
            uint256 id = abi.decode(abi.decode(ret, (bytes)), (uint256));
            staked = gauge.stakedContains(address(acct), id);
            bytes32 topic = keccak256("StakeSkipped(address,uint256,bytes)");
            for (uint256 i = 0; i < logs.length; i++) {
                if (logs[i].emitter == address(venue) && logs[i].topics[0] == topic) skipReason = abi.decode(logs[i].data, (bytes));
            }
        }
        vm.revertToState(snap);
    }

    function test_fork_aStarvedGaugeDepositNeverMinesTheOpenUnstaked() public onlyForked {
        address gf = gauge.gaugeFactory();
        console2.log("gauge factory clGaugeTapeGasLimit", ISlipstreamGaugeFactory(gf).clGaugeTapeGasLimit());

        // Plenty of gas: the open stakes; what it used.
        bytes memory data = _openCall();
        uint256 snap = vm.snapshotState();
        vm.prank(alice);
        uint256 g0 = gasleft();
        (bool ok,) = address(acct).call{gas: 5_000_000}(data);
        uint256 used = g0 - gasleft();
        vm.revertToState(snap);
        assertTrue(ok, "harness: the open succeeds with plenty of gas");
        (, bool staked,) = _at(5_000_000);
        assertTrue(staked, "harness: with plenty of gas the open stakes (gauge activated, cap above zero)");
        console2.log("open with plenty of gas: used", used);

        // The smallest limit at which the open succeeds at all.
        uint256 lo = used / 4;
        uint256 hi = 5_000_000;
        while (hi - lo > 64) {
            uint256 mid = (lo + hi) / 2;
            (bool okMid,,) = _at(mid);
            if (okMid) hi = mid;
            else lo = mid;
        }
        uint256 okFrom = hi;
        console2.log("smallest limit that succeeds", okFrom);

        // The smallest limit at which the open stakes.
        lo = okFrom > 64 ? okFrom - 64 : 0;
        hi = 5_000_000;
        while (hi - lo > 64) {
            uint256 mid = (lo + hi) / 2;
            (, bool stakedMid,) = _at(mid);
            if (stakedMid) hi = mid;
            else lo = mid;
        }
        uint256 stakesFrom = hi;
        console2.log("smallest limit that stakes", stakesFrom);

        // Every limit from the first success to past the first stake: the open reverts or stakes, never mines unstaked.
        uint256 unstakedSeen;
        bytes memory firstWhy;
        bytes memory lastWhy;
        uint256 lastUnstaked;
        for (uint256 limit = okFrom; limit <= stakesFrom + PAST; limit += STEP) {
            (bool okL, bool stakedL, bytes memory why) = _at(limit);
            if (okL && !stakedL) {
                if (unstakedSeen == 0) {
                    console2.log("mined UNSTAKED from limit", limit);
                    firstWhy = why;
                }
                lastWhy = why;
                lastUnstaked = limit;
                unstakedSeen++;
            }
        }
        if (unstakedSeen != 0) {
            console2.log("... to limit", lastUnstaked);
            console2.log("caught deposit revert at the lowest / the highest such limit:");
            console2.logBytes(firstWhy);
            console2.logBytes(lastWhy);
        }
        console2.log("limits walked that mined unstaked", unstakedSeen);
        assertEq(unstakedSeen, 0, "a limit an estimator can return mined the open with the stake skipped");
    }
}
