// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Fixture} from "./Fixture.sol";
import {OilskinAccount} from "../src/account/OilskinAccount.sol";
import {OilskinAccountFactory} from "../src/account/OilskinAccountFactory.sol";
import {Call} from "../src/interfaces/IOilskinAccount.sol";
import {HyperCorePrecompiles} from "../src/interfaces/IHyperCore.sol";
import {HyperliquidPerpVenue} from "../src/venues/HyperliquidPerpVenue.sol";
import {MockERC20} from "./mocks/MockERC20.sol";
import {MockPermit2} from "./mocks/MockPermit2.sol";
import {MockCoreWriter, MockHyperCorePrecompile, MockUsdcAdapter} from "./mocks/MockHyperCore.sol";
import {CctpMessageV2, MockMessageTransmitterV2, MockTokenMessengerV2} from "./mocks/MockCctpV2.sol";

/// @notice Signature reduction 3 for the perps leg (docs/FLOWS.md §9, 2026-11-23): both CCTP arrivals of the ZEC
///         short are ONE owner transaction each. `burnToPerp` (Base) and `burnToBase` (HyperEVM) both name
///         `destinationCaller = 0`, so the user's own account may deliver Circle's message as a PLAIN call inside the
///         batch that uses the USDC:
///         - on HyperEVM: [receiveMessage, fundCore] — or through `createAccountAndExec`, which deploys the account
///           the message minted to. `fundCore` reads only the account's ERC-20 balance, so it sees the mint at once.
///           `open` cannot join: it reads HyperCore through the precompiles, which do not show the deposit yet.
///         - on Base, the way home: [receiveMessage, USDC.transfer(wallet)].
///         When someone else delivered first, the delivery is left out (the web's `deliver: false`).
contract PerpArrivalOnHyperEvmTest is Test {
    MockERC20 usdc;
    OilskinAccountFactory factory;
    OilskinAccount acct;
    MockUsdcAdapter adapter;
    MockMessageTransmitterV2 transmitter;
    MockTokenMessengerV2 messenger;
    HyperliquidPerpVenue venue;
    address alice = makeAddr("alice");
    uint256 constant ARRIVED = 5_000e6;

    function setUp() public {
        usdc = new MockERC20("USDC", "USDC", 6);
        factory = new OilskinAccountFactory(address(new MockPermit2()));
        acct = OilskinAccount(payable(factory.createAccount(alice)));
        adapter = new MockUsdcAdapter(usdc);
        transmitter = new MockMessageTransmitterV2(19, 1);
        messenger = new MockTokenMessengerV2(usdc, transmitter, 1, makeAddr("circle-fees"), 10_000_000e6);
        transmitter.setMessenger(messenger);
        messenger.addRemoteTokenMessenger(6, bytes32(uint256(uint160(address(messenger)))));
        bytes memory code = type(MockHyperCorePrecompile).runtimeCode;
        vm.etch(HyperCorePrecompiles.POSITION, code);
        vm.etch(HyperCorePrecompiles.SPOT_BALANCE, code);
        vm.etch(HyperCorePrecompiles.MARK_PX, code);
        vm.etch(HyperCorePrecompiles.ORACLE_PX, code);
        vm.etch(HyperCorePrecompiles.PERP_ASSET_INFO, code);
        vm.etch(HyperCorePrecompiles.ACCOUNT_MARGIN_SUMMARY, code);
        HyperliquidPerpVenue.Config memory c;
        c.coreWriter = address(new MockCoreWriter());
        c.usdc = address(usdc);
        c.usdcAdapter = address(adapter);
        c.cctpMessenger = address(messenger);
        c.perpAsset = 214;
        c.szDecimals = 2;
        c.maxLeverage = 10;
        c.usdcTokenIndex = 0;
        c.usdcWeiDecimals = 8;
        c.usdcEvmDecimals = 6;
        c.baseDomain = 6;
        c.minEntryMarginBps = 5_000;
        c.maxNotionalE6 = 25_000e6;
        c.maxMarkOracleDeviationBps = 100;
        c.defaultReserveMultipleBps = 10_000;
        c.marginTableId = 52; // the table the mocked perpAssetInfo names (facts: ZEC is on 52)
        venue = new HyperliquidPerpVenue(c);
    }

    /// What Circle attests for a `burnToPerp` from Base (domain 6 → 19) to `to` — built, NOT delivered.
    function _message(address to, uint256 amount, uint256 nonce) internal returns (bytes memory) {
        return CctpMessageV2.encode(
            CctpMessageV2.Header({
                version: 1,
                sourceDomain: 6,
                destinationDomain: 19,
                nonce: bytes32(nonce),
                sender: bytes32(uint256(uint160(address(messenger)))),
                recipient: CctpMessageV2.toBytes32(address(messenger)),
                destinationCaller: bytes32(0),
                minFinalityThreshold: 1000,
                finalityThresholdExecuted: 1000
            }),
            CctpMessageV2.BurnBody({
                version: 1,
                burnToken: CctpMessageV2.toBytes32(address(usdc)),
                mintRecipient: CctpMessageV2.toBytes32(to),
                amount: amount,
                messageSender: CctpMessageV2.toBytes32(makeAddr("alice-base-account")),
                maxFee: 0,
                feeExecuted: 0,
                expirationBlock: block.number + 7200,
                hookData: ""
            })
        );
    }

    function _calls(bytes memory m, bool deliver, uint256 toSpot, uint256 toPerp) internal view returns (Call[] memory calls) {
        calls = new Call[](deliver ? 2 : 1);
        uint256 i;
        if (deliver) calls[i++] = Call({target: address(transmitter), value: 0, data: abi.encodeCall(MockMessageTransmitterV2.receiveMessage, (m, hex"01")), callback: false});
        calls[i] = Call({target: address(venue), value: 0, data: abi.encodeCall(HyperliquidPerpVenue.fundCore, (toSpot, toPerp)), callback: true});
    }

    function test_returningAccount_deliverAndFundCoreInOneOwnerTransaction() public {
        Call[] memory calls = _calls(_message(address(acct), ARRIVED, 1), true, 400e6, ARRIVED - 400e6);
        vm.prank(alice);
        acct.execBatch(calls);
        assertEq(transmitter.usedNonces(bytes32(uint256(1))), 1, "the account itself delivered the message");
        (address from0, uint256 amount0, uint32 dex0) = adapter.deposits(0);
        (, uint256 amount1, uint32 dex1) = adapter.deposits(1);
        assertEq(from0, address(acct));
        assertEq(amount0, 400e6);
        assertEq(dex0, type(uint32).max, "the reserve to spot");
        assertEq(amount1, ARRIVED - 400e6);
        assertEq(dex1, 0, "the margin to the perp dex");
        assertEq(usdc.balanceOf(address(acct)), 0, "everything that arrived is on HyperCore");
        assertEq(usdc.allowance(address(acct), address(adapter)), 0, "approval reset");
    }

    function test_firstTimeUser_deployDeliverAndFundCoreInOneTransaction() public {
        address bob = makeAddr("first-time-bob");
        address predicted = factory.accountOf(bob);
        assertEq(predicted.code.length, 0);
        Call[] memory calls = _calls(_message(predicted, ARRIVED, 2), true, 0, ARRIVED);
        vm.prank(bob);
        (address a,) = factory.createAccountAndExec(calls);
        assertEq(a, predicted, "the account the message minted to is the one deployed");
        (address from0, uint256 amount0,) = adapter.deposits(0);
        assertEq(from0, a);
        assertEq(amount0, ARRIVED);
    }

    function test_someoneElseDeliveredFirst_withoutDeliveryTheFundingStillGoesThrough() public {
        bytes memory m = _message(address(acct), ARRIVED, 3);
        vm.prank(makeAddr("a-relayer"));
        transmitter.receiveMessage(m, hex"01");
        Call[] memory again = _calls(m, true, 0, ARRIVED);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(MockMessageTransmitterV2.NonceUsed.selector, bytes32(uint256(3))));
        acct.execBatch(again);
        Call[] memory fundOnly = _calls(m, false, 0, ARRIVED);
        vm.prank(alice);
        acct.execBatch(fundOnly);
        (, uint256 amount0,) = adapter.deposits(0);
        assertEq(amount0, ARRIVED);
    }
}

