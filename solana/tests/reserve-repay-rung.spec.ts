// The repay rung and the cross-chain reserve on localnet (RT-20261127-5), on ladder.spec.ts's harness: a position at
// Kamino's 40 % cap whose Account keeps only the reserve the program sizes for it (`reserve_units_for`: the USDC that
// lifts HF from EXACTLY the repay rung to its disarm level), the ZEC price set just under the repay rung. The rung
// fires only strictly below it, so the reserve can never reach the disarm level; the keeper's repay of all of it must
// still go through (until the fix it was refused ProtectionIneffective while the reserve sat unused), and a repay that
// keeps one unit back must not; a repay of `REPAY_ALL_IDLE` takes the balance as it stands, so a donation that lands
// after the keeper's read cannot leave a remainder. Every threshold from the generated ladder; every address from
// @zyo/shared.
import * as anchor from "@anchor-lang/core";
import { BN, Program } from "@anchor-lang/core";
import { ComputeBudgetProgram, Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, SYSVAR_INSTRUCTIONS_PUBKEY, SYSVAR_RENT_PUBKEY, Transaction } from "@solana/web3.js";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  createMintToInstruction,
  createTransferInstruction,
  getAccount,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { expect } from "chai";
import { readFileSync } from "node:fs";
import { KAMINO_ZCASH_MARKET, SOLANA_PROGRAMS, SOLANA_TOKENS, ladderBpsFor, reserveUnitsFor, rungById, type HfRung } from "@zyo/shared";
import type { Oilskin } from "../target/types/oilskin";
import { keepWebSocketWarm } from "./support/wsKeepalive";

const pk = (s: string) => new PublicKey(s);
const KLEND = pk(SOLANA_PROGRAMS.klend);
const FARMS = pk(SOLANA_PROGRAMS.farms);
const MARKET = pk(KAMINO_ZCASH_MARKET.lendingMarket);
const SCOPE_PRICES = pk(KAMINO_ZCASH_MARKET.scopeOraclePrices);
const R = KAMINO_ZCASH_MARKET.reserves;
const ZEC_MINT = pk(SOLANA_TOKENS.ZEC.mint);
const USDC_MINT = pk(SOLANA_TOKENS.USDC.mint);
const ONE_ZEC = 100_000_000n;
const ONE_USDC = 1_000_000n;
const SCOPE_ENTRIES = [R.ZEC.scopePriceChain[0], R.ZEC.scopeTwapChain[0], R.USDC.scopePriceChain[0], R.USDC.scopeTwapChain[0]];
const OB = { depositedValueSf: 1192, bfAdjustedDebtSf: 2208, unhealthySf: 2256, hasDebt: 2287, deposit0Amount: 96 + 32, borrow0AmountSf: 1208 + 88 };
const SF = 1n << 60n;
const u128 = (b: Buffer, o: number) => b.readBigUInt64LE(o) + (b.readBigUInt64LE(o + 8) << 64n);
const keyFile = (p: string) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(p, "utf8"))));
/** The fixtures directory the validator under test was started with (`FIXTURES=` in scripts/localnet.sh); the default for the default validator. */
const FIXTURES = process.env.OILSKIN_FIXTURES ?? "fixtures";
const RUNG = { warn: 0, repay: 1, derisk: 2, emergency: 3 } as const;
/** The cloned ZEC reserve's liquidation threshold and LTV cap (VERIFIED-SOLANA-FACTS.md); the program reads both from the reserve. */
const LT = 0.65;
const KAMINO_LTV_CAP = 0.4;
const SLIPPAGE_BPS = 200;
/** Over the disarm level a repay aims 2 %: the interest accrued between the read and the refresh, and integer rounding. */
const HEADROOM = 1.02;
/**
 * The ladder THIS account runs on: derived from the entry HF the program recorded at the borrow
 * (`UserAccount.entry_hf_bps`, D7 / SOLANA-ARCHITECTURE §14.2) with the same integer rule the program applies —
 * set right after the borrow below. Until then the floor's, which is what an account with no record runs.
 */
