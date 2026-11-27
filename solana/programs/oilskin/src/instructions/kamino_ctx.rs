//! The Kamino account set every position instruction needs, validated by address against the generated
//! constants (which shared pins to docs/VERIFIED-SOLANA-FACTS.md). One composite, reused by deposit, borrow,
//! repay, withdraw, close_position and keeper_protect, so a wrong vault cannot be passed to any of them.

use crate::generated::addresses::*;
use anchor_lang::prelude::*;
use anchor_lang::solana_program::sysvar::SysvarId;
use anchor_spl::token::Token;

#[derive(Accounts)]
pub struct KaminoCtx<'info> {
    /// CHECK: Kamino Lend, by address.
    #[account(address = KLEND_PROGRAM, executable)]
    pub klend_program: UncheckedAccount<'info>,
    /// CHECK: the ZCASH market, by address.
    #[account(address = ZCASH_LENDING_MARKET)]
    pub lending_market: UncheckedAccount<'info>,
    /// CHECK: klend's market authority PDA, derived here so a wrong one cannot be passed.
    #[account(
        seeds = [KLEND_SEED_LENDING_MARKET_AUTHORITY, ZCASH_LENDING_MARKET.as_ref()],
        bump,
        seeds::program = KLEND_PROGRAM,
    )]
    pub lending_market_authority: UncheckedAccount<'info>,
    /// CHECK: by address.
    #[account(mut, address = ZEC_RESERVE)]
    pub zec_reserve: UncheckedAccount<'info>,
    /// CHECK: by address.
    #[account(mut, address = USDC_RESERVE)]
    pub usdc_reserve: UncheckedAccount<'info>,
    /// CHECK: by address.
    #[account(address = ZEC_MINT)]
    pub zec_mint: UncheckedAccount<'info>,
    /// CHECK: by address.
    #[account(address = USDC_MINT)]
    pub usdc_mint: UncheckedAccount<'info>,
    /// CHECK: by address.
    #[account(mut, address = ZEC_LIQUIDITY_SUPPLY)]
    pub zec_liquidity_supply: UncheckedAccount<'info>,
    /// CHECK: by address.
    #[account(mut, address = ZEC_COLLATERAL_MINT)]
    pub zec_collateral_mint: UncheckedAccount<'info>,
    /// CHECK: by address.
    #[account(mut, address = ZEC_COLLATERAL_SUPPLY)]
    pub zec_collateral_supply: UncheckedAccount<'info>,
    /// CHECK: by address.
    #[account(mut, address = USDC_LIQUIDITY_SUPPLY)]
    pub usdc_liquidity_supply: UncheckedAccount<'info>,
    /// CHECK: by address.
    #[account(mut, address = USDC_FEE_VAULT)]
    pub usdc_fee_vault: UncheckedAccount<'info>,
    /// CHECK: the Scope `OraclePrices` account the reserves name — NOT pinned (RT-20261127-2). Kamino's market owner
    /// can move a reserve to another price account at any time, and a pin locked every exit when it did. Each
    /// reserve's refresh takes the oracle accounts its OWN config names, found by key among this account and the
    /// instruction's remaining accounts (`kamino::oracle_keys`); klend checks each against the same config. A
    /// client passes the ZEC reserve's Scope feed here and any other configured oracle as a remaining account.
    pub scope_prices: UncheckedAccount<'info>,
    /// CHECK: Kamino Farms, by address (in every klend V2 account list).
    #[account(address = FARMS_PROGRAM, executable)]
    pub farms_program: UncheckedAccount<'info>,
    /// CHECK: the instructions sysvar, by address.
    #[account(address = Instructions::id())]
    pub instructions_sysvar: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
}

/// One reserve farm slot pair for klend's V2 calls (RT-20261124-27): the reserve's farm state and this obligation's
/// farm user state — or, when the reserve has no farm, klend's own program id in both (klend's "none"). Deliberately
/// NOT part of `KaminoCtx`: `deposit_for_burn` shares that composite, only refreshes, and is already at the size
/// limit. `zec_farm` (the ZEC reserve's collateral farm) rides on deposit, withdraw, close_position and
/// keeper_protect; `usdc_farm` (the USDC reserve's debt farm) on borrow, repay, close_position and keeper_protect.
/// Both are Anchor OPTIONAL accounts: "no farm" is `None` — the client passes THIS program's id, read-only, which is
/// how every Anchor client encodes it — and a farm is `Some`, which `mut` makes every client mark writable (klend
/// needs both writable; a CPI cannot raise a read-only account). The program translates `None` into klend's own
/// "none" (the klend id) for the CPI. `kamino::farm_metas` checks both against the reserve's own field and the PDA
/// before any klend CPI.
#[derive(Accounts)]
pub struct FarmPair<'info> {
    /// CHECK: the reserve farm state (`None` = no farm) — verified in `kamino::farm_metas` against the reserve's field.
    #[account(mut)]
    pub farm_state: Option<UncheckedAccount<'info>>,
    /// CHECK: `["user", farm_state, obligation]` under Kamino Farms (`None` = no farm) — verified in `kamino::farm_metas`.
    #[account(mut)]
    pub user_state: Option<UncheckedAccount<'info>>,
}
