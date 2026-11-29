// Red team RT-20261124-19 (localnet): the ZEC a keeper buys in `keeper_protect` must END in the keeper's hands.
//
// Today `keeper_protect` pays the keeper by `token::approve` on the Account's own ZEC ATA (keeper_protect.rs,
// step 5), and the keeper agent pulls it in a SECOND transaction after confirming the first
// (agent/src/solana/dispatcher.ts `collect`: one SPL `transfer` signed by the keeper as delegate). Between the two,
// the Account's owner can call `transfer_out` (owner-only, no other gate) and take the ZEC home. The keeper's USDC
// has already repaid the owner's debt, so the owner keeps both.
//
// The case asserts the SAFE outcome: after the honest keeper's sale, the owner's transfer_out, and the keeper's
// collect, the keeper holds the ZEC it paid for. On today's code it fails because the theft works.
//
// Run on the stock localnet (`bash scripts/localnet.sh`, or a second validator with LEDGER= / FIXTURES=):
//   OILSKIN_FIXTURES=<dir> npx ts-mocha -p ./tsconfig.json -t 1000000 --exit tests/redteam-collect.spec.ts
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
const OB = { bfAdjustedDebtSf: 2208, unhealthySf: 2256, deposit0Amount: 96 + 32, borrow0AmountSf: 1208 + 88 };
const SF = 1n << 60n;
/** The cloned ZEC reserve's LT and LTV cap (VERIFIED-SOLANA-FACTS.md), as in redteam.spec.ts. */
const LT = 0.65;
const KAMINO_LTV_CAP = 0.4;
const SLIPPAGE_BPS = 200;
const HEADROOM = 1.02;
const RUNG = { derisk: 2 } as const;
const u128 = (b: Buffer, o: number) => b.readBigUInt64LE(o) + (b.readBigUInt64LE(o + 8) << 64n);
const keyFile = (p: string) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(p, "utf8"))));
const FIXTURES = process.env.OILSKIN_FIXTURES ?? "fixtures";

