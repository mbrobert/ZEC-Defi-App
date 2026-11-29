// RT-20261124-27 (localnet), the fix's own edges. The red team's spec (redteam-farm.spec.ts) proves the exits stay
// open once both farms are on; this one proves the farm accounts are checked, not merely forwarded, on every
// instruction that calls klend's V2 deposit / borrow / repay / withdraw, and that a debt farm alone works.
//
// Order (a reserve's farm can be switched on only once per validator run, so run this spec on its own validator):
//   1. an open position; no farm anywhere: every call carries Anchor's None in both slots;
//   2. the market owner switches on a DEBT farm on the USDC reserve only;
//   3. borrow and repay refuse None (FarmAccountMismatch), refuse another obligation's user state and an attacker's
//      account (FarmAccountMismatch), refuse a missing user state (FarmUserStateMissing), and go through with the
//      farm, its PDA and klend's permissionless init sent first; deposit and withdraw still take None, and refuse a
//      farm passed where the ZEC reserve has none;
//   4. the market owner switches on a COLLATERAL farm on the ZEC reserve;
//   5. deposit, withdraw, close_position and keeper_protect refuse None and a wrong user state by name, and work
//      (the deposit with no client-side init: the program creates the collateral farm's user state itself);
//   6. a second owner whose position was closed (klend closed the obligation) BEFORE the collateral farm was switched
//      on deposits again (its user-state PDA pre-funded by a griefer): the program re-creates the obligation AND the
//      farm user state, then withdraw works.
//
// Needs the FARM localnet (keyless; throwaway keys only):
//   MARKET_OWNER_FIXTURE=1 RPC_PORT=9300 FAUCET_PORT=9903 GOSSIP_PORT=8103 LEDGER=.anchor/test-ledger-farm \
//     FIXTURES=fixtures-farm PORT_RANGE=10500-10800 bash scripts/localnet.sh
//   ANCHOR_PROVIDER_URL=http://127.0.0.1:9300 ANCHOR_WALLET=fixtures-farm/local-wallet.json OILSKIN_FIXTURES=fixtures-farm \
//     npx ts-mocha -p ./tsconfig.json -t 1000000 --exit tests/farm.spec.ts
// On the stock localnet the market owner is Kamino's, so every case skips itself.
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
import { TOKEN_PROGRAM_ID, createAssociatedTokenAccountIdempotentInstruction, createMintToInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { expect } from "chai";
import { existsSync, readFileSync } from "node:fs";
import { KAMINO_ZCASH_MARKET, SOLANA_PROGRAMS, SOLANA_TOKENS, ladderBpsFor } from "@zyo/shared";
import { keepWebSocketWarm } from "./support/wsKeepalive";

const pk = (s: string) => new PublicKey(s);
const KLEND = pk(SOLANA_PROGRAMS.klend);
const FARMS = pk(SOLANA_PROGRAMS.farms);
const MARKET = pk(KAMINO_ZCASH_MARKET.lendingMarket);
const SCOPE_PRICES = pk(KAMINO_ZCASH_MARKET.scopeOraclePrices);
const R = KAMINO_ZCASH_MARKET.reserves;
const ZEC_RESERVE = pk(R.ZEC.address);
const USDC_RESERVE = pk(R.USDC.address);
const ZEC_MINT = pk(SOLANA_TOKENS.ZEC.mint);
const USDC_MINT = pk(SOLANA_TOKENS.USDC.mint);
/** klend-sdk 12.0.0 FARMS_GLOBAL_CONFIG_MAINNET (VERIFIED-SOLANA-FACTS Addendum 9 harness). */
const FARMS_GLOBAL_CONFIG = pk("6UodrBjL2ZreDy7QdR4YV1oxqMBjVYSEyrFpctqqwGwL");
/** klend-sdk 12.0.0 codegen: initFarmsForReserve and initObligationFarmsForReserve discriminators (Addendum 9). */
const DISC_INIT_FARMS_FOR_RESERVE = Buffer.from([218, 6, 62, 233, 1, 33, 232, 82]);
const DISC_INIT_OBLIGATION_FARMS = Buffer.from([136, 63, 15, 186, 211, 152, 168, 164]);
const MODE = { collateral: 0, debt: 1 } as const;
/** klend-sdk 12.0.0 SIZE_FARM_STATE. */
const SIZE_FARM_STATE = 8336;
const RESERVE_FARM_COLLATERAL = 64;
const RESERVE_FARM_DEBT = 96;
const ONE_ZEC = 100_000_000n;
const ONE_USDC = 1_000_000n;
const SCOPE_ENTRIES = [R.ZEC.scopePriceChain[0], R.ZEC.scopeTwapChain[0], R.USDC.scopePriceChain[0], R.USDC.scopeTwapChain[0]];
const keyFile = (p: string) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(p, "utf8"))));
const FIXTURES = process.env.OILSKIN_FIXTURES ?? "fixtures";
const NONE = { farmState: null, userState: null };
/** klend Obligation offsets (the red team's harness; owner-path.spec.ts reads the same). */
const OB = { bfAdjustedDebtSf: 2208, unhealthySf: 2256, deposit0Amount: 96 + 32, borrow0AmountSf: 1208 + 88 };
const SF = 1n << 60n;
const LT = 0.65;
const u128 = (b: Buffer, o: number) => b.readBigUInt64LE(o) + (b.readBigUInt64LE(o + 8) << 64n);

