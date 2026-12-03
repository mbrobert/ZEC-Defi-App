// RT-20261126-26 (red team, 2026-11-26). Attacker: none needed — the owner's ordinary close-and-reopen.
// klend closes an emptied obligation and refunds its rent to the obligation OWNER, which is the Account PDA
// (the owner's wallet paid that rent at init or at deposit's re-create). No Oilskin instruction debits the
// Account PDA's lamports and there is no close_account, so every close strands the obligation's rent there,
// and every reopen charges the wallet again. Passing = the attack fails: the PDA's lamports stay at its own
// rent-exempt minimum across a close, so nothing is stranded.
// The harness below is owner-path.spec.ts's, copied (the red team may not edit shared helpers).
// Owner path on localnet (cloned ZCASH-market world; Scope replaced by the mock so prices are stamped fresh before
// every Kamino-touching call): init_account → deposit → borrow refused above the offer → borrow at Kamino's
// 40 % cap (HF 1.625) → withdraw refused below the exit floor → close_position refused when short → repay → withdraw
// all → transfer_out → grant / revoke / revoke_all → a second cycle closed in one instruction.
// Every address comes from @zyo/shared; every threshold from the generated ladder.
//
// Runs under `anchor test --skip-local-validator` with `bash scripts/localnet.sh` up (SETUP.md).
import * as anchor from "@anchor-lang/core";
import { BN, Program } from "@anchor-lang/core";
import { ComputeBudgetProgram, Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, SYSVAR_INSTRUCTIONS_PUBKEY, SYSVAR_RENT_PUBKEY, Transaction } from "@solana/web3.js";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  createMintToInstruction,
  getAccount,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { expect } from "chai";
import { readFileSync } from "node:fs";
import { KAMINO_ZCASH_MARKET, SOLANA_PROGRAMS, SOLANA_TOKENS, HF_LADDER, ENTRY_HF_FLOOR } from "@zyo/shared";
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
const ONE_ZEC = 100_000_000n; // 8 dp
const ONE_USDC = 1_000_000n; // 6 dp
const U64_MAX = new BN("18446744073709551615");
/** The cloned ZEC reserve's liquidation threshold and LTV cap (VERIFIED-SOLANA-FACTS.md); the program reads both from the reserve. */
const LT = 0.65;
const KAMINO_LTV_CAP = 0.4;
/** Scope entries both reserves read: ZEC price 430, ZEC TWAP 429, USDC price 13, USDC TWAP 456 (facts file). */
const SCOPE_ENTRIES = [R.ZEC.scopePriceChain[0], R.ZEC.scopeTwapChain[0], R.USDC.scopePriceChain[0], R.USDC.scopeTwapChain[0]];

// Obligation offsets (klend-sdk 12.0.0, byte-verified 2026-09-12; the same numbers the program uses).
const OB = { depositedValueSf: 1192, bfAdjustedDebtSf: 2208, unhealthySf: 2256, hasDebt: 2287, owner: 64, deposit0Amount: 96 + 32, borrow0AmountSf: 1208 + 88 };
const SF = 1n << 60n;
const u128 = (b: Buffer, o: number) => b.readBigUInt64LE(o) + (b.readBigUInt64LE(o + 8) << 64n);
const keyFile = (p: string) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(p, "utf8"))));
/** The fixtures directory the validator under test was started with (`FIXTURES=` in scripts/localnet.sh); the default for the default validator. */
const FIXTURES = process.env.OILSKIN_FIXTURES ?? "fixtures";

