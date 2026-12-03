//! Kamino Lend (klend) from the Oilskin program's side.
//!
//! Three things live here and nothing else: (1) instruction builders whose discriminators are klend IDL 1.25.0's
//! (`sha256("global:<name>")[..8]`, cross-checked against klend-sdk 12.0.0's generated code), (2) CPI helpers
//! signed with the Account PDA's seeds, and (3) byte-level readers for the `Obligation` and `Reserve` accounts,
//! whose offsets were computed from klend-sdk 12.0.0's layouts and verified against a live mainnet obligation and
//! reserve on 2026-09-12 (`solana/readers`). Nothing here is typed from memory; a layout change in klend fails
//! the length and discriminator checks below rather than misreading a field.
//!
//! Optional accounts in klend's V2 instruction lists are encoded the way the SDK encodes them: the klend
//! program id in the slot, read-only.

use crate::errors::OilskinError;
pub use crate::generated::addresses::*;
use crate::instructions::kamino_ctx::{FarmPair, KaminoCtx};
use anchor_lang::prelude::*;
use anchor_lang::solana_program::instruction::{AccountMeta, Instruction};
use anchor_lang::solana_program::program::{invoke, invoke_signed};
use anchor_lang::solana_program::sysvar::SysvarId;

// ---------------------------------------------------------------- discriminators (klend IDL 1.25.0)

pub const DISC_INIT_USER_METADATA: [u8; 8] = [117, 169, 176, 69, 197, 23, 15, 162];
pub const DISC_INIT_OBLIGATION: [u8; 8] = [251, 10, 231, 76, 27, 11, 159, 96];
pub const DISC_REFRESH_RESERVE: [u8; 8] = [2, 218, 138, 235, 79, 201, 25, 102];
pub const DISC_REFRESH_OBLIGATION: [u8; 8] = [33, 132, 147, 228, 151, 192, 72, 89];
pub const DISC_DEPOSIT_V2: [u8; 8] = [216, 224, 191, 27, 204, 151, 102, 175];
pub const DISC_BORROW_V2: [u8; 8] = [161, 128, 143, 245, 171, 199, 194, 6];
pub const DISC_REPAY_V2: [u8; 8] = [116, 174, 213, 76, 180, 53, 210, 144];
pub const DISC_WITHDRAW_V2: [u8; 8] = [235, 52, 119, 152, 149, 197, 20, 7];
pub const DISC_INITIATE_OWNERSHIP_TRANSFER: [u8; 8] = [127, 42, 81, 218, 147, 171, 76, 153];
/// `init_obligation_farms_for_reserve` (klend-sdk 12.0.0 codegen; re-derived from sha256, VERIFIED-SOLANA-FACTS Addendum 9).
pub const DISC_INIT_OBLIGATION_FARMS: [u8; 8] = [136, 63, 15, 186, 211, 152, 168, 164];

/// Anchor account discriminators (`sha256("account:<Name>")[..8]`), from klend-sdk 12.0.0.
pub const DISC_ACCOUNT_OBLIGATION: [u8; 8] = [168, 206, 141, 106, 88, 76, 172, 167];
pub const DISC_ACCOUNT_RESERVE: [u8; 8] = [43, 242, 204, 202, 26, 247, 59, 127];

/// klend `PriceStatusFlags::ALL_CHECKS` (six bits: loaded, age, TWAP, TWAP age, heuristic, usage allowed).
pub const PRICE_STATUS_ALL_CHECKS: u8 = 0b0011_1111;
/// klend `PriceStatusFlags::LIQUIDATION_CHECKS` = loaded | age checked | usage allowed — what klend's own liquidation
/// asks of a reserve (`assert_obligation_liquidatable`; VERIFIED-SOLANA-FACTS "klend price-status flags", Next up 37).
/// The two TWAP bits are not in it.
pub const PRICE_STATUS_LIQUIDATION_CHECKS: u8 = 0b0010_0011;

// ---------------------------------------------------------------- Obligation layout (klend-sdk 12.0.0)

pub const OBLIGATION_LEN: usize = 3344;
const OB_LAST_UPDATE_SLOT: usize = 16;
const OB_STALE: usize = 24;
const OB_PRICE_STATUS: usize = 25;
const OB_LENDING_MARKET: usize = 32;
const OB_OWNER: usize = 64;
const OB_DEPOSITS: usize = 96;
const OB_DEPOSIT_LEN: usize = 136;
const OB_DEPOSITS_N: usize = 8;
const OB_DEPOSITED_VALUE_SF: usize = 1192;
const OB_BORROWS: usize = 1208;
const OB_BORROW_LEN: usize = 200;
const OB_BORROWS_N: usize = 5;
const OB_BF_ADJUSTED_DEBT_SF: usize = 2208;
const OB_BORROWED_MARKET_VALUE_SF: usize = 2224;
const OB_ALLOWED_BORROW_VALUE_SF: usize = 2240;
const OB_UNHEALTHY_BORROW_VALUE_SF: usize = 2256;
const OB_HAS_DEBT: usize = 2287;
const OB_OWNERSHIP_TRANSFER_STATE: usize = 2324;
const OB_PENDING_OWNER: usize = 2760;
// deposit element: reserve @0 · deposited_amount u64 @32 · market_value_sf u128 @40
const DEP_RESERVE: usize = 0;
const DEP_AMOUNT: usize = 32;
// borrow element: reserve @0 · cumulative_borrow_rate_bsf @32 (48 B) · padding @80 · borrowed_amount_sf u128 @88 · market_value_sf @104
const BOR_RESERVE: usize = 0;
const BOR_AMOUNT_SF: usize = 88;

// ---------------------------------------------------------------- Reserve layout (klend-sdk 12.0.0)

pub const RESERVE_LEN: usize = 8624;
const RS_LAST_UPDATE_SLOT: usize = 16;
const RS_STALE: usize = 24;
const RS_PRICE_STATUS: usize = 25;
const RS_LENDING_MARKET: usize = 32;
/// The reserve's farms (klend-sdk 12.0.0 `Reserve`: after the lending market; VERIFIED-SOLANA-FACTS Addendum 9).
/// A non-default key means klend's V2 deposit / withdraw (collateral farm) or borrow / repay (debt farm) needs the
/// farm accounts, or it refuses with `FarmAccountsMissing` (RT-20261124-27).
const RS_FARM_COLLATERAL: usize = 64;
const RS_FARM_DEBT: usize = 96;
/// The obligation farm user state's PDA seed under Kamino Farms: `["user", farm_state, obligation]`.
const FARM_USER_SEED: &[u8] = b"user";
const RS_LIQ_MINT: usize = 128;
const RS_LIQ_SUPPLY_VAULT: usize = 160;
const RS_LIQ_FEE_VAULT: usize = 192;
const RS_LIQ_AVAILABLE: usize = 224;
const RS_LIQ_BORROWED_SF: usize = 232;
const RS_LIQ_MARKET_PRICE_SF: usize = 248;
const RS_LIQ_DECIMALS: usize = 272;
// klend-sdk 12.0.0 ReserveLiquidity: after cumulativeBorrowRateBsf (296, 48 bytes) — RT-20261127-14.
const RS_LIQ_ACC_PROTOCOL_FEES_SF: usize = 344;
const RS_LIQ_ACC_REFERRER_FEES_SF: usize = 360;
const RS_LIQ_PENDING_REFERRER_FEES_SF: usize = 376;
const RS_COLL_MINT: usize = 2560;
const RS_COLL_TOTAL_SUPPLY: usize = 2592;
const RS_COLL_SUPPLY_VAULT: usize = 2600;
const RS_CFG_STATUS: usize = 4856;
const RS_CFG_LTV_PCT: usize = 4872;
const RS_CFG_LT_PCT: usize = 4873;
const RS_CFG_BORROW_FACTOR_PCT: usize = 5008;
const RS_TI_MAX_AGE_PRICE_S: usize = 5096;
const RS_SCOPE_PRICE_FEED: usize = 5112;
const RS_SCOPE_PRICE_CHAIN: usize = 5144;
/// The reserve's other oracle slots (VERIFIED-SOLANA-FACTS Addendum 10): Switchboard price and TWAP aggregators,
/// and the Pyth price account. Kamino's market owner sets all four with `update_reserve_config` (RT-20261127-2).
const RS_SWITCHBOARD_PRICE: usize = 5160;
const RS_SWITCHBOARD_TWAP: usize = 5192;
const RS_PYTH_PRICE: usize = 5224;