contract PerpReturnOnBaseTest is Fixture {
    uint256 constant HOME = 2_500e6;

    /// What Circle attests for a `burnToBase` from HyperEVM (domain 19 → 6) to `to` — built, NOT delivered.
    function _message(address to, uint256 amount, uint256 nonce) internal returns (bytes memory) {
        return CctpMessageV2.encode(
            CctpMessageV2.Header({
                version: 1,
                sourceDomain: CCTP_DOMAIN_HYPEREVM,
                destinationDomain: CCTP_DOMAIN_BASE,
                nonce: bytes32(nonce),
                sender: HYPEREVM_TOKEN_MESSENGER_B32,
                recipient: CctpMessageV2.toBytes32(address(cctpMessenger)),
                destinationCaller: bytes32(0),
                minFinalityThreshold: 2000,
                finalityThresholdExecuted: 2000
            }),
            CctpMessageV2.BurnBody({
                version: 1,
                burnToken: bytes32(uint256(uint160(0xb88339CB7199b77E23DB6E890353E22632Ba630f))),
                mintRecipient: CctpMessageV2.toBytes32(to),
                amount: amount,
                messageSender: CctpMessageV2.toBytes32(makeAddr("alice-hyperevm-account")),
                maxFee: 0,
                feeExecuted: 0,
                expirationBlock: 0,
                hookData: ""
            })
        );
    }

    function test_wayHome_deliverAndSendToTheWalletInOneOwnerTransaction() public {
        bytes memory m = _message(address(acct), HOME, 31);
        uint256 walletBefore = usdc.balanceOf(alice);
        Call[] memory calls = new Call[](2);
        calls[0] = Call({target: address(cctpTransmitter), value: 0, data: abi.encodeCall(MockMessageTransmitterV2.receiveMessage, (m, hex"01")), callback: false});
        calls[1] = Call({target: address(usdc), value: 0, data: abi.encodeCall(IERC20.transfer, (alice, HOME)), callback: false});
        vm.prank(alice);
        acct.execBatch(calls);
        assertEq(cctpTransmitter.usedNonces(bytes32(uint256(31))), 1, "the account itself delivered the message");
        assertEq(usdc.balanceOf(alice), walletBefore + HOME, "the USDC is in the wallet, one signature after the burn home");
        assertEq(usdc.balanceOf(address(acct)), 0);
    }
}
