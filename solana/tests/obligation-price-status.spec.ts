// Next up 133 (builder, 2026-12-02). keeper_protect required the rung's klend price-status bits on the ZEC reserve
// only. klend's refreshed obligation carries the AND of its ZEC (deposit) and USDC (borrow) reserves' statuses
// (VERIFIED-SOLANA-FACTS "klend price-status flags", read 2026-12-02), and klend's own liquidation and borrow ask the
// obligation too. Here the USDC Scope TWAP is pulled away from USDC spot, so the USDC reserve — and with it the
// obligation — loses its TWAP bit while the ZEC reserve keeps all six. A SALE (the keeper pays USDC in and takes ZEC
// at the Scope floor) must then be refused PriceNotChecked; a plain repay from the account's own idle USDC, which
// needs only klend's liquidation checks, still goes through.
// The harness is redteam-twap.spec.ts's, copied: it reads the localnet's throwaway fixture keys
// (OILSKIN_FIXTURES), founder-approved for this case (plan of Next up 133).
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

describe("Next up 133: keeper_protect asks the obligation for the rung's price checks — the USDC reserve's included (localnet)", () => {
  const provider = anchor.AnchorProvider.env();
  anchor.setProvider(provider);
  const program = anchor.workspace.Oilskin as Program<Oilskin>;
  const mockScope = new Program(require("../target/idl/mock_scope.json"), provider);
  const conn = provider.connection;
  let releaseWs: () => Promise<void> = async () => {};
  // The USDC TWAP this spec pulls off USDC spot (setUsdcTwap below) is put back as it was before the next spec runs on
  // the same validator: klend refuses every borrow whose reserves lack any of the six price checks (ReserveStale), and
  // no other spec writes a USDC Scope entry, so nothing else would restore it. Registered before releaseWs so it runs
  // while the keepalive still holds.
  let usdcTwapBefore: { value: bigint; exp: bigint } | undefined;
  after(async () => {
    if (!usdcTwapBefore) return;
    await mockScope.methods.setPrice(R.USDC.scopeTwapChain[0], new BN(usdcTwapBefore.value.toString()), new BN(usdcTwapBefore.exp.toString())).accounts({ oraclePrices: SCOPE_PRICES, payer: provider.wallet.publicKey }).rpc();
    await stamp();
  });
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
      .accounts({ zecFarm: { farmState: null, userState: null }, usdcFarm: { farmState: null, userState: null }, keeper: keeper.publicKey, account, grant: grantPda, obligation, accountZec, accountUsdc, keeperUsdc, keeperZec, kamino, tokenProgram: TOKEN_PROGRAM_ID } as any)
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
  const OB_PRICE_STATUS = 25; // Obligation: discriminator 8, tag 8, last_update { slot 8, stale 1, price_status 1 }
  const ALL_SIX = 0b0011_1111;
  const TWAP_CHECKED = 0b0000_0100;
  const LIQUIDATION_CHECKS = 0b0010_0011;
  const statusOf = async (key: PublicKey, at: number) => (await conn.getAccountInfo(key, "processed"))!.data[at];
  const ownerRepay = (amount: bigint) =>
    program.methods.repay(new BN(amount.toString())).accounts({ usdcFarm: { farmState: null, userState: null }, owner: owner.publicKey, account, obligation, accountUsdc, kamino } as any).preInstructions(cu).signers([owner]).rpc();
  const setUsdcTwap = async (usd: number) => {
    if (!usdcTwapBefore) {
      const d = (await conn.getAccountInfo(SCOPE_PRICES, "processed"))!.data;
      const o = 40 + R.USDC.scopeTwapChain[0] * 56; // OraclePrices: header 40, DatedPrice 56 { value u64, exp u64, … }
      usdcTwapBefore = { value: d.readBigUInt64LE(o), exp: d.readBigUInt64LE(o + 8) };
    }
    await mockScope.methods.setPrice(R.USDC.scopeTwapChain[0], new BN(Math.round(usd * 1e8)), new BN(8)).accounts({ oraclePrices: SCOPE_PRICES, payer: provider.wallet.publicKey }).rpc();
    await stamp();
  };

  it("control: with every price agreeing, both reserves and the obligation carry all six checks", async () => {
    await stamp();
    await ownerRepay(ONE_USDC);
    expect(await statusOf(pk(R.ZEC.address), RS_PRICE_STATUS)).to.equal(ALL_SIX);
    expect(await statusOf(pk(R.USDC.address), RS_PRICE_STATUS)).to.equal(ALL_SIX);
    expect(await statusOf(obligation, OB_PRICE_STATUS)).to.equal(ALL_SIX);
  });

  it("the USDC TWAP lags USDC spot, ZEC in the de-risk band: a sale is refused PriceNotChecked, a plain repay from idle USDC still lifts the HF", async () => {
    const target = between(RUNGS.derisk, RUNGS.emergency);
    const price = await priceForHf(target);
    await setZecPrice(price); // ZEC spot and TWAP together: the ZEC reserve keeps all six
    await setUsdcTwap(0.5); // USDC spot stays where it is; its TWAP is pulled far off it
    expect(await hfAt(price)).to.be.closeTo(target, 0.005);

    // Control: klend's own refreshes, sent directly — NOT the owner's repay, which would re-record the entry HF at this
    // level and so move the ladder the keeper is judged on (D9). The refresh encoders are the program's own
    // (programs/oilskin/src/kamino.rs ix_refresh_reserve / ix_refresh_obligation), as redteam-twap.spec.ts sends them.
    const REFRESH_RESERVE = Buffer.from([2, 218, 138, 235, 79, 201, 25, 102]);
    const REFRESH_OBLIGATION = Buffer.from([33, 132, 147, 228, 151, 192, 72, 89]);
    const ro = (pubkey: PublicKey) => ({ pubkey, isSigner: false, isWritable: false });
    const w = (pubkey: PublicKey) => ({ pubkey, isSigner: false, isWritable: true });
    const refreshReserve = (reserve: PublicKey) => new TransactionInstruction({ programId: KLEND, keys: [w(reserve), ro(MARKET), ro(KLEND), ro(KLEND), ro(KLEND), ro(SCOPE_PRICES)], data: REFRESH_RESERVE });
    const refreshObligation = () => new TransactionInstruction({ programId: KLEND, keys: [ro(MARKET), w(obligation), w(pk(R.ZEC.address)), w(pk(R.USDC.address))], data: REFRESH_OBLIGATION });
    await stamp();
    await provider.sendAndConfirm(new Transaction().add(...cu, refreshReserve(pk(R.ZEC.address)), refreshReserve(pk(R.USDC.address)), refreshObligation()), []);
    const usdc = await statusOf(pk(R.USDC.address), RS_PRICE_STATUS);
    const ob = await statusOf(obligation, OB_PRICE_STATUS);
    expect(await statusOf(pk(R.ZEC.address), RS_PRICE_STATUS), "control: the ZEC reserve carries all six").to.equal(ALL_SIX);
    expect(usdc & TWAP_CHECKED, `control: the USDC reserve's TWAP check is clear (${usdc.toString(2)})`).to.equal(0);
    expect(ob & TWAP_CHECKED, `control: so is the obligation's — klend ANDs both reserves (${ob.toString(2)})`).to.equal(0);
    expect(ob & LIQUIDATION_CHECKS, "control: the obligation still carries klend's liquidation checks").to.equal(LIQUIDATION_CHECKS);

    // The sale ladder.spec.ts proves goes through when every check is set: 1 ZEC for the largest of the Scope floor,
    // the disarm level and Kamino's 40 % cap, plus 2 %.
    const o = await readObligation();
    const debtUsd = Number(o.usdcDebt) / 1e6;
    const collateral = Number(o.deposited) / 1e8;
    const floorFor = (y: number) => y * price * (1 - SLIPPAGE_BPS / 10_000);
    const disarmNeeds = (y: number) => debtUsd - ((collateral - y) * price * LT) / (RUNGS.derisk.disarmHf * HEADROOM);
    const capNeeds = (y: number) => debtUsd - (collateral - y) * price * KAMINO_LTV_CAP;
    const pay = BigInt(Math.ceil(Math.max(floorFor(1), disarmNeeds(1), capNeeds(1)) * HEADROOM * 1e6));
    await stamp();
    expect(await errCode(protect(RUNG.derisk, pay, 1n * ONE_ZEC, pay)), "a sale on a USDC price klend's own checks do not pass").to.equal("PriceNotChecked");

    // A plain repay from the Account's own idle USDC needs only klend's liquidation checks: it still goes through.
    const lift = await usdcToLift(RUNGS.derisk.disarmHf * HEADROOM, price);
    expect((await getAccount(conn, accountUsdc)).amount >= lift, "setup: the Account's idle USDC covers the repay").to.equal(true);
    await stamp();
    expect(await errCode(protect(RUNG.derisk, lift, 0n)), "the keeper's plain repay").to.equal("OK");
    expect((await readObligation()).hf).to.be.greaterThanOrEqual(RUNGS.derisk.disarmHf);
  });
});