/// Kamino's "no oracle configured" value in a reserve's oracle fields (klend-sdk 12.0.0 `utils/pubkey.js`
/// `NULL_PUBKEY`; Addendum 10). The all-zero key means the same.
pub const NULL_ORACLE: Pubkey = pubkey!("nu11111111111111111111111111111111111111111");

// ---------------------------------------------------------------- Scope OraclePrices layout (byte-verified 2026-09-12)

const SCOPE_PRICES_HEADER: usize = 40; // disc 8 + oracle_mappings 32
const SCOPE_DATED_PRICE_LEN: usize = 56; // value u64 · exp u64 · last_updated_slot u64 · unix_timestamp u64 · generic 24

// ---------------------------------------------------------------- readers

fn u64_at(d: &[u8], o: usize) -> u64 {
    u64::from_le_bytes(d[o..o + 8].try_into().unwrap())
}
fn u128_at(d: &[u8], o: usize) -> u128 {
    u128::from_le_bytes(d[o..o + 16].try_into().unwrap())
}
fn pubkey_at(d: &[u8], o: usize) -> Pubkey {
    Pubkey::new_from_array(d[o..o + 32].try_into().unwrap())
}

#[derive(Debug, Clone)]
pub struct ObligationView {
    pub slot: u64,
    pub stale: bool,
    pub price_status: u8,
    pub owner: Pubkey,
    pub lending_market: Pubkey,
    /// Reserves with an active deposit entry, in slot order (what refresh_obligation expects).
    pub deposit_reserves: Vec<Pubkey>,
    /// Reserves with an active borrow entry, in slot order.
    pub borrow_reserves: Vec<Pubkey>,
    pub has_zec_deposit: bool,
    /// cToken units of ZEC collateral deposited.
    pub zec_deposited_ctokens: u64,
    /// USDC debt in base units × 2^60 (0 when no USDC borrow entry).
    pub usdc_borrowed_amount_sf: u128,
    pub deposited_value_sf: u128,
    pub borrow_factor_adjusted_debt_value_sf: u128,
    pub borrowed_assets_market_value_sf: u128,
    pub allowed_borrow_value_sf: u128,
    pub unhealthy_borrow_value_sf: u128,
    pub has_debt: bool,
    pub ownership_transfer_state: u8,
    pub pending_owner: Pubkey,
}

/// Is the obligation open? klend CLOSES an obligation that a full withdraw empties (refunding rent to its owner,
/// the Account PDA), so after `withdraw(MAX)` with no debt this is `Ok(false)` until the next `deposit` re-creates
/// it — and before the first `deposit` it never existed.
///
/// Three states, never two (AUDIT-2026-11-22 SP-1). It used to be `owner == klend && len == OBLIGATION_LEN`, so
/// an obligation klend still owned at a length this program does not know — a klend upgrade that grows the
/// account — read as CLOSED, and `deposit_for_burn` then skipped the reserve on a position that still owes. A
/// layout this program cannot read now fails closed everywhere, as `peek_obligation` already did.
pub fn obligation_is_open(info: &AccountInfo) -> Result<bool> {
    obligation_state(info.owner, info.data_len())
}

/// `obligation_is_open` on the two facts it reads, so the three states can be unit-tested without an AccountInfo.
pub fn obligation_state(owner: &Pubkey, data_len: usize) -> Result<bool> {
    if owner == &KLEND_PROGRAM {
        require!(data_len == OBLIGATION_LEN, OilskinError::UnexpectedKaminoLayout);
        return Ok(true);
    }
    // Closed (or never created): the runtime hands an emptied account back to the System Program with no data.
    require!(owner == &anchor_lang::solana_program::system_program::ID && data_len == 0, OilskinError::WrongKaminoAccount);
    Ok(false)
}

/// Decode the obligation without any freshness requirement (used to learn which reserves to refresh with).
pub fn peek_obligation(info: &AccountInfo) -> Result<ObligationView> {
    let d = info.try_borrow_data()?;
    require!(d.len() == OBLIGATION_LEN && d[0..8] == DISC_ACCOUNT_OBLIGATION, OilskinError::UnexpectedKaminoLayout);
    require!(pubkey_at(&d, OB_LENDING_MARKET) == ZCASH_LENDING_MARKET, OilskinError::WrongKaminoAccount);
    let mut deposit_reserves = Vec::with_capacity(2);
    let mut has_zec_deposit = false;
    let mut zec_deposited_ctokens = 0u64;
    for i in 0..OB_DEPOSITS_N {
        let base = OB_DEPOSITS + i * OB_DEPOSIT_LEN;
        let reserve = pubkey_at(&d, base + DEP_RESERVE);
        if reserve == Pubkey::default() {
            continue;
        }
        require!(reserve == ZEC_RESERVE, OilskinError::WrongKaminoAccount);
        deposit_reserves.push(reserve);
        has_zec_deposit = true;
        zec_deposited_ctokens = u64_at(&d, base + DEP_AMOUNT);
    }
    let mut borrow_reserves = Vec::with_capacity(2);
    let mut usdc_borrowed_amount_sf = 0u128;
    for i in 0..OB_BORROWS_N {
        let base = OB_BORROWS + i * OB_BORROW_LEN;
        let reserve = pubkey_at(&d, base + BOR_RESERVE);
        if reserve == Pubkey::default() {
            continue;
        }
        require!(reserve == USDC_RESERVE, OilskinError::WrongKaminoAccount);
        borrow_reserves.push(reserve);
        usdc_borrowed_amount_sf = u128_at(&d, base + BOR_AMOUNT_SF);
    }
    Ok(ObligationView {
        slot: u64_at(&d, OB_LAST_UPDATE_SLOT),
        stale: d[OB_STALE] != 0,
        price_status: d[OB_PRICE_STATUS],
        owner: pubkey_at(&d, OB_OWNER),
        lending_market: pubkey_at(&d, OB_LENDING_MARKET),
        deposit_reserves,
        borrow_reserves,
        has_zec_deposit,
        zec_deposited_ctokens,
        usdc_borrowed_amount_sf,
        deposited_value_sf: u128_at(&d, OB_DEPOSITED_VALUE_SF),
        borrow_factor_adjusted_debt_value_sf: u128_at(&d, OB_BF_ADJUSTED_DEBT_SF),
        borrowed_assets_market_value_sf: u128_at(&d, OB_BORROWED_MARKET_VALUE_SF),
        allowed_borrow_value_sf: u128_at(&d, OB_ALLOWED_BORROW_VALUE_SF),
        unhealthy_borrow_value_sf: u128_at(&d, OB_UNHEALTHY_BORROW_VALUE_SF),
        has_debt: d[OB_HAS_DEBT] != 0,
        ownership_transfer_state: d[OB_OWNERSHIP_TRANSFER_STATE],
        pending_owner: pubkey_at(&d, OB_PENDING_OWNER),
    })
}

