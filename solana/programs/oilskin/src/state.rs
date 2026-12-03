//! Program-owned state: the user's Account (the Solana twin of `OilskinAccount`) and a keeper Grant.
//! Both are PDAs; both carry a version byte and reserved bytes so a later layout can be migrated
//! explicitly rather than reinterpreted.

use anchor_lang::prelude::*;

/// Seed for the Account PDA: `["account", wallet]`.
pub const ACCOUNT_SEED: &[u8] = b"account";
/// Seed for the Grant PDA: `["grant", account, keeper]`.
pub const GRANT_SEED: &[u8] = b"grant";

pub const ACCOUNT_VERSION: u8 = 1;
pub const GRANT_VERSION: u8 = 1;

/// The all-zero pubkey, as a const (klend's "no seed" placeholder in the obligation PDA).
pub const DEFAULT_PUBKEY: Pubkey = Pubkey::new_from_array([0u8; 32]);
/// klend obligation tag / id for a vanilla obligation.
pub const OBLIGATION_TAG: [u8; 1] = [0];
pub const OBLIGATION_ID: [u8; 1] = [0];

/// Hard cap on a grant's slippage floor, in basis points (Base: the swap adapter's 500 cap).
pub const MAX_SELL_SLIPPAGE_BPS: u16 = 500;

/// The user's account. `owner` is set once by `init_account` and never changes.
#[account]
#[derive(InitSpace)]
pub struct UserAccount {
    /// The wallet that owns this account. Immutable.
    pub owner: Pubkey,
    pub bump: u8,
    pub version: u8,
    /// Bumped by `revoke_all`; a Grant is live only while its `epoch` equals this.
    pub grant_epoch: u64,
    /// The Kamino obligation this account owns (PDA of klend, owner = this account).
    pub obligation: Pubkey,
    pub created_slot: u64,
    /// The health factor right after the last `borrow`, in bps — the twin of `StrategyRouter.entryHfWad`
    /// (BUILD-PLAN D7; SOLANA-ARCHITECTURE §14.1–14.2). The ladder the keeper acts on derives from it. 0 = no
    /// record (an account from before this field, or never borrowed): the floor's ladder runs.
    pub entry_hf_bps: u64,
    /// The user's Base `OilskinAccount`, left-padded to 32 bytes: the only `mint_recipient` a burn may name
    /// (§14.1). Zero = not linked; `deposit_for_burn` refuses.
    pub base_account: [u8; 32],
    pub _reserved: [u8; 24],
}

/// A keeper's delegation. The keeper may call `keeper_protect` and nothing else, inside these bounds.
#[account]
#[derive(InitSpace)]
pub struct Grant {
    pub account: Pubkey,
    pub keeper: Pubkey,
    pub bump: u8,
    pub version: u8,
    /// Must equal `UserAccount.grant_epoch` to be live.
    pub epoch: u64,
    /// Unix seconds; 0 after `revoke`.
    pub expiry_ts: i64,
    pub period_secs: u64,
    pub period_start_ts: i64,
    /// USDC base units the keeper may repay from the account's idle USDC per period.
    pub repay_usdc_per_period: u64,
    pub repay_usdc_spent: u64,
    /// ZEC base units the keeper may sell per period to repay (0 = never sell collateral).
    pub sell_zec_per_period: u64,
    pub sell_zec_spent: u64,
    /// Floor on a sale: proceeds ≥ Scope price × amount × (1 − this).
    pub max_sell_slippage_bps: u16,
    /// Bitmask over ladder rung ids (bit i = rung id i may be acted on).
    pub allowed_rungs: u8,
    pub _reserved: [u8; 32],
}

impl Grant {
    /// Whether this grant can act right now (epoch matches, not expired, not revoked).
    pub fn is_live(&self, account_epoch: u64, now_ts: i64) -> bool {
        self.expiry_ts != 0 && self.epoch == account_epoch && now_ts < self.expiry_ts
    }

    /// Whether the period window has rolled over at `now_ts` (spend counters would reset).
    pub fn period_rolled(&self, now_ts: i64) -> bool {
        // `period_secs as i64` wrapped a period of 2^63 s or more to a NEGATIVE length, so every call rolled
        // the period and reset both spend counters — a grant whose budget bound nothing (AUDIT red-team
        // 2026-11-21). A period that long now simply never rolls; `grant` refuses one anyway.
        let len = i64::try_from(self.period_secs).unwrap_or(i64::MAX);
        now_ts >= self.period_start_ts.saturating_add(len)
    }

    /// Apply the period roll if due. The view a client renders must apply the same rule.
    pub fn roll_period(&mut self, now_ts: i64) {
        if self.period_rolled(now_ts) {
            self.period_start_ts = now_ts;
            self.repay_usdc_spent = 0;
            self.sell_zec_spent = 0;
        }
    }
}

