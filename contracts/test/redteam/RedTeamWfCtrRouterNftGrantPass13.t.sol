// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC721} from "@openzeppelin/contracts/token/ERC721/ERC721.sol";
import {RedTeamBase} from "./RedTeamBase.sol";
import {OilskinAccount} from "../../src/account/OilskinAccount.sol";

/// Stand-in for the LP position manager (Slipstream NPM / the engine's position NFTs): a plain OZ 5 ERC-721.
contract RtWfLpNft is ERC721 {
    uint256 internal next;

    constructor() ERC721("LP position", "LP") {}

    function mintTo(address to) external returns (uint256 id) {
        id = ++next;
        _mint(to, id);
    }
}

/// @notice Red team pass 13 (ctr-router), the original proof, retained verbatim from
///         `redteam/RT-20261129-60-pass13` @ 9f445cb (test names and messages unchanged) beside the rewritten
///         `RedTeamWfCtrRouterNftGrant.t.sol` that superseded it on main; its contract is renamed only to keep two
///         suites from sharing a name. The account's keeper path refuses the token movers its budget cannot parse
///         and, since RT-20261129-60, the calls that hand standing authority to another key (Morpho setAuthorization,
///         Aave approveDelegation / approvePositionManager). It did NOT refuse the ERC-721 / ERC-1155 movers:
///         `setApprovalForAll(address,bool)`, `safeTransferFrom(address,address,uint256[,bytes])`. None is parsed by
///         `_decodeTokenOp`, so under a grant the product never issues (the RT-20261129-1 / -60 premise) the keeper
///         makes itself operator of every LP NFT the account holds, an authority that survives `revokeAll`.
///         Each test ASSERTS THE SAFE OUTCOME: it failed on the pre-fix code (1 pass / 2 fail on 9f445cb's parent)
///         and passes now. The control passed on both.
contract RedTeamWfCtrRouterNftGrantPass13Test is RedTeamBase {
    RtWfLpNft nft;
    uint256 id;

    function setUp() public override {
        super.setUp();
        nft = new RtWfLpNft();
        id = nft.mintTo(address(acct)); // an LP position the account holds unstaked
    }

    function _grantPlain(bytes memory data) internal {
        vm.prank(alice);
        acct.grant(keeper, _permPlain(address(nft), bytes4(data), _limits1(address(usdc), 1), 0));
    }

    /// Attack 1: operator approval, then the owner pulls every grant, then the keeper takes the position anyway.
    function test_wfCtrRouter_keeperCannotMakeItselfOperatorOfTheLpNfts() public {
        bytes memory data = abi.encodeWithSignature("setApprovalForAll(address,bool)", keeper, true);
        _grantPlain(data);
        (bool ok, bytes4 sel) = _keeperTry(keeper, acct, _one(_call(address(nft), data)));

        // The kill switch: every grant dead.
        vm.prank(alice);
        acct.revokeAll();
        // The keeper key, holding no grant at all now, pulls the NFT straight from the NFT contract.
        vm.prank(keeper);
        try nft.transferFrom(address(acct), keeper, id) {} catch {}

        assertFalse(ok, "the keeper path let setApprovalForAll through (not refused, not budgeted)");
        assertEq(sel, OilskinAccount.UnbudgetableSelector.selector, "refused by name");
        assertEq(nft.ownerOf(id), address(acct), "the LP position left the account after revokeAll");
        assertFalse(nft.isApprovedForAll(address(acct), keeper), "the keeper is still the account's NFT operator");
    }

    /// Attack 2: a direct safeTransferFrom of the position to the keeper (both overloads).
    function test_wfCtrRouter_keeperCannotSafeTransferTheLpNft() public {
        bytes memory data =
            abi.encodeWithSignature("safeTransferFrom(address,address,uint256)", address(acct), keeper, id);
        _grantPlain(data);
        (bool ok,) = _keeperTry(keeper, acct, _one(_call(address(nft), data)));
        assertFalse(ok, "safeTransferFrom(address,address,uint256) passed the keeper path free");
        assertEq(nft.ownerOf(id), address(acct), "the LP position was moved to the keeper");

        uint256 id2 = nft.mintTo(address(acct));
        bytes memory data2 =
            abi.encodeWithSignature("safeTransferFrom(address,address,uint256,bytes)", address(acct), keeper, id2, "");
        _grantPlain(data2);
        (ok,) = _keeperTry(keeper, acct, _one(_call(address(nft), data2)));
        assertFalse(ok, "safeTransferFrom(address,address,uint256,bytes) passed the keeper path free");
        assertEq(nft.ownerOf(id2), address(acct), "the second LP position was moved to the keeper");
    }

    /// CONTROL: the same rig, the selector the parser DOES read. ERC-721 `transferFrom` shares ERC-20's selector, is
    /// parsed as a token operation on the NFT contract (W3-INFO-2), and is refused TokenNotBudgeted — so the attacks
    /// above fail on the selector, not on the rig. And the owner's own path still moves the NFT.
    function test_wfCtrRouter_control_parsedNftTransferIsRefusedAndOwnerPathWorks() public {
        bytes memory data = abi.encodeWithSignature("transferFrom(address,address,uint256)", address(acct), keeper, id);
        _grantPlain(data);
        (bool ok, bytes4 sel) = _keeperTry(keeper, acct, _one(_call(address(nft), data)));
        assertFalse(ok, "parsed transferFrom is refused");
        assertEq(sel, OilskinAccount.TokenNotBudgeted.selector, "refused as an unbudgeted token");
        assertEq(nft.ownerOf(id), address(acct));

        _ownerExecPlain(address(nft), abi.encodeWithSignature("setApprovalForAll(address,bool)", alice, true));
        assertTrue(nft.isApprovedForAll(address(acct), alice), "the owner path is untouched");
    }
}
