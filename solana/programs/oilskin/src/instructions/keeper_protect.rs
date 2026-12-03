//! `keeper_protect` — the keeper's whole surface, one instruction (docs/SOLANA-ARCHITECTURE.md §3, decision 1).
//!
//! Why it is shaped this way. Kamino refuses to release collateral while the obligation's LTV is above the
//! reserve's cap (`WithdrawTooLarge`), which is exactly the state the ladder acts in — so "withdraw, sell,
//! repay" is impossible on this venue. The order is therefore **repay first, then withdraw what the repayment
//! earned**: this instruction itself moves `keeper_usdc_in` from the keeper's own USDC token account into the
//! Account's (the keeper's capital or a flash loan), repays `repay_usdc` to Kamino, withdraws `sell_zec` of
//! collateral into the Account's ZEC token account, and transfers exactly what was withdrawn — never more —
//! on into the keeper's own ZEC token account, provided **the keeper's own payment** covers that ZEC at the
//! Scope price less the grant's slippage allowance. The payment is pulled here, not trusted to an earlier instruction, because
//! a balance cannot say whose money it is: until 2026-11-16 the floor was checked against `repay_usdc`, and a
//! keeper could repay with the owner's idle USDC and be handed collateral for it (AUDIT-2026-11-16 S-PA).
//! `repay_usdc` may exceed `keeper_usdc_in` — the rest comes from the Account's idle USDC and earns the keeper
//! nothing. The ZEC reaches the keeper inside this same instruction: until 2026-11-26 it was only approved
//! to the keeper as SPL delegate and pulled in a second transaction, and the owner's `transfer_out` took it
//! first — the keeper's USDC repaid the debt and the owner kept the ZEC (RT-20261124-19, RT-20261126-4). The
//! keeper sells it wherever it likes; the program never swaps and never touches a venue it has not been
//! built against. With `sell_zec = 0` the same
//! instruction is a plain repay from the Account's idle USDC and takes no payment; `repay_usdc = REPAY_ALL_IDLE`
//! (u64::MAX) then repays the whole balance as it stands at run time, inside the repay budget.
//!
//! What the chain checks that Base decides off-chain: the grant is live and the rung is allowed; the budgets
//! are charged from the ARGUMENTS before any CPI; the refreshed health factor is actually below the named
//! rung, and the named rung is the most severe crossed rung the grant allows; and afterwards the health
//! factor reached the rung's disarm level or a budget is exhausted, or a plain repay spent all the Account's idle
//! USDC (RT-20261127-5) — an action that changed nothing cannot succeed. Collateral leaves Kamino only into the
//! Account's own token account, and leaves that account for the keeper's only in the amount Kamino released, paid
//! for by money this instruction itself received from the keeper. Nothing is ever left delegated.

use crate::errors::OilskinError;
use crate::events::KeeperProtected;
use crate::generated::ladder::{Rung, HF_HYSTERESIS_BPS, RUNG_ID_WARN};
use crate::health;
use crate::instructions::kamino_ctx::*;
use crate::kamino;
use crate::state::{Grant, UserAccount, ACCOUNT_SEED, GRANT_SEED};
use anchor_lang::prelude::*;
use anchor_spl::token::{self, Token, TokenAccount, Transfer};

#[derive(Accounts)]
pub struct KeeperProtect<'info> {
    pub keeper: Signer<'info>,
    /// Writable because klend's V2 deposit/withdraw list the obligation owner as writable.
    #[account(mut, seeds = [ACCOUNT_SEED, account.owner.as_ref()], bump = account.bump)]
    pub account: Account<'info, UserAccount>,
    #[account(
        mut,
        seeds = [GRANT_SEED, account.key().as_ref(), keeper.key().as_ref()],
        bump = grant.bump,
        constraint = grant.keeper == keeper.key() @ OilskinError::GrantNotLive,
        constraint = grant.account == account.key() @ OilskinError::GrantNotLive,
    )]
    pub grant: Account<'info, Grant>,
    /// CHECK: the Account's obligation; klend owns it while a position exists.
    #[account(mut, owner = kamino::KLEND_PROGRAM, constraint = obligation.key() == account.obligation @ OilskinError::WrongKaminoAccount)]
    pub obligation: UncheckedAccount<'info>,
    #[account(mut, associated_token::mint = kamino::ZEC_MINT, associated_token::authority = account)]
    pub account_zec: Account<'info, TokenAccount>,
    #[account(mut, associated_token::mint = kamino::USDC_MINT, associated_token::authority = account)]
    pub account_usdc: Account<'info, TokenAccount>,
    /// The keeper's own USDC, which a sale is paid from. Any token account the keeper signer is the authority of.
    #[account(mut, token::mint = kamino::USDC_MINT, token::authority = keeper)]
    pub keeper_usdc: Account<'info, TokenAccount>,
    /// The keeper's own ZEC, which a sale's ZEC is paid into in this same instruction (RT-20261124-19). Any ZEC
    /// token account whose SPL owner is the keeper signer: never the Account's, never the owner's (a grant
    /// cannot name the owner as keeper), and a delegate is not an owner.
    #[account(mut, token::mint = kamino::ZEC_MINT, token::authority = keeper)]
    pub keeper_zec: Account<'info, TokenAccount>,
    pub kamino: KaminoCtx<'info>,
    pub token_program: Program<'info, Token>,
    pub zec_farm: FarmPair<'info>,
    pub usdc_farm: FarmPair<'info>,
}

/// The most severe rung of `ladder` the grant allows whose threshold `hf_bps` is below. `None` when no allowed
/// rung is crossed. The ladder is the ACCOUNT's (`health::ladder_for_recorded(entry_hf_bps)`, §14.2) — the
/// floor's only for an account with no record.
fn expected_rung(hf_bps: u64, allowed_rungs: u8, ladder: &[Rung; 4]) -> Option<u8> {
    for i in (0..ladder.len()).rev() {
        let r = ladder[i];
        if allowed_rungs & (1u8 << i) != 0 && hf_bps < r.hf_bps {
            return Some(i as u8);
        }
    }
    None
}

/// USDC base units that `zec_amount` (base units) is worth at the Scope price, less `slippage_bps`.
/// exact integer arithmetic: zec × value × 10^6 × (10000 − s) / (10^8 × 10^exp × 10000).
fn sale_floor_usdc(zec_amount: u64, price_value: u64, price_exp: u64, slippage_bps: u16) -> Result<u64> {
    let num = (zec_amount as u128)
        .checked_mul(price_value as u128)
        .and_then(|x| x.checked_mul(1_000_000))
        .and_then(|x| x.checked_mul(10_000u128 - slippage_bps as u128))
        .ok_or(OilskinError::HealthOverflow)?;
    // `price_exp as u32` truncated (2^32 + 8 read as 8) and `pow` panicked past 10^38: both now refuse by name.
    let scale = u32::try_from(price_exp).ok().and_then(|e| 10u128.checked_pow(e)).ok_or(OilskinError::HealthOverflow)?;
    let den = 100_000_000u128
        .checked_mul(scale)
        .and_then(|x| x.checked_mul(10_000))
        .ok_or(OilskinError::HealthOverflow)?;
    Ok(u64::try_from(num / den).map_err(|_| OilskinError::HealthOverflow)?)
}

/// An unused slot in a Scope price chain (klend's `[u16; 4]`, docs/VERIFIED-SOLANA-FACTS.md: ZEC is [430, 65535…]).
const SCOPE_CHAIN_UNUSED: u16 = u16::MAX;

