// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {RedTeamBase} from "../redteam/RedTeamBase.sol";
import {OilskinAccount} from "../../src/account/OilskinAccount.sol";
import {OilskinAccountFactory} from "../../src/account/OilskinAccountFactory.sol";
import {Call} from "../../src/interfaces/IOilskinAccount.sol";
import {StrategyRouter} from "../../src/router/StrategyRouter.sol";
import {ILpVenue} from "../../src/interfaces/ILpVenue.sol";
import {ISwapAdapter} from "../../src/interfaces/ISwapAdapter.sol";
import {IPermit2} from "../../src/interfaces/IPermit2.sol";
import {ITokenMessengerV2} from "../../src/interfaces/ICctpV2.sol";
import {CctpMessageV2} from "../mocks/MockCctpV2.sol";

/// @notice A contract wallet on Base (a Coinbase Smart Wallet / Base Account, or a Safe): it can drive
///         its Base OilskinAccount, but on HyperEVM (chain 999) nothing is deployed at its address.
contract PerpContractWallet {
    function run(address t, bytes calldata d) external returns (bytes memory r) {
        bool ok;
        (ok, r) = t.call(d);
        if (!ok) {
            assembly {
                revert(add(r, 32), mload(r))
            }
        }
    }
}

/// @notice RT-20261124-26. `setPerpRecipient` certifies `perpFactory.accountOf(owner)` for ANY owner,
///         including a contract wallet that cannot sign on HyperEVM, and `burnToPerp` then sends the
///         short's margin there. Every step that moves money out of that HyperEVM account (execBatch,
///         createAccountAndExec, fundCore, withdrawToEvm, burnToBase, grant) is owner-only, and the
///         owner address has no code on chain 999: the product's own flow strands the margin. With
///         PERP_FACTORY = 0 (the Deploy.s.sol default) nothing is checked at all.
///         Passing = the attack fails (a contract owner's margin never leaves Base for a HyperEVM
///         account only that contract could operate: the setter or the burn refuses it).
contract RedTeamPerpContractOwnerTest is RedTeamBase {
    uint256 constant MARGIN = 10_000e6;

    OilskinAccountFactory perpFactory; // stands in for the factory on HyperEVM (same CREATE2 inputs)
    StrategyRouter checked; // a deployment WITH the derivation check (PERP_FACTORY set)

    function setUp() public override {
        super.setUp();
        perpFactory = new OilskinAccountFactory(address(permit2));
        checked = new StrategyRouter(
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
    }

    function _burnP() internal view returns (StrategyRouter.BurnToPerpParams memory) {
        return StrategyRouter.BurnToPerpParams({amount: MARGIN, maxFee: 0, minFinalityThreshold: 2000, deadline: block.timestamp + 1 hours});
    }

    /// The perps onboarding a contract-wallet owner runs on Base: record the HyperEVM account, then burn.
    /// Returns whether each step went through, and the HyperEVM account the margin was minted to.
    function _onboard(StrategyRouter r) internal returns (bool okSet, bool okBurn, address wallet, address hyper) {
        PerpContractWallet w = new PerpContractWallet();
        wallet = address(w);
        OilskinAccount sAcct = OilskinAccount(payable(factory.createAccount(wallet)));
        usdc.mint(address(sAcct), MARGIN);
        hyper = perpFactory.accountOf(wallet);

        (okSet,) = address(w).call(
            abi.encodeCall(
                PerpContractWallet.run,
                (address(sAcct), abi.encodeCall(OilskinAccount.exec, (address(r), 0, abi.encodeCall(StrategyRouter.setPerpRecipient, (hyper)))))
            )
        );
        if (!okSet) return (okSet, false, wallet, hyper);
        (okBurn,) = address(w).call(
            abi.encodeCall(
                PerpContractWallet.run,
                (address(sAcct), abi.encodeCall(OilskinAccount.execWithCallback, (address(r), 0, abi.encodeCall(StrategyRouter.burnToPerp, (_burnP())))))
            )
        );
        if (okBurn) {
            assertEq(usdc.balanceOf(address(sAcct)), 0, "setup: the margin left the Base account");
            (, CctpMessageV2.BurnBody memory b) = CctpMessageV2.decode(cctpTransmitter.lastMessage());
            assertEq(CctpMessageV2.toAddress(b.mintRecipient), hyper, "setup: Circle mints to the owner's HyperEVM account");
        }
    }

    /// Chain 999: the wallet has no code at its address there, so nobody can be msg.sender == wallet.
    /// Everyone else is refused by the account; the minted USDC has no door out.
    function _modelHyperEvmLock(address wallet, address hyper) internal {
        vm.etch(wallet, ""); // no Coinbase Smart Wallet / Safe deployed at this address on 999
        usdc.mint(hyper, MARGIN); // Circle's mint on arrival (destinationCaller = 0, anyone relays)
        assertEq(perpFactory.createAccount(wallet), hyper, "setup: the HyperEVM account deploys at the recorded address");
        Call[] memory none;
        address[3] memory callers = [alice, mallory, keeper];
        for (uint256 i; i < callers.length; i++) {
            vm.prank(callers[i]);
            vm.expectRevert(OilskinAccount.NotOwner.selector);
            OilskinAccount(payable(hyper)).execBatch(none);
        }
        assertEq(wallet.code.length, 0, "setup: the only operator has no code on chain 999");
    }

    function test_EXPLOIT_contractOwnerMarginStrandedOnHyperEvm_checkedRouter() public {
        (bool okSet, bool okBurn, address wallet, address hyper) = _onboard(checked);
        if (okSet && okBurn) _modelHyperEvmLock(wallet, hyper);
        assertFalse(
            okSet && okBurn,
            "the derivation check certified a contract owner's HyperEVM account and burnToPerp stranded the whole margin where its owner can never sign"
        );
    }

    /// The fix must not depend on PERP_FACTORY: the Deploy.s.sol default (0) checks nothing.
    function test_EXPLOIT_contractOwnerMarginStrandedOnHyperEvm_uncheckedRouter() public {
        (bool okSet, bool okBurn, address wallet, address hyper) = _onboard(router);
        if (okSet && okBurn) _modelHyperEvmLock(wallet, hyper);
        assertFalse(
            okSet && okBurn,
            "with PERP_FACTORY = 0 a contract owner's margin was burned to a HyperEVM account only that contract could ever operate"
        );
    }

    /// Control: an EOA owner (whose key signs on every chain) still records its account and burns.
    function test_control_eoaOwnerStillOnboards() public {
        usdc.mint(address(acct), MARGIN);
        _ownerExecPlain(address(checked), abi.encodeCall(StrategyRouter.setPerpRecipient, (perpFactory.accountOf(alice))));
        _ownerExec(address(checked), abi.encodeCall(StrategyRouter.burnToPerp, (_burnP())));
        assertEq(usdc.balanceOf(address(acct)), 0, "the EOA owner's margin crossed");
    }
}