/// Decode the obligation and REQUIRE it refreshed in this slot (fail closed: a stale view is never used
/// for a health decision).
pub fn read_obligation(info: &AccountInfo, current_slot: u64) -> Result<ObligationView> {
    let v = peek_obligation(info)?;
    require!(v.slot == current_slot && !v.stale, OilskinError::ObligationStale);
    Ok(v)
}

#[derive(Debug, Clone)]
pub struct ReserveView {
    pub slot: u64,
    pub stale: bool,
    pub price_status: u8,
    pub status: u8,
    pub loan_to_value_pct: u8,
    pub liquidation_threshold_pct: u8,
    pub borrow_factor_pct: u64,
    pub liquidity_mint: Pubkey,
    pub liquidity_supply_vault: Pubkey,
    pub liquidity_fee_vault: Pubkey,
    pub liquidity_available: u64,
    pub liquidity_borrowed_sf: u128,
    /// klend's accumulated protocol / referrer and pending referrer fees, × 2^60: not the cToken holders' (RT-20261127-14).
    pub accumulated_protocol_fees_sf: u128,
    pub accumulated_referrer_fees_sf: u128,
    pub pending_referrer_fees_sf: u128,
    pub market_price_sf: u128,
    pub mint_decimals: u8,
    pub collateral_mint: Pubkey,
    pub collateral_total_supply: u64,
    pub collateral_supply_vault: Pubkey,
    pub max_age_price_seconds: u64,
    pub scope_price_feed: Pubkey,
    /// The reserve's Scope price chain, all four slots (`u16::MAX` = unused; facts §ZCASH reserves: [430, 65535…]).
    pub scope_price_chain: [u16; 4],
    /// The reserve's Pyth and Switchboard oracles (`NULL_ORACLE` or the zero key = none; Addendum 10).
    pub pyth_price: Pubkey,
    pub switchboard_price: Pubkey,
    pub switchboard_twap: Pubkey,
    /// The reserve's collateral farm (default key = none) and debt farm (RT-20261124-27).
    pub farm_collateral: Pubkey,
    pub farm_debt: Pubkey,
}

pub fn read_reserve(info: &AccountInfo) -> Result<ReserveView> {
    let d = info.try_borrow_data()?;
    require!(d.len() == RESERVE_LEN && d[0..8] == DISC_ACCOUNT_RESERVE, OilskinError::UnexpectedKaminoLayout);
    require!(pubkey_at(&d, RS_LENDING_MARKET) == ZCASH_LENDING_MARKET, OilskinError::WrongKaminoAccount);
    Ok(ReserveView {
        slot: u64_at(&d, RS_LAST_UPDATE_SLOT),
        stale: d[RS_STALE] != 0,
        price_status: d[RS_PRICE_STATUS],
        status: d[RS_CFG_STATUS],
        loan_to_value_pct: d[RS_CFG_LTV_PCT],
        liquidation_threshold_pct: d[RS_CFG_LT_PCT],
        borrow_factor_pct: u64_at(&d, RS_CFG_BORROW_FACTOR_PCT),
        liquidity_mint: pubkey_at(&d, RS_LIQ_MINT),
        liquidity_supply_vault: pubkey_at(&d, RS_LIQ_SUPPLY_VAULT),
        liquidity_fee_vault: pubkey_at(&d, RS_LIQ_FEE_VAULT),
        liquidity_available: u64_at(&d, RS_LIQ_AVAILABLE),
        liquidity_borrowed_sf: u128_at(&d, RS_LIQ_BORROWED_SF),
        accumulated_protocol_fees_sf: u128_at(&d, RS_LIQ_ACC_PROTOCOL_FEES_SF),
        accumulated_referrer_fees_sf: u128_at(&d, RS_LIQ_ACC_REFERRER_FEES_SF),
        pending_referrer_fees_sf: u128_at(&d, RS_LIQ_PENDING_REFERRER_FEES_SF),
        market_price_sf: u128_at(&d, RS_LIQ_MARKET_PRICE_SF),
        mint_decimals: u64_at(&d, RS_LIQ_DECIMALS) as u8,
        collateral_mint: pubkey_at(&d, RS_COLL_MINT),
        collateral_total_supply: u64_at(&d, RS_COLL_TOTAL_SUPPLY),
        collateral_supply_vault: pubkey_at(&d, RS_COLL_SUPPLY_VAULT),
        max_age_price_seconds: u64_at(&d, RS_TI_MAX_AGE_PRICE_S),
        scope_price_feed: pubkey_at(&d, RS_SCOPE_PRICE_FEED),
        scope_price_chain: core::array::from_fn(|i| {
            let o = RS_SCOPE_PRICE_CHAIN + 2 * i;
            u16::from_le_bytes([d[o], d[o + 1]])
        }),
        pyth_price: pubkey_at(&d, RS_PYTH_PRICE),
        switchboard_price: pubkey_at(&d, RS_SWITCHBOARD_PRICE),
        switchboard_twap: pubkey_at(&d, RS_SWITCHBOARD_TWAP),
        farm_collateral: pubkey_at(&d, RS_FARM_COLLATERAL),
        farm_debt: pubkey_at(&d, RS_FARM_DEBT),
    })
}

// ---------------------------------------------------------------- farms (RT-20261124-27)

/// Which of a reserve's two farms a klend V2 call uses: deposit and withdraw the collateral farm, borrow and repay
/// the debt farm (klend-sdk 12.0.0 `KaminoAction`; VERIFIED-SOLANA-FACTS Addendum 9).
#[derive(Clone, Copy)]
pub enum FarmKind {
    Collateral,
    Debt,
}

/// The farm a reserve has for `kind` (the default key = none), read from the reserve itself — never from the client.
pub fn reserve_farm(reserve: &AccountInfo, kind: FarmKind) -> Result<Pubkey> {
    let v = read_reserve(reserve)?;
    Ok(match kind {
        FarmKind::Collateral => v.farm_collateral,
        FarmKind::Debt => v.farm_debt,
    })
}

/// The obligation farm user state klend and Kamino Farms expect: PDA `["user", farm_state, obligation]` under Farms.
pub fn farm_user_state(farm_state: &Pubkey, obligation: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[FARM_USER_SEED, farm_state.as_ref(), obligation.as_ref()], &FARMS_PROGRAM).0
}

