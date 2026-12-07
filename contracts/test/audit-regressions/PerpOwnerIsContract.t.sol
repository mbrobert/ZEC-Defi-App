// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Fixture} from "../Fixture.sol";
import {OilskinAccount} from "../../src/account/OilskinAccount.sol";
import {PerpsRouter} from "../../src/router/PerpsRouter.sol";

/// @notice RT-20261124-26: `setPerpRecipient` refuses, BY NAME, an account whose owner has code on Base, whether or not
///         `PERP_FACTORY` is set (the fixture's perps router has it unset); clearing the recipient stays open to every owner.
///         The proof itself is `RedTeamPerpContractOwner.t.sol`.
contract PerpOwnerIsContractTest is Fixture {
    function test_contractOwner_refusedByName_clearingStaysOpen() public {
        address wallet = makeAddr("smartWallet");
        OilskinAccount a = OilskinAccount(payable(factory.createAccount(wallet)));
        vm.etch(wallet, hex"00"); // the owner is a contract on Base
        vm.prank(wallet);
        vm.expectRevert(abi.encodeWithSelector(PerpsRouter.PerpOwnerIsContract.selector, wallet));
        a.exec(address(perpsRouter), 0, abi.encodeCall(PerpsRouter.setPerpRecipient, (makeAddr("anyHyperEvmAccount"))));
        vm.prank(wallet);
        a.exec(address(perpsRouter), 0, abi.encodeCall(PerpsRouter.setPerpRecipient, (address(0))));
        assertEq(perpsRouter.perpRecipient(address(a)), address(0));
    }
}
