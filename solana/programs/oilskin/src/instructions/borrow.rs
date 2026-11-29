//! `borrow`: USDC from the Kamino reserve into the Account's USDC ATA, with the entry floor enforced HERE —
//! after the borrow the refreshed HF must be ≥ ENTRY_HF_FLOOR (the generated constant: 1.13 since Next up 89, 2026-11-28;
//! 1.25 before) and the LTV ≤ the reserve's own LTV — the
//! only two ceilings since 2026-09-12 (no product-wide cap; BUILD-PLAN D7). The refreshed HF is then RECORDED
//! on the Account (`entry_hf_bps`, the twin of `StrategyRouter.entryHfWad`): the ladder `keeper_protect` judges
//! against derives from it (SOLANA-ARCHITECTURE §14.2), and the last borrow is the record. The owner also signs
//! `max_debt_after_usdc`, the most debt they expect after this borrow (RT-20261128-2), so a duplicate is refused.

use crate::errors::OilskinError;
use crate::events::Borrowed;
use crate::health;
use crate::instructions::kamino_ctx::*;
use crate::kamino;
use crate::state::{UserAccount, ACCOUNT_SEED};
use anchor_lang::prelude::*;
use anchor_spl::token::TokenAccount;

#[derive(Accounts)]
pub struct Borrow<'info> {
    pub owner: Signer<'info>,
    #[account(mut, seeds = [ACCOUNT_SEED, owner.key().as_ref()], bump = account.bump, has_one = owner @ OilskinError::NotOwner)]
    pub account: Account<'info, UserAccount>,
    /// CHECK: the Account's obligation; klend owns it.
    #[account(mut, owner = kamino::KLEND_PROGRAM, constraint = obligation.key() == account.obligation @ OilskinError::WrongKaminoAccount)]
    pub obligation: UncheckedAccount<'info>,
    #[account(mut, associated_token::mint = kamino::USDC_MINT, associated_token::authority = account)]
    pub account_usdc: Account<'info, TokenAccount>,
    pub kamino: KaminoCtx<'info>,
    pub usdc_farm: FarmPair<'info>,
}

pub fn handler<'info>(ctx: Context<'info, Borrow<'info>>, amount_usdc: u64, max_debt_after_usdc: u64) -> Result<()> {
    require!(amount_usdc > 0, OilskinError::ZeroAmount);
    let owner_key = ctx.accounts.owner.key();
    let bump = [ctx.accounts.account.bump];
    let seeds: &[&[u8]] = &[ACCOUNT_SEED, owner_key.as_ref(), &bump];
    let k = &ctx.accounts.kamino;
    // RT-20261124-27: the farm accounts are checked against the reserves' own fields first, before any klend CPI.
    let usdc_farm = kamino::farm_metas(&k.usdc_reserve, kamino::FarmKind::Debt, &ctx.accounts.obligation.key(), &ctx.accounts.usdc_farm)?;

    kamino::refresh_all(k, &ctx.accounts.obligation, ctx.remaining_accounts)?;
    kamino::borrow(k, &ctx.accounts.usdc_farm, usdc_farm, &ctx.accounts.account.to_account_info(), &ctx.accounts.obligation, &ctx.accounts.account_usdc.to_account_info(), amount_usdc, seeds)?;
    kamino::refresh_after(k, &ctx.accounts.obligation, ctx.remaining_accounts)?;

    let view = kamino::read_obligation(&ctx.accounts.obligation, Clock::get()?.slot)?;
    // RT-20261128-2: the owner signs the most debt they expect after this borrow (what they owed, this borrow, a small
    // slack for interest). A duplicate of this borrow — one whose send threw after it was broadcast, signed again on a
    // page whose RPC lied about when the first could still land — is refused here, on chain, whatever the RPC said.
    let owed = health::owed_to_close(&view).unwrap_or(0);
    require!(owed <= max_debt_after_usdc as u128, OilskinError::DebtAboveExpected);
    let zec = kamino::read_reserve(&k.zec_reserve)?;
    let hf = health::require_entry_floor(&view, OilskinError::EntryHfTooLow)?;
    let ltv = health::ltv_bps(&view)?;
    require!(ltv <= health::offered_ltv_cap_bps(zec.loan_to_value_pct), OilskinError::LtvAboveOffer);

    // A dust borrow reads as the no-debt sentinel and records nothing; the previous record stands.
    if hf != health::HF_NO_DEBT {
        ctx.accounts.account.entry_hf_bps = hf;
    }
    emit!(Borrowed { account: ctx.accounts.account.key(), amount_usdc, hf_after_bps: hf, ltv_after_bps: ltv, entry_hf_bps: ctx.accounts.account.entry_hf_bps });
    Ok(())
}