/// What a client passed for one farm slot pair, as plain facts (so the rule below is a pure, unit-tested function).
/// `None` = the client passed no account for that slot (Anchor's optional-account `None`).
pub struct FarmPassed {
    pub state: Option<Pubkey>,
    pub state_writable: bool,
    pub user: Option<Pubkey>,
    pub user_writable: bool,
    pub user_owner: Pubkey,
    pub user_has_data: bool,
}

/// The rule (RT-20261124-27). The CLIENT passes the farm accounts; the PROGRAM decides from the reserve's own field
/// whether there must be any, and checks them, so a client can neither omit them into a lock nor substitute its own:
///  - the reserve has no farm: both slots must be empty (Anchor's `None`) → `None`, forwarded as klend's "none";
///  - the reserve has a farm: the state must be that farm, the user state THIS obligation's PDA under Farms, already
///    created (owned by Farms, with data; the client prepends klend's permissionless
///    `init_obligation_farms_for_reserve` when it is not), and both writable → `Some((user_state, farm_state))`.
/// Anything else is refused by name; never left for klend to answer with `FarmAccountsMissing`.
pub fn check_farm(field: Pubkey, obligation: &Pubkey, p: &FarmPassed) -> Result<Option<(Pubkey, Pubkey)>> {
    if field == Pubkey::default() {
        require!(p.state.is_none() && p.user.is_none(), OilskinError::FarmAccountMismatch);
        return Ok(None);
    }
    let (Some(state), Some(user)) = (p.state, p.user) else {
        return err!(OilskinError::FarmAccountMismatch);
    };
    require!(state == field && user == farm_user_state(&field, obligation), OilskinError::FarmAccountMismatch);
    require!(p.state_writable && p.user_writable, OilskinError::FarmAccountMismatch);
    require!(p.user_owner == FARMS_PROGRAM && p.user_has_data, OilskinError::FarmUserStateMissing);
    Ok(Some((user, state)))
}

/// The ADDRESSES (and writability) of a farm pair, checked before any klend CPI; `Ok(true)` when the reserve has a
/// farm whose user state for this obligation has not been created yet. `deposit` uses it so it can re-create a
/// closed obligation and then that user state itself (RT-20261124-27 review: otherwise a position closed before
/// Kamino switched a farm on could never be re-opened — klend's init needs a live obligation, and only `deposit`
/// re-creates one).
pub fn precheck_farm(reserve: &AccountInfo, kind: FarmKind, obligation: &Pubkey, farm: &FarmPair) -> Result<bool> {
    let field = reserve_farm(reserve, kind)?;
    let state = farm.farm_state.as_ref().map(|a| a.to_account_info());
    let user = farm.user_state.as_ref().map(|a| a.to_account_info());
    let exists = user.as_ref().is_some_and(|a| *a.owner == FARMS_PROGRAM && !a.data_is_empty());
    let passed = FarmPassed {
        state: state.as_ref().map(|a| a.key()),
        state_writable: state.as_ref().is_some_and(|a| a.is_writable),
        user: user.as_ref().map(|a| a.key()),
        user_writable: user.as_ref().is_some_and(|a| a.is_writable),
        // the address rule only: existence is what the caller is about to create
        user_owner: FARMS_PROGRAM,
        user_has_data: true,
    };
    Ok(check_farm(field, obligation, &passed)?.is_some() && !exists)
}

/// klend's permissionless `init_obligation_farms_for_reserve` for this obligation's collateral (mode 0) or debt (mode 1)
/// farm, paid by `payer` (a signer of this instruction). The obligation's owner, the Account PDA, does not sign.
pub fn init_obligation_farm<'info>(
    k: &KaminoCtx<'info>,
    farm: &FarmPair<'info>,
    kind: FarmKind,
    account: &AccountInfo<'info>,
    obligation: &AccountInfo<'info>,
    payer: &AccountInfo<'info>,
    rent: &AccountInfo<'info>,
    system_program: &AccountInfo<'info>,
) -> Result<()> {
    let (Some(state), Some(user)) = (farm.farm_state.as_ref(), farm.user_state.as_ref()) else {
        return err!(OilskinError::FarmAccountMismatch);
    };
    let reserve = match kind {
        FarmKind::Collateral => &k.zec_reserve,
        FarmKind::Debt => &k.usdc_reserve,
    };
    let mode = match kind {
        FarmKind::Collateral => 0u8,
        FarmKind::Debt => 1u8,
    };
    let ix = Instruction {
        program_id: KLEND_PROGRAM,
        accounts: vec![
            AccountMeta::new(payer.key(), true),
            ro(account.key()),
            w(obligation.key()),
            ro(k.lending_market_authority.key()),
            w(reserve.key()),
            w(state.key()),
            w(user.key()),
            ro(ZCASH_LENDING_MARKET),
            ro(FARMS_PROGRAM),
            ro(rent.key()),
            ro(system_program.key()),
        ],
        data: data(DISC_INIT_OBLIGATION_FARMS, &[mode]),
    };
    invoke(
        &ix,
        &[
            payer.clone(),
            account.clone(),
            obligation.clone(),
            k.lending_market_authority.to_account_info(),
            reserve.to_account_info(),
            state.to_account_info(),
            user.to_account_info(),
            k.lending_market.to_account_info(),
            k.farms_program.to_account_info(),
            rent.clone(),
            system_program.clone(),
            k.klend_program.to_account_info(),
        ],
    )?;
    Ok(())
}

/// The two farm metas for a V2 call, in klend's order (obligation farm user state, then reserve farm state).
/// Every handler calls this FIRST, before any klend CPI (refreshes included), so a wrong farm account is refused
/// by name before Kamino is touched at all.
pub fn farm_metas(reserve: &AccountInfo, kind: FarmKind, obligation: &Pubkey, farm: &FarmPair) -> Result<[AccountMeta; 2]> {
    let field = reserve_farm(reserve, kind)?;
    let state = farm.farm_state.as_ref().map(|a| a.to_account_info());
    let user = farm.user_state.as_ref().map(|a| a.to_account_info());
    let passed = FarmPassed {
        state: state.as_ref().map(|a| a.key()),
        state_writable: state.as_ref().is_some_and(|a| a.is_writable),
        user: user.as_ref().map(|a| a.key()),
        user_writable: user.as_ref().is_some_and(|a| a.is_writable),
        user_owner: user.as_ref().map_or(Pubkey::default(), |a| *a.owner),
        user_has_data: user.as_ref().is_some_and(|a| !a.data_is_empty()),
    };
    Ok(match check_farm(field, obligation, &passed)? {
        None => [none(), none()],
        Some((u, s)) => [w(u), w(s)],
    })
}

// ---------------------------------------------------------------- oracles (RT-20261127-2)

/// Whether a reserve oracle field means "none configured": Kamino's `NULL_ORACLE` or the all-zero key, the two
/// values klend-sdk's `isNotNullPubkey` treats as unset (Addendum 10).
pub fn oracle_is_none(field: &Pubkey) -> bool {
    *field == NULL_ORACLE || *field == Pubkey::default()
}