/// The one Scope index the sale floor reads: the reserve's own price chain, which must be a single index
/// `[i, unused, unused, unused]` (a multi-link chain is a product of prices the floor does not compute — refused by
/// name; the keeper is refused, the owner is not affected). Before RT-20261127-2's fix the index was pinned to 430,
/// so a chain Kamino moved stopped every keeper sale.
fn sale_price_index(chain: [u16; 4]) -> Result<u16> {
    require!(
        chain[0] != SCOPE_CHAIN_UNUSED && chain[1..] == [SCOPE_CHAIN_UNUSED; 3],
        OilskinError::ScopeChainMismatch
    );
    Ok(chain[0])
}

/// The sale floor reads Scope only, so a sale is allowed only while Scope is the ZEC reserve's ONLY oracle. Once the
/// program forwards a configured Pyth or Switchboard feed (RT-20261127-2), klend may price ZEC from it, and the
/// price-status bits then describe that price, not the Scope entry the floor reads (review of 83fcf3b). Refuses the
/// keeper's sale only; repays and the owner's exits do not price anything here.
fn require_scope_only(pyth: &Pubkey, switchboard_price: &Pubkey, switchboard_twap: &Pubkey) -> Result<()> {
    require!(
        kamino::oracle_is_none(pyth) && kamino::oracle_is_none(switchboard_price) && kamino::oracle_is_none(switchboard_twap),
        OilskinError::SaleOracleNotScopeOnly
    );
    Ok(())
}

/// Whether the Scope price the sale floor reads is the one Kamino itself prices the ZEC reserve with, and fresh
/// by the reserve's own rule. Pure, so the rule can be tested.
///
/// - the Scope account read must be the one the reserve's `scope_price_feed` names (`read_feed`), and the reserve
///   must name one (a reserve priced without Scope cannot floor a sale here);
/// - its price chain must be a single index (`sale_price_index`);
/// - the dated price must not be in the future and must be no older than `max_age_price_seconds` at `now`.
/// Before 2026-11-22 the floor read index 430 raw with none of these (AUDIT-2026-11-22, hardening); until
/// RT-20261127-2's fix the feed and the index were pinned too.
fn check_sale_price(
    reserve_feed: &Pubkey,
    read_feed: &Pubkey,
    chain: [u16; 4],
    max_age_price_seconds: u64,
    price_unix_timestamp: u64,
    now: i64,
) -> Result<()> {
    require!(!kamino::oracle_is_none(reserve_feed) && reserve_feed == read_feed, OilskinError::ScopeFeedMismatch);
    sale_price_index(chain)?;
    let now = u64::try_from(now).map_err(|_| OilskinError::ScopePriceStale)?;
    require!(price_unix_timestamp <= now, OilskinError::ScopePriceStale);
    require!(now - price_unix_timestamp <= max_age_price_seconds, OilskinError::ScopePriceStale);
    Ok(())
}

/// `repay_usdc` meaning "all of it" (review of RT-20261127-5): on a plain repay (`sell_zec = 0`) the program repays the
/// Account's whole USDC balance as it stands when the instruction runs, clamped to the repay budget's remainder. A
/// keeper that sized the repay from an earlier read could be made to leave a remainder by a donation landing first —
/// one unit a slot from anyone — and every such repay was refused `ProtectionIneffective`. Not valid with a sale: there
/// it is a repay over any budget and refused as one.
pub const REPAY_ALL_IDLE: u64 = u64::MAX;

/// The repay this instruction makes. `REPAY_ALL_IDLE` on a plain repay resolves to min(balance, repay budget left);
/// anything else is the argument, judged against the budget by the caller. Pure.
fn resolve_repay(repay_usdc: u64, sell_zec: u64, balance: u64, repay_left: u64) -> u64 {
    if repay_usdc == REPAY_ALL_IDLE && sell_zec == 0 {
        balance.min(repay_left)
    } else {
        repay_usdc
    }
}

/// What a repay was charged for but klend did not take: `asked − repaid`, zero when klend took all of it (or,
/// impossibly, more). Pure, so the refund rule can be tested.
fn unused_repay(asked: u64, repaid: u64) -> u64 {
    asked.saturating_sub(repaid)
}

/// The outcome check (step 6): the action reached the rung's disarm level, or exhausted a budget, or — a plain repay
/// only (`sell_zec == 0`) — spent every unit of the Account's idle USDC (`idle_left` = what the Account holds after the
/// repay). Without the last, the cross-chain reserve could never answer the repay rung it exists for: it is sized to lift
/// HF from exactly the rung to its disarm level, the rung fires only strictly below it, so the need always exceeds it
/// and the repay was refused as ineffective while the reserve sat unused (RT-20261127-5). A sale gets no such pass: a
/// sale that changed nothing is still refused. A repay of nothing is refused earlier (`ZeroAmount`).
fn protection_effective(
    hf_after: u64,
    disarm_hf_bps: u64,
    repay_exhausted: bool,
    sell_zec: u64,
    sell_exhausted: bool,
    repay_usdc: u64,
    idle_left: u64,
) -> bool {
    hf_after >= disarm_hf_bps || repay_exhausted || (sell_zec > 0 && sell_exhausted) || (sell_zec == 0 && repay_usdc > 0 && idle_left == 0)
}

/// RT-20261127-15, rule 1: does the Account's own idle USDC reach the rung's disarm level with no sale? `unhealthy_sf`
/// and `debt_sf` are the refreshed obligation's liquidation-threshold value and borrow-factor-adjusted debt value (both
/// × 2^60, klend's own); `idle_value_sf` is the idle USDC at the USDC reserve's market price and borrow factor, the
/// same terms klend would take off the debt for a repay of it. Repaying the whole debt reaches anything. Pure.
fn idle_reaches_disarm(unhealthy_sf: u128, debt_sf: u128, idle_value_sf: u128, disarm_hf_bps: u64) -> bool {
    if idle_value_sf >= debt_sf {
        return true;
    }
    let left = debt_sf - idle_value_sf;
    match unhealthy_sf.checked_mul(health::BPS) {
        Some(num) => num / left >= disarm_hf_bps as u128,
        None => true,
    }
}

/// The idle USDC's value as klend counts debt: units × market price (× 2^60) ÷ 10^decimals × borrow factor ÷ 100.
/// Saturates (a balance too large to value covers any debt). Pure.
fn usdc_debt_value_sf(units: u64, market_price_sf: u128, mint_decimals: u8, borrow_factor_pct: u64) -> u128 {
    let scale = 10u128.checked_pow(mint_decimals as u32).unwrap_or(u128::MAX);
    (units as u128)
        .checked_mul(market_price_sf)
        .map(|x| x / scale)
        .and_then(|x| x.checked_mul(borrow_factor_pct as u128))
        .map(|x| x / 100)
        .unwrap_or(u128::MAX)
}

/// RT-20261127-15, rule 2: a discounted sale is no larger than the rung needs. The smallest sale that works lands HF at
/// the rung's disarm level or, when Kamino's LTV cap binds first (klend releases no collateral above it), at the HF the
/// cap allows — `unhealthy ÷ allowed borrow value` after the sale, both klend's own. A sale may land at most one
/// hysteresis (the floor ladder's, `HF_HYSTERESIS_BPS`) above the larger of the two: room for the keeper's sizing
/// margin, nowhere near "the whole debt's worth". A sale that leaves no debt is never the smallest that works. Pure.
fn sale_within_need(hf_after: u64, disarm_hf_bps: u64, unhealthy_after_sf: u128, allowed_after_sf: u128) -> bool {
    if hf_after == health::HF_NO_DEBT {
        return false;
    }
    let cap_hf = if allowed_after_sf == 0 {
        0
    } else {
        unhealthy_after_sf.checked_mul(health::BPS).map(|n| n / allowed_after_sf).map(|x| u64::try_from(x).unwrap_or(u64::MAX)).unwrap_or(u64::MAX)
    };
    let bound = disarm_hf_bps.max(cap_hf).saturating_add(HF_HYSTERESIS_BPS);
    hf_after <= bound
}

