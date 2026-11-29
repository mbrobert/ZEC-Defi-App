// Red team RT-20261127-2 (localnet): the Kamino market owner moves a ZCASH reserve to another Scope price account,
// and every exit the Oilskin program offers must still work. Each case after the move asserts the SAFE outcome (the
// owner's repay and withdraw, and the keeper's repay rung, succeed) and so FAILS on code that pins the price account
// (`kamino_ctx.rs` scope_prices `address = SCOPE_ORACLE_PRICES`, `kamino.rs` ix_refresh_reserve building
// none/none/none + that pinned account for BOTH reserves, `refresh_all` refreshing both before every klend call).
//
// Why the market owner can do this today: the ZCASH market (GBJ3bz…) has `immutable = 0` and its owner is
// A11EznxnJM3JrjUvAq16wqoVyPRNz522mdQm6mSmzMeR (RT-20261124-27's read, 2026-11-26). `update_reserve_config` with mode
// UpdateScopePriceFeed (klend-sdk 12.0.0 codegen UpdateConfigMode discriminator 19) is a market-owner action: it is not
// in the SDK's global-admin-only list (classes/reserve.js). The second Scope OraclePrices account used here is the
// Hubble feed 3NJYftD5sjVfxSnUdZ1wVML8f3aC6mp1CXCL6L7TnU8C (VERIFIED-SOLANA-FACTS "Scope oracle"), owned by Scope.
//
// Harness (keyless, like redteam-farm.spec.ts): MARKET_OWNER_FIXTURE=1 localnet whose market owner is a throwaway
// key, plus two read-only mainnet clones the stock script does not make: klend's global config
// (PDA ["global_config"] = BEe6HXZf6cByeb8iCxukjB8k74kJN3cVbBAGi49Hfi6W, read by update_reserve_config) and the Hubble
// OraclePrices account. Without them every case is skipped.
//
// Call-shape edit for the fix (2026-11-27, red team): the helpers pass the reserves' configured oracle accounts.
//
// Run: ANCHOR_PROVIDER_URL=… ANCHOR_WALLET=<fixtures>/local-wallet.json OILSKIN_FIXTURES=<fixtures> npx ts-mocha -p ./tsconfig.json -t 1000000 --exit tests/redteam-oracle-config.spec.ts
import * as anchor from "@anchor-lang/core";
import { BN, Program } from "@anchor-lang/core";
import { ComputeBudgetProgram, Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, SYSVAR_INSTRUCTIONS_PUBKEY, SYSVAR_RENT_PUBKEY, Transaction, TransactionInstruction } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, createAssociatedTokenAccountIdempotentInstruction, createMintToInstruction, getAccount, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { expect } from "chai";
import { existsSync, readFileSync } from "node:fs";
import { KAMINO_ZCASH_MARKET, SOLANA_PROGRAMS, SOLANA_TOKENS, ladderBpsFor, rungById, type HfRung } from "@zyo/shared";
import { keepWebSocketWarm } from "./support/wsKeepalive";

const pk = (s: string) => new PublicKey(s);
const KLEND = pk(SOLANA_PROGRAMS.klend);
const FARMS = pk(SOLANA_PROGRAMS.farms);
const MARKET = pk(KAMINO_ZCASH_MARKET.lendingMarket);
const SCOPE_PRICES = pk(KAMINO_ZCASH_MARKET.scopeOraclePrices);
/** The Hubble Scope OraclePrices account (VERIFIED-SOLANA-FACTS "Scope oracle"): another feed of the same program. */
const SECOND_FEED = pk("3NJYftD5sjVfxSnUdZ1wVML8f3aC6mp1CXCL6L7TnU8C");
/** klend PDA ["global_config"] under klend (klend-sdk utils/seeds.js globalConfigPda). */
const GLOBAL_CONFIG = PublicKey.findProgramAddressSync([Buffer.from("global_config")], KLEND)[0];
const R = KAMINO_ZCASH_MARKET.reserves;
const ZEC_MINT = pk(SOLANA_TOKENS.ZEC.mint);
const USDC_MINT = pk(SOLANA_TOKENS.USDC.mint);
/** klend-sdk 12.0.0 codegen discriminators. */
const DISC_UPDATE_RESERVE_CONFIG = Buffer.from([61, 148, 100, 70, 143, 107, 17, 13]);
const DISC_REFRESH_RESERVE = Buffer.from([2, 218, 138, 235, 79, 201, 25, 102]);
/** klend-sdk 12.0.0 codegen types/UpdateConfigMode.js: UpdateScopePriceFeed.discriminator. */
const MODE_UPDATE_SCOPE_PRICE_FEED = 19;
const ONE_ZEC = 100_000_000n;
const ONE_USDC = 1_000_000n;
const SCOPE_ENTRIES = [R.ZEC.scopePriceChain[0], R.ZEC.scopeTwapChain[0], R.USDC.scopePriceChain[0], R.USDC.scopeTwapChain[0]];
const OB = { bfAdjustedDebtSf: 2208, unhealthySf: 2256, deposit0Amount: 96 + 32, borrow0AmountSf: 1208 + 88 };
const SF = 1n << 60n;
const LT = 0.65;
const RUNG = { repay: 1 } as const;
const NO_FARM = { farmState: null, userState: null };
const u128 = (b: Buffer, o: number) => b.readBigUInt64LE(o) + (b.readBigUInt64LE(o + 8) << 64n);
const keyFile = (p: string) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(p, "utf8"))));
const FIXTURES = process.env.OILSKIN_FIXTURES ?? "fixtures";