/// A reserve's four oracle fields in `refresh_reserve`'s slot order: Pyth price, Switchboard price, Switchboard
/// TWAP, Scope prices (klend-sdk 12.0.0 codegen `refreshReserve`, Addendum 10).
pub fn oracle_fields(v: &ReserveView) -> [Pubkey; 4] {
    [v.pyth_price, v.switchboard_price, v.switchboard_twap, v.scope_price_feed]
}

/// The rule (RT-20261127-2). The RESERVE says which oracle accounts its refresh needs; the CLIENT passes them
/// (`candidates`: `KaminoCtx::scope_prices` plus the instruction's remaining accounts). A field that means
/// "none" gives klend's "none" (`None` here); a configured field must be found among the candidates by key, or
/// the call is refused by name. A candidate no slot needs is ignored, so a client one read behind after Kamino
/// REMOVES a feed is not locked out. Before this fix the program passed one pinned Scope account and "none" for
/// the rest, so one `update_reserve_config` by Kamino's market owner locked every exit. Passing the reserve's
/// own configured account adds no trust: klend checks every passed oracle against this same config.
pub fn oracle_keys(fields: [Pubkey; 4], candidates: &[Pubkey]) -> Result<[Option<Pubkey>; 4]> {
    let mut out = [None; 4];
    for (slot, field) in fields.iter().enumerate() {
        if oracle_is_none(field) {
            continue;
        }
        require!(candidates.contains(field), OilskinError::OracleAccountMissing);
        out[slot] = Some(*field);
    }
    Ok(out)
}

/// The candidate oracle accounts of an instruction: `scope_prices`, then its remaining accounts.
pub fn oracle_candidates<'info>(k: &KaminoCtx<'info>, remaining: &[AccountInfo<'info>]) -> Vec<AccountInfo<'info>> {
    let mut c = Vec::with_capacity(1 + remaining.len());
    c.push(k.scope_prices.to_account_info());
    c.extend(remaining.iter().cloned());
    c
}

/// The candidate with exactly `key`, or a named refusal.
pub fn find_oracle<'a, 'info>(candidates: &'a [AccountInfo<'info>], key: &Pubkey) -> Result<&'a AccountInfo<'info>> {
    candidates.iter().find(|a| a.key == key).ok_or_else(|| error!(OilskinError::OracleAccountMissing))
}

/// A Scope `DatedPrice` at `index`: (value, exp, last_updated_slot, unix_timestamp). USD = value / 10^exp.
pub fn read_scope_price(scope_prices: &AccountInfo, index: u16) -> Result<(u64, u64, u64, u64)> {
    let d = scope_prices.try_borrow_data()?;
    require!(scope_prices.owner == &SCOPE_PROGRAM, OilskinError::WrongKaminoAccount);
    let o = SCOPE_PRICES_HEADER + (index as usize) * SCOPE_DATED_PRICE_LEN;
    require!(d.len() >= o + SCOPE_DATED_PRICE_LEN, OilskinError::UnexpectedKaminoLayout);
    Ok((u64_at(&d, o), u64_at(&d, o + 8), u64_at(&d, o + 16), u64_at(&d, o + 24)))
}

// ---------------------------------------------------------------- PDAs

pub fn lending_market_authority() -> (Pubkey, u8) {
    Pubkey::find_program_address(&[KLEND_SEED_LENDING_MARKET_AUTHORITY, ZCASH_LENDING_MARKET.as_ref()], &KLEND_PROGRAM)
}

// ---------------------------------------------------------------- instruction builders

fn data(disc: [u8; 8], args: &[u8]) -> Vec<u8> {
    let mut v = Vec::with_capacity(8 + args.len());
    v.extend_from_slice(&disc);
    v.extend_from_slice(args);
    v
}
fn ro(k: Pubkey) -> AccountMeta {
    AccountMeta::new_readonly(k, false)
}
fn w(k: Pubkey) -> AccountMeta {
    AccountMeta::new(k, false)
}
fn none() -> AccountMeta {
    AccountMeta::new_readonly(KLEND_PROGRAM, false)
}

pub fn ix_init_user_metadata(owner: &Pubkey, fee_payer: &Pubkey, user_metadata: &Pubkey) -> Instruction {
    Instruction {
        program_id: KLEND_PROGRAM,
        accounts: vec![
            AccountMeta::new_readonly(*owner, true),
            AccountMeta::new(*fee_payer, true),
            w(*user_metadata),
            none(), // referrer user metadata
            ro(Rent::id()),
            ro(anchor_lang::solana_program::system_program::ID),
        ],
        data: data(DISC_INIT_USER_METADATA, Pubkey::default().as_ref()), // user_lookup_table = none
    }
}

pub fn ix_init_obligation(owner: &Pubkey, fee_payer: &Pubkey, obligation: &Pubkey, user_metadata: &Pubkey) -> Instruction {
    Instruction {
        program_id: KLEND_PROGRAM,
        accounts: vec![
            AccountMeta::new_readonly(*owner, true),
            AccountMeta::new(*fee_payer, true),
            w(*obligation),
            ro(ZCASH_LENDING_MARKET),
            ro(Pubkey::default()), // seed1
            ro(Pubkey::default()), // seed2
            ro(*user_metadata),
            ro(Rent::id()),
            ro(anchor_lang::solana_program::system_program::ID),
        ],
        data: data(DISC_INIT_OBLIGATION, &[0u8, 0u8]), // InitObligationArgs { tag: 0, id: 0 }
    }
}

/// `refresh_reserve` with the reserve's own oracle accounts (`oracle_keys`; `None` = klend's "none").
pub fn ix_refresh_reserve(reserve: &Pubkey, oracles: [Option<Pubkey>; 4]) -> Instruction {
    let mut accounts = vec![w(*reserve), ro(ZCASH_LENDING_MARKET)];
    accounts.extend(oracles.iter().map(|o| o.map_or_else(none, ro)));
    Instruction { program_id: KLEND_PROGRAM, accounts, data: data(DISC_REFRESH_RESERVE, &[]) }
}

pub fn ix_refresh_obligation(obligation: &Pubkey, reserves: &[Pubkey]) -> Instruction {
    let mut accounts = vec![ro(ZCASH_LENDING_MARKET), w(*obligation)];
    accounts.extend(reserves.iter().map(|r| w(*r)));
    Instruction { program_id: KLEND_PROGRAM, accounts, data: data(DISC_REFRESH_OBLIGATION, &[]) }
}

fn ix_sysvar() -> AccountMeta {
    ro(Instructions::id())
}

pub fn ix_deposit_v2(owner: &Pubkey, obligation: &Pubkey, lma: &Pubkey, user_source_zec: &Pubkey, amount: u64, farm: [AccountMeta; 2]) -> Instruction {
    let [farm_user, farm_state] = farm;
    Instruction {
        program_id: KLEND_PROGRAM,
        accounts: vec![
            AccountMeta::new(*owner, true),
            w(*obligation),
            ro(ZCASH_LENDING_MARKET),
            ro(*lma),
            w(ZEC_RESERVE),
            ro(ZEC_MINT),
            w(ZEC_LIQUIDITY_SUPPLY),
            w(ZEC_COLLATERAL_MINT),
            w(ZEC_COLLATERAL_SUPPLY),
            w(*user_source_zec),
            none(), // placeholder_user_destination_collateral
            ro(SPL_TOKEN_PROGRAM),
            ro(SPL_TOKEN_PROGRAM),
            ix_sysvar(),
            farm_user,  // obligation farm user state (the collateral farm's), or klend's "none"
            farm_state, // reserve farm state, or klend's "none"
            ro(FARMS_PROGRAM),
        ],
        data: data(DISC_DEPOSIT_V2, &amount.to_le_bytes()),
    }
}