describe("red team RT-20261124-19 (localnet): the keeper keeps the ZEC it paid for", () => {
  const provider = anchor.AnchorProvider.env();
  anchor.setProvider(provider);
  const program = anchor.workspace.Oilskin as Program<any>;
  const mockScope = new Program(require("../target/idl/mock_scope.json"), provider);
  const conn = provider.connection;
  let releaseWs: () => Promise<void> = async () => {};
  after(async () => releaseWs());

  const owner = Keypair.generate(); // the attacker: any outsider who opens an Account and grants the public keeper
  const keeper = Keypair.generate();
  const zecAuthority = keyFile(`${FIXTURES}/local-mint-authority.json`);
  const usdcAuthority = keyFile(`${FIXTURES}/local-usdc-mint-authority.json`);
  const accountOf = (w: PublicKey) => PublicKey.findProgramAddressSync([Buffer.from("account"), w.toBuffer()], program.programId)[0];
  const obligationOf = (a: PublicKey) =>
    PublicKey.findProgramAddressSync([Buffer.from([0]), Buffer.from([0]), a.toBuffer(), MARKET.toBuffer(), PublicKey.default.toBuffer(), PublicKey.default.toBuffer()], KLEND)[0];
  const metadataOf = (a: PublicKey) => PublicKey.findProgramAddressSync([Buffer.from("user_meta"), a.toBuffer()], KLEND)[0];
  const grantOf = (a: PublicKey, k: PublicKey) => PublicKey.findProgramAddressSync([Buffer.from("grant"), a.toBuffer(), k.toBuffer()], program.programId)[0];
  const account = accountOf(owner.publicKey);
  const obligation = obligationOf(account);
  const grantPda = grantOf(account, keeper.publicKey);
  const [lma] = PublicKey.findProgramAddressSync([Buffer.from("lma"), MARKET.toBuffer()], KLEND);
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
    const b = (await conn.getAccountInfo(obligation, "processed"))!.data;
    const debt = u128(b, OB.bfAdjustedDebtSf), unhealthy = u128(b, OB.unhealthySf);
    return { hf: debt === 0n ? Infinity : Number((unhealthy * 10_000n) / debt) / 10_000, deposited: b.readBigUInt64LE(OB.deposit0Amount), usdcDebt: u128(b, OB.borrow0AmountSf) / SF };
  };
  const priceForHf = async (hf: number) => {
    const ob = await readObligation();
    return (hf * (Number(ob.usdcDebt) / 1e6)) / ((Number(ob.deposited) / 1e8) * LT);
  };
  const bal = async (a: PublicKey) => (await getAccount(conn, a, "processed")).amount;

  let ladder: { derisk: HfRung; emergency: HfRung } = { derisk: rungById("derisk"), emergency: rungById("emergency") };

  before(async () => {
    releaseWs = keepWebSocketWarm(conn);
    for (const k of [owner, keeper]) await conn.confirmTransaction(await conn.requestAirdrop(k.publicKey, 20 * LAMPORTS_PER_SOL), "confirmed");
    await provider.sendAndConfirm(
      new Transaction().add(
        createAssociatedTokenAccountIdempotentInstruction(owner.publicKey, ownerZec, owner.publicKey, ZEC_MINT),
        createMintToInstruction(ZEC_MINT, ownerZec, zecAuthority.publicKey, 10n * ONE_ZEC),
        createAssociatedTokenAccountIdempotentInstruction(keeper.publicKey, keeperUsdc, keeper.publicKey, USDC_MINT),
        createMintToInstruction(USDC_MINT, keeperUsdc, usdcAuthority.publicKey, 10_000n * ONE_USDC),
        createAssociatedTokenAccountIdempotentInstruction(keeper.publicKey, keeperZec, keeper.publicKey, ZEC_MINT)
      ),
      [owner, keeper, zecAuthority, usdcAuthority]
    );
    await setZecPrice(1000);
    await program.methods
      .initAccount()
      .accountsStrict({
        owner: owner.publicKey, account, zecMint: ZEC_MINT, usdcMint: USDC_MINT, accountZec, accountUsdc,
        userMetadata: metadataOf(account), obligation, lendingMarket: MARKET, klendProgram: KLEND,
        rent: SYSVAR_RENT_PUBKEY, systemProgram: SystemProgram.programId, tokenProgram: TOKEN_PROGRAM_ID, associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
      } as any)
      .preInstructions(cu)
      .signers([owner])
      .rpc();
    await stamp();
    await program.methods.deposit(new BN((10n * ONE_ZEC).toString())).accounts({ zecFarm: { farmState: null, userState: null }, owner: owner.publicKey, account, obligation, userMetadata: metadataOf(account), rent: SYSVAR_RENT_PUBKEY, systemProgram: SystemProgram.programId, ownerZec, accountZec, kamino, tokenProgram: TOKEN_PROGRAM_ID } as any).preInstructions(cu).signers([owner]).rpc();
    await stamp();
    await program.methods.borrow(new BN((3_990n * ONE_USDC).toString()), new BN("18446744073709551615") /* no debt bound (RT-20261128-2) */).accounts({ usdcFarm: { farmState: null, userState: null }, owner: owner.publicKey, account, obligation, accountUsdc, kamino } as any).preInstructions(cu).signers([owner]).rpc();
    // The attacker takes the borrowed USDC home, so the keeper's sale is funded by the keeper alone.
    const ownerUsdc = getAssociatedTokenAddressSync(USDC_MINT, owner.publicKey);
    await program.methods
      .transferOut(new BN((await bal(accountUsdc)).toString()))
      .accountsStrict({ owner: owner.publicKey, account, mint: USDC_MINT, accountToken: accountUsdc, ownerToken: ownerUsdc, tokenProgram: TOKEN_PROGRAM_ID, associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID, systemProgram: SystemProgram.programId } as any)
      .signers([owner])
      .rpc();
    const l = ladderBpsFor(Number((await program.account.userAccount.fetch(account)).entryHfBps));
    const asRung = (i: number): HfRung => ({ ...rungById(l[i].id), hf: l[i].hfBps / 10_000, disarmHf: l[i].disarmHfBps / 10_000 });
    ladder = { derisk: asRung(2), emergency: asRung(3) };
    const now = Math.floor(Date.now() / 1000);
    await program.methods
      .grant(keeper.publicKey, {
        expiryTs: new BN(now + 86400 * 7), periodSecs: new BN(86400), repayUsdcPerPeriod: new BN((5_000n * ONE_USDC).toString()),
        sellZecPerPeriod: new BN((5n * ONE_ZEC).toString()), maxSellSlippageBps: SLIPPAGE_BPS, allowedRungs: 0b1111,
      } as any)
      .accountsStrict({ owner: owner.publicKey, account, grant: grantPda, systemProgram: SystemProgram.programId } as any)
      .signers([owner])
      .rpc();
  });

  it("after an honest de-risk sale, the owner's transfer_out cannot take back the ZEC the keeper paid for", async () => {
    // The de-risk band's middle, and the honest sale the keeper would size there (redteam.spec.ts S-PA math).
    const price = await priceForHf((ladder.derisk.hf + ladder.emergency.hf) / 2);
    await setZecPrice(price);
    const ob = await readObligation();
    const debtUsd = Number(ob.usdcDebt) / 1e6;
    const collateral = Number(ob.deposited) / 1e8;
    const floorFor = (y: number) => y * price * (1 - SLIPPAGE_BPS / 10_000);
    const disarmNeeds = (y: number) => debtUsd - ((collateral - y) * price * LT) / (ladder.derisk.disarmHf * HEADROOM);
    const capNeeds = (y: number) => debtUsd - (collateral - y) * price * KAMINO_LTV_CAP;
    const payment = BigInt(Math.ceil(Math.max(floorFor(1), disarmNeeds(1), capNeeds(1)) * HEADROOM * 1e6));
    const keeperUsdc0 = await bal(keeperUsdc);
    const keeperZec0 = await bal(keeperZec);
    const debt0 = ob.usdcDebt;
    const deposited0 = ob.deposited;

    // 1. The keeper's transaction, as the dispatcher builds it: compute budget · keeper_protect, the keeper paying in.
    await stamp();
    await program.methods
      .keeperProtect(RUNG.derisk, new BN(payment.toString()), new BN(ONE_ZEC.toString()), new BN(payment.toString()))
      .accountsStrict({ keeper: keeper.publicKey, account, grant: grantPda, obligation, accountZec, accountUsdc, keeperUsdc, keeperZec, kamino, tokenProgram: TOKEN_PROGRAM_ID, zecFarm: { farmState: null, userState: null }, usdcFarm: { farmState: null, userState: null } } as any)
      .preInstructions(cu)
      .signers([keeper])
      .rpc();
    const paid = keeperUsdc0 - (await bal(keeperUsdc));
    const sold = deposited0 - (await readObligation()).deposited; // ZEC released from collateral by the sale
    const delegated = (await getAccount(conn, accountZec, "processed")).delegatedAmount;
    expect(paid > 0n, "the keeper paid USDC in").to.equal(true);
    expect(sold > 0n, "the sale released ZEC from collateral").to.equal(true);
    expect((await readObligation()).usdcDebt < debt0, "the keeper's USDC repaid the attacker's debt").to.equal(true);

    // 2. The attacker, between the keeper's two transactions: transfer_out the whole ZEC balance.
    const ownerZec0 = await bal(ownerZec);
    const grab = await bal(accountZec);
    const out = await program.methods
      .transferOut(new BN(grab.toString()))
      .accountsStrict({ owner: owner.publicKey, account, mint: ZEC_MINT, accountToken: accountZec, ownerToken: ownerZec, tokenProgram: TOKEN_PROGRAM_ID, associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID, systemProgram: SystemProgram.programId } as any)
      .signers([owner])
      .rpc()
      .then(() => "OK", (e: any) => String(e?.error?.errorCode?.code ?? e).slice(0, 200));

    // 3. The keeper's collect, as dispatcher.ts builds it: one SPL transfer of the delegated amount, the keeper signing as
    // delegate (skipped, as the dispatcher skips it, when nothing is delegated: a fix that pays the keeper inside keeper_protect).
    const collect = delegated === 0n ? "nothing delegated" : await provider
      .sendAndConfirm(new Transaction().add(createTransferInstruction(accountZec, keeperZec, keeper.publicKey, delegated)), [keeper])
      .then(() => "OK", (e: any) => String(e).slice(0, 200));

    const keeperGot = (await bal(keeperZec)) - keeperZec0;
    const attackerGot = (await bal(ownerZec)) - ownerZec0;
    expect(keeperGot, `the keeper holds the ZEC it paid ${paid} USDC units for (transfer_out: ${out}; collect: ${collect}; attacker took ${attackerGot})`).to.equal(sold);
    expect(attackerGot, "the attacker took none of the keeper's purchase").to.equal(0n);
  });
});