/// klend's total liquidity supply of a reserve, × 2^60: available + borrowed − accumulated protocol fees − accumulated
/// referrer fees − pending referrer fees (klend `ReserveLiquidity::total_supply`, read at klend c3258aa; klend-sdk 12.0.0
/// `getTotalSupplySf`). The fees belong to the protocol and referrers, not to cToken holders, so the exchange rate
/// leaves them out (RT-20261127-14). A reserve whose fees exceed its liquidity is refused by name.
fn reserve_total_supply_sf(available: u64, borrowed_sf: u128, protocol_fees_sf: u128, referrer_fees_sf: u128, pending_referrer_fees_sf: u128) -> Result<u128> {
    (available as u128)
        .checked_mul(health::SF_ONE)
        .and_then(|x| x.checked_add(borrowed_sf))
        .and_then(|x| x.checked_sub(protocol_fees_sf))
        .and_then(|x| x.checked_sub(referrer_fees_sf))
        .and_then(|x| x.checked_sub(pending_referrer_fees_sf))
        .ok_or(OilskinError::HealthOverflow.into())
}

/// cToken units to withdraw for `sell_zec` ZEC base units at the reserve's exchange rate (klend's total supply ÷
/// collateral supply), rounded DOWN. klend pays floor(ctokens × L ÷ S) for them, and with L' = floor(L) ≤ L,
/// floor(floor(x × S ÷ L') × L ÷ S) ≤ x whenever x < L' (a sale is never larger than the reserve), so the ZEC released
/// can never exceed the `sell_zec` the grant was charged for. Rounding up did the opposite once a cToken was worth more
/// than one base unit — it always is after interest accrues — and the handler's own `sold_zec <= sell_zec` check then
/// refused a sale the grant allowed (AUDIT-2026-11-22 RS-2). Until RT-20261127-14 the liquidity left klend's
/// accumulated fees in, so once they were non-zero a sale released fewer ZEC than the grant was charged and the keeper
/// paid for. Pure, so it can be tested.
fn ctokens_for(sell_zec: u64, total_supply_sf: u128, collateral_total_supply: u64) -> Result<u64> {
    let liquidity_total = total_supply_sf / health::SF_ONE;
    if liquidity_total == 0 || collateral_total_supply == 0 {
        return Ok(sell_zec);
    }
    let n = (sell_zec as u128) * (collateral_total_supply as u128);
    u64::try_from(n / liquidity_total).map_err(|_| OilskinError::HealthOverflow.into())
}

/// RT-20261126-21 (Next up 37): the klend price checks a rung needs on the ZEC reserve. A sale prices ZEC (its floor)
/// and needs all six; a plain repay (`sell_zec == 0`) only judges that the rung is crossed and spends the account's own
/// USDC against its own debt, so it needs what klend's own liquidation needs — loaded, fresh, usable — and is not held
/// up by a TWAP that lags spot in a fast fall, while a liquidator is not (VERIFIED-SOLANA-FACTS "klend price-status flags").
pub fn required_price_status(sell_zec: u64) -> u8 {
    if sell_zec > 0 {
        kamino::PRICE_STATUS_ALL_CHECKS
    } else {
        kamino::PRICE_STATUS_LIQUIDATION_CHECKS
    }
}

pub fn price_status_ok(status: u8, sell_zec: u64) -> bool {
    let req = required_price_status(sell_zec);
    status & req == req
}

/// Next up 133: the rung's checks on the ZEC reserve AND on the refreshed obligation. klend's refresh writes the
/// obligation's status as the AND over every reserve it holds a deposit or a borrow in — ZEC and USDC here — so a USDC
/// price check that is clear shows on the obligation (VERIFIED-SOLANA-FACTS "klend price-status flags", read
/// 2026-12-02); klend's own liquidation asks the obligation too. Without it, a sale on such a USDC price passed this gate
/// and was stopped only later in the same (atomic) instruction by klend's own withdraw check, under an unnamed error.
pub fn protect_prices_ok(zec_reserve_status: u8, obligation_status: u8, sell_zec: u64) -> bool {
    price_status_ok(zec_reserve_status, sell_zec) && price_status_ok(obligation_status, sell_zec)
}

