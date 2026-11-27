//! `repay`: USDC from the Account's USDC ATA to the Kamino reserve. `u64::MAX` repays everything.

use crate::errors::OilskinError;
use crate::events::Repaid;
use crate::health;
use crate::instructions::kamino_ctx::*;
use crate::kamino;
use crate::state::{UserAccount, ACCOUNT_SEED};
use anchor_lang::prelude::*;
use anchor_spl::token::TokenAccount;

#[derive(Accounts)]
pub struct Repay<'info> {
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

pub fn handler<'info>(ctx: Context<'info, Repay<'info>>, amount_usdc: u64) -> Result<()> {
    require!(amount_usdc > 0, OilskinError::ZeroAmount);
    let owner_key = ctx.accounts.owner.key();
    let bump = [ctx.accounts.account.bump];
    let seeds: &[&[u8]] = &[ACCOUNT_SEED, owner_key.as_ref(), &bump];
    let k = &ctx.accounts.kamino;
    // RT-20261124-27: the farm accounts are checked against the reserves' own fields first, before any klend CPI.
    let usdc_farm = kamino::farm_metas(&k.usdc_reserve, kamino::FarmKind::Debt, &ctx.accounts.obligation.key(), &ctx.accounts.usdc_farm)?;

    kamino::refresh_all(k, &ctx.accounts.obligation, ctx.remaining_accounts)?;
    kamino::repay(k, &ctx.accounts.usdc_farm, usdc_farm, &ctx.accounts.account.to_account_info(), &ctx.accounts.obligation, &ctx.accounts.account_usdc.to_account_info(), amount_usdc, seeds)?;
    let hf = if kamino::refresh_after(k, &ctx.accounts.obligation, ctx.remaining_accounts)? {
        health::hf_bps(&kamino::read_obligation(&ctx.accounts.obligation, Clock::get()?.slot)?)?
    } else {
        health::HF_NO_DEBT
    };


    // D9 (founder, 2026-09-13), the twin of `StrategyRouter._rerecordEntryHf`: an OWNER action that
    // moves debt or collateral re-records the entry, so the ladder always describes where the owner
    // has put the position. `keeper_protect` is a different instruction and does NOT do this — a
    // keeper that could rewrite the ladder it is judged against would loosen its own bounds on
    // every rung it fired. A position left with no debt records nothing: the sentinel is cleared,
    // and the next borrow writes a fresh entry.
    ctx.accounts.account.entry_hf_bps = if hf == health::HF_NO_DEBT { 0 } else { hf };
    emit!(Repaid { account: ctx.accounts.account.key(), amount_usdc, hf_after_bps: hf });
    Ok(())
}
