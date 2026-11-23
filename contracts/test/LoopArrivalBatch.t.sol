// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Fixture} from "./Fixture.sol";
import {Call} from "../src/interfaces/IOilskinAccount.sol";
import {StrategyRouter} from "../src/router/StrategyRouter.sol";
import {CctpMessageV2, MockMessageTransmitterV2} from "./mocks/MockCctpV2.sol";

/// @notice Signature reduction 3 (docs/FLOWS.md §9, 2026-11-23): the loop's Base arrival is ONE owner transaction.
///         The Solana burn names `destinationCaller = 0`, so anyone may deliver Circle's message — including the
///         user's own account, as a plain call inside the same batch that records the Solana recipient and opens
///         the pool position. A first-time user does all three through `createAccountAndExec`, which also deploys
///         the account the message mints to. What these tests prove: delivery, the recipient and the position all
///         land in one transaction, nothing is left on the router, and the batch grants the transmitter nothing.
contract LoopArrivalBatchTest is Fixture {
    address relayer = makeAddr("someone-who-delivered-first");
    bytes32 constant SOLANA_USDC_ATA = 0x2222222222222222222222222222222222222222222222222222222222222222;
    uint256 constant ARRIVED = 10_000e6;

    function setUp() public override {
        super.setUp();
        usdc.mint(address(engine), 1_000_000e6);
        weth.mint(address(engine), 1_000e18);
    }

    /// The message Circle's attesters would sign for a Solana burn to `to` — built, NOT delivered.
    function _message(address to, uint256 amount, uint256 fee, uint256 nonce) internal view returns (bytes memory) {
        CctpMessageV2.Header memory h = CctpMessageV2.Header({
            version: 1,
            sourceDomain: CCTP_DOMAIN_SOLANA,
            destinationDomain: CCTP_DOMAIN_BASE,
            nonce: bytes32(nonce),
            sender: SOLANA_TOKEN_MESSENGER_B32,
            recipient: CctpMessageV2.toBytes32(address(cctpMessenger)),
            destinationCaller: bytes32(0),
            minFinalityThreshold: 1000,
            finalityThresholdExecuted: 1000
        });
        CctpMessageV2.BurnBody memory b = CctpMessageV2.BurnBody({
            version: 1,
            burnToken: SOLANA_USDC_MINT_B32,
            mintRecipient: CctpMessageV2.toBytes32(to),
            amount: amount,
            messageSender: SOLANA_USDC_ATA,
            maxFee: fee,
            feeExecuted: fee,
            expirationBlock: block.number + 7200,
            hookData: ""
        });
        return CctpMessageV2.encode(h, b);
    }

    function _lpOnly(uint256 amount) internal view returns (StrategyRouter.LpOnlyParams memory p) {
        p.usdcAmount = amount;
        p.poolId = POOL_WETH_USDC;
        p.rangeWidthBps = 1500;
        p.rebalanceDelay = 12 hours;
        p.autoCompound = true;
        p.band = _band(poolWethUsdc, 1000);
        p.deadline = block.timestamp + 10 minutes;
    }

    /// The arrival batch the web encodes (web/lib/crosschain.ts `encodeLoopArrival`): deliver (plain), record the
    /// recipient (plain, first loop only), open (callback — the router acts back on the account).
    function _arrivalCalls(bytes memory message, bool firstLoop, uint256 amount) internal view returns (Call[] memory calls) {
        calls = new Call[](firstLoop ? 3 : 2);
        uint256 i;
        calls[i++] = Call({target: address(cctpTransmitter), value: 0, data: abi.encodeCall(MockMessageTransmitterV2.receiveMessage, (message, hex"01")), callback: false});
        if (firstLoop) {
            calls[i++] = Call({target: address(router), value: 0, data: abi.encodeCall(StrategyRouter.setSolanaRecipient, (SOLANA_USDC_ATA)), callback: false});
        }
        calls[i++] = Call({target: address(router), value: 0, data: abi.encodeCall(StrategyRouter.openLpOnly, (_lpOnly(amount))), callback: true});
    }

    function test_returningAccount_deliverRecordAndOpenInOneOwnerTransaction() public {
        uint256 fee = 1e6;
        bytes memory m = _message(address(acct), ARRIVED, fee, 1);
        assertEq(usdc.balanceOf(address(acct)), 0, "nothing has arrived yet");

        // Built BEFORE the prank: _band reads the pool, and that staticcall would spend the prank.
        Call[] memory calls = _arrivalCalls(m, true, ARRIVED - fee);
        vm.prank(alice);
        bytes[] memory results = acct.execBatch(calls);

        assertEq(cctpTransmitter.usedNonces(bytes32(uint256(1))), 1, "the account itself delivered the message");
        assertEq(router.solanaRecipient(address(acct)), SOLANA_USDC_ATA, "the recipient is recorded in the same transaction");
        uint256 id = abi.decode(results[2], (uint256));
        (bytes32 pid, bool owned) = lpVenue.ownedPool(id, address(acct));
        assertTrue(owned && pid == POOL_WETH_USDC, "the position is the account's, in the pool asked for");
        assertEq(usdc.balanceOf(address(router)), 0, "nothing on the router");
        assertEq(weth.balanceOf(address(router)), 0, "nothing on the router");
    }

    function test_laterLoop_deliverAndOpenInOneOwnerTransaction() public {
        vm.prank(alice);
        acct.exec(address(router), 0, abi.encodeCall(StrategyRouter.setSolanaRecipient, (SOLANA_USDC_ATA)));
        bytes memory m = _message(address(acct), ARRIVED, 0, 7);

        Call[] memory calls = _arrivalCalls(m, false, ARRIVED);
        vm.prank(alice);
        bytes[] memory results = acct.execBatch(calls);

        assertEq(results.length, 2);
        (, bool owned) = lpVenue.ownedPool(abi.decode(results[1], (uint256)), address(acct));
        assertTrue(owned);
        assertEq(cctpTransmitter.usedNonces(bytes32(uint256(7))), 1);
    }

    function test_firstTimeUser_deployDeliverRecordAndOpenInOneTransaction() public {
        address bob = makeAddr("first-time-bob");
        address predicted = factory.accountOf(bob);
        assertEq(predicted.code.length, 0, "no account yet");
        bytes memory m = _message(predicted, ARRIVED, 0, 9);

        Call[] memory calls = _arrivalCalls(m, true, ARRIVED);
        vm.prank(bob);
        (address a, bytes[] memory results) = factory.createAccountAndExec(calls);

        assertEq(a, predicted, "the account the message minted to is the one deployed");
        assertEq(router.solanaRecipient(a), SOLANA_USDC_ATA);
        (, bool owned) = lpVenue.ownedPool(abi.decode(results[2], (uint256)), a);
        assertTrue(owned, "one signature: deployed, delivered, recorded and opened");
    }

    function test_theDeliveryCallGrantsTheTransmitterNothing() public {
        // Pins the batch's SHAPE: the delivery is a plain call and only the router carries callback rights. That a
        // plain call grants its target nothing is proven in audit-regressions/PeripheralCallback.t.sol.
        bytes memory m = _message(address(acct), ARRIVED, 0, 11);
        Call[] memory calls = _arrivalCalls(m, false, ARRIVED);
        assertFalse(calls[0].callback, "delivery is plain");
        assertTrue(calls[1].callback, "only the router call carries callback rights");
        vm.prank(alice);
        acct.execBatch(calls);
    }

    function test_aMessageForSomeoneElseCannotFundThisAccountsOpen() public {
        // Delivered from this account's batch, a message minting to another address leaves this account without
        // the USDC, so the open in the same batch reverts and the whole batch with it — nothing half-done.
        bytes memory m = _message(makeAddr("someone-else"), ARRIVED, 0, 13);
        Call[] memory calls = _arrivalCalls(m, false, ARRIVED);
        vm.prank(alice);
        vm.expectRevert();
        acct.execBatch(calls);
        assertEq(cctpTransmitter.usedNonces(bytes32(uint256(13))), 0, "the delivery rolled back with the batch");
    }

    function test_someoneElseDeliveredFirst_aBatchThatDeliversAgainReverts_withoutDeliveryItOpens() public {
        vm.prank(alice);
        acct.exec(address(router), 0, abi.encodeCall(StrategyRouter.setSolanaRecipient, (SOLANA_USDC_ATA)));
        bytes memory m = _message(address(acct), ARRIVED, 0, 21);
        vm.prank(relayer);
        cctpTransmitter.receiveMessage(m, hex"01");
        assertEq(usdc.balanceOf(address(acct)), ARRIVED, "the USDC is already in the account");

        // The batch with the delivery in it reverts on the used nonce — open included.
        Call[] memory withDelivery = _arrivalCalls(m, false, ARRIVED);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(MockMessageTransmitterV2.NonceUsed.selector, bytes32(uint256(21))));
        acct.execBatch(withDelivery);

        // The web's `deliver: false` batch: open only, still one owner transaction.
        Call[] memory openOnly = new Call[](1);
        openOnly[0] = withDelivery[1];
        vm.prank(alice);
        bytes[] memory results = acct.execBatch(openOnly);
        (, bool owned) = lpVenue.ownedPool(abi.decode(results[0], (uint256)), address(acct));
        assertTrue(owned);
    }
}