pub fn ix_borrow_v2(owner: &Pubkey, obligation: &Pubkey, lma: &Pubkey, user_destination_usdc: &Pubkey, amount: u64, farm: [AccountMeta; 2]) -> Instruction {
    let [farm_user, farm_state] = farm;
    Instruction {
        program_id: KLEND_PROGRAM,
        // The obligation's deposit reserves follow as remaining accounts (writable), as Kamino's SDK passes them.
        accounts: vec![
            AccountMeta::new_readonly(*owner, true),
            w(*obligation),
            ro(ZCASH_LENDING_MARKET),
            ro(*lma),
            w(USDC_RESERVE),
            ro(USDC_MINT),
            w(USDC_LIQUIDITY_SUPPLY),
            w(USDC_FEE_VAULT),
            w(*user_destination_usdc),
            none(), // referrer token state
            ro(SPL_TOKEN_PROGRAM),
            ix_sysvar(),
            farm_user,  // the debt farm's obligation user state, or "none"
            farm_state, // the debt farm, or "none"
            ro(FARMS_PROGRAM),
            w(ZEC_RESERVE),
        ],
        data: data(DISC_BORROW_V2, &amount.to_le_bytes()),
    }
}

pub fn ix_repay_v2(owner: &Pubkey, obligation: &Pubkey, lma: &Pubkey, user_source_usdc: &Pubkey, amount: u64, farm: [AccountMeta; 2]) -> Instruction {
    let [farm_user, farm_state] = farm;
    Instruction {
        program_id: KLEND_PROGRAM,
        accounts: vec![
            AccountMeta::new_readonly(*owner, true),
            w(*obligation),
            ro(ZCASH_LENDING_MARKET),
            w(USDC_RESERVE),
            ro(USDC_MINT),
            w(USDC_LIQUIDITY_SUPPLY),
            w(*user_source_usdc),
            ro(SPL_TOKEN_PROGRAM),
            ix_sysvar(),
            farm_user,  // the debt farm's obligation user state, or "none"
            farm_state, // the debt farm, or "none"
            ro(*lma),
            ro(FARMS_PROGRAM),
        ],
        data: data(DISC_REPAY_V2, &amount.to_le_bytes()),
    }
}

pub fn ix_withdraw_v2(owner: &Pubkey, obligation: &Pubkey, lma: &Pubkey, user_destination_zec: &Pubkey, collateral_amount: u64, farm: [AccountMeta; 2]) -> Instruction {
    let [farm_user, farm_state] = farm;
    Instruction {
        program_id: KLEND_PROGRAM,
        accounts: vec![
            AccountMeta::new(*owner, true),
            w(*obligation),
            ro(ZCASH_LENDING_MARKET),
            ro(*lma),
            w(ZEC_RESERVE),
            ro(ZEC_MINT),
            w(ZEC_COLLATERAL_SUPPLY),
            w(ZEC_COLLATERAL_MINT),
            w(ZEC_LIQUIDITY_SUPPLY),
            w(*user_destination_zec),
            none(),
            ro(SPL_TOKEN_PROGRAM),
            ro(SPL_TOKEN_PROGRAM),
            ix_sysvar(),
            farm_user,  // the collateral farm's obligation user state, or "none"
            farm_state, // the collateral farm, or "none"
            ro(FARMS_PROGRAM),
        ],
        data: data(DISC_WITHDRAW_V2, &collateral_amount.to_le_bytes()),
    }
}

pub fn ix_initiate_ownership_transfer(owner: &Pubkey, obligation: &Pubkey, new_owner: &Pubkey) -> Instruction {
    Instruction {
        program_id: KLEND_PROGRAM,
        accounts: vec![AccountMeta::new_readonly(*owner, true), w(*obligation), ix_sysvar()],
        data: data(DISC_INITIATE_OWNERSHIP_TRANSFER, new_owner.as_ref()),
    }
}

// ---------------------------------------------------------------- CPI helpers

/// Refresh both reserves, each with the oracle accounts its OWN config names (RT-20261127-2: `oracle_keys`,
/// found among `scope_prices` and the instruction's `remaining` accounts), then the obligation with exactly the
/// reserves it references (klend requires `deposit_count + borrow_count` remaining accounts, deposits first).
pub fn refresh_all<'info>(k: &KaminoCtx<'info>, obligation: &AccountInfo<'info>, remaining: &[AccountInfo<'info>]) -> Result<()> {
    let candidates = oracle_candidates(k, remaining);
    let keys: Vec<Pubkey> = candidates.iter().map(|a| a.key()).collect();
    for reserve in [&k.zec_reserve, &k.usdc_reserve] {
        let oracles = oracle_keys(oracle_fields(&read_reserve(reserve)?), &keys)?;
        let mut infos = vec![reserve.to_account_info(), k.lending_market.to_account_info(), k.klend_program.to_account_info()];
        for key in oracles.iter().flatten() {
            infos.push(find_oracle(&candidates, key)?.clone());
        }
        invoke(&ix_refresh_reserve(&reserve.key(), oracles), &infos)?;
    }
    refresh_obligation_only(k, obligation)
}

/// After a state-changing klend operation (deposit, borrow, repay, withdraw) klend marks the touched reserve
/// stale again, so a post-action view needs the reserves refreshed once more before the obligation is.
/// Returns Ok(false) without touching anything when klend has closed the obligation (an emptied one).
pub fn refresh_after<'info>(k: &KaminoCtx<'info>, obligation: &AccountInfo<'info>, remaining: &[AccountInfo<'info>]) -> Result<bool> {
    if !obligation_is_open(obligation)? {
        return Ok(false);
    }
    refresh_all(k, obligation, remaining)?;
    Ok(true)
}

/// Refresh the obligation alone (the reserves must already be fresh in this slot).
pub fn refresh_obligation_only<'info>(k: &KaminoCtx<'info>, obligation: &AccountInfo<'info>) -> Result<()> {
    let view = peek_obligation(obligation)?;
    let mut reserves: Vec<Pubkey> = Vec::with_capacity(2);
    reserves.extend(view.deposit_reserves.iter());
    reserves.extend(view.borrow_reserves.iter());
    let mut infos = vec![k.lending_market.to_account_info(), obligation.clone()];
    for r in &reserves {
        if *r == ZEC_RESERVE {
            infos.push(k.zec_reserve.to_account_info());
        } else if *r == USDC_RESERVE {
            infos.push(k.usdc_reserve.to_account_info());
        } else {
            return err!(OilskinError::WrongKaminoAccount);
        }
    }
    invoke(&ix_refresh_obligation(&obligation.key(), &reserves), &infos)?;
    Ok(())
}