let RUNGS = { warn: rungById("warn"), repay: rungById("repay"), derisk: rungById("derisk"), emergency: rungById("emergency") };
const ladderOf = (entryHfBps: number) => {
  const l = ladderBpsFor(entryHfBps);
  const asRung = (i: number): HfRung => ({ ...rungById(l[i].id), hf: l[i].hfBps / 10_000, disarmHf: l[i].disarmHfBps / 10_000 });
  return { warn: asRung(0), repay: asRung(1), derisk: asRung(2), emergency: asRung(3) };
};
/** Midway between two adjacent rungs' thresholds: inside the milder rung's band, above the more severe one. */
const between = (mild: HfRung, severe: HfRung) => (mild.hf + severe.hf) / 2;

describe("RT-20261127-5: the reserve answers the repay rung (localnet)", () => {
  const provider = anchor.AnchorProvider.env();
  anchor.setProvider(provider);
  const program = anchor.workspace.Oilskin as Program<Oilskin>;
  const mockScope = new Program(require("../target/idl/mock_scope.json"), provider);
  const conn = provider.connection;
  let releaseWs: () => Promise<void> = async () => {};
  after(async () => releaseWs());

  const owner = Keypair.generate();
  const keeper = Keypair.generate();
  const zecAuthority = keyFile(`${FIXTURES}/local-mint-authority.json`);
  const usdcAuthority = keyFile(`${FIXTURES}/local-usdc-mint-authority.json`);

  const [account] = PublicKey.findProgramAddressSync([Buffer.from("account"), owner.publicKey.toBuffer()], program.programId);
  const [userMetadata] = PublicKey.findProgramAddressSync([Buffer.from("user_meta"), account.toBuffer()], KLEND);
  const [obligation] = PublicKey.findProgramAddressSync([Buffer.from([0]), Buffer.from([0]), account.toBuffer(), MARKET.toBuffer(), PublicKey.default.toBuffer(), PublicKey.default.toBuffer()], KLEND);
  const [lma] = PublicKey.findProgramAddressSync([Buffer.from("lma"), MARKET.toBuffer()], KLEND);
  const [grantPda] = PublicKey.findProgramAddressSync([Buffer.from("grant"), account.toBuffer(), keeper.publicKey.toBuffer()], program.programId);
  const ownerZec = getAssociatedTokenAddressSync(ZEC_MINT, owner.publicKey);
  const keeperZec = getAssociatedTokenAddressSync(ZEC_MINT, keeper.publicKey);
  const keeperUsdc = getAssociatedTokenAddressSync(USDC_MINT, keeper.publicKey);
  const accountZec = getAssociatedTokenAddressSync(ZEC_MINT, account, true);
  const accountUsdc = getAssociatedTokenAddressSync(USDC_MINT, account, true);

  const kamino = {
    klendProgram: KLEND, lendingMarket: MARKET, lendingMarketAuthority: lma,
    zecReserve: pk(R.ZEC.address), usdcReserve: pk(R.USDC.address), zecMint: ZEC_MINT, usdcMint: USDC_MINT,
    zecLiquiditySupply: pk(R.ZEC.liquiditySupplyVault), zecCollateralMint: pk(R.ZEC.collateralMint), zecCollateralSupply: pk(R.ZEC.collateralSupplyVault),
    usdcLiquiditySupply: pk(R.USDC.liquiditySupplyVault), usdcFeeVault: pk(R.USDC.liquidityFeeVault),
    scopePrices: SCOPE_PRICES, farmsProgram: FARMS, instructionsSysvar: SYSVAR_INSTRUCTIONS_PUBKEY, tokenProgram: TOKEN_PROGRAM_ID,
  };
  const cu = [ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 })];
  const stamp = () => mockScope.methods.stampFresh(SCOPE_ENTRIES).accounts({ oraclePrices: SCOPE_PRICES, payer: provider.wallet.publicKey }).rpc();
  const setZecPrice = async (usd: number) => {
    const v = new BN(Math.round(usd * 1e8));
    for (const i of [R.ZEC.scopePriceChain[0], R.ZEC.scopeTwapChain[0]]) {
      await mockScope.methods.setPrice(i, v, new BN(8)).accounts({ oraclePrices: SCOPE_PRICES, payer: provider.wallet.publicKey }).rpc();
    }
    await stamp();
  };
  const readObligation = async () => {
    const info = await conn.getAccountInfo(obligation, "processed");
    if (!info) return { hf: Infinity, ltv: 0, deposited: 0n, usdcDebt: 0n, hasDebt: false };
    const b = info.data;
    const dep = u128(b, OB.depositedValueSf), debt = u128(b, OB.bfAdjustedDebtSf), unhealthy = u128(b, OB.unhealthySf);
    return {
      hf: debt === 0n ? Infinity : Number((unhealthy * 10_000n) / debt) / 10_000,
      ltv: dep === 0n ? 0 : Number((debt * 10_000n) / dep) / 10_000,
      deposited: b.readBigUInt64LE(OB.deposit0Amount),
      usdcDebt: u128(b, OB.borrow0AmountSf) / SF,
      hasDebt: b[OB.hasDebt] === 1,
    };
  };
  /** Off-chain HF at a hypothetical price, from the current obligation (same math as the program). */
  const hfAt = async (priceUsd: number) => {
    const ob = await readObligation();
    const collateralUsd = (Number(ob.deposited) / 1e8) * priceUsd;
    return (collateralUsd * LT) / (Number(ob.usdcDebt) / 1e6);
  };
  /** The ZEC price at which the current obligation sits at `hf`: hf × D ÷ (C × LT). */
  const priceForHf = async (hf: number) => {
    const ob = await readObligation();
    return (hf * (Number(ob.usdcDebt) / 1e6)) / ((Number(ob.deposited) / 1e8) * LT);
  };
  /** USDC (base units) that lifts the current obligation to `hf` at `priceUsd` with no collateral change: D − C·P·LT ÷ hf. */
  const usdcToLift = async (hf: number, priceUsd: number) => {
    const ob = await readObligation();
    return BigInt(Math.ceil((Number(ob.usdcDebt) / 1e6 - ((Number(ob.deposited) / 1e8) * priceUsd * LT) / hf) * 1e6));
  };
  const errCode = async (p: Promise<unknown>) => {
    try {
      await p;
      return "OK";
    } catch (e: any) {
      return e?.error?.errorCode?.code ?? String(e).slice(0, 200);
    }
  };
  /** `keeperUsdcIn` is what the instruction itself pulls from the keeper's USDC account (AUDIT-2026-11-16 S-PA). */
  const protect = (rung: number, repayUsdc: bigint, sellZec: bigint, keeperUsdcIn: bigint = 0n, o: Record<string, unknown> = {}) =>
    program.methods
      .keeperProtect(rung, new BN(repayUsdc.toString()), new BN(sellZec.toString()), new BN(keeperUsdcIn.toString()))
      .accounts({ zecFarm: { farmState: null, userState: null }, usdcFarm: { farmState: null, userState: null }, keeper: keeper.publicKey, account, grant: grantPda, obligation, accountZec, accountUsdc, keeperUsdc, keeperZec, kamino, tokenProgram: TOKEN_PROGRAM_ID, ...o } as any)
      .preInstructions([...cu])
      .signers([keeper])
      .rpc();

  let entryPrice = 0;
  let borrowed = 0n;
  let entryHfBps = 0;
  const ownerUsdc = getAssociatedTokenAddressSync(USDC_MINT, owner.publicKey);
  const usdcHeld = async () => (await getAccount(conn, accountUsdc, "processed")).amount;

  before(async () => {
    releaseWs = keepWebSocketWarm(conn);
    for (const [k, sol] of [[owner, 20], [keeper, 20]] as const) {
      const sig = await conn.requestAirdrop(k.publicKey, sol * LAMPORTS_PER_SOL);
      await conn.confirmTransaction(sig, "confirmed");
    }
    const tx = new Transaction().add(
      createAssociatedTokenAccountIdempotentInstruction(owner.publicKey, ownerZec, owner.publicKey, ZEC_MINT),
      createMintToInstruction(ZEC_MINT, ownerZec, zecAuthority.publicKey, 10n * ONE_ZEC),
      createAssociatedTokenAccountIdempotentInstruction(keeper.publicKey, keeperUsdc, keeper.publicKey, USDC_MINT),
      createMintToInstruction(USDC_MINT, keeperUsdc, usdcAuthority.publicKey, 10_000n * ONE_USDC),
      createAssociatedTokenAccountIdempotentInstruction(keeper.publicKey, keeperZec, keeper.publicKey, ZEC_MINT)
    );
    await provider.sendAndConfirm(tx, [owner, keeper, zecAuthority, usdcAuthority]);
    // A known price for the whole walk: $1,000 spot and TWAP (inside the reserve's $400–$2,000 band).
    entryPrice = 1000;
    await setZecPrice(entryPrice);
    await program.methods.initAccount().accounts({ owner: owner.publicKey, account, zecMint: ZEC_MINT, usdcMint: USDC_MINT, accountZec, accountUsdc, userMetadata, obligation, lendingMarket: MARKET, klendProgram: KLEND, rent: SYSVAR_RENT_PUBKEY, systemProgram: SystemProgram.programId, tokenProgram: TOKEN_PROGRAM_ID, associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID } as any).preInstructions(cu).signers([owner]).rpc();
    await stamp();
    await program.methods.deposit(new BN((10n * ONE_ZEC).toString())).accounts({ zecFarm: { farmState: null, userState: null }, owner: owner.publicKey, account, obligation, userMetadata, rent: SYSVAR_RENT_PUBKEY, systemProgram: SystemProgram.programId, ownerZec, accountZec, kamino, tokenProgram: TOKEN_PROGRAM_ID } as any).preInstructions(cu).signers([owner]).rpc();
    // Borrow at Kamino's 40 % cap: 40 % of $10,000 → HF 1.625, above every rung of the floor's ladder.
    borrowed = 3_990n * ONE_USDC;
    await stamp();
    await program.methods.borrow(new BN(borrowed.toString()), new BN("18446744073709551615") /* no debt bound (RT-20261128-2) */).accounts({ usdcFarm: { farmState: null, userState: null }, owner: owner.publicKey, account, obligation, accountUsdc, kamino } as any).preInstructions(cu).signers([owner]).rpc();
    expect((await readObligation()).hf).to.be.closeTo(LT / KAMINO_LTV_CAP, 0.01);
    // The borrow recorded the entry HF; the ladder every rung below is judged on derives from it (1.57 / 1.40 /
    // 1.23 / 1.06 at ≈ 1.625), not the 1.13 floor's 1.12 / 1.09 / 1.07 / 1.05 (Next up 89; 1.25's 1.23 / 1.16 / 1.09 / 1.05 before).
    const recorded = Number((await program.account.userAccount.fetch(account)).entryHfBps);
    expect(recorded / 10_000).to.be.closeTo(LT / KAMINO_LTV_CAP, 0.01);
    RUNGS = ladderOf(recorded);
    entryHfBps = recorded;
    expect(RUNGS.repay.hf).to.be.greaterThan(rungById("repay").hf, "derived rungs sit above the floor's");
    expect((await readObligation()).hf).to.be.greaterThan(RUNGS.warn.hf);
    // Grant: repay 5,000 USDC / day, sell 5 ZEC / day, 2 % slippage allowance, every rung named.
    const now = Math.floor(Date.now() / 1000);
    await program.methods
      .grant(keeper.publicKey, { expiryTs: new BN(now + 86400 * 7), periodSecs: new BN(86400), repayUsdcPerPeriod: new BN((5_000n * ONE_USDC).toString()), sellZecPerPeriod: new BN((5n * ONE_ZEC).toString()), maxSellSlippageBps: 200, allowedRungs: 0b1111 })
      .accounts({ owner: owner.publicKey, account, grant: grantPda, systemProgram: SystemProgram.programId } as any)
      .signers([owner])
      .rpc();
  });

  it("HF just under the repay rung, the Account holding only the reserve: a repay of all of it is accepted though HF stays under the disarm level; one unit kept back is ProtectionIneffective", async () => {
    // The reserve the program itself would require for this debt on this ladder (deposit_for_burn's `ReserveShort`).
    const debt = (await readObligation()).usdcDebt;
    const reserve = reserveUnitsFor(debt, entryHfBps);
    expect(reserve > 0n).to.equal(true);
    // The owner keeps only the reserve on Solana (the rest crossed to Base in the loop; here it goes to the wallet).
    const extra = (await usdcHeld()) - reserve;
    await program.methods
      .transferOut(new BN(extra.toString()))
      .accounts({ owner: owner.publicKey, account, mint: USDC_MINT, accountToken: accountUsdc, ownerToken: ownerUsdc, tokenProgram: TOKEN_PROGRAM_ID, associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID, systemProgram: SystemProgram.programId } as any)
      .signers([owner])
      .rpc();
    expect(await usdcHeld()).to.equal(reserve);

    // Just under the repay rung (and far above de-risk): the rung is crossed, by the program's strict `<`.
    const target = RUNGS.repay.hf - 0.002;
    const price = await priceForHf(target);
    await setZecPrice(price);
    const hf = await hfAt(price);
    expect(hf).to.be.lessThan(RUNGS.repay.hf);
    expect(hf).to.be.greaterThan(RUNGS.derisk.hf);
    // By construction the reserve cannot reach the disarm level from here (the red team's arithmetic).
    expect(await usdcToLift(RUNGS.repay.disarmHf, price) > reserve, "the need exceeds the reserve").to.equal(true);

    // One unit kept back: neither the disarm level nor all the idle USDC — still ineffective.
    await stamp();
    expect(await errCode(protect(RUNG.repay, reserve - 1n, 0n))).to.equal("ProtectionIneffective");
    expect(await usdcHeld(), "the refusal moved nothing").to.equal(reserve);

    // All of it: accepted (RT-20261127-5).
    const before = (await readObligation()).usdcDebt;
    await stamp();
    expect(await errCode(protect(RUNG.repay, reserve, 0n))).to.equal("OK");
    expect(await usdcHeld(), "the whole reserve went to the debt").to.equal(0n);
    const after = await readObligation();
    // `before` is the obligation as last refreshed (at the borrow); the protect refreshed it, so interest accrued since
    // then offsets part of the fall — bounded, as keeper.spec.ts bounds it, by a small part of the debt.
    expect(Number(before - after.usdcDebt), "the debt fell by the reserve, less interest accrued since the borrow").to.be.closeTo(Number(reserve), Math.max(10, Number(before) * 1e-6));
    expect(after.hf, "HF rose").to.be.greaterThan(hf);
    expect(after.hf, "short of the disarm level, as the arithmetic says").to.be.lessThan(RUNGS.repay.disarmHf);
    const g = await program.account.grant.fetch(grantPda);
    expect(g.repayUsdcSpent.toString()).to.equal(reserve.toString());
  });

  it("with the Account empty, a repay is refused by name (nothing left to spend), not taken from anywhere else", async () => {
    await stamp();
    expect(await errCode(protect(RUNG.repay, 1n, 0n))).to.be.oneOf(["InsufficientUsdcToClose", "RungNotCrossed"]);
  });

  it("review of RT-20261127-5: a donation landing after the keeper's read leaves a remainder of a sized repay (ProtectionIneffective); REPAY_ALL_IDLE (u64::MAX) repays the balance as it stands, and is no repay amount with a sale", async () => {
    // Back under the repay rung, above de-risk.
    const price = await priceForHf(RUNGS.repay.hf - 0.002);
    await setZecPrice(price);
    const hf = await hfAt(price);
    expect(hf).to.be.lessThan(RUNGS.repay.hf);
    expect(hf).to.be.greaterThan(RUNGS.derisk.hf);
    // The keeper reads 10 USDC idle; one unit lands from anyone before its transaction.
    const seen = 10n * ONE_USDC;
    await provider.sendAndConfirm(new Transaction().add(createMintToInstruction(USDC_MINT, accountUsdc, usdcAuthority.publicKey, seen)), [usdcAuthority]);
    await provider.sendAndConfirm(new Transaction().add(createMintToInstruction(USDC_MINT, accountUsdc, usdcAuthority.publicKey, 1n)), [usdcAuthority]);
    expect(await usdcHeld()).to.equal(seen + 1n);
    expect(await usdcToLift(RUNGS.repay.disarmHf, price) > seen + 1n, "the need exceeds the idle").to.equal(true);

    await stamp();
    expect(await errCode(protect(RUNG.repay, seen, 0n)), "the amount read: one unit left behind").to.equal("ProtectionIneffective");
    const ALL = 18_446_744_073_709_551_615n; // the program's REPAY_ALL_IDLE
    await stamp();
    expect(await errCode(protect(RUNG.repay, ALL, 1n)), "with a sale it is a repay over any budget").to.equal("RepayBudgetExceeded");
    const spentBefore = BigInt((await program.account.grant.fetch(grantPda)).repayUsdcSpent.toString());
    await stamp();
    expect(await errCode(protect(RUNG.repay, ALL, 0n))).to.equal("OK");
    expect(await usdcHeld(), "the balance as it stood, the donation included").to.equal(0n);
    const spentAfter = BigInt((await program.account.grant.fetch(grantPda)).repayUsdcSpent.toString());
    expect(spentAfter - spentBefore, "the budget is charged what was repaid, not u64::MAX").to.equal(seen + 1n);
    expect((await readObligation()).hf, "HF rose").to.be.greaterThan(hf);
  });
});
