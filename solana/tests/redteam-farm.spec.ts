// Red team RT-20261124-27 (localnet): the Kamino market owner turns on a farm for the ZCASH market's reserves, and
// every exit the Oilskin program offers must still work. Each case asserts the SAFE outcome (the owner's repay,
// withdraw and close, and the keeper's repay rung, all succeed), so on code that hard-codes "no farm" into every
// klend V2 call (`kamino.rs` ix_deposit_v2 / ix_borrow_v2 / ix_repay_v2 / ix_withdraw_v2) each case FAILS with klend's
// own refusal, and passes once the program forwards the farm accounts.
//
// Why the market owner can do this today: the ZCASH market (GBJ3bz…) has `immutable = 0` and its
// `lending_market_owner` is A11EznxnJM3JrjUvAq16wqoVyPRNz522mdQm6mSmzMeR (read 2026-11-26, slot 474,261,321).
// Neither reserve has a farm yet (farmCollateral / farmDebt both default, slot 474,261,096; VERIFIED-SOLANA-FACTS
// "Farms (collateral / debt): none / none"). `init_farms_for_reserve` is a routine Kamino admin action (it is
// how reserve rewards are switched on), signed by that owner alone.
//
// What this spec needs beyond `scripts/localnet.sh` (the test cannot sign as Kamino's real owner, so the cloned
// market is loaded with `lending_market_owner` (offset 24, and the cached copy at 56; klend-sdk LendingMarket layout)
// replaced by a throwaway key; nothing else in the market changes):
//   1. `$FIXTURES/local-market-owner.json`: a throwaway keypair, and `$FIXTURES/market-patched.json`: the market
//      account from mainnet with bytes 24..88 set to that key (solana-test-validator `--account` JSON).
//   2. the validator started with `--account GBJ3bzUiMfwC9ugaF3MM68EXMDyTUb5UryRRAcVjEowd $FIXTURES/market-patched.json`
//      in place of its `--clone`, plus `--clone 6UodrBjL2ZreDy7QdR4YV1oxqMBjVYSEyrFpctqqwGwL` (Kamino Farms' mainnet
//      global config, klend-sdk FARMS_GLOBAL_CONFIG_MAINNET; owner = the Farms program, read 2026-11-26).
// Without them every case is skipped (the default localnet's market owner is Kamino's, so no farm can be added).
//
// Run: OILSKIN_FIXTURES=<dir> npx ts-mocha -p ./tsconfig.json -t 1000000 --exit tests/redteam-farm.spec.ts
// call-shape edits per red team 2026-11-26, rules 1-5 (rule 2 amended: null for no farm; rule 3 amended: inits in their own transaction; rule 5: case 5 repay derived to disarm)
import * as anchor from "@anchor-lang/core";
import { BN, Program } from "@anchor-lang/core";
import {
  ComputeBudgetProgram,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SystemProgram,
  SYSVAR_INSTRUCTIONS_PUBKEY,
  SYSVAR_RENT_PUBKEY,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";
import {
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  createMintToInstruction,
  getAccount,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { expect } from "chai";
import { existsSync, readFileSync } from "node:fs";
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
/** klend-sdk 12.0.0 FARMS_GLOBAL_CONFIG_MAINNET; owner = the Farms program (getAccountInfo, 2026-11-26). */
const FARMS_GLOBAL_CONFIG = pk("6UodrBjL2ZreDy7QdR4YV1oxqMBjVYSEyrFpctqqwGwL");
/** klend-sdk 12.0.0 codegen initFarmsForReserve.DISCRIMINATOR; ReserveFarmKind Collateral = 0, Debt = 1. */
const DISC_INIT_FARMS_FOR_RESERVE = Buffer.from([218, 6, 62, 233, 1, 33, 232, 82]);
const FARM_COLLATERAL = 0;
const FARM_DEBT = 1;
/** klend-sdk 12.0.0 client/commands/initFarmsForReserve.js SIZE_FARM_STATE. */
const SIZE_FARM_STATE = 8336;
/** klend-sdk Reserve layout: farmCollateral at 64, farmDebt at 96 (with the 8-byte discriminator). */
const RESERVE_FARM_COLLATERAL = 64;
const RESERVE_FARM_DEBT = 96;
const ONE_ZEC = 100_000_000n;
const ONE_USDC = 1_000_000n;
const U64_MAX = new BN("18446744073709551615");
const SCOPE_ENTRIES = [R.ZEC.scopePriceChain[0], R.ZEC.scopeTwapChain[0], R.USDC.scopePriceChain[0], R.USDC.scopeTwapChain[0]];
const OB = { bfAdjustedDebtSf: 2208, unhealthySf: 2256, deposit0Amount: 96 + 32, borrow0AmountSf: 1208 + 88 };
const SF = 1n << 60n;
const LT = 0.65;
const RUNG = { repay: 1 } as const;
const u128 = (b: Buffer, o: number) => b.readBigUInt64LE(o) + (b.readBigUInt64LE(o + 8) << 64n);
const keyFile = (p: string) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(p, "utf8"))));
const FIXTURES = process.env.OILSKIN_FIXTURES ?? "fixtures";