/// Lamports above `rent_minimum` — what an account holds that it does not need to stay rent-exempt. Pure, for the test.
pub fn excess_lamports(balance: u64, rent_minimum: u64) -> u64 {
    balance.saturating_sub(rent_minimum)
}

/// RT-20261126-26: hands back to the owner's wallet every lamport the Account PDA holds above its own rent-exempt
/// minimum. klend closes an emptied obligation and refunds its rent (≈ 0.024 SOL) to the obligation's OWNER, which is
/// this PDA — though the wallet paid it, at `init_account` or at `deposit`'s re-create — and nothing else ever moves
/// lamports out of the PDA, so each close-and-reopen stranded one obligation's rent there. Called by every owner
/// instruction that can see the obligation closed (`withdraw`, `close_position`) or re-creates it (`deposit`), so a
/// refund from any path (a keeper's protect too, or a stranger's donation) reaches the owner at the owner's next one.
/// The PDA is this program's, so it may debit it directly; `owner` must be writable. Returns the lamports moved.
pub fn sweep_excess_lamports<'info>(account: &AccountInfo<'info>, owner: &AccountInfo<'info>) -> Result<u64> {
    let minimum = Rent::get()?.minimum_balance(account.data_len());
    let excess = excess_lamports(account.lamports(), minimum);
    if excess > 0 {
        **account.try_borrow_mut_lamports()? -= excess;
        **owner.try_borrow_mut_lamports()? = owner.lamports().checked_add(excess).ok_or(crate::errors::OilskinError::HealthOverflow)?;
    }
    Ok(excess)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rt_20261126_26_only_what_lies_above_the_rent_exempt_minimum_is_swept() {
        // The red team's measure: one obligation's rent (24,165,120) stranded above the PDA's minimum (1,962,720).
        assert_eq!(excess_lamports(26_127_840, 1_962_720), 24_165_120);
        assert_eq!(excess_lamports(1_962_720, 1_962_720), 0, "at the minimum: nothing moves");
        assert_eq!(excess_lamports(1_000, 1_962_720), 0, "below it (cannot happen for a live account): never an underflow");
    }

    fn grant(period_secs: u64, start: i64) -> Grant {
        Grant {
            account: Pubkey::default(),
            keeper: Pubkey::default(),
            bump: 0,
            version: GRANT_VERSION,
            epoch: 0,
            expiry_ts: 2_000_000_000,
            period_secs,
            period_start_ts: start,
            repay_usdc_per_period: 1_000,
            repay_usdc_spent: 1_000,
            sell_zec_per_period: 10,
            sell_zec_spent: 10,
            max_sell_slippage_bps: 200,
            allowed_rungs: 0b1110,
            _reserved: [0; 32],
        }
    }

    #[test]
    fn redteam_a_period_of_2_pow_63_or_more_never_resets_the_budget() {
        // Before 2026-11-21 `period_secs as i64` made these negative: every call rolled the period and zeroed
        // both spend counters, so a grant signed with an absurd period bound nothing per call.
        for p in [u64::MAX, 1u64 << 63, (1u64 << 63) + 1] {
            let mut g = grant(p, 1_700_000_000);
            assert!(!g.period_rolled(1_700_000_001), "period {p}");
            g.roll_period(1_700_000_001);
            assert_eq!((g.repay_usdc_spent, g.sell_zec_spent), (1_000, 10), "spend kept at period {p}");
        }
        // i64::MAX itself saturates and never rolls either
        assert!(!grant(i64::MAX as u64, 1).period_rolled(i64::MAX - 1));
    }

    #[test]
    fn redteam_the_period_boundary_is_inclusive_and_restarts_at_the_call() {
        // Documents the boundary double-spend every rolling budget has: a full budget at start+P−1 and another
        // at start+P. The roll restarts the window at the CALL time, so the third budget is a full P later.
        let mut g = grant(86_400, 1_000);
        assert!(!g.period_rolled(1_000 + 86_399));
        assert!(g.period_rolled(1_000 + 86_400));
        g.roll_period(1_000 + 86_400);
        assert_eq!((g.period_start_ts, g.repay_usdc_spent, g.sell_zec_spent), (87_400, 0, 0));
        assert!(!g.period_rolled(87_400 + 86_399));
    }

    #[test]
    fn redteam_liveness_needs_epoch_expiry_and_no_revoke() {
        let g = grant(86_400, 0);
        assert!(g.is_live(0, 1));
        assert!(!g.is_live(1, 1), "revoke_all's epoch bump kills it");
        assert!(!g.is_live(0, g.expiry_ts), "expiry is exclusive");
        let mut r = g.clone();
        r.expiry_ts = 0;
        assert!(!r.is_live(0, -1), "revoked (expiry 0) is dead even at a negative clock");
    }
}