describe("RT-20261124-27 (localnet): the farm accounts are checked against the reserves, on every Kamino-touching instruction", function () {
  const provider = anchor.AnchorProvider.env();
  anchor.setProvider(provider);
  const program = anchor.workspace.Oilskin as Program<any>;
  const mockScope = new Program(require("../target/idl/mock_scope.json"), provider);
  const conn = provider.connection;
  let releaseWs: () => Promise<void> = async () => {};
  after(async () => releaseWs());

  const owner = Keypair.generate();
  const keeper = Keypair.generate();
  const accountOf = (w: PublicKey) => PublicKey.findProgramAddressSync([Buffer.from("account"), w.toBuffer()], program.programId)[0];
  const obligationOf = (a: PublicKey) =>
    PublicKey.findProgramAddressSync([Buffer.from([0]), Buffer.from([0]), a.toBuffer(), MARKET.toBuffer(), PublicKey.default.toBuffer(), PublicKey.default.toBuffer()], KLEND)[0];
  const metadataOf = (a: PublicKey) => PublicKey.findProgramAddressSync([Buffer.from("user_meta"), a.toBuffer()], KLEND)[0];
  const account = accountOf(owner.publicKey);
  const obligation = obligationOf(account);
  const grantPda = PublicKey.findProgramAddressSync([Buffer.from("grant"), account.toBuffer(), keeper.publicKey.toBuffer()], program.programId)[0];
  const [lma] = PublicKey.findProgramAddressSync([Buffer.from("lma"), MARKET.toBuffer()], KLEND);
  const ownerZec = getAssociatedTokenAddressSync(ZEC_MINT, owner.publicKey);
  const keeperUsdc = getAssociatedTokenAddressSync(USDC_MINT, keeper.publicKey);
  const keeperZec = getAssociatedTokenAddressSync(ZEC_MINT, keeper.publicKey);
  const accountZec = getAssociatedTokenAddressSync(ZEC_MINT, account, true);
  const accountUsdc = getAssociatedTokenAddressSync(USDC_MINT, account, true);
  const kamino = {
    klendProgram: KLEND, lendingMarket: MARKET, lendingMarketAuthority: lma,
    zecReserve: ZEC_RESERVE, usdcReserve: USDC_RESERVE, zecMint: ZEC_MINT, usdcMint: USDC_MINT,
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

  // ---- farms, read from the chain at call time
  const userStateOf = (farm: PublicKey, ob: PublicKey) => PublicKey.findProgramAddressSync([Buffer.from("user"), farm.toBuffer(), ob.toBuffer()], FARMS)[0];
  const farmOf = async (reserve: PublicKey, offset: number) => {
    const d = (await conn.getAccountInfo(reserve, "processed"))!.data; // the provider confirms at "processed"
    const f = new PublicKey(d.subarray(offset, offset + 32));
    return f.equals(PublicKey.default) ? null : f;
  };
  /** The right group for a reserve's farm: None, or the farm with THIS obligation's user state. */
  const group = async (reserve: PublicKey, offset: number) => {
    const f = await farmOf(reserve, offset);
    return f ? { farmState: f, userState: userStateOf(f, obligation) } : NONE;
  };
  const zecGroup = () => group(ZEC_RESERVE, RESERVE_FARM_COLLATERAL);
  const usdcGroup = () => group(USDC_RESERVE, RESERVE_FARM_DEBT);
  /** klend's permissionless init for this obligation's user state, when the reserve has a farm and it is missing. */
  const initsFor = async (payer: PublicKey, reserve: PublicKey, offset: number, mode: number): Promise<TransactionInstruction[]> => {
    const f = await farmOf(reserve, offset);
    if (!f) return [];
    const user = userStateOf(f, obligation);
    if (await conn.getAccountInfo(user, "processed")) return [];
    return [
      new TransactionInstruction({
        programId: KLEND,
        keys: [
          { pubkey: payer, isSigner: true, isWritable: true },
          { pubkey: account, isSigner: false, isWritable: false },
          { pubkey: obligation, isSigner: false, isWritable: true },
          { pubkey: lma, isSigner: false, isWritable: false },
          { pubkey: reserve, isSigner: false, isWritable: true },
          { pubkey: f, isSigner: false, isWritable: true },
          { pubkey: user, isSigner: false, isWritable: true },
          { pubkey: MARKET, isSigner: false, isWritable: false },
          { pubkey: FARMS, isSigner: false, isWritable: false },
          { pubkey: SYSVAR_RENT_PUBKEY, isSigner: false, isWritable: false },
          { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
        ],
        data: Buffer.concat([DISC_INIT_OBLIGATION_FARMS, Buffer.from([mode])]),
      }),
    ];
  };
  const usdcInits = (payer: PublicKey) => initsFor(payer, USDC_RESERVE, RESERVE_FARM_DEBT, MODE.debt);

  // ---- the program's calls, each with explicit farm groups (and any client-side inits, sent first)
  // as the fixed clients do: each missing user state's init in its own transaction, before the call
  const sendInits = async (inits: TransactionInstruction[], payer: Keypair) => {
    for (const ix of inits) await provider.sendAndConfirm(new Transaction().add(ix), [payer]);
  };
  const ownerCall = async (m: any, pre: TransactionInstruction[] = []) => {
    await sendInits(pre, owner);
    return m.preInstructions(cu).signers([owner]).rpc();
  };
  const deposit = (zecFarm: any, pre: TransactionInstruction[] = [], amount = ONE_ZEC) =>
    ownerCall(program.methods.deposit(new BN(amount.toString())).accounts({ owner: owner.publicKey, account, obligation, userMetadata: metadataOf(account), rent: SYSVAR_RENT_PUBKEY, systemProgram: SystemProgram.programId, ownerZec, accountZec, kamino, tokenProgram: TOKEN_PROGRAM_ID, zecFarm } as any), pre);
  const borrow = (usdcFarm: any, pre: TransactionInstruction[] = [], amount = 10n * ONE_USDC) =>
    ownerCall(program.methods.borrow(new BN(amount.toString()), new BN("18446744073709551615") /* no debt bound (RT-20261128-2) */).accounts({ owner: owner.publicKey, account, obligation, accountUsdc, kamino, usdcFarm } as any), pre);
  const repay = (usdcFarm: any, pre: TransactionInstruction[] = [], amount = ONE_USDC) =>
    ownerCall(program.methods.repay(new BN(amount.toString())).accounts({ owner: owner.publicKey, account, obligation, accountUsdc, kamino, usdcFarm } as any), pre);
  const withdraw = (zecFarm: any, pre: TransactionInstruction[] = [], amount = ONE_ZEC / 10n) =>
    ownerCall(program.methods.withdraw(new BN(amount.toString())).accounts({ owner: owner.publicKey, account, obligation, accountZec, kamino, zecFarm } as any), pre);
  const close = (zecFarm: any, usdcFarm: any, pre: TransactionInstruction[] = []) =>
    ownerCall(program.methods.closePosition().accounts({ owner: owner.publicKey, account, obligation, accountZec, accountUsdc, kamino, zecFarm, usdcFarm } as any), pre);
  // rung 1 (repay); the program accepts a keeper action only if it reaches the rung's disarm level or exhausts a
  // budget, so the success case repays what the keeper's planner would (enough to disarm), not a token amount
  const protect = async (zecFarm: any, usdcFarm: any, pre: TransactionInstruction[] = [], repayUsdc = ONE_USDC) => {
    await sendInits(pre, keeper);
    return program.methods
      .keeperProtect(1, new BN(repayUsdc.toString()), new BN(0), new BN(0))
      .accountsStrict({ keeper: keeper.publicKey, account, grant: grantPda, obligation, accountZec, accountUsdc, keeperUsdc, keeperZec, kamino, tokenProgram: TOKEN_PROGRAM_ID, zecFarm, usdcFarm } as any)
      .preInstructions(cu)
      .signers([keeper])
      .rpc();
  };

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
  };

  let marketOwner: Keypair;
  before(async function () {
    const marketOwnerFile = `${FIXTURES}/local-market-owner.json`;
    if (!existsSync(marketOwnerFile)) this.skip();
    marketOwner = keyFile(marketOwnerFile);
    const m = (await conn.getAccountInfo(MARKET, "confirmed"))?.data;
    if (!m || !new PublicKey(m.subarray(24, 56)).equals(marketOwner.publicKey)) this.skip();
    if ((await farmOf(ZEC_RESERVE, RESERVE_FARM_COLLATERAL)) || (await farmOf(USDC_RESERVE, RESERVE_FARM_DEBT))) this.skip(); // needs a fresh validator

    releaseWs = keepWebSocketWarm(conn);
    const zecAuthority = keyFile(`${FIXTURES}/local-mint-authority.json`);
    const usdcAuthority = keyFile(`${FIXTURES}/local-usdc-mint-authority.json`);
    for (const k of [owner, keeper, marketOwner]) await conn.confirmTransaction(await conn.requestAirdrop(k.publicKey, 20 * LAMPORTS_PER_SOL), "confirmed");
    await provider.sendAndConfirm(
      new Transaction().add(
        createAssociatedTokenAccountIdempotentInstruction(owner.publicKey, ownerZec, owner.publicKey, ZEC_MINT),
        createMintToInstruction(ZEC_MINT, ownerZec, zecAuthority.publicKey, 20n * ONE_ZEC),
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
    expect(await errCode(deposit(NONE, [], 10n * ONE_ZEC)), "deposit, no farm anywhere").to.equal("OK");
    await stamp();
    expect(await errCode(borrow(NONE, [], 2_000n * ONE_USDC)), "borrow, no farm anywhere").to.equal("OK");
    await provider.sendAndConfirm(new Transaction().add(createMintToInstruction(USDC_MINT, accountUsdc, usdcAuthority.publicKey, 500n * ONE_USDC)), [usdcAuthority]);
    const now = Math.floor(Date.now() / 1000);
    await program.methods
      .grant(keeper.publicKey, { expiryTs: new BN(now + 86400 * 7), periodSecs: new BN(86400), repayUsdcPerPeriod: new BN((5_000n * ONE_USDC).toString()), sellZecPerPeriod: new BN(0), maxSellSlippageBps: 200, allowedRungs: 0b1111 } as any)
      .accountsStrict({ owner: owner.publicKey, account, grant: grantPda, systemProgram: SystemProgram.programId } as any)
      .signers([owner])
      .rpc();
  });

  // ---- a second owner, closed before the collateral farm exists: the reopen case (there is no obligation for a
  // client-side init to name, so only the program's own init can create the farm user state)
  const owner2 = Keypair.generate();
  const account2 = accountOf(owner2.publicKey);
  const obligation2 = obligationOf(account2);
  const owner2Zec = getAssociatedTokenAddressSync(ZEC_MINT, owner2.publicKey);
  const account2Zec = getAssociatedTokenAddressSync(ZEC_MINT, account2, true);
  const account2Usdc = getAssociatedTokenAddressSync(USDC_MINT, account2, true);
  const deposit2 = (zecFarm: any, amount = ONE_ZEC) =>
    program.methods.deposit(new BN(amount.toString()))
      .accounts({ owner: owner2.publicKey, account: account2, obligation: obligation2, userMetadata: metadataOf(account2), rent: SYSVAR_RENT_PUBKEY, systemProgram: SystemProgram.programId, ownerZec: owner2Zec, accountZec: account2Zec, kamino, tokenProgram: TOKEN_PROGRAM_ID, zecFarm } as any)
      .preInstructions(cu).signers([owner2]).rpc();
  const withdraw2 = (zecFarm: any, amount = ONE_ZEC / 10n) =>
    program.methods.withdraw(new BN(amount.toString()))
      .accounts({ owner: owner2.publicKey, account: account2, obligation: obligation2, accountZec: account2Zec, kamino, zecFarm } as any)
      .preInstructions(cu).signers([owner2]).rpc();

  it("a second owner opens with no farm anywhere and closes; klend closes the emptied obligation", async () => {
    const zecAuthority = keyFile(`${FIXTURES}/local-mint-authority.json`);
    await conn.confirmTransaction(await conn.requestAirdrop(owner2.publicKey, 20 * LAMPORTS_PER_SOL), "confirmed");
    await provider.sendAndConfirm(
      new Transaction().add(
        createAssociatedTokenAccountIdempotentInstruction(owner2.publicKey, owner2Zec, owner2.publicKey, ZEC_MINT),
        createMintToInstruction(ZEC_MINT, owner2Zec, zecAuthority.publicKey, 5n * ONE_ZEC)
      ),
      [owner2, zecAuthority]
    );
    await program.methods
      .initAccount()
      .accountsStrict({
        owner: owner2.publicKey, account: account2, zecMint: ZEC_MINT, usdcMint: USDC_MINT, accountZec: account2Zec, accountUsdc: account2Usdc,
        userMetadata: metadataOf(account2), obligation: obligation2, lendingMarket: MARKET, klendProgram: KLEND,
        rent: SYSVAR_RENT_PUBKEY, systemProgram: SystemProgram.programId, tokenProgram: TOKEN_PROGRAM_ID,
        associatedTokenProgram: pk("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL"),
      } as any)
      .preInstructions(cu)
      .signers([owner2])
      .rpc();
    await stamp();
    expect(await errCode(deposit2(NONE)), "owner 2 deposits, no farm").to.equal("OK");
    await stamp();
    expect(
      await errCode(
        program.methods.closePosition()
          .accounts({ owner: owner2.publicKey, account: account2, obligation: obligation2, accountZec: account2Zec, accountUsdc: account2Usdc, kamino, zecFarm: NONE, usdcFarm: NONE } as any)
          .preInstructions(cu).signers([owner2]).rpc()
      ),
      "owner 2 closes, no farm"
    ).to.equal("OK");
    expect(await conn.getAccountInfo(obligation2, "processed"), "klend closed the emptied obligation").to.equal(null);
  });

  it("no farm: a farm passed where the reserve has none is refused by name (a client cannot substitute one)", async () => {
    const fake = Keypair.generate().publicKey;
    await stamp();
    expect(await errCode(repay({ farmState: fake, userState: userStateOf(fake, obligation) })), "repay with a farm the USDC reserve does not have").to.equal("FarmAccountMismatch");
    expect(await errCode(withdraw({ farmState: KLEND, userState: KLEND })), "klend's id is not 'none': only an empty slot is").to.equal("FarmAccountMismatch");
    expect(await errCode(repay(NONE)), "None works while there is no farm").to.equal("OK");
  });

  it("the market owner switches on a DEBT farm on the USDC reserve only", async () => {
    await initFarmsForReserve(marketOwner, USDC_RESERVE, MODE.debt);
    expect(await farmOf(USDC_RESERVE, RESERVE_FARM_DEBT), "the USDC reserve has a debt farm").to.not.equal(null);
    expect(await farmOf(ZEC_RESERVE, RESERVE_FARM_COLLATERAL), "the ZEC reserve still has none").to.equal(null);
  });

  it("debt farm alone: borrow and repay refuse None, a missing user state, another obligation's and an attacker's account — by name", async () => {
    const g = (await usdcGroup()) as { farmState: PublicKey; userState: PublicKey };
    await stamp();
    expect(await errCode(repay(NONE)), "repay with None while a debt farm is on").to.equal("FarmAccountMismatch");
    expect(await errCode(borrow(NONE)), "borrow with None while a debt farm is on").to.equal("FarmAccountMismatch");
    expect(await errCode(repay(g)), "repay before the user state exists").to.equal("FarmUserStateMissing");
    expect(await errCode(repay({ farmState: g.farmState, userState: userStateOf(g.farmState, Keypair.generate().publicKey) })), "another obligation's user state").to.equal("FarmAccountMismatch");
    expect(await errCode(repay({ farmState: g.farmState, userState: Keypair.generate().publicKey })), "an attacker's account in the user slot").to.equal("FarmAccountMismatch");
    expect(await errCode(close(NONE, NONE)), "close with None while a debt farm is on").to.equal("FarmAccountMismatch");
    expect(await errCode(protect(NONE, NONE)), "keeper_protect with None while a debt farm is on").to.equal("FarmAccountMismatch");
  });

  it("debt farm alone: repay and borrow go through with the farm, its PDA and klend's init sent first; deposit and withdraw still take None", async () => {
    await stamp();
    expect(await errCode(repay(await usdcGroup(), await usdcInits(owner.publicKey))), "repay with the debt farm (its user state created first, in its own tx)").to.equal("OK");
    await stamp();
    expect(await errCode(borrow(await usdcGroup(), await usdcInits(owner.publicKey))), "borrow with the debt farm").to.equal("OK");
    await stamp();
    expect(await errCode(deposit(NONE)), "deposit: the ZEC reserve has no collateral farm").to.equal("OK");
    await stamp();
    expect(await errCode(withdraw(NONE)), "withdraw: the ZEC reserve has no collateral farm").to.equal("OK");
  });

  it("the market owner switches on a COLLATERAL farm on the ZEC reserve too", async () => {
    await initFarmsForReserve(marketOwner, ZEC_RESERVE, MODE.collateral);
    expect(await farmOf(ZEC_RESERVE, RESERVE_FARM_COLLATERAL), "the ZEC reserve has a collateral farm").to.not.equal(null);
  });

  it("both farms: deposit, withdraw, close and keeper_protect refuse None and a wrong user state by name", async () => {
    const z = (await zecGroup()) as { farmState: PublicKey; userState: PublicKey };
    const u = await usdcGroup();
    await stamp();
    expect(await errCode(deposit(NONE)), "deposit with None").to.equal("FarmAccountMismatch");
    expect(await errCode(withdraw(NONE)), "withdraw with None").to.equal("FarmAccountMismatch");
    expect(await errCode(withdraw(z)), "withdraw before the collateral user state exists").to.equal("FarmUserStateMissing");
    expect(await errCode(withdraw({ farmState: (u as any).farmState, userState: (u as any).userState })), "the debt farm in the collateral slot").to.equal("FarmAccountMismatch");
    expect(await errCode(close(NONE, u)), "close with None in the collateral slot").to.equal("FarmAccountMismatch");
    expect(await errCode(protect({ farmState: z.farmState, userState: userStateOf(z.farmState, Keypair.generate().publicKey) }, u)), "keeper_protect with another obligation's collateral user state").to.equal("FarmAccountMismatch");
  });

  it("both farms: deposit, withdraw and the keeper's repay rung go through; close repays everything and brings the ZEC home", async () => {
    await stamp();
    const z = (await zecGroup()) as { farmState: PublicKey; userState: PublicKey };
    expect(await conn.getAccountInfo(z.userState, "processed"), "no collateral user state yet").to.equal(null);
    expect(await errCode(deposit(z)), "deposit with the collateral farm and NO client init: the program creates the user state").to.equal("OK");
    expect((await conn.getAccountInfo(z.userState, "processed"))?.owner.toBase58(), "the user state exists, owned by Kamino Farms").to.equal(FARMS.toBase58());
    await stamp();
    expect(await errCode(withdraw(await zecGroup())), "withdraw with the collateral farm").to.equal("OK");
    // back to about the red team's position (~8.8 ZEC), so the rung-midpoint price stays inside klend's price checks
    await stamp();
    expect(await errCode(withdraw(await zecGroup(), [], 3n * ONE_ZEC)), "withdraw 3 ZEC with the collateral farm").to.equal("OK");
    // the keeper's repay rung: the price at the midpoint of the repay and derisk rungs (as the red team's spec does),
    // then a repay derived to reach the repay rung's disarm level (+1 %), as the keeper's planner would size it
    const l = ladderBpsFor(Number((await program.account.userAccount.fetch(account)).entryHfBps));
    const repayRung = l[1]!, deriskRung = l[2]!;
    const ob = await readObligation();
    const debtUsd = Number(ob.usdcDebt) / 1e6;
    const price = (((repayRung.hfBps + deriskRung.hfBps) / 2 / 10_000) * debtUsd) / ((Number(ob.deposited) / 1e8) * LT);
    await setZecPrice(price);
    const disarm = repayRung.disarmHfBps / 10_000;
    const need = Math.max(0, debtUsd - ((Number(ob.deposited) / 1e8) * price * LT) / disarm) * 1.01;
    expect(await errCode(protect(await zecGroup(), await usdcGroup(), [], BigInt(Math.ceil(need * 1e6)))), "keeper_protect's repay with both farms").to.equal("OK");
    expect((await readObligation()).hf >= disarm, "the keeper's repay reached the rung's disarm level").to.equal(true);
    await setZecPrice(1000);
    expect(await errCode(close(await zecGroup(), await usdcGroup())), "close_position with both farms").to.equal("OK");
    const acct = await conn.getTokenAccountBalance(accountZec);
    expect(BigInt(acct.value.amount) >= 10n * ONE_ZEC, "the collateral is back in the Account").to.equal(true);
  });

  it("reopen: the second owner, closed before the collateral farm existed, deposits again — the program re-creates the obligation and the farm user state; withdraw works", async () => {
    const f = (await farmOf(ZEC_RESERVE, RESERVE_FARM_COLLATERAL))!;
    const g = { farmState: f, userState: userStateOf(f, obligation2) };
    expect(await conn.getAccountInfo(obligation2, "processed"), "still closed").to.equal(null);
    expect(await conn.getAccountInfo(g.userState, "processed"), "no user state: no obligation existed to create it against").to.equal(null);
    await stamp();
    expect(await errCode(deposit2(NONE)), "None while a collateral farm is on").to.equal("FarmAccountMismatch");
    // a griefer pre-funds the user-state PDA (a plain system account with lamports): the create must still go through
    await provider.sendAndConfirm(new Transaction().add(SystemProgram.transfer({ fromPubkey: provider.wallet.publicKey, toPubkey: g.userState, lamports: LAMPORTS_PER_SOL / 100 })));
    expect((await conn.getAccountInfo(g.userState, "processed"))?.owner.toBase58(), "pre-funded: a system account").to.equal(SystemProgram.programId.toBase58());
    expect(await errCode(deposit2(g)), "reopen deposit with the farm, no client init, the PDA pre-funded").to.equal("OK");
    expect((await conn.getAccountInfo(obligation2, "processed"))?.owner.toBase58(), "the obligation is back, klend's").to.equal(KLEND.toBase58());
    expect((await conn.getAccountInfo(g.userState, "processed"))?.owner.toBase58(), "the user state exists, owned by Kamino Farms").to.equal(FARMS.toBase58());
    await stamp();
    expect(await errCode(withdraw2(g)), "withdraw after the reopen, with the collateral farm").to.equal("OK");
  });
});
