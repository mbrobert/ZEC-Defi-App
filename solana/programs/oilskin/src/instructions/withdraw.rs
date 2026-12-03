//! `withdraw`: collateral (in cToken units; `u64::MAX` = all) from Kamino to the Account's ZEC ATA, with the
//! exit floor enforced HERE — after the withdraw the refreshed HF must be ≥ ENTRY_HF_FLOOR unless the debt is
//! dust (the shared LOAN_DUST_UNITS threshold), in which case everything may leave.

use crate::errors::OilskinError;
use crate::events::Withdrawn;
use crate::health;
use crate::instructions::kamino_ctx::*;
use crate::kamino;
use crate::state::{sweep_excess_lamports, UserAccount, ACCOUNT_SEED};
use anchor_lang::prelude::*;
use anchor_spl::token::TokenAccount;

#[derive(Accounts)]
pub struct Withdraw<'info> {
    /// Writable: a full withdraw lets klend close the obligation and refund its rent to the Account PDA, which goes on
    /// to the wallet that paid it (RT-20261126-26).
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(mut, seeds = [ACCOUNT_SEED, owner.key().as_ref()], bump = account.bump, has_one = owner @ OilskinError::NotOwner)]
    pub account: Account<'info, UserAccount>,
    /// CHECK: the Account's obligation; klend owns it.
    #[account(mut, owner = kamino::KLEND_PROGRAM, constraint = obligation.key() == account.obligation @ OilskinError::WrongKaminoAccount)]
    pub obligation: UncheckedAccount<'info>,
    #[account(mut, associated_token::mint = kamino::ZEC_MINT, associated_token::authority = account)]
    pub account_zec: Account<'info, TokenAccount>,
    pub kamino: KaminoCtx<'info>,
    pub zec_farm: FarmPair<'info>,
}

pub fn handler<'info>(ctx: Context<'info, Withdraw<'info>>, collateral_amount: u64) -> Result<()> {
    require!(collateral_amount > 0, OilskinError::ZeroAmount);
    let owner_key = ctx.accounts.owner.key();
    let bump = [ctx.accounts.account.bump];
    let seeds: &[&[u8]] = &[ACCOUNT_SEED, owner_key.as_ref(), &bump];
    let k = &ctx.accounts.kamino;
    // RT-20261124-27: the farm accounts are checked against the reserves' own fields first, before any klend CPI.
    let zec_farm = kamino::farm_metas(&k.zec_reserve, kamino::FarmKind::Collateral, &ctx.accounts.obligation.key(), &ctx.accounts.zec_farm)?;

    kamino::refresh_all(k, &ctx.accounts.obligation, ctx.remaining_accounts)?;
    kamino::withdraw(k, &ctx.accounts.zec_farm, zec_farm, &ctx.accounts.account.to_account_info(), &ctx.accounts.obligation, &ctx.accounts.account_zec.to_account_info(), collateral_amount, seeds)?;
    // klend closes an obligation that a full withdraw empties: nothing is left, so nothing to check.
    let hf = if kamino::refresh_after(k, &ctx.accounts.obligation, ctx.remaining_accounts)? {
        let view = kamino::read_obligation(&ctx.accounts.obligation, Clock::get()?.slot)?;
        if health::debt_is_dust(&view) {
            health::HF_NO_DEBT
        } else {
            health::require_entry_floor(&view, OilskinError::ExitHfTooLow)?
        }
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
    sweep_excess_lamports(&ctx.accounts.account.to_account_info(), &ctx.accounts.owner.to_account_info())?;
    emit!(Withdrawn { account: ctx.accounts.account.key(), collateral_amount, hf_after_bps: hf });
    Ok(())
}