describe("red team RT-20261127-2 (localnet): a Kamino price-feed move must not lock the program's exits", function () {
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
  /** Stamp the four chain entries fresh on BOTH feeds, so a refusal can only be about WHICH account is passed. */
  const stamp = async () => {
    await mockScope.methods.stampFresh(SCOPE_ENTRIES).accounts({ oraclePrices: SCOPE_PRICES, payer: provider.wallet.publicKey }).rpc();
    if (secondFeedReady) await mockScope.methods.stampFresh(SCOPE_ENTRIES).accounts({ oraclePrices: SECOND_FEED, payer: provider.wallet.publicKey }).rpc();
  };
  let secondFeedReady = false;
  /** Copy the four entries the reserves read from the market's feed into the second feed (same value and exponent). */
  const mirrorToSecondFeed = async () => {
    const src = (await conn.getAccountInfo(SCOPE_PRICES, "processed"))!.data;
    for (const i of SCOPE_ENTRIES) {
      const o = 40 + 56 * i; // VERIFIED-SOLANA-FACTS: entry i at 40 + 56·i — price.value u64, price.exp u64
      await mockScope.methods.setPrice(i, new BN(src.readBigUInt64LE(o).toString()), new BN(src.readBigUInt64LE(o + 8).toString())).accounts({ oraclePrices: SECOND_FEED, payer: provider.wallet.publicKey }).rpc();
    }
    secondFeedReady = true;
  };
  const setZecPrice = async (usd: number) => {
    const v = new BN(Math.round(usd * 1e8));
    for (const i of [R.ZEC.scopePriceChain[0], R.ZEC.scopeTwapChain[0]]) {
      await mockScope.methods.setPrice(i, v, new BN(8)).accounts({ oraclePrices: SCOPE_PRICES, payer: provider.wallet.publicKey }).rpc();
      if (secondFeedReady) await mockScope.methods.setPrice(i, v, new BN(8)).accounts({ oraclePrices: SECOND_FEED, payer: provider.wallet.publicKey }).rpc();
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
      return text.match(/Error Code: (\w+)/)?.[1] ?? text.match(/custom program error: (0x[0-9a-f]+)/)?.[1] ?? text.slice(0, 400);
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
  // Call shape for RT-20261127-2's fix (red-team edit, no assertion changed): a client passes the oracle accounts the
  // reserves NAME, read from each reserve's own config (VERIFIED-SOLANA-FACTS Addendum 10) — the ZEC reserve's Scope
  // feed in `kamino.scopePrices`, every other configured oracle as a remaining account — exactly as the fixed agent
  // and web do. Before the fix the program pinned `scopePrices` and accepted nothing else.
  const NULL_ORACLE = pk("nu11111111111111111111111111111111111111111");
  const isNone = (k: PublicKey) => k.equals(NULL_ORACLE) || k.equals(PublicKey.default);
  const oracleAccounts = async () => {
    const fields = async (r: PublicKey) => {
      const d = (await conn.getAccountInfo(r, "processed"))!.data;
      return [5224, 5160, 5192, 5112].map((o) => new PublicKey(d.subarray(o, o + 32))); // pyth, sb price, sb twap, scope
    };
    const zec = await fields(pk(R.ZEC.address));
    const usdc = await fields(pk(R.USDC.address));
    const scope = isNone(zec[3]) ? (isNone(usdc[3]) ? KLEND : usdc[3]) : zec[3];
    const rest: PublicKey[] = [];
    for (const k of [...zec, ...usdc]) if (!isNone(k) && !k.equals(scope) && !rest.some((x) => x.equals(k))) rest.push(k);
    return { kamino: { ...kamino, scopePrices: scope }, remaining: rest.map((pubkey) => ({ pubkey, isSigner: false, isWritable: false })) };
  };
  const repay = async (amount: BN) => {
    const o = await oracleAccounts();
    return program.methods.repay(amount).accounts({ owner: owner.publicKey, account, obligation, accountUsdc, kamino: o.kamino, usdcFarm: NO_FARM } as any).remainingAccounts(o.remaining).preInstructions(cu).signers([owner]).rpc();
  };
  const withdraw = async (amount: BN) => {
    const o = await oracleAccounts();
    return program.methods.withdraw(amount).accounts({ owner: owner.publicKey, account, obligation, accountZec, kamino: o.kamino, zecFarm: NO_FARM } as any).remainingAccounts(o.remaining).preInstructions(cu).signers([owner]).rpc();
  };
  const protect = async (rung: number, repayUsdc: bigint) => {
    const o = await oracleAccounts();
    return program.methods
      .keeperProtect(rung, new BN(repayUsdc.toString()), new BN(0), new BN(0))
      .accountsStrict({ keeper: keeper.publicKey, account, grant: grantPda, obligation, accountZec, accountUsdc, keeperUsdc, keeperZec, kamino: o.kamino, tokenProgram: TOKEN_PROGRAM_ID, zecFarm: NO_FARM, usdcFarm: NO_FARM } as any)
      .remainingAccounts(o.remaining)
      .preInstructions(cu)
      .signers([keeper])
      .rpc();
  };
  /** klend refresh_reserve as the SDK builds it (codegen key order), with the Scope account the caller chooses. */
  const refreshReserveIx = (reserve: PublicKey, scope: PublicKey) =>
    new TransactionInstruction({
      programId: KLEND,
      keys: [
        { pubkey: reserve, isSigner: false, isWritable: true },
        { pubkey: MARKET, isSigner: false, isWritable: false },
        { pubkey: KLEND, isSigner: false, isWritable: false },
        { pubkey: KLEND, isSigner: false, isWritable: false },
        { pubkey: KLEND, isSigner: false, isWritable: false },
        { pubkey: scope, isSigner: false, isWritable: false },
      ],
      data: DISC_REFRESH_RESERVE,
    });
  /** The market owner's update_reserve_config(UpdateScopePriceFeed, feed), as klend-sdk codegen encodes it. */
  const moveScopeFeed = async (marketOwner: Keypair, reserve: PublicKey, feed: PublicKey) => {
    const value = feed.toBuffer();
    const len = Buffer.alloc(4);
    len.writeUInt32LE(value.length);
    const ix = new TransactionInstruction({
      programId: KLEND,
      keys: [
        { pubkey: marketOwner.publicKey, isSigner: true, isWritable: true },
        { pubkey: GLOBAL_CONFIG, isSigner: false, isWritable: false },
        { pubkey: MARKET, isSigner: false, isWritable: false },
        { pubkey: reserve, isSigner: false, isWritable: true },
        { pubkey: SYSVAR_INSTRUCTIONS_PUBKEY, isSigner: false, isWritable: false },
      ],
      data: Buffer.concat([DISC_UPDATE_RESERVE_CONFIG, Buffer.from([MODE_UPDATE_SCOPE_PRICE_FEED]), len, value, Buffer.from([0])]),
    });
    await provider.sendAndConfirm(new Transaction().add(...cu, ix), [marketOwner]);
  };

  let ladder: { repay: HfRung; derisk: HfRung } = { repay: rungById("repay"), derisk: rungById("derisk") };
  let marketOwner: Keypair;

  before(async function () {
    // Preconditions: the throwaway market owner, klend's global config and the second Scope feed (see the header).
    if (!existsSync(marketOwnerFile)) this.skip();
    marketOwner = keyFile(marketOwnerFile);
    const m = (await conn.getAccountInfo(MARKET, "confirmed"))?.data;
    if (!m || !new PublicKey(m.subarray(24, 56)).equals(marketOwner.publicKey)) this.skip();
    const feed = await conn.getAccountInfo(SECOND_FEED, "confirmed");
    const scopeOwner = (await conn.getAccountInfo(SCOPE_PRICES, "confirmed"))!.owner;
    if (!feed || !feed.owner.equals(scopeOwner) || !(await conn.getAccountInfo(GLOBAL_CONFIG, "confirmed"))) this.skip();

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
    await mirrorToSecondFeed();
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
    await program.methods.deposit(new BN((10n * ONE_ZEC).toString())).accounts({ owner: owner.publicKey, account, obligation, userMetadata: metadataOf(account), rent: SYSVAR_RENT_PUBKEY, systemProgram: SystemProgram.programId, ownerZec, accountZec, kamino, tokenProgram: TOKEN_PROGRAM_ID, zecFarm: NO_FARM } as any).preInstructions(cu).signers([owner]).rpc();
    await stamp();
    await program.methods.borrow(new BN((2_000n * ONE_USDC).toString()), new BN("18446744073709551615") /* no debt bound (RT-20261128-2) */).accounts({ owner: owner.publicKey, account, obligation, accountUsdc, kamino, usdcFarm: NO_FARM } as any).preInstructions(cu).signers([owner]).rpc();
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

  it("control: before any change, the owner's repay and withdraw go through (the harness is sound)", async () => {
    await stamp();
    expect(await errCode(repay(new BN(ONE_USDC.toString()))), "repay before the move").to.equal("OK");
    await stamp();
    expect(await errCode(withdraw(new BN((ONE_ZEC / 10n).toString()))), "withdraw before the move").to.equal("OK");
  });

  it("the market owner moves the USDC reserve to another Scope price account (one update_reserve_config); klend itself keeps pricing it", async () => {
    await moveScopeFeed(marketOwner, pk(R.USDC.address), SECOND_FEED);
    await stamp();
    // klend refreshes the moved reserve from the account its config now names — liquidators, who build with the SDK
    // from the reserve's live config, are unaffected …
    expect(await errCode(provider.sendAndConfirm(new Transaction().add(refreshReserveIx(pk(R.USDC.address), SECOND_FEED)))), "klend refresh with the reserve's configured feed").to.equal("OK");
    // … and refuses the account the Oilskin program pins.
    expect(await errCode(provider.sendAndConfirm(new Transaction().add(refreshReserveIx(pk(R.USDC.address), SCOPE_PRICES)))), "klend refresh with the old feed").to.not.equal("OK");
  });

  it("the owner can still repay part of the debt", async () => {
    const before = (await readObligation()).usdcDebt;
    await stamp();
    expect(await errCode(repay(new BN((100n * ONE_USDC).toString()))), "the owner's repay after a price-feed move").to.equal("OK");
    expect((await readObligation()).usdcDebt < before, "the debt went down").to.equal(true);
  });

  it("the owner can still withdraw ZEC (above the debt it backs)", async () => {
    const before = (await getAccount(conn, accountZec)).amount;
    await stamp();
    expect(await errCode(withdraw(new BN(ONE_ZEC.toString()))), "the owner's withdraw after a price-feed move").to.equal("OK");
    expect((await getAccount(conn, accountZec)).amount > before, "ZEC reached the Account").to.equal(true);
  });

  it("the keeper's repay rung still protects the position", async () => {
    const price = await priceForHf((ladder.repay.hf + ladder.derisk.hf) / 2);
    await setZecPrice(price);
    const ob = await readObligation();
    // The smallest repay that brings HF to the rung's disarm level, from the obligation as read: debt·(1 − hf/disarm).
    const need = BigInt(Math.ceil(Number(ob.usdcDebt) * (1 - ob.hf / ladder.repay.disarmHf) * 1.01));
    expect(await errCode(protect(RUNG.repay, need)), "the keeper's repay rung after a price-feed move").to.equal("OK");
    expect((await readObligation()).usdcDebt < ob.usdcDebt, "the keeper's rung repaid debt").to.equal(true);
  });
});
