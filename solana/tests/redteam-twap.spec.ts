// RT-20261126-21 (red team, 2026-11-26). Attacker: none needed — the market (a fast ZEC fall that puts Scope's
// spot more than the reserve's TWAP divergence from its TWAP) or one stalled upstream source (the TWAP's
// Chainlink input). klend then leaves TWAP_CHECKED clear in the ZEC reserve's price_status. keeper_protect
// requires all six price-status checks for EVERY rung (keeper_protect.rs PriceNotChecked), even a plain repay
// that sells nothing and only spends the account's own idle USDC against its own debt — while klend's repay
// (the owner's path, same state, same block) accepts it. The keeper is shut out exactly when the price moves
// fastest. Passing = the attack fails: a repay-only rung in this state goes through and lifts the HF.
// The harness below is ladder.spec.ts's, copied (the red team may not edit shared helpers).
// band of the 1.25 floor's ladder (prices derived from the bands at run time, never typed), and
// keeper_protect exercised at every rung — refusals by name first, then the repay-only path from idle USDC,
// then the sale path (keeper pays USDC in, the program repays, releases ZEC at the Scope floor, delegates it),
// then revocation. Every threshold from the generated ladder; every address from @zyo/shared.
import * as anchor from "@anchor-lang/core";
import { BN, Program } from "@anchor-lang/core";
import { ComputeBudgetProgram, Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, SYSVAR_INSTRUCTIONS_PUBKEY, SYSVAR_RENT_PUBKEY, Transaction, TransactionInstruction } from "@solana/web3.js";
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