describe("red team RT-20261124-27 (localnet): a Kamino farm on the ZCASH reserves must not lock the program's exits", function () {
  const provider = anchor.AnchorProvider.env();
  anchor.setProvider(provider);
  const program = anchor.workspace.Oilskin as Program<any>;
  const mockScope = new Program(require("../target/idl/mock_scope.json"), provider);
  const conn = provider.connection;
  let releaseWs: () => Promise<void> = async () => {};
  after(async () => releaseWs());

  const owner = Keypair.generate();
  const keeper = Keypair.generate();
  const marketOwnerFile = `${FIXTURES}/local-market-owner.json`;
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
  const keeperUsdc = getAssociatedTokenAddressSync(USDC_MINT, keeper.publicKey);
  const keeperZec = getAssociatedTokenAddressSync(ZEC_MINT, keeper.publicKey);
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
  const errCode = async (p: Promise<unknown>) => {
    try {
      await p;
      return "OK";
    } catch (e: any) {
      if (e?.error?.errorCode?.code) return e.error.errorCode.code as string;
      const logs = e?.logs ?? e?.transactionLogs ?? [];
      const text = String(e) + "\n" + (Array.isArray(logs) ? logs.join("\n") : String(logs));
      return text.match(/Error Code: (\w+)/)?.[1] ?? text.slice(0, 400);
    }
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
  /**
   * Rules 2-4: a reserve's farm group, derived at call time from the reserve's own field and the PDA
   * ["user", farm, obligation] under Farms — `null` in both slots when the field is the default — and, when the
   * reserve has a farm whose user state does not exist yet, klend's permissionless init_obligation_farms_for_reserve
   * (payer = the call's own signer), sent in its own transaction immediately before the call (amended rule 3).
   */
  const farmGroup = async (reserve: PublicKey, offset: number, mode: number, payer: PublicKey) => {
    const d = (await conn.getAccountInfo(reserve, "processed"))!.data;
    const farm = new PublicKey(d.subarray(offset, offset + 32));
    if (farm.equals(PublicKey.default)) return { group: { farmState: null, userState: null }, inits: [] as TransactionInstruction[] };
    const [userState] = PublicKey.findProgramAddressSync([Buffer.from("user"), farm.toBuffer(), obligation.toBuffer()], FARMS);
    const inits: TransactionInstruction[] = (await conn.getAccountInfo(userState, "processed"))
      ? []
      : [
          new TransactionInstruction({
            programId: KLEND,
            keys: [
              { pubkey: payer, isSigner: true, isWritable: true },
              { pubkey: account, isSigner: false, isWritable: false },
              { pubkey: obligation, isSigner: false, isWritable: true },
              { pubkey: lma, isSigner: false, isWritable: false },
              { pubkey: reserve, isSigner: false, isWritable: true },
              { pubkey: farm, isSigner: false, isWritable: true },
              { pubkey: userState, isSigner: false, isWritable: true },
              { pubkey: MARKET, isSigner: false, isWritable: false },
              { pubkey: FARMS, isSigner: false, isWritable: false },
              { pubkey: SYSVAR_RENT_PUBKEY, isSigner: false, isWritable: false },
              { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
            ],
            // klend-sdk 12.0.0 codegen initObligationFarmsForReserve.DISCRIMINATOR, then mode (Collateral 0, Debt 1)
            data: Buffer.concat([Buffer.from([136, 63, 15, 186, 211, 152, 168, 164]), Buffer.from([mode])]),
          }),
        ];
    return { group: { farmState: farm, userState }, inits };
  };
  const zecFarmFor = (payer: PublicKey) => farmGroup(pk(R.ZEC.address), RESERVE_FARM_COLLATERAL, FARM_COLLATERAL, payer);
  const usdcFarmFor = (payer: PublicKey) => farmGroup(pk(R.USDC.address), RESERVE_FARM_DEBT, FARM_DEBT, payer);
  /** Amended rule 3: each missing user state's init in its own transaction, before the call; one that already exists is skipped. */
  const sendInits = async (inits: TransactionInstruction[], payer: Keypair) => {
    for (const ix of inits) await provider.sendAndConfirm(new Transaction().add(ix), [payer]);
  };
  const ownerCall = async (m: any, pre: TransactionInstruction[] = []) => {
    await sendInits(pre, owner);
    return m.preInstructions(cu).signers([owner]).rpc();
  };
  const repay = async (amount: BN) => {
    const u = await usdcFarmFor(owner.publicKey);
    return ownerCall(program.methods.repay(amount).accounts({ owner: owner.publicKey, account, obligation, accountUsdc, kamino, usdcFarm: u.group } as any), u.inits);
  };
  const withdraw = async (amount: BN) => {
    const z = await zecFarmFor(owner.publicKey);
    return ownerCall(program.methods.withdraw(amount).accounts({ owner: owner.publicKey, account, obligation, accountZec, kamino, zecFarm: z.group } as any), z.inits);
  };
  const protect = async (rung: number, repayUsdc: bigint) => {
    const z = await zecFarmFor(keeper.publicKey);
    const u = await usdcFarmFor(keeper.publicKey);
    await sendInits([...u.inits, ...z.inits], keeper);
    return program.methods
      .keeperProtect(rung, new BN(repayUsdc.toString()), new BN(0), new BN(0))
      .accountsStrict({ keeper: keeper.publicKey, account, grant: grantPda, obligation, accountZec, accountUsdc, keeperUsdc, keeperZec, kamino, tokenProgram: TOKEN_PROGRAM_ID, zecFarm: z.group, usdcFarm: u.group } as any)
      .preInstructions(cu)
      .signers([keeper])
      .rpc();
  };
  const reserveFarms = async (reserve: PublicKey) => {
    const d = (await conn.getAccountInfo(reserve, "processed"))!.data;
    return { collateral: new PublicKey(d.subarray(RESERVE_FARM_COLLATERAL, RESERVE_FARM_COLLATERAL + 32)), debt: new PublicKey(d.subarray(RESERVE_FARM_DEBT, RESERVE_FARM_DEBT + 32)) };
  };
  /** The market owner's own action, exactly as klend-sdk's `initFarmsForReserve` command builds it. */
  const initFarmsForReserve = async (marketOwner: Keypair, reserve: PublicKey, mode: number) => {
    const farmState = Keypair.generate();
    const [farmsVaultAuthority] = PublicKey.findProgramAddressSync([Buffer.from("authority"), farmState.publicKey.toBuffer()], FARMS);
    const create = SystemProgram.createAccount({
      fromPubkey: marketOwner.publicKey, newAccountPubkey: farmState.publicKey,
      lamports: await conn.getMinimumBalanceForRentExemption(SIZE_FARM_STATE), space: SIZE_FARM_STATE, programId: FARMS,
    });
    const init = new TransactionInstruction({
      programId: KLEND,
      keys: [
        { pubkey: marketOwner.publicKey, isSigner: true, isWritable: true },
        { pubkey: MARKET, isSigner: false, isWritable: false },
        { pubkey: lma, isSigner: false, isWritable: false },
        { pubkey: reserve, isSigner: false, isWritable: true },
        { pubkey: FARMS, isSigner: false, isWritable: false },
        { pubkey: FARMS_GLOBAL_CONFIG, isSigner: false, isWritable: false },
        { pubkey: farmState.publicKey, isSigner: false, isWritable: true },
        { pubkey: farmsVaultAuthority, isSigner: false, isWritable: false },
        { pubkey: SYSVAR_RENT_PUBKEY, isSigner: false, isWritable: false },
        { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
        { pubkey: SYSVAR_INSTRUCTIONS_PUBKEY, isSigner: false, isWritable: false },
      ],
      data: Buffer.concat([DISC_INIT_FARMS_FOR_RESERVE, Buffer.from([mode])]),
    });
    await provider.sendAndConfirm(new Transaction().add(...cu, create, init), [marketOwner, farmState]);
    return farmState.publicKey;
  };

  let ladder: { repay: HfRung; derisk: HfRung } = { repay: rungById("repay"), derisk: rungById("derisk") };
  let marketOwner: Keypair;

  before(async function () {
    // Precondition: this validator's ZCASH market is owned by the throwaway key (see the header). Otherwise skip.
    if (!existsSync(marketOwnerFile)) this.skip();
    marketOwner = keyFile(marketOwnerFile);
    const m = (await conn.getAccountInfo(MARKET, "confirmed"))?.data;
    if (!m || !new PublicKey(m.subarray(24, 56)).equals(marketOwner.publicKey)) this.skip();

    releaseWs = keepWebSocketWarm(conn);
    const zecAuthority = keyFile(`${FIXTURES}/local-mint-authority.json`);
    const usdcAuthority = keyFile(`${FIXTURES}/local-usdc-mint-authority.json`);
    for (const k of [owner, keeper, marketOwner]) await conn.confirmTransaction(await conn.requestAirdrop(k.publicKey, 20 * LAMPORTS_PER_SOL), "confirmed");
    await provider.sendAndConfirm(
      new Transaction().add(
        createAssociatedTokenAccountIdempotentInstruction(owner.publicKey, ownerZec, owner.publicKey, ZEC_MINT),
        createMintToInstruction(ZEC_MINT, ownerZec, zecAuthority.publicKey, 10n * ONE_ZEC),
        createAssociatedTokenAccountIdempotentInstruction(keeper.publicKey, keeperUsdc, keeper.publicKey, USDC_MINT),
        createAssociatedTokenAccountIdempotentInstruction(keeper.publicKey, keeperZec, keeper.publicKey, ZEC_MINT)
      ),
      [owner, keeper, zecAuthority]
    );
    await setZecPrice(1000);
    await program.methods
      .initAccount()
      .accountsStrict({
        owner: owner.publicKey, account, zecMint: ZEC_MINT, usdcMint: USDC_MINT, accountZec, accountUsdc,
        userMetadata: metadataOf(account), obligation, lendingMarket: MARKET, klendProgram: KLEND,
        rent: SYSVAR_RENT_PUBKEY, systemProgram: SystemProgram.programId, tokenProgram: TOKEN_PROGRAM_ID,
        associatedTokenProgram: pk("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL"),
      } as any)
      .preInstructions(cu)
      .signers([owner])
      .rpc();
    await stamp();
    const zd = await zecFarmFor(owner.publicKey);
    await ownerCall(program.methods.deposit(new BN((10n * ONE_ZEC).toString())).accounts({ owner: owner.publicKey, account, obligation, userMetadata: metadataOf(account), rent: SYSVAR_RENT_PUBKEY, systemProgram: SystemProgram.programId, ownerZec, accountZec, kamino, tokenProgram: TOKEN_PROGRAM_ID, zecFarm: zd.group } as any), zd.inits);
    await stamp();
    const ub = await usdcFarmFor(owner.publicKey);
    await ownerCall(program.methods.borrow(new BN((2_000n * ONE_USDC).toString()), new BN("18446744073709551615") /* no debt bound (RT-20261128-2) */).accounts({ owner: owner.publicKey, account, obligation, accountUsdc, kamino, usdcFarm: ub.group } as any), ub.inits);
    // Enough idle USDC in the Account to repay everything and close (interest included).
    await provider.sendAndConfirm(new Transaction().add(createMintToInstruction(USDC_MINT, accountUsdc, usdcAuthority.publicKey, 500n * ONE_USDC)), [usdcAuthority]);
    const l = ladderBpsFor(Number((await program.account.userAccount.fetch(account)).entryHfBps));
    const asRung = (i: number): HfRung => ({ ...rungById(l[i].id), hf: l[i].hfBps / 10_000, disarmHf: l[i].disarmHfBps / 10_000 });
    ladder = { repay: asRung(1), derisk: asRung(2) };
    const now = Math.floor(Date.now() / 1000);
    await program.methods
      .grant(keeper.publicKey, {
        expiryTs: new BN(now + 86400 * 7), periodSecs: new BN(86400), repayUsdcPerPeriod: new BN((5_000n * ONE_USDC).toString()),
        sellZecPerPeriod: new BN((5n * ONE_ZEC).toString()), maxSellSlippageBps: 200, allowedRungs: 0b1111,
      } as any)
      .accountsStrict({ owner: owner.publicKey, account, grant: grantPda, systemProgram: SystemProgram.programId } as any)
      .signers([owner])
      .rpc();
  });

  it("control: before any farm, the owner's repay and withdraw go through (the harness is sound)", async () => {
    await stamp();
    expect(await errCode(repay(new BN(ONE_USDC.toString()))), "repay before the farm").to.equal("OK");
    await stamp();
    expect(await errCode(withdraw(new BN((ONE_ZEC / 10n).toString()))), "withdraw before the farm").to.equal("OK");
  });

  it("the market owner turns on a collateral farm (ZEC reserve) and a debt farm (USDC reserve) — Kamino's routine rewards switch", async () => {
    await initFarmsForReserve(marketOwner, pk(R.ZEC.address), FARM_COLLATERAL);
    await initFarmsForReserve(marketOwner, pk(R.USDC.address), FARM_DEBT);
    expect((await reserveFarms(pk(R.ZEC.address))).collateral.equals(PublicKey.default), "ZEC reserve has a collateral farm").to.equal(false);
    expect((await reserveFarms(pk(R.USDC.address))).debt.equals(PublicKey.default), "USDC reserve has a debt farm").to.equal(false);
  });

  it("the owner can still repay part of the debt", async () => {
    const before = (await readObligation()).usdcDebt;
    await stamp();
    expect(await errCode(repay(new BN((100n * ONE_USDC).toString()))), "the owner's repay after a debt farm").to.equal("OK");
    expect((await readObligation()).usdcDebt < before, "the debt went down").to.equal(true);
  });

  it("the owner can still withdraw ZEC (above the debt it backs)", async () => {
    const before = (await getAccount(conn, accountZec)).amount;
    await stamp();
    expect(await errCode(withdraw(new BN(ONE_ZEC.toString()))), "the owner's withdraw after a collateral farm").to.equal("OK");
    expect((await getAccount(conn, accountZec)).amount > before, "ZEC reached the Account").to.equal(true);
  });

  it("the keeper's repay rung still protects the position", async () => {
    const price = await priceForHf((ladder.repay.hf + ladder.derisk.hf) / 2);
    await setZecPrice(price);
    const before = (await readObligation()).usdcDebt;
    // Rule 5: the repay is derived at call time from the obligation as read on chain — the smallest repay that brings
    // the health factor to the rung's disarm level (the generated ladder constants, `ladder.repay.disarmHf`), using
    // the same health factor the spec computes (deposited ZEC × price × LT ÷ debt), plus a 1 % margin, capped at the
    // grant's repay budget (5,000 USDC per day). A derived amount over the budget fails the case.
    const ob = await readObligation();
    const debtUsdc = Number(ob.usdcDebt) / 1e6;
    const unhealthyUsd = (Number(ob.deposited) / 1e8) * price * LT;
    const needUsdc = Math.max(0, debtUsdc - unhealthyUsd / ladder.repay.disarmHf) * 1.01;
    const repayUnits = BigInt(Math.ceil(needUsdc * 1e6));
    expect(repayUnits <= 5_000n * ONE_USDC, `the derived repay (${repayUnits}) fits the grant's repay budget`).to.equal(true);
    await stamp();
    expect(await errCode(protect(RUNG.repay, repayUnits)), "keeper_protect at the repay rung after a debt farm").to.equal("OK");
    expect((await readObligation()).usdcDebt < before, "the keeper's repay reduced the debt").to.equal(true);
    // klend's own health factor, as the program refreshed it after the repay (unhealthy value ÷ debt, re-read on chain)
    const hfAfter = (await readObligation()).hf;
    expect(hfAfter >= ladder.repay.disarmHf, `after the keeper's repay the health factor (${hfAfter.toFixed(4)}) is at or above the rung's disarm level (${ladder.repay.disarmHf})`).to.equal(true);
  });

  it("the owner can still repay everything and close the position: the ZEC comes home", async () => {
    await setZecPrice(1000);
    await stamp();
    expect(await errCode(repay(U64_MAX)), "full repay after a debt farm").to.equal("OK");
    await stamp();
    expect(await errCode(withdraw(U64_MAX)), "full withdraw after a collateral farm").to.equal("OK");
    expect((await getAccount(conn, accountZec)).amount >= 9n * ONE_ZEC, "the collateral is back in the Account").to.equal(true);
  });
});