fn common_infos<'info>(k: &KaminoCtx<'info>) -> Vec<AccountInfo<'info>> {
    vec![
        k.klend_program.to_account_info(),
        k.lending_market.to_account_info(),
        k.lending_market_authority.to_account_info(),
        k.zec_reserve.to_account_info(),
        k.usdc_reserve.to_account_info(),
        k.zec_mint.to_account_info(),
        k.usdc_mint.to_account_info(),
        k.zec_liquidity_supply.to_account_info(),
        k.zec_collateral_mint.to_account_info(),
        k.zec_collateral_supply.to_account_info(),
        k.usdc_liquidity_supply.to_account_info(),
        k.usdc_fee_vault.to_account_info(),
        k.scope_prices.to_account_info(),
        k.farms_program.to_account_info(),
        k.instructions_sysvar.to_account_info(),
        k.token_program.to_account_info(),
    ]
}

pub fn deposit<'info>(k: &KaminoCtx<'info>, farm: &FarmPair<'info>, metas: [AccountMeta; 2], account: &AccountInfo<'info>, obligation: &AccountInfo<'info>, account_zec: &AccountInfo<'info>, amount: u64, seeds: &[&[u8]]) -> Result<()> {
    let ix = ix_deposit_v2(&account.key(), &obligation.key(), &k.lending_market_authority.key(), &account_zec.key(), amount, metas);
    let mut infos = common_infos(k);
    infos.extend([account.clone(), obligation.clone(), account_zec.clone()]);
    infos.extend(farm.farm_state.iter().chain(farm.user_state.iter()).map(|a| a.to_account_info()));
    invoke_signed(&ix, &infos, &[seeds])?;
    Ok(())
}

pub fn borrow<'info>(k: &KaminoCtx<'info>, farm: &FarmPair<'info>, metas: [AccountMeta; 2], account: &AccountInfo<'info>, obligation: &AccountInfo<'info>, account_usdc: &AccountInfo<'info>, amount: u64, seeds: &[&[u8]]) -> Result<()> {
    let ix = ix_borrow_v2(&account.key(), &obligation.key(), &k.lending_market_authority.key(), &account_usdc.key(), amount, metas);
    let mut infos = common_infos(k);
    infos.extend([account.clone(), obligation.clone(), account_usdc.clone()]);
    infos.extend(farm.farm_state.iter().chain(farm.user_state.iter()).map(|a| a.to_account_info()));
    invoke_signed(&ix, &infos, &[seeds])?;
    Ok(())
}

pub fn repay<'info>(k: &KaminoCtx<'info>, farm: &FarmPair<'info>, metas: [AccountMeta; 2], account: &AccountInfo<'info>, obligation: &AccountInfo<'info>, account_usdc: &AccountInfo<'info>, amount: u64, seeds: &[&[u8]]) -> Result<()> {
    let ix = ix_repay_v2(&account.key(), &obligation.key(), &k.lending_market_authority.key(), &account_usdc.key(), amount, metas);
    let mut infos = common_infos(k);
    infos.extend([account.clone(), obligation.clone(), account_usdc.clone()]);
    infos.extend(farm.farm_state.iter().chain(farm.user_state.iter()).map(|a| a.to_account_info()));
    invoke_signed(&ix, &infos, &[seeds])?;
    Ok(())
}

pub fn withdraw<'info>(k: &KaminoCtx<'info>, farm: &FarmPair<'info>, metas: [AccountMeta; 2], account: &AccountInfo<'info>, obligation: &AccountInfo<'info>, account_zec: &AccountInfo<'info>, collateral_amount: u64, seeds: &[&[u8]]) -> Result<()> {
    let ix = ix_withdraw_v2(&account.key(), &obligation.key(), &k.lending_market_authority.key(), &account_zec.key(), collateral_amount, metas);
    let mut infos = common_infos(k);
    infos.extend([account.clone(), obligation.clone(), account_zec.clone()]);
    infos.extend(farm.farm_state.iter().chain(farm.user_state.iter()).map(|a| a.to_account_info()));
    invoke_signed(&ix, &infos, &[seeds])?;
    Ok(())
}

#[cfg(test)]
mod sp1_tests {
    use super::*;

    #[test]
    fn sp1_an_obligation_klend_owns_at_an_unknown_length_fails_closed_never_reads_as_closed() {
        assert_eq!(obligation_state(&KLEND_PROGRAM, OBLIGATION_LEN).unwrap(), true);
        // klend upgraded and grew the account: before SP-1 this read as CLOSED and `deposit_for_burn` skipped the reserve
        assert!(obligation_state(&KLEND_PROGRAM, OBLIGATION_LEN + 8).is_err());
        assert!(obligation_state(&KLEND_PROGRAM, 0).is_err());
        // closed by klend (or never created): the System Program's, with no data
        assert_eq!(obligation_state(&anchor_lang::solana_program::system_program::ID, 0).unwrap(), false);
        // anything else is not a Kamino obligation at all
        assert!(obligation_state(&anchor_lang::solana_program::system_program::ID, 16).is_err());
        assert!(obligation_state(&Pubkey::new_unique(), OBLIGATION_LEN).is_err());
    }
}

#[cfg(test)]
mod farm_tests {
    //! RT-20261124-27: the farm rule. The client passes the farm accounts; the reserve's own field decides.
    use super::*;

    fn passed(state: Pubkey, user: Pubkey) -> FarmPassed {
        FarmPassed { state: Some(state), state_writable: true, user: Some(user), user_writable: true, user_owner: FARMS_PROGRAM, user_has_data: true }
    }
    fn empty() -> FarmPassed {
        FarmPassed { state: None, state_writable: false, user: None, user_writable: false, user_owner: Pubkey::default(), user_has_data: false }
    }
    fn code(r: Result<Option<(Pubkey, Pubkey)>>) -> u32 {
        match r {
            Err(anchor_lang::error::Error::AnchorError(e)) => e.error_code_number,
            other => panic!("expected a named refusal, got {other:?}"),
        }
    }
    fn err(e: OilskinError) -> u32 {
        anchor_lang::error::ERROR_CODE_OFFSET + e as u32
    }

    #[test]
    fn no_farm_needs_both_slots_empty_and_forwards_klends_none() {
        let ob = Pubkey::new_unique();
        assert_eq!(check_farm(Pubkey::default(), &ob, &empty()).unwrap(), None);
        // klend's id passed as an account is not "none": only Anchor's empty slot is
        assert_eq!(code(check_farm(Pubkey::default(), &ob, &passed(KLEND_PROGRAM, KLEND_PROGRAM))), err(OilskinError::FarmAccountMismatch));
        // a farm passed where the reserve has none is a substitution, not a harmless extra
        let f = Pubkey::new_unique();
        assert_eq!(code(check_farm(Pubkey::default(), &ob, &passed(f, farm_user_state(&f, &ob)))), err(OilskinError::FarmAccountMismatch));
    }

