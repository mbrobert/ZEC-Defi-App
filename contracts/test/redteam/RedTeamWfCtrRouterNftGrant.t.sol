// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC721} from "@openzeppelin/contracts/token/ERC721/ERC721.sol";
import {ERC1155} from "@openzeppelin/contracts/token/ERC1155/ERC1155.sol";
import {RedTeamBase} from "./RedTeamBase.sol";
import {OilskinAccount} from "../../src/account/OilskinAccount.sol";

contract MockRedTeamLpNft is ERC721 {
    constructor() ERC721("RedTeam LP", "RT-LP") {}

    function mint(address to, uint256 id) external {
        _mint(to, id);
    }
}

contract MockRedTeamMultiNft is ERC1155 {
    constructor() ERC1155("") {}

    function mint(address to, uint256 id, uint256 amount) external {
        _mint(to, id, amount, "");
    }

    function mintBatch(address to, uint256[] calldata ids, uint256[] calldata amounts) external {
        _mintBatch(to, ids, amounts, "");
    }
}

/// @notice RT-20261129-60 (Open; recorded again in the 2026-12-03 notes as "another route"), the NFT route.
///         The account's keeper-path refusal list (`OilskinAccount._decodeTokenOp`) covered ERC-20 movers and the
///         lending calls, but not the NFT movers: a grant aimed straight at an NFT contract (one the product never
///         issues — a phished or tampered grant screen) let a keeper call `setApprovalForAll` and make itself
///         operator of every unstaked LP NFT, an approval that outlives `revokeAll` — the shape `4190794` closed for
///         Aave's `approvePositionManager` — and move NFTs with either ERC-721 `safeTransferFrom` shape or ERC-1155
///         `safeTransferFrom` / `safeBatchTransferFrom`, all uncharged.
///         Fix: those selectors are refused on the keeper path with the file's existing error grammar
///         (`UnbudgetableSelector`), like the other movers the budget cannot read. An NFT transfer is not a
///         budgetable ERC-20 quantity, so charging it would be a fiction; refusal is the honest answer. The owner
///         path is untouched.
///         These tests ASSERT THE SAFE OUTCOME, so they fail on the pre-fix code (the named proof's messages are kept
///         verbatim) and pass after it. The two controls pass on both.
contract RedTeamWfCtrRouterNftGrantTest is RedTeamBase {
    MockRedTeamLpNft nft;
    MockRedTeamMultiNft multi;

    uint256 constant TOKEN_ID = 7;
    uint256 constant TOKEN_ID_2 = 8;

    bytes4 constant SEL_SET_APPROVAL_FOR_ALL = bytes4(keccak256("setApprovalForAll(address,bool)"));
    bytes4 constant SEL_SAFE_TRANSFER_FROM = bytes4(keccak256("safeTransferFrom(address,address,uint256)"));
    bytes4 constant SEL_SAFE_TRANSFER_FROM_DATA =
        bytes4(keccak256("safeTransferFrom(address,address,uint256,bytes)"));
    bytes4 constant SEL_1155_SAFE_TRANSFER_FROM =
        bytes4(keccak256("safeTransferFrom(address,address,uint256,uint256,bytes)"));
    bytes4 constant SEL_1155_SAFE_BATCH_TRANSFER_FROM =
        bytes4(keccak256("safeBatchTransferFrom(address,address,uint256[],uint256[],bytes)"));
    bytes4 constant SEL_TRANSFER_FROM = bytes4(keccak256("transferFrom(address,address,uint256)"));

    function setUp() public override {
        super.setUp();
        nft = new MockRedTeamLpNft();
        nft.mint(address(acct), TOKEN_ID);
        nft.mint(address(acct), TOKEN_ID_2);
        multi = new MockRedTeamMultiNft();
        multi.mint(address(acct), TOKEN_ID, 5);
        uint256[] memory ids = new uint256[](2);
        ids[0] = TOKEN_ID;
        ids[1] = TOKEN_ID_2;
        uint256[] memory amounts = new uint256[](2);
        amounts[0] = 3;
        amounts[1] = 4;
        multi.mintBatch(address(acct), ids, amounts);
    }

    /// The owner signs a plain grant on the NFT contract itself, for one selector (the start the row assumes).
    function _grantOn(address target, bytes4 sel) internal {
        vm.prank(alice);
        acct.grant(keeper, _permPlain(target, sel, _limits1(address(usdc), 1), 0));
    }

    function _keeperCall(address target, bytes memory data) internal returns (bool ok, bytes4 sel) {
        return _keeperTry(keeper, acct, _one(_call(target, data)));
    }

    /// Attack 1: `setApprovalForAll(keeper, true)` — the keeper becomes operator of every unstaked LP NFT, and the
    /// approval outlives `revokeAll`.
    function test_RT60_keeperCannotMakeItselfOperatorOfTheAccountsNfts() public {
        _grantOn(address(nft), SEL_SET_APPROVAL_FOR_ALL);
        (bool ok, bytes4 sel) =
            _keeperCall(address(nft), abi.encodeWithSelector(SEL_SET_APPROVAL_FOR_ALL, keeper, true));
        assertFalse(ok, "setApprovalForAll is not refused, not budgeted");
        assertEq(sel, OilskinAccount.UnbudgetableSelector.selector, "refused with the existing error grammar");
        assertFalse(nft.isApprovedForAll(address(acct), keeper), "the keeper is not an operator of the account's NFTs");

        // The prize the row names: the approval would have survived revokeAll. With no operator set, the keeper
        // cannot move the NFT even after every grant is dead.
        vm.prank(alice);
        acct.revokeAll();
        vm.prank(keeper);
        (bool moved,) = address(nft).call(
            abi.encodeWithSelector(SEL_TRANSFER_FROM, address(acct), keeper, TOKEN_ID)
        );
        assertFalse(moved, "after revokeAll the keeper still cannot move the NFT");
        assertEq(nft.ownerOf(TOKEN_ID), address(acct), "the NFT stays with the account");
    }

    /// Attack 2: ERC-721 `safeTransferFrom(address,address,uint256)` moved the NFT straight out, uncharged.
    function test_RT60_keeperCannotSafeTransferTheAccountsNft() public {
        _grantOn(address(nft), SEL_SAFE_TRANSFER_FROM);
        (bool ok, bytes4 sel) =
            _keeperCall(address(nft), abi.encodeWithSelector(SEL_SAFE_TRANSFER_FROM, address(acct), keeper, TOKEN_ID));
        assertFalse(ok, "safeTransferFrom(address,address,uint256) passed the keeper path free");
        assertEq(sel, OilskinAccount.UnbudgetableSelector.selector, "refused with the existing error grammar");
        assertEq(nft.ownerOf(TOKEN_ID), address(acct), "the NFT stays with the account");
    }

    /// Attack 2b: the ERC-721 `safeTransferFrom` shape that carries `bytes` data.
    function test_RT60_keeperCannotSafeTransferTheAccountsNftWithData() public {
        _grantOn(address(nft), SEL_SAFE_TRANSFER_FROM_DATA);
        (bool ok, bytes4 sel) = _keeperCall(
            address(nft),
            abi.encodeWithSelector(SEL_SAFE_TRANSFER_FROM_DATA, address(acct), keeper, TOKEN_ID_2, "")
        );
        assertFalse(ok, "safeTransferFrom(address,address,uint256,bytes) passed the keeper path free");
        assertEq(sel, OilskinAccount.UnbudgetableSelector.selector, "refused with the existing error grammar");
        assertEq(nft.ownerOf(TOKEN_ID_2), address(acct), "the NFT stays with the account");
    }

    /// Attack 2c: ERC-1155 `safeTransferFrom(address,address,uint256,uint256,bytes)`.
    function test_RT60_keeperCannotSafeTransferTheAccountsErc1155() public {
        _grantOn(address(multi), SEL_1155_SAFE_TRANSFER_FROM);
        (bool ok, bytes4 sel) = _keeperCall(
            address(multi),
            abi.encodeWithSelector(SEL_1155_SAFE_TRANSFER_FROM, address(acct), keeper, TOKEN_ID, 5, "")
        );
        assertFalse(ok, "ERC-1155 safeTransferFrom passed the keeper path free");
        assertEq(sel, OilskinAccount.UnbudgetableSelector.selector, "refused with the existing error grammar");
        assertEq(multi.balanceOf(address(acct), TOKEN_ID), 8, "the ERC-1155 balance stays with the account");
    }

    /// Attack 2d: ERC-1155 `safeBatchTransferFrom`.
    function test_RT60_keeperCannotSafeBatchTransferTheAccountsErc1155() public {
        _grantOn(address(multi), SEL_1155_SAFE_BATCH_TRANSFER_FROM);
        uint256[] memory ids = new uint256[](2);
        ids[0] = TOKEN_ID;
        ids[1] = TOKEN_ID_2;
        uint256[] memory amounts = new uint256[](2);
        amounts[0] = 3;
        amounts[1] = 4;
        (bool ok, bytes4 sel) = _keeperCall(
            address(multi),
            abi.encodeWithSelector(
                SEL_1155_SAFE_BATCH_TRANSFER_FROM, address(acct), keeper, ids, amounts, ""
            )
        );
        assertFalse(ok, "ERC-1155 safeBatchTransferFrom passed the keeper path free");
        assertEq(sel, OilskinAccount.UnbudgetableSelector.selector, "refused with the existing error grammar");
        assertEq(multi.balanceOf(address(acct), TOKEN_ID), 8, "the ERC-1155 balance stays with the account");
        assertEq(multi.balanceOf(address(acct), TOKEN_ID_2), 4, "the batch stays with the account");
    }

    /// CONTROL: the shared `transferFrom(address,address,uint256)` selector is parsed by the budget (as an ERC-20
    /// move) and refused `TokenNotBudgeted` when the NFT contract has no token limit — the control the named proof
    /// records. Passes before and after the fix.
    function test_control_erc721TransferFromIsParsedAndRefusedTokenNotBudgeted() public {
        _grantOn(address(nft), SEL_TRANSFER_FROM);
        (bool ok, bytes4 sel) =
            _keeperCall(address(nft), abi.encodeWithSelector(SEL_TRANSFER_FROM, address(acct), keeper, TOKEN_ID));
        assertFalse(ok, "a keeper cannot move an NFT through the shared transferFrom selector");
        assertEq(sel, OilskinAccount.TokenNotBudgeted.selector, "the parser sees it and the NFT has no budget");
        assertEq(nft.ownerOf(TOKEN_ID), address(acct), "the NFT stays with the account");
    }

    /// CONTROL: the owner's own `setApprovalForAll` runs outside the keeper path and is untouched.
    function test_control_ownerStillApprovesAnNftOperator() public {
        _ownerExecPlain(address(nft), abi.encodeWithSelector(SEL_SET_APPROVAL_FOR_ALL, address(this), true));
        assertTrue(nft.isApprovedForAll(address(acct), address(this)), "the owner's own approval still works");
    }
}