pub fn handler<'info>(ctx: Context<'info, KeeperProtect<'info>>, rung_id: u8, repay_usdc: u64, sell_zec: u64, keeper_usdc_in: u64) -> Result<()> {
    let clock = Clock::get()?;
    let now = clock.unix_timestamp;
    let account = &ctx.accounts.account;
    let grant = &mut ctx.accounts.grant;

    // 1. The grant is live and the rung is one it names — on THIS account's ladder (derived from the entry HF it
    //    recorded at its last borrow; the floor's when it has none).
    let ladder = health::ladder_for_recorded(account.entry_hf_bps);
    require!(grant.is_live(account.grant_epoch, now), OilskinError::GrantNotLive);
    require!((rung_id as usize) < ladder.len(), OilskinError::UnknownRung);
    require!(rung_id != RUNG_ID_WARN, OilskinError::RungIsNotifyOnly);
    require!(grant.allowed_rungs & (1u8 << rung_id) != 0, OilskinError::RungNotAllowed);
    require!(repay_usdc > 0 || sell_zec > 0, OilskinError::ZeroAmount);
    // A payment is taken only for a sale, and all of it goes to the debt (S-PA).
    require!(keeper_usdc_in == 0 || sell_zec > 0, OilskinError::KeeperPaymentMisused);
    require!(keeper_usdc_in <= repay_usdc, OilskinError::KeeperPaymentMisused);

    // 2. Period roll, then budgets charged from the ARGUMENTS before any CPI. A plain repay of `REPAY_ALL_IDLE` is the
    //    Account's balance now, inside the budget left (review of RT-20261127-5: a donation cannot leave a remainder).
    grant.roll_period(now);
    let repay_left = grant.repay_usdc_per_period.saturating_sub(grant.repay_usdc_spent);
    let repay_usdc = resolve_repay(repay_usdc, sell_zec, ctx.accounts.account_usdc.amount, repay_left);
    require!(repay_usdc > 0 || sell_zec > 0, OilskinError::ZeroAmount);
    require!(repay_usdc <= repay_left, OilskinError::RepayBudgetExceeded);
    let sell_left = grant.sell_zec_per_period.saturating_sub(grant.sell_zec_spent);
    require!(sell_zec <= sell_left, OilskinError::SellBudgetExceeded);
    grant.repay_usdc_spent += repay_usdc;
    grant.sell_zec_spent += sell_zec;
    let sell_exhausted = grant.sell_zec_per_period > 0 && grant.sell_zec_spent >= grant.sell_zec_per_period;

    // 3. Refresh, then the rung must be real.
    let owner_key = account.owner;
    let bump = [account.bump];
    let seeds: &[&[u8]] = &[ACCOUNT_SEED, owner_key.as_ref(), &bump];
    let k = &ctx.accounts.kamino;
    // RT-20261124-27: the farm accounts are checked against the reserves' own fields first, before any klend CPI.
    let zec_farm = kamino::farm_metas(&k.zec_reserve, kamino::FarmKind::Collateral, &ctx.accounts.obligation.key(), &ctx.accounts.zec_farm)?;
    let usdc_farm = kamino::farm_metas(&k.usdc_reserve, kamino::FarmKind::Debt, &ctx.accounts.obligation.key(), &ctx.accounts.usdc_farm)?;
    kamino::refresh_all(k, &ctx.accounts.obligation, ctx.remaining_accounts)?;
    let zec_reserve = kamino::read_reserve(&k.zec_reserve)?;
    require!(price_status_ok(zec_reserve.price_status, sell_zec), OilskinError::PriceNotChecked);
    // A sale is floored at Scope's ZEC price: before any money moves, that price must be the one Kamino itself
    // uses for this reserve (the feed the reserve names, at its own single-index chain) and fresh by the
    // reserve's own max age. A plain repay (`sell_zec = 0`) prices nothing and is not held up by it.
    let sale_price = if sell_zec > 0 {
        let candidates = kamino::oracle_candidates(k, ctx.remaining_accounts);
        require!(!kamino::oracle_is_none(&zec_reserve.scope_price_feed), OilskinError::ScopeFeedMismatch);
        require_scope_only(&zec_reserve.pyth_price, &zec_reserve.switchboard_price, &zec_reserve.switchboard_twap)?;
        let feed = kamino::find_oracle(&candidates, &zec_reserve.scope_price_feed)?;
        let index = sale_price_index(zec_reserve.scope_price_chain)?;
        let (value, exp, _slot, ts) = kamino::read_scope_price(feed, index)?;
        check_sale_price(&zec_reserve.scope_price_feed, &feed.key(), zec_reserve.scope_price_chain, zec_reserve.max_age_price_seconds, ts, now)?;
        Some((value, exp))
    } else {
        None
    };
    let before = kamino::read_obligation(&ctx.accounts.obligation, clock.slot)?;
    require!(protect_prices_ok(zec_reserve.price_status, before.price_status, sell_zec), OilskinError::PriceNotChecked);
    let hf_before = health::hf_bps(&before)?;
    match expected_rung(hf_before, grant.allowed_rungs, &ladder) {
        None => return err!(OilskinError::RungNotCrossed),
        Some(expected) if expected == rung_id => {}
        Some(expected) if expected > rung_id => return err!(OilskinError::RungUnderstated),
        Some(_) => return err!(OilskinError::RungNotCrossed),
    }
    let rung = ladder[rung_id as usize];

    // RT-20261127-15: what the Account held of its own before the keeper paid anything in.
    let idle_at_start = ctx.accounts.account_usdc.amount;

    // 4. The keeper's payment comes in HERE, from its own token account under its own signature, so the floor
    //    below is checked against money that provably was not the owner's. Then repay (idle USDC plus that).
    let account_info = ctx.accounts.account.to_account_info();
    if keeper_usdc_in > 0 {
        token::transfer(
            CpiContext::new(
                ctx.accounts.token_program.key(),
                Transfer {
                    from: ctx.accounts.keeper_usdc.to_account_info(),
                    to: ctx.accounts.account_usdc.to_account_info(),
                    authority: ctx.accounts.keeper.to_account_info(),
                },
            ),
            keeper_usdc_in,
        )?;
        ctx.accounts.account_usdc.reload()?;
    }
    if repay_usdc > 0 {
        require!(ctx.accounts.account_usdc.amount >= repay_usdc, OilskinError::InsufficientUsdcToClose);
        let usdc_before = ctx.accounts.account_usdc.amount;
        kamino::repay(k, &ctx.accounts.usdc_farm, usdc_farm, &account_info, &ctx.accounts.obligation, &ctx.accounts.account_usdc.to_account_info(), repay_usdc, seeds)?;
        ctx.accounts.account_usdc.reload()?;
        // klend repays at most the debt. The budget was charged on the ARGUMENT before any CPI (so a failed or
        // reverted CPI can never under-charge); what klend did not take is handed back here, so a repay sized
        // a little over a debt that interest had not yet grown into does not spend the rest of the period
        // (AUDIT-2026-11-22, hardening). Never more than was charged, never below zero.
        let repaid = usdc_before.saturating_sub(ctx.accounts.account_usdc.amount);
        grant.repay_usdc_spent = grant.repay_usdc_spent.saturating_sub(unused_repay(repay_usdc, repaid));
        kamino::refresh_after(k, &ctx.accounts.obligation, ctx.remaining_accounts)?;
    }
    let repay_exhausted = grant.repay_usdc_spent >= grant.repay_usdc_per_period;
    // RT-20261127-5: a plain repay that leaves the Account with no USDC at all used everything the owner kept on Solana
    // for this (the cross-chain reserve is sized to lift HF from exactly the repay rung, which fires only below it).
    let idle_left = ctx.accounts.account_usdc.amount;

    // 5. Then withdraw what that payment earned, and pay exactly that to the keeper's own ZEC account.
    let mut sold_zec = 0u64;
    let mut discounted = false;
    if sell_zec > 0 {
        // Collateral is denominated in cTokens; convert at the reserve's exchange rate, rounding DOWN so the
        // ZEC released — and the keeper's transfer, sized by what actually arrived — never exceeds the
        // budget it was charged (RS-2). A sale too small to redeem one cToken is refused by name here rather
        // than sent to klend as a withdrawal of nothing.
        let total_sf = reserve_total_supply_sf(
            zec_reserve.liquidity_available,
            zec_reserve.liquidity_borrowed_sf,
            zec_reserve.accumulated_protocol_fees_sf,
            zec_reserve.accumulated_referrer_fees_sf,
            zec_reserve.pending_referrer_fees_sf,
        )?;
        let ctokens = ctokens_for(sell_zec, total_sf, zec_reserve.collateral_total_supply)?;
        require!(ctokens > 0, OilskinError::ZeroAmount);
        let zec_before = ctx.accounts.account_zec.amount;
        kamino::withdraw(k, &ctx.accounts.zec_farm, zec_farm, &account_info, &ctx.accounts.obligation, &ctx.accounts.account_zec.to_account_info(), ctokens, seeds)?;
        ctx.accounts.account_zec.reload()?;
        sold_zec = ctx.accounts.account_zec.amount.saturating_sub(zec_before);
        require!(sold_zec <= sell_zec, OilskinError::SellBudgetExceeded);

        // The floor: what the KEEPER paid in must cover the ZEC released at Kamino's own price, less the
        // allowance. Not `repay_usdc` — part of that may be the owner's idle USDC, which buys the keeper nothing.
        let (value, exp) = sale_price.ok_or(OilskinError::ZeroAmount)?;
        let floor = sale_floor_usdc(sold_zec, value, exp, grant.max_sell_slippage_bps)?;
        require!(keeper_usdc_in >= floor, OilskinError::SaleBelowFloor);
        // RT-20261127-15: a keeper that pays less than Kamino's own price for the ZEC takes the difference from the
        // owner, so such a sale must be needed (rule 1, here) and no larger than the need (rule 2, after the action).
        // A sale at or above that price takes nothing at it, and is not bounded beyond the grant's budgets.
        discounted = keeper_usdc_in < sale_floor_usdc(sold_zec, value, exp, 0)?;
        if discounted {
            let usdc_reserve = kamino::read_reserve(&k.usdc_reserve)?;
            let idle_value = usdc_debt_value_sf(idle_at_start, usdc_reserve.market_price_sf, usdc_reserve.mint_decimals, usdc_reserve.borrow_factor_pct);
            require!(
                !idle_reaches_disarm(before.unhealthy_borrow_value_sf, before.borrow_factor_adjusted_debt_value_sf, idle_value, rung.disarm_hf_bps),
                OilskinError::SaleNotNeeded
            );
        }

        // Paid here, in the same instruction, not delegated for a later pull: between two transactions the
        // owner's `transfer_out` took the ZEC the keeper had just paid for (RT-20261124-19).
        token::transfer(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.key(),
                Transfer {
                    from: ctx.accounts.account_zec.to_account_info(),
                    to: ctx.accounts.keeper_zec.to_account_info(),
                    authority: account_info.clone(),
                },
                &[seeds],
            ),
            sold_zec,
        )?;
        kamino::refresh_after(k, &ctx.accounts.obligation, ctx.remaining_accounts)?;
    }

    // 6. The action must have worked: disarm level reached, or a budget exhausted, or nothing left to protect, or (a
    //    plain repay) all the Account's idle USDC spent.
    let after = if kamino::obligation_is_open(&ctx.accounts.obligation)? { Some(kamino::read_obligation(&ctx.accounts.obligation, clock.slot)?) } else { None };
    let hf_after = match &after {
        Some(a) => health::hf_bps(a)?,
        None => health::HF_NO_DEBT,
    };
    if discounted {
        let (unhealthy, allowed) = after.as_ref().map(|a| (a.unhealthy_borrow_value_sf, a.allowed_borrow_value_sf)).unwrap_or((0, 0));
        require!(sale_within_need(hf_after, rung.disarm_hf_bps, unhealthy, allowed), OilskinError::SaleTooLarge);
    }
    require!(
        protection_effective(hf_after, rung.disarm_hf_bps, repay_exhausted, sell_zec, sell_exhausted, repay_usdc, idle_left),
        OilskinError::ProtectionIneffective
    );

    emit!(KeeperProtected {
        account: account.key(),
        keeper: ctx.accounts.keeper.key(),
        rung: rung_id,
        repaid_usdc: repay_usdc,
        sold_zec,
        hf_before_bps: hf_before,
        hf_after_bps: hf_after,
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    #[test]
    fn rt_20261126_21_a_plain_repay_needs_klends_liquidation_checks_a_sale_all_six() {
        use super::{price_status_ok, required_price_status};
        use crate::kamino::{PRICE_STATUS_ALL_CHECKS, PRICE_STATUS_LIQUIDATION_CHECKS};
        assert_eq!(PRICE_STATUS_LIQUIDATION_CHECKS, 35, "klend LIQUIDATION_CHECKS: loaded 1 | age 2 | usage allowed 32");
        assert_eq!(PRICE_STATUS_ALL_CHECKS, 63);
        assert_eq!(required_price_status(0), 35);
        assert_eq!(required_price_status(1), 63);
        // The TWAP bits (4, 8) clear: a plain repay goes through, a sale does not.
        assert!(price_status_ok(35, 0));
        assert!(!price_status_ok(35, 1));
        assert!(price_status_ok(63, 0) && price_status_ok(63, 1));
        // Heuristic (16) clear only: still a liquidation state for klend.
        assert!(price_status_ok(63 - 16, 0) && !price_status_ok(63 - 16, 1));
        // Not loaded, not age-checked, or not usage-allowed: neither.
        for missing in [1u8, 2, 32] {
            assert!(!price_status_ok(63 - missing, 0), "missing {missing}");
            assert!(!price_status_ok(63 - missing, 1), "missing {missing}");
        }
    }

    #[test]
    fn next_up_133_the_obligations_status_must_carry_the_same_bits_as_the_zec_reserve() {
        use super::protect_prices_ok;
        // klend's refreshed obligation status is the AND over its ZEC (deposit) and USDC (borrow) reserves
        // (VERIFIED-SOLANA-FACTS "klend price-status flags", Next up 133): a USDC price check that is clear shows here.
        assert!(protect_prices_ok(63, 63, 0) && protect_prices_ok(63, 63, 1), "both whole: repay and sale");
        assert!(protect_prices_ok(35, 35, 0), "a plain repay on klend's liquidation checks, both sides");
        // The ZEC reserve whole, the obligation missing a TWAP bit (the USDC reserve's TWAP lags): no sale, a repay goes.
        assert!(!protect_prices_ok(63, 63 - 4, 1), "a sale on a USDC price whose TWAP check is clear");
        assert!(protect_prices_ok(63, 63 - 4, 0));
        // Not loaded, not age-checked, or not usage-allowed on the obligation alone: neither.
        for missing in [1u8, 2, 32] {
            assert!(!protect_prices_ok(63, 63 - missing, 0), "obligation missing {missing}");
            assert!(!protect_prices_ok(63, 63 - missing, 1), "obligation missing {missing}");
        }
        // The ZEC reserve's own rule is unchanged (item 37).
        assert!(!protect_prices_ok(35, 63, 1) && protect_prices_ok(35, 63, 0));
    }

    use super::*;
    // The floor's generated ladder is a TEST fixture here — `expected_rung` takes the ladder as an
    // argument and the instruction passes the position's own (`ladder_for_recorded`). Imported in
    // this module rather than the parent, where it has been unused since 1bdbe63.
    use crate::generated::ladder::LADDER;

    #[test]
    fn the_most_severe_allowed_crossed_rung_is_expected() {
        // ladder (generated from shared, the 1.13 floor's since Next up 89): warn 1.12, repay 1.09, derisk 1.07, emergency 1.05
        assert_eq!(expected_rung(16_000, 0b1111, &LADDER), None);
        assert_eq!(expected_rung(11_100, 0b1111, &LADDER), Some(0)); // warn crossed only
        assert_eq!(expected_rung(10_800, 0b1111, &LADDER), Some(1)); // repay
        assert_eq!(expected_rung(10_600, 0b1111, &LADDER), Some(2)); // derisk
        assert_eq!(expected_rung(10_000, 0b1111, &LADDER), Some(3)); // emergency
        assert_eq!(expected_rung(10_600, 0b0010, &LADDER), Some(1)); // only repay allowed: still "repay" while below it
        assert_eq!(expected_rung(10_600, 0b1000, &LADDER), None); // only emergency allowed, not crossed
        // the same HF on the ladder a 1.625 entry derives (1.57 / 1.40 / 1.23 / 1.06): 1.20 is DE-RISK there, not warn
        let derived = crate::health::ladder_for_recorded(16_250);
        assert_eq!(expected_rung(16_000, 0b1111, &derived), None);
        assert_eq!(expected_rung(15_000, 0b1111, &derived), Some(0));
        assert_eq!(expected_rung(13_000, 0b1111, &derived), Some(1));
        assert_eq!(expected_rung(12_000, 0b1111, &derived), Some(2));
        assert_eq!(expected_rung(10_500, 0b1111, &derived), Some(3));
        // the numbers above are inside the generated bands, whatever the exact rungs are
        assert!(LADDER[1].hf_bps < 11_100 && 11_100 < LADDER[0].hf_bps);
        assert!(LADDER[2].hf_bps < 10_800 && 10_800 < LADDER[1].hf_bps);
        assert!(LADDER[3].hf_bps < 10_600 && 10_600 < LADDER[2].hf_bps);
        assert!(10_000 < LADDER[3].hf_bps);
    }

    #[test]
    fn the_sale_floor_prices_zec_in_usdc_less_the_allowance() {
        // 1 ZEC at $1,157.125 (value 115_712_500_000, exp 8), 2 % allowance → 1,133.9825 USDC
        assert_eq!(sale_floor_usdc(100_000_000, 115_712_500_000, 8, 200).unwrap(), 1_133_982_500);
        // 0.5 ZEC at $800, no allowance → 400 USDC
        assert_eq!(sale_floor_usdc(50_000_000, 80_000_000_000, 8, 0).unwrap(), 400_000_000);
        // exp 6 works too
        assert_eq!(sale_floor_usdc(100_000_000, 800_000_000, 6, 0).unwrap(), 800_000_000);
    }

    // ---------------------------------------------------------------- red team 2026-11-21

    #[test]
    fn redteam_an_absurd_scope_exponent_is_refused_not_truncated_or_panicking() {
        // 2^32 + 8 used to be read as 8 by `as u32` (a floor 10^(2^32) times too high read as plausible).
        assert!(sale_floor_usdc(100_000_000, 115_712_500_000, (1u64 << 32) + 8, 200).is_err());
        // 10^39 overflows u128: `pow` panicked (overflow-checks = true); now a named refusal.
        assert!(sale_floor_usdc(100_000_000, 115_712_500_000, 39, 200).is_err());
        assert!(sale_floor_usdc(100_000_000, 115_712_500_000, u64::MAX, 200).is_err());
        // 10^8 × 10^exp × 10^4 must fit u128 (≈ 3.4 × 10^38): exp 27 already refuses; at 26 the floor rounds to
        // zero, which is why the exponent the reserve uses must be pinned elsewhere (red-team report, price chain).
        assert!(sale_floor_usdc(100_000_000, 115_712_500_000, 27, 200).is_err());
        assert_eq!(sale_floor_usdc(100_000_000, 115_712_500_000, 26, 200).unwrap(), 0);
    }

    #[test]
    fn redteam_a_zero_scope_price_gives_a_zero_floor_so_the_price_must_be_checked_before_the_floor() {
        // The floor reads Scope index 430 directly. At a zero (or absent) price it asks for nothing: the only
        // guard is klend's PRICE_STATUS_ALL_CHECKS on the reserve, which covers index 430 only while the
        // reserve's price chain is exactly [430] — which `check_sale_price` now requires (with the feed and the
        // reserve's max age) before the floor is read. Pinned here so a refactor that drops either check is loud.
        assert_eq!(sale_floor_usdc(500_000_000, 0, 8, 0).unwrap(), 0);
    }

    #[test]
    fn redteam_a_one_unit_sale_still_has_a_positive_floor_at_market_prices() {
        // 1 base unit of ZEC (10^-8) at $1,000 with the 5 % cap is 9.5 USDC base units → floor 9: no free dust.
        assert_eq!(sale_floor_usdc(1, 100_000_000_000, 8, MAX_SELL_SLIPPAGE_BPS_TEST).unwrap(), 9);
        // Rounding down loses strictly less than one USDC base unit per call.
        let exact_num = 123_456_789u128 * 100_000_000_000 * 1_000_000 * (10_000 - 200);
        let den = 100_000_000u128 * 100_000_000 * 10_000;
        let f = sale_floor_usdc(123_456_789, 100_000_000_000, 8, 200).unwrap() as u128;
        assert!(f * den <= exact_num && exact_num < (f + 1) * den);
    }
    const MAX_SELL_SLIPPAGE_BPS_TEST: u16 = crate::state::MAX_SELL_SLIPPAGE_BPS;

    #[test]
    fn redteam_the_floor_is_monotone_in_the_amount_and_the_price() {
        let mut last = 0u64;
        for zec in [1u64, 10, 1_000, 100_000_000, 500_000_000, 5_000_000_000] {
            let f = sale_floor_usdc(zec, 100_000_000_000, 8, 200).unwrap();
            assert!(f >= last);
            last = f;
        }
        assert!(sale_floor_usdc(100_000_000, 90_000_000_000, 8, 200).unwrap() < sale_floor_usdc(100_000_000, 100_000_000_000, 8, 200).unwrap());
        // more allowance never raises the floor
        assert!(sale_floor_usdc(100_000_000, 100_000_000_000, 8, 500).unwrap() < sale_floor_usdc(100_000_000, 100_000_000_000, 8, 0).unwrap());
    }

    #[test]
    fn redteam_rung_masks_with_stray_bits_or_only_warn_never_name_an_acting_rung() {
        // bits above the ladder are ignored by expected_rung (and refused by `grant`)
        assert_eq!(expected_rung(10_000, 0b1111_0000, &LADDER), None);
        // only warn allowed: expected = warn, which the handler refuses (RungIsNotifyOnly) before any CPI
        assert_eq!(expected_rung(10_000, 0b0001, &LADDER), Some(0));
        // exactly at a threshold is NOT crossed (strict <)
        assert_eq!(expected_rung(LADDER[1].hf_bps, 0b0010, &LADDER), None);
        assert_eq!(expected_rung(LADDER[1].hf_bps - 1, 0b0010, &LADDER), Some(1));
        // HF_NO_DEBT never crosses anything
        assert_eq!(expected_rung(crate::health::HF_NO_DEBT, 0b1111, &LADDER), None);
    }

    /// klend's collateral → liquidity conversion as the program models it: floor(ctokens × L ÷ S).
    fn liquidity_for(ctokens: u64, liquidity_total: u128, supply: u64) -> u64 {
        ((ctokens as u128) * liquidity_total / (supply as u128)) as u64
    }

    #[test]
    fn rt_20261127_5_review_repay_all_is_the_balance_at_run_time_inside_the_budget_and_only_without_a_sale() {
        // A donation landed after the keeper's read: the balance it repays is the balance now, so none is left.
        assert_eq!(resolve_repay(REPAY_ALL_IDLE, 0, 164_383_563, 5_000_000_000), 164_383_563);
        assert!(protection_effective(14_599, 14_600, false, 0, false, resolve_repay(REPAY_ALL_IDLE, 0, 164_383_563, 5_000_000_000), 0));
        // A budget smaller than the balance binds: its remainder is repaid, which exhausts it (effective as such).
        assert_eq!(resolve_repay(REPAY_ALL_IDLE, 0, 164_383_563, 100), 100);
        // An empty Account resolves to nothing (refused ZeroAmount by the handler); so does an exhausted budget.
        assert_eq!(resolve_repay(REPAY_ALL_IDLE, 0, 0, 5_000_000_000), 0);
        assert_eq!(resolve_repay(REPAY_ALL_IDLE, 0, 7, 0), 0);
        // With a sale it stays the argument: a repay over any budget, refused RepayBudgetExceeded.
        assert_eq!(resolve_repay(REPAY_ALL_IDLE, 1, 164_383_563, 5_000_000_000), u64::MAX);
        // Any other amount is the argument, whatever the balance.
        assert_eq!(resolve_repay(164_383_562, 0, 164_383_563, 5_000_000_000), 164_383_562);
    }

    #[test]
    fn rt_20261127_5_a_plain_repay_that_spends_every_idle_unit_is_effective_a_sale_or_a_partial_repay_is_not() {
        // The reserve on the 1.625 entry's ladder lifts HF from 1.40 to 1.46 exactly; the rung fires below 1.40, so HF
        // lands short of the disarm level: accepted only because the Account has nothing left.
        assert!(protection_effective(14_599, 14_600, false, 0, false, 164_383_562, 0), "the whole reserve, HF short of disarm");
        assert!(!protection_effective(14_599, 14_600, false, 0, false, 164_383_561, 1), "one unit kept back: still ineffective");
        assert!(!protection_effective(14_599, 14_600, false, 0, false, 0, 0), "nothing repaid");
        assert!(!protection_effective(14_599, 14_600, false, 100_000_000, false, 164_383_562, 0), "a sale gets no such pass");
        // unchanged: the disarm level, an exhausted repay budget, a sale that exhausts the sell budget
        assert!(protection_effective(14_600, 14_600, false, 0, false, 1, 5));
        assert!(protection_effective(13_000, 14_600, true, 0, false, 1, 5));
        assert!(protection_effective(13_000, 14_600, false, 1, true, 1, 5));
        assert!(!protection_effective(13_000, 14_600, false, 0, true, 1, 5), "an exhausted SELL budget does not excuse a repay");
    }

    #[test]
    fn rt_20261127_15_a_discounted_sale_needs_idle_short_of_the_disarm_level() {
        let sf = |usd: u128| usd * crate::health::SF_ONE;
        // 10 ZEC at $861.38 (LT 65 %) against 4,000 USDC: HF 1.39975 — just under the repay rung of a 1.625 entry.
        let (unhealthy, debt) = (sf(5_599), sf(4_000));
        // idle of 200 USDC at $1, borrow factor 100 %: (4,000 − 200) × 1.46 = 5,548 ≤ 5,599 → reaches the 1.46 disarm level
        let idle = usdc_debt_value_sf(200_000_000, sf(1), 6, 100);
        assert_eq!(idle, sf(200));
        assert!(idle_reaches_disarm(unhealthy, debt, idle, 14_600), "the red team's scene: idle covers the need, a sale is refused");
        // the reserve alone (164.38 USDC) does not: (4,000 − 164.38) × 1.46 = 5,600 > 5,599
        assert!(!idle_reaches_disarm(unhealthy, debt, usdc_debt_value_sf(164_383_562, sf(1), 6, 100), 14_600));
        assert!(!idle_reaches_disarm(unhealthy, debt, 0, 14_600));
        assert!(idle_reaches_disarm(unhealthy, debt, debt, 14_600), "idle repaying the whole debt reaches anything");
        // a 150 % borrow factor makes each idle USDC count for 1.5 of debt value, as klend counts it
        assert_eq!(usdc_debt_value_sf(100_000_000, sf(1), 6, 150), sf(150));
        // absurd values saturate to "reaches", never wrap to "short"
        assert_eq!(usdc_debt_value_sf(u64::MAX, u128::MAX, 6, 100), u128::MAX);
        assert!(idle_reaches_disarm(u128::MAX, sf(1), 0, 14_600));
    }

    #[test]
    fn rt_20261127_15_a_discounted_sale_lands_within_one_hysteresis_of_what_the_rung_needs() {
        let sf = |usd: u128| usd * crate::health::SF_ONE;
        // Kamino's 40 % cap at LT 65 %: HF at the cap is 1.625; the repay rung's disarm level 1.46 is below it.
        let (unhealthy, allowed) = (sf(6_500), sf(4_000));
        assert!(sale_within_need(16_250, 14_600, unhealthy, allowed), "exactly at the cap");
        assert!(sale_within_need(16_250 + HF_HYSTERESIS_BPS, 14_600, unhealthy, allowed), "one hysteresis over");
        assert!(!sale_within_need(16_251 + HF_HYSTERESIS_BPS, 14_600, unhealthy, allowed), "more");
        // The red team's prize: up to the whole debt's worth sold — the debt gone, or HF far above both bounds.
        assert!(!sale_within_need(crate::health::HF_NO_DEBT, 14_600, unhealthy, allowed));
        assert!(!sale_within_need(40_000, 14_600, unhealthy, allowed));
        // A ladder whose disarm level is above the cap's HF: the disarm level is the bound.
        assert!(sale_within_need(17_200, 17_000, unhealthy, allowed) && !sale_within_need(17_201, 17_000, unhealthy, allowed));
        // No collateral left (allowed 0): only the disarm level bounds it.
        assert!(sale_within_need(14_800, 14_600, 0, 0) && !sale_within_need(14_801, 14_600, 0, 0));
    }

    #[test]
    fn the_repay_budget_is_refunded_only_what_klend_did_not_take() {
        assert_eq!(unused_repay(1_000, 1_000), 0);
        assert_eq!(unused_repay(1_000, 940), 60, "a repay sized over the live debt: the 60 not taken comes back");
        assert_eq!(unused_repay(1_000, 0), 1_000);
        assert_eq!(unused_repay(1_000, 1_200), 0, "never a refund larger than the charge");
    }

    /// The total supply with no fees, × 2^60 (the shape every test before RT-20261127-14 used).
    fn tsf(available: u64, borrowed_sf: u128) -> u128 {
        reserve_total_supply_sf(available, borrowed_sf, 0, 0, 0).unwrap()
    }

    #[test]
    fn ctokens_for_converts_at_the_reserve_rate_rounding_down() {
        assert_eq!(ctokens_for(100_000_000, tsf(0, 0), 0).unwrap(), 100_000_000); // empty reserve: 1:1
        assert_eq!(ctokens_for(100, tsf(1_000, 0), 1_000).unwrap(), 100); // rate 1
        assert_eq!(ctokens_for(100, tsf(1_050, 0), 1_000).unwrap(), 95); // floor(95.24)
        // borrowed liquidity counts, scaled down from 2^60
        assert_eq!(ctokens_for(100, tsf(1_000, 50u128 << 60), 1_000).unwrap(), 95);
        // a sale smaller than one cToken converts to nothing (the handler refuses it as ZeroAmount)
        assert_eq!(ctokens_for(1, tsf(1_050, 0), 1_000).unwrap(), 0);
    }

    /// klend's redeem (state/reserve.rs `total_supply`, `collateral_to_liquidity`, read at klend c3258aa): the liquidity
    /// is available + borrowed − accumulated protocol fees − accumulated referrer fees − pending referrer fees, all ×
    /// 2^60, and the release is floor(ctokens × total ÷ cToken supply).
    fn klend_release(ctokens: u64, available: u64, borrowed_sf: u128, fees_sf: u128, supply: u64) -> u64 {
        let total_sf = (available as u128) * crate::health::SF_ONE + borrowed_sf - fees_sf;
        ((ctokens as u128) * total_sf / ((supply as u128) * crate::health::SF_ONE)) as u64
    }

    #[test]
    fn rt_20261127_14_the_ctoken_rate_takes_klends_accumulated_fees_off_the_liquidity() {
        // A ZEC reserve with 1,000 ZEC available, 200 borrowed, 30 of accumulated protocol and referrer fees: klend's
        // liquidity is 1,170 ZEC against 1,000 cTokens. A sale of 10 ZEC must release (nearly) 10 ZEC, never more.
        let one = 100_000_000u64;
        let (available, borrowed_sf, fees_sf, supply) = (1_000 * one, (200 * one) as u128 * crate::health::SF_ONE, (30 * one) as u128 * crate::health::SF_ONE, 1_000 * one);
        let total_sf = reserve_total_supply_sf(available, borrowed_sf, fees_sf / 3, fees_sf / 3, fees_sf - 2 * (fees_sf / 3)).unwrap();
        let sell = 10 * one;
        let c = ctokens_for(sell, total_sf, supply).unwrap();
        let released = klend_release(c, available, borrowed_sf, fees_sf, supply);
        assert!(released <= sell, "never more than the grant was charged: {released} > {sell}");
        // Short by less than one cToken's worth (1.17 units here) — not by the fees' share (30 / 1,200 = 2.5 %).
        assert!(sell - released <= 2, "released {released} of {sell}: short by {}", sell - released);
        // Fees larger than the liquidity cannot price anything: refused by name, not a wrapped rate.
        assert!(reserve_total_supply_sf(1, 0, crate::health::SF_ONE * 2, 0, 0).is_err());
        // No fees: the same rate as before.
        assert_eq!(reserve_total_supply_sf(1_000, 50u128 << 60, 0, 0, 0).unwrap(), 1_050u128 << 60);
    }

    #[test]
    fn rs2_the_zec_released_never_exceeds_the_sell_zec_the_grant_was_charged() {
        // AUDIT-2026-11-22 RS-2. Rate 1.05, sell 20: rounding UP asked for ceil(19.05) = 20 cTokens and klend
        // paid floor(20 × 1.05) = 21 > 20, so `require!(sold_zec <= sell_zec)` refused a sale the grant allowed.
        let (l, s) = (1_050u128, 1_000u64);
        let up = (20u128 * (s as u128) + l - 1) / l;
        assert_eq!(liquidity_for(up as u64, l, s), 21, "the old rounding over-delivered by one unit");
        let c = ctokens_for(20, tsf(1_050, 0), s).unwrap();
        assert_eq!(c, 19);
        assert!(liquidity_for(c, l, s) <= 20);
        // Over a sweep of amounts and exchange rates: never more than asked, and short by less than one cToken's worth.
        for (liq, supply) in [(1_050u64, 1_000u64), (1_000, 1_000), (1_337_000, 1_000_000), (3, 2), (10_000_019, 9_999_991)] {
            for sell in 1u64..5_000 {
                let c = ctokens_for(sell, tsf(liq, 0), supply).unwrap();
                let out = liquidity_for(c, liq as u128, supply);
                assert!(out <= sell, "sell {sell} at {liq}/{supply}: released {out}");
                assert!(sell - out <= liq / supply + 1, "sell {sell} at {liq}/{supply}: short by {}", sell - out);
            }
        }
    }

    // ---------------------------------------------------------------- the sale price (AUDIT-2026-11-22 hardening)

    /// Mainnet's Scope feed today (VERIFIED-SOLANA-FACTS Addendum 10) — any feed the reserve names works the same.
    const FEED: Pubkey = pubkey!("3t4JZcueEzTbVP6kLxXrL3VpWx45jDer4eqysweBchNH");
    const CHAIN: [u16; 4] = [430, u16::MAX, u16::MAX, u16::MAX];

    fn code(r: Result<()>) -> u32 {
        match r.unwrap_err() {
            anchor_lang::error::Error::AnchorError(e) => e.error_code_number,
            other => panic!("not an anchor error: {other:?}"),
        }
    }

    #[test]
    fn the_sale_price_is_accepted_only_from_the_reserves_own_feed_and_single_index_chain() {
        assert!(check_sale_price(&FEED, &FEED, CHAIN, 60, 1_000, 1_000).is_ok());
        let other = Pubkey::new_unique();
        assert_eq!(code(check_sale_price(&other, &FEED, CHAIN, 60, 1_000, 1_000)), OilskinError::ScopeFeedMismatch as u32 + 6000);
        // RT-20261127-2: a feed the reserve moved to is followed, not refused
        assert!(check_sale_price(&other, &other, CHAIN, 60, 1_000, 1_000).is_ok());
        // a reserve that names no Scope feed cannot floor a sale (Kamino's sentinel or the zero key)
        for none in [kamino::NULL_ORACLE, Pubkey::default()] {
            assert_eq!(code(check_sale_price(&none, &none, CHAIN, 60, 1_000, 1_000)), OilskinError::ScopeFeedMismatch as u32 + 6000);
        }
        // a second link (a product of two prices), a chain with the index in a later slot, an empty chain: refused
        for chain in [[430, 13, u16::MAX, u16::MAX], [u16::MAX, 430, u16::MAX, u16::MAX], [430, u16::MAX, u16::MAX, 0], [0; 4], [u16::MAX; 4]] {
            assert_eq!(code(check_sale_price(&FEED, &FEED, chain, 60, 1_000, 1_000)), OilskinError::ScopeChainMismatch as u32 + 6000, "{chain:?}");
        }
    }

    #[test]
    fn rt20261127_2_review_a_sale_needs_scope_to_be_the_zec_reserves_only_oracle() {
        let n = kamino::NULL_ORACLE;
        assert!(require_scope_only(&n, &n, &n).is_ok(), "today's shape");
        assert!(require_scope_only(&Pubkey::default(), &n, &Pubkey::default()).is_ok(), "the zero key is none too");
        let not_scope_only = OilskinError::SaleOracleNotScopeOnly as u32 + 6000;
        let other = Pubkey::new_unique();
        assert_eq!(code(require_scope_only(&other, &n, &n)), not_scope_only, "a Pyth feed");
        assert_eq!(code(require_scope_only(&n, &other, &n)), not_scope_only, "a Switchboard price aggregator");
        assert_eq!(code(require_scope_only(&n, &n, &other)), not_scope_only, "a Switchboard TWAP aggregator");
    }

    #[test]
    fn rt20261127_2_the_sale_reads_the_reserves_own_single_index_wherever_kamino_moves_it() {
        assert_eq!(sale_price_index(CHAIN).unwrap(), 430);
        // until the fix a moved index (here 13) stopped every keeper sale with ScopeChainMismatch
        assert_eq!(sale_price_index([13, u16::MAX, u16::MAX, u16::MAX]).unwrap(), 13);
        assert!(check_sale_price(&FEED, &FEED, [13, u16::MAX, u16::MAX, u16::MAX], 60, 1_000, 1_000).is_ok());
        assert_eq!(code(sale_price_index([u16::MAX; 4]).map(|_| ())), OilskinError::ScopeChainMismatch as u32 + 6000);
    }

    #[test]
    fn the_sale_price_must_be_no_older_than_the_reserves_max_age_and_not_in_the_future() {
        let stale = OilskinError::ScopePriceStale as u32 + 6000;
        assert!(check_sale_price(&FEED, &FEED, CHAIN, 60, 940, 1_000).is_ok(), "exactly max age is fresh");
        assert_eq!(code(check_sale_price(&FEED, &FEED, CHAIN, 60, 939, 1_000)), stale);
        assert_eq!(code(check_sale_price(&FEED, &FEED, CHAIN, 60, 1_001, 1_000)), stale, "dated in the future");
        assert_eq!(code(check_sale_price(&FEED, &FEED, CHAIN, 60, 0, 1_000)), stale, "an unwritten slot (timestamp 0)");
        assert_eq!(code(check_sale_price(&FEED, &FEED, CHAIN, u64::MAX, 0, -1)), stale, "a negative clock never passes");
        assert!(check_sale_price(&FEED, &FEED, CHAIN, 0, 1_000, 1_000).is_ok(), "max age 0: only this second's price");
        assert_eq!(code(check_sale_price(&FEED, &FEED, CHAIN, 0, 999, 1_000)), stale);
        assert!(check_sale_price(&FEED, &FEED, CHAIN, u64::MAX, 0, i64::MAX).is_ok());
    }
}