describe("RT-20261126-26: obligation rent stranded in the Account PDA (localnet)", () => {
  const provider = anchor.AnchorProvider.env();
  anchor.setProvider(provider);
  const program = anchor.workspace.Oilskin as Program<Oilskin>;
  // The Scope mock sits at Scope's own program id (scripts/localnet.sh); its IDL carries that address.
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
  const [obligation] = PublicKey.findProgramAddressSync(
    [Buffer.from([0]), Buffer.from([0]), account.toBuffer(), MARKET.toBuffer(), PublicKey.default.toBuffer(), PublicKey.default.toBuffer()],
    KLEND
  );
  const [lma] = PublicKey.findProgramAddressSync([Buffer.from("lma"), MARKET.toBuffer()], KLEND);
  const ownerZec = getAssociatedTokenAddressSync(ZEC_MINT, owner.publicKey);
  const ownerUsdc = getAssociatedTokenAddressSync(USDC_MINT, owner.publicKey);
  const accountZec = getAssociatedTokenAddressSync(ZEC_MINT, account, true);
  const accountUsdc = getAssociatedTokenAddressSync(USDC_MINT, account, true);

  const kamino = {
    klendProgram: KLEND,
    lendingMarket: MARKET,
    lendingMarketAuthority: lma,
    zecReserve: pk(R.ZEC.address),
    usdcReserve: pk(R.USDC.address),
    zecMint: ZEC_MINT,
    usdcMint: USDC_MINT,
    zecLiquiditySupply: pk(R.ZEC.liquiditySupplyVault),
    zecCollateralMint: pk(R.ZEC.collateralMint),
    zecCollateralSupply: pk(R.ZEC.collateralSupplyVault),
    usdcLiquiditySupply: pk(R.USDC.liquiditySupplyVault),
    usdcFeeVault: pk(R.USDC.liquidityFeeVault),
    scopePrices: SCOPE_PRICES,
    farmsProgram: FARMS,
    instructionsSysvar: SYSVAR_INSTRUCTIONS_PUBKEY,
    tokenProgram: TOKEN_PROGRAM_ID,
  };
  const cu = [ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 })];

  /** Stamp the four Scope entries with the validator's clock so klend's 180 s / 240 s age checks pass. */
  const stamp = () => mockScope.methods.stampFresh(SCOPE_ENTRIES).accounts({ oraclePrices: SCOPE_PRICES, payer: provider.wallet.publicKey }).rpc();
  /** Move the ZEC price (spot and TWAP together, so the 10 % TWAP divergence check passes) and stamp. */
  const setZecPrice = async (usd: number) => {
    const v = new BN(Math.round(usd * 1e8));
    for (const i of [R.ZEC.scopePriceChain[0], R.ZEC.scopeTwapChain[0]]) {
      await mockScope.methods.setPrice(i, v, new BN(8)).accounts({ oraclePrices: SCOPE_PRICES, payer: provider.wallet.publicKey }).rpc();
    }
    await stamp();
  };
  const mintUsdcToAccount = async (amount: bigint) => {
    const tx = new Transaction().add(createMintToInstruction(USDC_MINT, accountUsdc, usdcAuthority.publicKey, amount));
    await provider.sendAndConfirm(tx, [usdcAuthority]);
  };

  const readObligation = async () => {
    const info = await conn.getAccountInfo(obligation, "processed");
    if (!info) throw new Error("obligation missing");
    const b = info.data;
    const dep = u128(b, OB.depositedValueSf), debt = u128(b, OB.bfAdjustedDebtSf), unhealthy = u128(b, OB.unhealthySf);
    const hf = debt === 0n ? Infinity : Number((unhealthy * 10_000n) / debt) / 10_000;
    const ltv = dep === 0n ? 0 : Number((debt * 10_000n) / dep) / 10_000;
    return { hf, ltv, deposited: b.readBigUInt64LE(OB.deposit0Amount), usdcDebt: u128(b, OB.borrow0AmountSf) / SF, hasDebt: b[OB.hasDebt] === 1, owner: new PublicKey(b.subarray(OB.owner, OB.owner + 32)) };
  };
  const zecPriceUsd = async () => {
    const info = await conn.getAccountInfo(SCOPE_PRICES, "processed");
    const o = 40 + R.ZEC.scopePriceChain[0] * 56;
    return Number(info!.data.readBigUInt64LE(o)) / 10 ** Number(info!.data.readBigUInt64LE(o + 8));
  };
  const expectAnchorError = async (p: Promise<unknown>, code: string) => {
    try {
      await p;
    } catch (e: any) {
      const got = e?.error?.errorCode?.code ?? e?.errorCode?.code ?? String(e);
      expect(got, `expected ${code}, got ${String(e).slice(0, 400)}`).to.equal(code);
      return;
    }
    expect.fail(`expected ${code}, but the call succeeded`);
  };
  const ownerCall = (m: any) => m.preInstructions(cu).signers([owner]).rpc();

  before(async () => {
    releaseWs = keepWebSocketWarm(conn);
    for (const [k, sol] of [[owner, 20], [keeper, 2]] as const) {
      const sig = await conn.requestAirdrop(k.publicKey, sol * LAMPORTS_PER_SOL);
      await conn.confirmTransaction(sig, "confirmed");
    }
    // 20 ZEC to the owner from the fixture's local mint authority (mainnet's is the bridge PDA).
    const tx = new Transaction().add(
      createAssociatedTokenAccountIdempotentInstruction(owner.publicKey, ownerZec, owner.publicKey, ZEC_MINT),
      createMintToInstruction(ZEC_MINT, ownerZec, zecAuthority.publicKey, 20n * ONE_ZEC)
    );
    await provider.sendAndConfirm(tx, [owner, zecAuthority]);
    expect((await getAccount(conn, ownerZec)).amount).to.equal(20n * ONE_ZEC);
    await stamp();
  });

  const depositIx = (amount: bigint) => program.methods.deposit(new BN(amount.toString())).accounts({ zecFarm: { farmState: null, userState: null }, owner: owner.publicKey, account, obligation, userMetadata, rent: SYSVAR_RENT_PUBKEY, systemProgram: SystemProgram.programId, ownerZec, accountZec, kamino, tokenProgram: TOKEN_PROGRAM_ID } as any);
  // Call shape only (2026-12-02 import): `borrow` takes `max_debt_after` since ec7af65 (RT-20261128-2); u64::MAX = no bound.
  const borrowIx = (amount: bigint) => program.methods.borrow(new BN(amount.toString()), U64_MAX).accounts({ usdcFarm: { farmState: null, userState: null }, owner: owner.publicKey, account, obligation, accountUsdc, kamino } as any);
  const closeIx = () => program.methods.closePosition().accounts({ zecFarm: { farmState: null, userState: null }, usdcFarm: { farmState: null, userState: null }, owner: owner.publicKey, account, obligation, accountZec, accountUsdc, kamino } as any);
  const cycle = async () => {
    await stamp();
    await ownerCall(depositIx(5n * ONE_ZEC));
    await stamp();
    await ownerCall(borrowIx(1000n * ONE_USDC));
    await mintUsdcToAccount(10n * ONE_USDC);
    await stamp();
    await ownerCall(closeIx());
    expect(await conn.getAccountInfo(obligation, "processed"), "control: klend closed the emptied obligation").to.equal(null);
  };

  it("a close-and-reopen cycle leaves no lamports stranded in the Account PDA", async () => {
    await setZecPrice(1000); // spot and TWAP together (another spec may have left them apart)
    await ownerCall(program.methods.initAccount().accounts({ owner: owner.publicKey, account, zecMint: ZEC_MINT, usdcMint: USDC_MINT, accountZec, accountUsdc, userMetadata, obligation, lendingMarket: MARKET, klendProgram: KLEND, rent: SYSVAR_RENT_PUBKEY, systemProgram: SystemProgram.programId, tokenProgram: TOKEN_PROGRAM_ID, associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID } as any));
    const pdaMin = await conn.getMinimumBalanceForRentExemption((await conn.getAccountInfo(account))!.data.length);
    const obligationRent = await conn.getMinimumBalanceForRentExemption((await conn.getAccountInfo(obligation))!.data.length);
    expect(await conn.getBalance(account, "processed"), "control: the PDA starts at its own rent-exempt minimum").to.equal(pdaMin);

    await cycle();
    const afterOne = await conn.getBalance(account, "processed");
    await cycle();
    const afterTwo = await conn.getBalance(account, "processed");
    console.log(`PDA minimum ${pdaMin}, obligation rent ${obligationRent}, PDA after one cycle ${afterOne}, after two ${afterTwo}`);
    expect(afterOne, `the first close stranded ${afterOne - pdaMin} lamports (one obligation's rent, ${obligationRent}) in the Account PDA, where no instruction can reach them`).to.equal(pdaMin);
    expect(afterTwo, `two cycles stranded ${afterTwo - pdaMin} lamports`).to.equal(pdaMin);
  });
});