describe("RT-20261126-21: a TWAP-only price-status failure shuts out the keeper's plain repay (localnet)", () => {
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
  const protect = (rung: number, repayUsdc: bigint, sellZec: bigint, keeperUsdcIn: bigint = 0n) =>
    program.methods
      .keeperProtect(rung, new BN(repayUsdc.toString()), new BN(sellZec.toString()), new BN(keeperUsdcIn.toString()))
      .accounts({ zecFarm: { farmState: null, userState: null }, usdcFarm: { farmState: null, userState: null }, keeper: keeper.publicKey, account, grant: grantPda, obligation, accountZec, accountUsdc, keeperUsdc, kamino, tokenProgram: TOKEN_PROGRAM_ID } as any)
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
    // 1.23 / 1.06 at ≈ 1.625), not the floor's 1.23 / 1.16 / 1.09 / 1.05.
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

  const RS_PRICE_STATUS = 25; // Reserve: discriminator 8, version 8, last_update { slot 8, stale 1, price_status 1 }
  const ALL_SIX = 0b0011_1111;
  const TWAP_CHECKED = 0b0000_0100;
  const zecPriceStatus = async () => (await conn.getAccountInfo(pk(R.ZEC.address), "processed"))!.data[RS_PRICE_STATUS];
  const setSpotOnly = async (usd: number) => {
    // Spot (the reserve's price chain) moves; the TWAP entry is left where it was.
    await mockScope.methods.setPrice(R.ZEC.scopePriceChain[0], new BN(Math.round(usd * 1e8)), new BN(8)).accounts({ oraclePrices: SCOPE_PRICES, payer: provider.wallet.publicKey }).rpc();
    await stamp();
  };
  const ownerRepay = (amount: bigint) =>
    program.methods.repay(new BN(amount.toString())).accounts({ usdcFarm: { farmState: null, userState: null }, owner: owner.publicKey, account, obligation, accountUsdc, kamino } as any).preInstructions(cu).signers([owner]).rpc();

  it("control: with spot and TWAP agreeing, every price-status check passes", async () => {
    await stamp();
    await ownerRepay(ONE_USDC);
    expect(await zecPriceStatus()).to.equal(ALL_SIX);
  });

  it("spot falls into the repay band while the TWAP lags: the owner's repay goes through, the keeper's repay-only rung must too", async () => {
    const target = between(RUNGS.repay, RUNGS.derisk);
    const spot = await priceForHf(target);
    expect(spot / entryPrice, "spot sits more than 10 % under the TWAP left at entry").to.be.lessThan(0.9);
    await setSpotOnly(spot);
    expect(await hfAt(spot)).to.be.closeTo(target, 0.005);

    // Control: the owner's own repay (klend repay, no Oilskin price gate) is accepted in this state, and the
    // refresh it ran leaves TWAP_CHECKED clear in the reserve.
    await stamp();
    expect(await errCode(ownerRepay(ONE_USDC)), "control: klend's repay accepts this price state").to.equal("OK");
    const status = await zecPriceStatus();
    expect(status & TWAP_CHECKED, `control: TWAP_CHECKED is clear (price_status ${status.toString(2)})`).to.equal(0);
    expect(status & 0b0010_0011, "control: the price is loaded, fresh and usable").to.equal(0b0010_0011);

    // The keeper's repay-only rung, from the account's own idle USDC, sized to the disarm level.
    const lift = await usdcToLift(RUNGS.repay.disarmHf * HEADROOM, spot);
    await stamp();
    const code = await errCode(protect(RUNG.repay, lift, 0n));
    expect(code, "the keeper's plain repay was refused while the owner's identical repay went through: protection shut off by a lagging TWAP").to.equal("OK");
    expect((await readObligation()).hf).to.be.greaterThanOrEqual(RUNGS.repay.disarmHf);
  });
  it("control: in the same lagging-TWAP state, a liquidator's klend liquidation is accepted (so the keeper's refusal is not symmetric)", async () => {
    // klend's own encoder, read from klend-sdk 12.0.0 (solana/readers/node_modules/@kamino-finance/klend-sdk,
    // dist/@codegen/klend/instructions/liquidateObligationAndRedeemReserveCollateralV2.js): the discriminator,
    // the 25 keys in that order with those roles, and three u64 args. The refresh encoders are the program's
    // own (programs/oilskin/src/kamino.rs ix_refresh_reserve / ix_refresh_obligation).
    const LIQUIDATE_V2 = Buffer.from([162, 161, 35, 143, 30, 187, 185, 103]);
    const REFRESH_RESERVE = Buffer.from([2, 218, 138, 235, 79, 201, 25, 102]);
    const REFRESH_OBLIGATION = Buffer.from([33, 132, 147, 228, 151, 192, 72, 89]);
    const ro = (pubkey: PublicKey) => ({ pubkey, isSigner: false, isWritable: false });
    const w = (pubkey: PublicKey) => ({ pubkey, isSigner: false, isWritable: true });
    const u64 = (v: bigint) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(v); return b; };
    const refreshReserve = (reserve: PublicKey) => new TransactionInstruction({ programId: KLEND, keys: [w(reserve), ro(MARKET), ro(KLEND), ro(KLEND), ro(KLEND), ro(SCOPE_PRICES)], data: REFRESH_RESERVE });
    const refreshObligation = () => new TransactionInstruction({ programId: KLEND, keys: [ro(MARKET), w(obligation), w(pk(R.ZEC.address)), w(pk(R.USDC.address))], data: REFRESH_OBLIGATION });

    const liquidator = Keypair.generate();
    await conn.confirmTransaction(await conn.requestAirdrop(liquidator.publicKey, 5 * LAMPORTS_PER_SOL), "confirmed");
    const liqUsdc = getAssociatedTokenAddressSync(USDC_MINT, liquidator.publicKey);
    const liqZec = getAssociatedTokenAddressSync(ZEC_MINT, liquidator.publicKey);
    const ZEC_CMINT = pk(R.ZEC.collateralMint);
    const liqZecC = getAssociatedTokenAddressSync(ZEC_CMINT, liquidator.publicKey);
    await provider.sendAndConfirm(new Transaction().add(
      createAssociatedTokenAccountIdempotentInstruction(liquidator.publicKey, liqUsdc, liquidator.publicKey, USDC_MINT),
      createAssociatedTokenAccountIdempotentInstruction(liquidator.publicKey, liqZec, liquidator.publicKey, ZEC_MINT),
      createAssociatedTokenAccountIdempotentInstruction(liquidator.publicKey, liqZecC, liquidator.publicKey, ZEC_CMINT),
      createMintToInstruction(USDC_MINT, liqUsdc, usdcAuthority.publicKey, 1_000n * ONE_USDC)
    ), [liquidator, usdcAuthority]);

    // Spot only, under liquidation (HF 0.95); the TWAP stays at the entry price.
    const spot = await priceForHf(0.95);
    await setSpotOnly(spot);
    expect(await hfAt(spot)).to.be.lessThan(1);

    const liquidate = new TransactionInstruction({
      programId: KLEND,
      keys: [
        { pubkey: liquidator.publicKey, isSigner: true, isWritable: false },
        w(obligation), ro(MARKET), ro(lma),
        w(pk(R.USDC.address)), ro(USDC_MINT), w(pk(R.USDC.liquiditySupplyVault)),
        w(pk(R.ZEC.address)), ro(ZEC_MINT), w(ZEC_CMINT), w(pk(R.ZEC.collateralSupplyVault)), w(pk(R.ZEC.liquiditySupplyVault)), w(pk(R.ZEC.liquidityFeeVault)),
        w(liqUsdc), w(liqZecC), w(liqZec),
        ro(TOKEN_PROGRAM_ID), ro(TOKEN_PROGRAM_ID), ro(TOKEN_PROGRAM_ID), ro(SYSVAR_INSTRUCTIONS_PUBKEY),
        ro(KLEND), ro(KLEND), ro(KLEND), ro(KLEND), ro(FARMS),
      ],
      data: Buffer.concat([LIQUIDATE_V2, u64(100n * ONE_USDC), u64(0n), u64(0n)]),
    });
    await stamp();
    const tx = new Transaction().add(...cu, refreshReserve(pk(R.ZEC.address)), refreshReserve(pk(R.USDC.address)), refreshObligation(), liquidate);
    let outcome = "OK";
    try { await provider.sendAndConfirm(tx, [liquidator]); } catch (e: any) { outcome = String(e?.logs?.slice(-6).join(" | ") ?? e).slice(0, 900); }
    const status = await zecPriceStatus();
    console.log(`liquidation outcome: ${outcome}; ZEC price_status after: ${status.toString(2)}; liquidator cZEC: ${(await getAccount(conn, liqZecC)).amount}, ZEC: ${(await getAccount(conn, liqZec)).amount}`);
    expect(outcome, "control: klend liquidates in the lagging-TWAP state").to.equal("OK");
    expect(status & TWAP_CHECKED, "control: TWAP_CHECKED was still clear when the liquidation ran").to.equal(0);
  });
});