    #[test]
    fn a_farm_needs_the_reserves_own_state_and_this_obligations_pda() {
        let (ob, field) = (Pubkey::new_unique(), Pubkey::new_unique());
        let user = farm_user_state(&field, &ob);
        assert_eq!(check_farm(field, &ob, &passed(field, user)).unwrap(), Some((user, field)));
        // empty slots while the reserve has a farm: what locked the exits — now refused by name, not by klend
        assert_eq!(code(check_farm(field, &ob, &empty())), err(OilskinError::FarmAccountMismatch));
        let mut half = passed(field, user);
        half.user = None;
        assert_eq!(code(check_farm(field, &ob, &half)), err(OilskinError::FarmAccountMismatch));
        // another farm
        let other = Pubkey::new_unique();
        assert_eq!(code(check_farm(field, &ob, &passed(other, farm_user_state(&other, &ob)))), err(OilskinError::FarmAccountMismatch));
        // the right farm, another obligation's user state
        assert_eq!(code(check_farm(field, &ob, &passed(field, farm_user_state(&field, &Pubkey::new_unique())))), err(OilskinError::FarmAccountMismatch));
        // an attacker's account in the user slot
        assert_eq!(code(check_farm(field, &ob, &passed(field, Pubkey::new_unique()))), err(OilskinError::FarmAccountMismatch));
    }

    #[test]
    fn a_farm_needs_both_accounts_writable_and_the_user_state_created_by_farms() {
        let (ob, field) = (Pubkey::new_unique(), Pubkey::new_unique());
        let user = farm_user_state(&field, &ob);
        let mut p = passed(field, user);
        p.state_writable = false;
        assert_eq!(code(check_farm(field, &ob, &p)), err(OilskinError::FarmAccountMismatch));
        let mut p = passed(field, user);
        p.user_writable = false;
        assert_eq!(code(check_farm(field, &ob, &p)), err(OilskinError::FarmAccountMismatch));
        let mut p = passed(field, user);
        p.user_has_data = false;
        p.user_owner = anchor_lang::solana_program::system_program::ID;
        assert_eq!(code(check_farm(field, &ob, &p)), err(OilskinError::FarmUserStateMissing));
        let mut p = passed(field, user);
        p.user_owner = Pubkey::new_unique(); // at the right address but not Farms' account
        assert_eq!(code(check_farm(field, &ob, &p)), err(OilskinError::FarmUserStateMissing));
    }

    #[test]
    fn the_user_state_pda_is_farms_user_seed_state_obligation() {
        let (f, ob) = (Pubkey::new_unique(), Pubkey::new_unique());
        let (want, _) = Pubkey::find_program_address(&[b"user", f.as_ref(), ob.as_ref()], &FARMS_PROGRAM);
        assert_eq!(farm_user_state(&f, &ob), want);
        assert_ne!(farm_user_state(&f, &ob), farm_user_state(&ob, &f), "argument order matters");
    }
}

#[cfg(test)]
mod oracle_tests {
    //! RT-20261127-2: the oracle rule. The reserve's own fields decide which accounts its refresh needs.
    use super::*;

    fn code(r: Result<[Option<Pubkey>; 4]>) -> u32 {
        match r {
            Err(anchor_lang::error::Error::AnchorError(e)) => e.error_code_number,
            other => panic!("expected a named refusal, got {other:?}"),
        }
    }
    fn missing() -> u32 {
        anchor_lang::error::ERROR_CODE_OFFSET + OilskinError::OracleAccountMissing as u32
    }
    /// Today's mainnet shape (Addendum 10): Pyth and both Switchboard slots unset, one Scope feed.
    fn today(scope: Pubkey) -> [Pubkey; 4] {
        [NULL_ORACLE, NULL_ORACLE, NULL_ORACLE, scope]
    }

    #[test]
    fn the_null_sentinel_and_the_zero_key_are_none() {
        assert!(oracle_is_none(&NULL_ORACLE));
        assert!(oracle_is_none(&Pubkey::default()));
        assert!(!oracle_is_none(&Pubkey::new_unique()));
        // the sentinel's bytes as Addendum 10 recorded them
        assert_eq!(hex_of(&NULL_ORACLE), "0bc1eed8d074f1c337d44c164bca28d84cce1ba98a40b11c135a9c0000000000");
    }

    #[test]
    fn todays_shape_passes_the_scope_feed_and_none_elsewhere() {
        let feed = Pubkey::new_unique();
        assert_eq!(oracle_keys(today(feed), &[feed]).unwrap(), [None, None, None, Some(feed)]);
        // a zero-key field is "none" too
        assert_eq!(oracle_keys([Pubkey::default(), Pubkey::default(), Pubkey::default(), feed], &[feed]).unwrap(), [None, None, None, Some(feed)]);
    }

    #[test]
    fn a_moved_scope_feed_is_followed_when_passed_and_refused_by_name_when_not() {
        let (old, moved) = (Pubkey::new_unique(), Pubkey::new_unique());
        // the reserve now names `moved`: the client passes it, among others, and it is used
        assert_eq!(oracle_keys(today(moved), &[old, moved]).unwrap(), [None, None, None, Some(moved)]);
        // the client passes only the old feed: refused by the program, by name, before klend is called
        assert_eq!(code(oracle_keys(today(moved), &[old])), missing());
        assert_eq!(code(oracle_keys(today(moved), &[])), missing());
    }

    #[test]
    fn a_configured_pyth_or_switchboard_account_is_carried_in_its_own_slot() {
        let (scope, pyth, sb, twap) = (Pubkey::new_unique(), Pubkey::new_unique(), Pubkey::new_unique(), Pubkey::new_unique());
        let fields = [pyth, sb, twap, scope];
        assert_eq!(oracle_keys(fields, &[twap, scope, pyth, sb]).unwrap(), [Some(pyth), Some(sb), Some(twap), Some(scope)]);
        assert_eq!(code(oracle_keys(fields, &[scope, pyth, sb])), missing(), "the TWAP aggregator was not passed");
        // a Pyth-only reserve (no Scope)
        assert_eq!(oracle_keys([pyth, NULL_ORACLE, NULL_ORACLE, Pubkey::default()], &[pyth]).unwrap(), [Some(pyth), None, None, None]);
    }

    #[test]
    fn extra_candidates_are_ignored_and_two_reserves_may_name_different_feeds() {
        let (zec_feed, usdc_feed, stale) = (Pubkey::new_unique(), Pubkey::new_unique(), Pubkey::new_unique());
        let candidates = [zec_feed, usdc_feed, stale];
        assert_eq!(oracle_keys(today(zec_feed), &candidates).unwrap(), [None, None, None, Some(zec_feed)]);
        assert_eq!(oracle_keys(today(usdc_feed), &candidates).unwrap(), [None, None, None, Some(usdc_feed)]);
        // a reserve with no oracle at all needs nothing and refuses nothing
        assert_eq!(oracle_keys([NULL_ORACLE; 4], &[]).unwrap(), [None; 4]);
    }

    #[test]
    fn the_refresh_instruction_carries_klends_none_for_an_empty_slot() {
        let (reserve, feed) = (Pubkey::new_unique(), Pubkey::new_unique());
        let ix = ix_refresh_reserve(&reserve, [None, None, None, Some(feed)]);
        let keys: Vec<Pubkey> = ix.accounts.iter().map(|a| a.pubkey).collect();
        assert_eq!(keys, vec![reserve, ZCASH_LENDING_MARKET, KLEND_PROGRAM, KLEND_PROGRAM, KLEND_PROGRAM, feed]);
        assert!(ix.accounts[0].is_writable && ix.accounts[2..].iter().all(|a| !a.is_writable && !a.is_signer));
    }

    fn hex_of(k: &Pubkey) -> String {
        k.to_bytes().iter().map(|b| format!("{b:02x}")).collect()
    }
}
