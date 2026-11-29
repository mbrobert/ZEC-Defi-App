// The ladder on localnet: a position at Kamino's 40 % cap, the ZEC price walked down by the Scope mock into each
// band of the ladder the borrow's recorded entry derives (prices derived from the bands at run time, never typed), and
// keeper_protect exercised at every rung — refusals by name first, then the repay-only path from idle USDC,
// then the sale path (keeper pays USDC in, the program repays, releases ZEC at the Scope floor and pays it into
// the keeper's own ZEC account in the same instruction — RT-20261124-19),
// then revocation. Every threshold from the generated ladder; every address from @zyo/shared.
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
import { KAMINO_ZCASH_MARKET, SOLANA_PROGRAMS, SOLANA_TOKENS, ladderBpsFor, rungById, type HfRung } from "@zyo/shared";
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

describe("ladder (localnet, Scope mock walks the ZEC price)", () => {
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
  let repayPrice = 0;
  let deriskPrice = 0;
  let repaid = 0n;
  let salePayment = 0n;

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

  it("refusals by name while the account is healthy: warn is notify-only, repay is not crossed", async () => {
    await stamp();
    expect(await errCode(protect(RUNG.warn, 100n * ONE_USDC, 0n))).to.equal("RungIsNotifyOnly");
    await stamp();
    expect(await errCode(protect(RUNG.repay, 100n * ONE_USDC, 0n))).to.equal("RungNotCrossed");
  });

  it("a stranger holding no grant cannot act", async () => {
    const stranger = Keypair.generate();
    const sig = await conn.requestAirdrop(stranger.publicKey, LAMPORTS_PER_SOL);
    await conn.confirmTransaction(sig, "confirmed");
    const [strangerGrant] = PublicKey.findProgramAddressSync([Buffer.from("grant"), account.toBuffer(), stranger.publicKey.toBuffer()], program.programId);
    const code = await errCode(
      program.methods.keeperProtect(RUNG.repay, new BN(1), new BN(0), new BN(0)).accounts({ zecFarm: { farmState: null, userState: null }, usdcFarm: { farmState: null, userState: null }, keeper: stranger.publicKey, account, grant: strangerGrant, obligation, accountZec, accountUsdc, keeperUsdc, keeperZec, kamino, tokenProgram: TOKEN_PROGRAM_ID } as any).preInstructions(cu).signers([stranger]).rpc()
    );
    expect(code).to.not.equal("OK");
  });

  it("price into the repay band (HF midway between repay and de-risk, ≈ −31 %) crosses repay: naming derisk is refused (not crossed); a repay that cannot reach the disarm level is refused as ineffective; a repay from the Account's idle USDC sized to the disarm level clears it", async () => {
    // On this account's ladder (entry ≈ 1.625): repay fires under 1.40, de-risk under 1.23 → the band's middle is ≈ 1.315.
    const target = between(RUNGS.repay, RUNGS.derisk);
    repayPrice = await priceForHf(target);
    await setZecPrice(repayPrice);
    // The obligation's cached values only move on refresh; the program refreshes inside keeper_protect. Off-chain:
    const hf = await hfAt(repayPrice);
    expect(hf).to.be.closeTo(target, 0.005);
    expect(hf).to.be.lessThan(RUNGS.repay.hf);
    expect(hf).to.be.greaterThan(RUNGS.derisk.hf);
    expect(await errCode(protect(RUNG.derisk, 100n * ONE_USDC, 0n))).to.equal("RungNotCrossed");
    // Too small an action must fail as ineffective: 10 USDC lifts nothing.
    await stamp();
    expect(await errCode(protect(RUNG.repay, 10n * ONE_USDC, 0n))).to.equal("ProtectionIneffective");
    // The Account still holds what it borrowed; the repay is sized to the disarm level (1.18) plus the headroom.
    repaid = await usdcToLift(RUNGS.repay.disarmHf * HEADROOM, repayPrice);
    expect(Number(repaid)).to.be.greaterThan(Number(10n * ONE_USDC));
    await stamp();
    await protect(RUNG.repay, repaid, 0n);
    const after = await readObligation();
    expect(after.hf).to.be.greaterThanOrEqual(RUNGS.repay.disarmHf);
    expect(after.hf, "sized to the level, not a blanket repay: warn's disarm level is not reached").to.be.lessThan(RUNGS.warn.disarmHf);
    const g = await program.account.grant.fetch(grantPda);
    expect(g.repayUsdcSpent.toString()).to.equal(repaid.toString());
  });

  it("price into the de-risk band (HF midway between de-risk and emergency, ≈ −39 %) crosses de-risk: naming repay is refused as understated; a sale below the Scope floor is refused by name; the keeper pays USDC in, the program repays, releases 1 ZEC and pays exactly that into the keeper's own ZEC account (RT-20261124-19)", async () => {
    // On this account's ladder: de-risk fires under 1.23, emergency under 1.06 → the band's middle is ≈ 1.145.
    const target = between(RUNGS.derisk, RUNGS.emergency);
    deriskPrice = await priceForHf(target);
    await setZecPrice(deriskPrice);
    const hf = await hfAt(deriskPrice);
    expect(hf).to.be.closeTo(target, 0.005);
    expect(hf).to.be.lessThan(RUNGS.derisk.hf);
    expect(hf).to.be.greaterThan(RUNGS.emergency.hf);
    expect(await errCode(protect(RUNG.repay, 100n * ONE_USDC, 0n))).to.equal("RungUnderstated");

    // The keeper's USDC comes in with the same transaction. Three bounds size what it must pay for Y ZEC, all
    // derived here: the Scope floor, Y × price × (1 − the 2 % allowance); the disarm level with C − Y ZEC left;
    // and Kamino's 40 % cap — klend refuses to release collateral while LTV stays above it, so after the repay
    // debt ÷ ((C − Y) × price) must be ≤ 40 %. On this market the cap needs the most.
    const ob = await readObligation();
    const debtUsd = Number(ob.usdcDebt) / 1e6;
    const collateral = Number(ob.deposited) / 1e8;
    const floorFor = (y: number) => y * deriskPrice * (1 - SLIPPAGE_BPS / 10_000);
    const disarmNeeds = (y: number) => debtUsd - ((collateral - y) * deriskPrice * LT) / (RUNGS.derisk.disarmHf * HEADROOM);
    const capNeeds = (y: number) => debtUsd - (collateral - y) * deriskPrice * KAMINO_LTV_CAP;

    // Below the floor, BY NAME: the floor grows with Y faster than the cap's need does, so for a large enough Y a
    // payment that lets klend release the collateral is still under the floor for that much ZEC.
    let yBelow = Math.ceil((debtUsd - collateral * deriskPrice * KAMINO_LTV_CAP) / (deriskPrice * (1 - SLIPPAGE_BPS / 10_000 - KAMINO_LTV_CAP)));
    if (!(floorFor(yBelow) > capNeeds(yBelow))) yBelow += 1;
    expect(yBelow).to.be.at.most(5, "inside the grant's 5 ZEC per period");
    const shortPay = BigInt(Math.ceil(((capNeeds(yBelow) + floorFor(yBelow)) / 2) * 1e6));
    await stamp();
    expect(await errCode(protect(RUNG.derisk, shortPay, BigInt(yBelow) * ONE_ZEC, shortPay))).to.equal("SaleBelowFloor");

    // The sale: 1 ZEC for the largest of the three needs plus 2 % (the cap is the binding one here).
    expect(capNeeds(1), "Kamino's cap needs more than the disarm level on this market").to.be.greaterThan(disarmNeeds(1));
    salePayment = BigInt(Math.ceil(Math.max(floorFor(1), disarmNeeds(1), capNeeds(1)) * HEADROOM * 1e6));

    // AUDIT-2026-11-16 S-PA: the Account still holds idle USDC it borrowed — enough to cover this repay by itself.
    // A keeper that pays nothing in must not be able to "sell" 1 ZEC against the owner's own money.
    expect((await getAccount(conn, accountUsdc)).amount >= salePayment, "the Account's idle USDC covers the repay").to.equal(true);
    await stamp();
    const idleBefore = (await getAccount(conn, accountUsdc)).amount;
    expect(await errCode(protect(RUNG.derisk, salePayment, 1n * ONE_ZEC)), "an unpaid sale is refused by name").to.equal("SaleBelowFloor");
    // …and so is one the keeper pays just under the floor for, topping the repay up from the owner's idle USDC to
    // look whole: the floor is held against what the KEEPER paid, not against the repay.
    const underFloor = BigInt(Math.floor(floorFor(1) * 0.99 * 1e6));
    await stamp();
    expect(await errCode(protect(RUNG.derisk, salePayment, 1n * ONE_ZEC, underFloor)), "a sale paid under the floor is refused by name").to.equal("SaleBelowFloor");
    // A payment is taken only for a sale, and never more than is repaid.
    await stamp();
    expect(await errCode(protect(RUNG.derisk, salePayment, 0n, 1n))).to.equal("KeeperPaymentMisused");
    await stamp();
    expect(await errCode(protect(RUNG.derisk, salePayment, 1n * ONE_ZEC, salePayment + 1n))).to.equal("KeeperPaymentMisused");
    expect((await getAccount(conn, accountUsdc)).amount, "none of the refusals moved the owner's USDC").to.equal(idleBefore);

    // RT-20261124-19: the sale's ZEC goes to a ZEC account the KEEPER owns — never the owner's, never the Account's.
    await stamp();
    expect(await errCode(protect(RUNG.derisk, salePayment, 1n * ONE_ZEC, salePayment, { keeperZec: ownerZec })), "keeper_zec = the owner's ZEC account").to.equal("ConstraintTokenOwner");
    await stamp();
    expect(await errCode(protect(RUNG.derisk, salePayment, 1n * ONE_ZEC, salePayment, { keeperZec: accountZec })), "keeper_zec = the Account's own ZEC account (Anchor sees it passed twice as writable first)").to.be.oneOf(["ConstraintDuplicateMutableAccount", "ConstraintTokenOwner"]);
    await stamp();
    const zecBefore = (await getAccount(conn, accountZec)).amount;
    const keeperZecBefore = (await getAccount(conn, keeperZec)).amount;
    const keeperUsdcBefore = (await getAccount(conn, keeperUsdc)).amount;
    const deposited0 = (await readObligation()).deposited;
    await protect(RUNG.derisk, salePayment, 1n * ONE_ZEC, salePayment);
    expect(keeperUsdcBefore - (await getAccount(conn, keeperUsdc)).amount, "the keeper paid exactly what it named").to.equal(salePayment);
    const after = await readObligation();
    expect(after.hf).to.be.greaterThanOrEqual(RUNGS.derisk.disarmHf);
    expect(after.ltv, "released inside Kamino's cap").to.be.lessThanOrEqual(KAMINO_LTV_CAP + 1e-4);
    const acct = await getAccount(conn, accountZec);
    const released = deposited0 - after.deposited;
    const paidToKeeper = (await getAccount(conn, keeperZec)).amount - keeperZecBefore;
    expect(Number(paidToKeeper)).to.be.closeTo(Number(ONE_ZEC), 1000);
    expect(paidToKeeper, "the keeper received exactly the ZEC the sale released, in the same instruction").to.equal(released);
    expect(acct.amount, "none of it stays in the Account for the owner's transfer_out to take").to.equal(zecBefore);
    expect(acct.delegate, "nothing is delegated").to.equal(null);
    expect(acct.delegatedAmount).to.equal(0n);
    const g = await program.account.grant.fetch(grantPda);
    expect(g.sellZecSpent.toString()).to.equal((1n * ONE_ZEC).toString());
    expect(g.repayUsdcSpent.toString()).to.equal((repaid + salePayment).toString());
    // …and the keeper cannot pull one unit more out of the Account afterwards.
    const extra = new Transaction().add(createTransferInstruction(accountZec, keeperZec, keeper.publicKey, 1n));
    let pulledMore = false;
    try { await provider.sendAndConfirm(extra, [keeper]); pulledMore = true; } catch {}
    expect(pulledMore).to.equal(false);
  });

  it("budgets bind: a repay one unit above what is left in the period is refused", async () => {
    const g = await program.account.grant.fetch(grantPda);
    const left = BigInt(g.repayUsdcPerPeriod.toString()) - BigInt(g.repayUsdcSpent.toString());
    expect(left).to.equal(5_000n * ONE_USDC - repaid - salePayment);
    await stamp();
    expect(await errCode(protect(RUNG.derisk, left + 1n, 0n))).to.equal("RepayBudgetExceeded");
  });

  it("after revoke_all the keeper is refused by name", async () => {
    await program.methods.revokeAll().accounts({ owner: owner.publicKey, account } as any).signers([owner]).rpc();
    await setZecPrice(entryPrice * 0.5);
    await stamp();
    expect(await errCode(protect(RUNG.emergency, 100n * ONE_USDC, 0n))).to.equal("GrantNotLive");
  });
});
