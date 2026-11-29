// Red team on localnet (2026-11-21): concrete attacks on the Oilskin program, each asserted REFUSED by name.
// farm groups added as None per red team 2026-11-26 (IDL change for RT-20261124-27); no other change
// Self-contained: its own victim owner, keeper, a second ("attacker") owner with an Account of its own, a third
// party whose USDC the keeper is merely a delegate of, and a second keeper with a narrower grant. The harness is
// ladder.spec.ts's (Scope mock at Scope's id, fixtures via OILSKIN_FIXTURES, stamp()/setZecPrice, errCode) and,
// for the burn cases, crosschain.spec.ts's lookup table. Every attack call uses `accountsStrict`, so Anchor's
// client-side resolver cannot quietly replace a substituted account with the canonical one.
//
// Run: `bash scripts/localnet.sh` up, then `anchor test --skip-build --skip-local-validator tests/redteam.spec.ts`
// (or `npx ts-mocha -p ./tsconfig.json -t 1000000 --exit tests/redteam.spec.ts`).
// The "absurd period" grant case needs the 2026-11-21 grant.rs fix (period_secs ≤ i64::MAX); before it the grant
// is accepted and the budget resets on every call (see state.rs tests).
import * as anchor from "@anchor-lang/core";
import { BN, Program } from "@anchor-lang/core";
import {
  AddressLookupTableProgram,
  ComputeBudgetProgram,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SystemProgram,
  SYSVAR_INSTRUCTIONS_PUBKEY,
  SYSVAR_RENT_PUBKEY,
  Transaction,
  TransactionMessage,
  VersionedTransaction,
  type AddressLookupTableAccount,
} from "@solana/web3.js";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  createApproveInstruction,
  createAssociatedTokenAccountIdempotentInstruction,
  createInitializeAccount3Instruction,
  createMintToInstruction,
  createTransferInstruction,
  getAccount,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { expect } from "chai";
import { readFileSync } from "node:fs";
import { CCTP_V2_SOLANA, KAMINO_ZCASH_MARKET, SOLANA_PROGRAMS, SOLANA_TOKENS, evmAddressToBytes32, ladderBpsFor, rungById, type HfRung } from "@zyo/shared";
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
const TMM = pk(CCTP_V2_SOLANA.programs.tokenMessengerMinterV2);
const MT = pk(CCTP_V2_SOLANA.programs.messageTransmitterV2);
const ONE_ZEC = 100_000_000n;
const ONE_USDC = 1_000_000n;
const SCOPE_ENTRIES = [R.ZEC.scopePriceChain[0], R.ZEC.scopeTwapChain[0], R.USDC.scopePriceChain[0], R.USDC.scopeTwapChain[0]];
const OB = { depositedValueSf: 1192, bfAdjustedDebtSf: 2208, unhealthySf: 2256, deposit0Amount: 96 + 32, borrow0AmountSf: 1208 + 88 };
const SF = 1n << 60n;
const u128 = (b: Buffer, o: number) => b.readBigUInt64LE(o) + (b.readBigUInt64LE(o + 8) << 64n);
const keyFile = (p: string) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(p, "utf8"))));
const FIXTURES = process.env.OILSKIN_FIXTURES ?? "fixtures";
const RUNG = { warn: 0, repay: 1, derisk: 2, emergency: 3 } as const;
/** The cloned ZEC reserve's LT and LTV cap (VERIFIED-SOLANA-FACTS.md); the program reads both from the reserve. */
const LT = 0.65;
const KAMINO_LTV_CAP = 0.4;
const SLIPPAGE_BPS = 200;
const HEADROOM = 1.02;
const BASE_ACCOUNT = "0x1646587E543bC2f63137bAa86F8598E1274aED78";
/** Anchor's names for a token / associated-token constraint refusal (which one fires first depends on Anchor's check order). */
// A mutable account named twice is refused by Anchor before the token constraints are reached; that is a refusal too.
const ATA_REFUSALS = ["ConstraintAssociated", "ConstraintTokenOwner", "ConstraintTokenMint", "ConstraintAssociatedTokenTokenProgram", "ConstraintDuplicateMutableAccount"];
const TOKEN_REFUSALS = ["ConstraintTokenOwner", "ConstraintTokenMint", "ConstraintDuplicateMutableAccount"];

describe("red team (localnet): account substitution, authority, budgets, the S-PA fix, the burn", () => {
  const provider = anchor.AnchorProvider.env();
  anchor.setProvider(provider);
  const program = anchor.workspace.Oilskin as Program<Oilskin>;
  const mockScope = new Program(require("../target/idl/mock_scope.json"), provider);
  const conn = provider.connection;
  let releaseWs: () => Promise<void> = async () => {};
  after(async () => releaseWs());

  const owner = Keypair.generate();
  const keeper = Keypair.generate();
  const keeper2 = Keypair.generate(); // a second keeper whose grant names the repay rung only
  const attacker = Keypair.generate(); // owns an Oilskin Account of its own and grants `keeper` on it
  const thirdParty = Keypair.generate(); // holds USDC and makes `keeper` its SPL delegate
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
  const grant2Pda = grantOf(account, keeper2.publicKey);
  const attackerAccount = accountOf(attacker.publicKey);
  const attackerObligation = obligationOf(attackerAccount);
  const attackerGrantForKeeper = grantOf(attackerAccount, keeper.publicKey);
  const [lma] = PublicKey.findProgramAddressSync([Buffer.from("lma"), MARKET.toBuffer()], KLEND);
  const ownerZec = getAssociatedTokenAddressSync(ZEC_MINT, owner.publicKey);
  const keeperZec = getAssociatedTokenAddressSync(ZEC_MINT, keeper.publicKey);
  // RT-20261124-19: keeper_protect names the ZEC account a sale pays the keeper into. A SECOND keeper-owned ZEC token
  // account (not the ATA), so the cases that substitute `keeperZec` into another slot meet the constraint they test,
  // not Anchor's duplicate-mutable-account check.
  const keeperZecSink = Keypair.generate();
  const keeperUsdc = getAssociatedTokenAddressSync(USDC_MINT, keeper.publicKey);
  /** keeper_protect names the SIGNING keeper's own USDC account, so the second keeper needs one of its own. */
  const keeper2Usdc = getAssociatedTokenAddressSync(USDC_MINT, keeper2.publicKey);
  const keeper2Zec = getAssociatedTokenAddressSync(ZEC_MINT, keeper2.publicKey);
  const thirdPartyUsdc = getAssociatedTokenAddressSync(USDC_MINT, thirdParty.publicKey);
  const accountZec = getAssociatedTokenAddressSync(ZEC_MINT, account, true);
  const accountUsdc = getAssociatedTokenAddressSync(USDC_MINT, account, true);
  const attackerAccountUsdc = getAssociatedTokenAddressSync(USDC_MINT, attackerAccount, true);
  const attackerAccountZec = getAssociatedTokenAddressSync(ZEC_MINT, attackerAccount, true);
  const [denylist] = PublicKey.findProgramAddressSync([Buffer.from(CCTP_V2_SOLANA.seeds.denylistAccount), account.toBuffer()], TMM);
  const [attackerDenylist] = PublicKey.findProgramAddressSync([Buffer.from(CCTP_V2_SOLANA.seeds.denylistAccount), attackerAccount.toBuffer()], TMM);
  const [eventAuthority] = PublicKey.findProgramAddressSync([Buffer.from(CCTP_V2_SOLANA.seeds.eventAuthority)], TMM);

  const kamino = {
    klendProgram: KLEND, lendingMarket: MARKET, lendingMarketAuthority: lma,
    zecReserve: pk(R.ZEC.address), usdcReserve: pk(R.USDC.address), zecMint: ZEC_MINT, usdcMint: USDC_MINT,
    zecLiquiditySupply: pk(R.ZEC.liquiditySupplyVault), zecCollateralMint: pk(R.ZEC.collateralMint), zecCollateralSupply: pk(R.ZEC.collateralSupplyVault),
    usdcLiquiditySupply: pk(R.USDC.liquiditySupplyVault), usdcFeeVault: pk(R.USDC.liquidityFeeVault),
    scopePrices: SCOPE_PRICES, farmsProgram: FARMS, instructionsSysvar: SYSVAR_INSTRUCTIONS_PUBKEY, tokenProgram: TOKEN_PROGRAM_ID,
  };
  const cctp = {
    tokenMessengerMinterProgram: TMM,
    messageTransmitterProgram: MT,
    senderAuthorityPda: pk(CCTP_V2_SOLANA.pdas.senderAuthority),
    denylistAccount: denylist,
    messageTransmitter: pk(CCTP_V2_SOLANA.pdas.messageTransmitter),
    tokenMessenger: pk(CCTP_V2_SOLANA.pdas.tokenMessenger),
    remoteTokenMessenger: pk(CCTP_V2_SOLANA.pdas.remoteTokenMessengerBase),
    tokenMinter: pk(CCTP_V2_SOLANA.pdas.tokenMinter),
    localToken: pk(CCTP_V2_SOLANA.pdas.localTokenUsdc),
    usdcMint: USDC_MINT,
    eventAuthority,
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
      return text.match(/Error Code: (\w+)/)?.[1] ?? text.slice(0, 300);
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

  /** The canonical keeper_protect account set; each attack overrides one or two entries. */
  const protectAccounts = (o: Record<string, unknown> = {}, k: Record<string, unknown> = {}) => ({
    keeper: keeper.publicKey, account, grant: grantPda, obligation, accountZec, accountUsdc, keeperUsdc, keeperZec: keeperZecSink.publicKey,
    kamino: { ...kamino, ...k }, tokenProgram: TOKEN_PROGRAM_ID, zecFarm: { farmState: null, userState: null }, usdcFarm: { farmState: null, userState: null }, ...o,
  });
  const protect = (rung: number, repay: bigint, sell: bigint, pay: bigint, o: Record<string, unknown> = {}, k: Record<string, unknown> = {}, signer: Keypair = keeper, pre: anchor.web3.TransactionInstruction[] = []) =>
    program.methods
      .keeperProtect(rung, new BN(repay.toString()), new BN(sell.toString()), new BN(pay.toString()))
      .accountsStrict(protectAccounts({ keeper: signer.publicKey, ...o }, k) as any)
      .preInstructions([...cu, ...pre])
      .signers([signer])
      .rpc();
  const grantArgs = (over: Record<string, unknown> = {}) => {
    const now = Math.floor(Date.now() / 1000);
    return {
      expiryTs: new BN(now + 86400 * 7), periodSecs: new BN(86400), repayUsdcPerPeriod: new BN((5_000n * ONE_USDC).toString()),
      sellZecPerPeriod: new BN((5n * ONE_ZEC).toString()), maxSellSlippageBps: SLIPPAGE_BPS, allowedRungs: 0b1111, ...over,
    };
  };
  const grantTx = (signer: Keypair, acct: PublicKey, k: PublicKey, args: Record<string, unknown>) =>
    program.methods.grant(k, args as any).accountsStrict({ owner: signer.publicKey, account: acct, grant: grantOf(acct, k), systemProgram: SystemProgram.programId } as any).signers([signer]).rpc();
  const initAccountTx = (signer: Keypair, acct: PublicKey) =>
    program.methods
      .initAccount()
      .accountsStrict({
        owner: signer.publicKey, account: acct, zecMint: ZEC_MINT, usdcMint: USDC_MINT,
        accountZec: getAssociatedTokenAddressSync(ZEC_MINT, acct, true), accountUsdc: getAssociatedTokenAddressSync(USDC_MINT, acct, true),
        userMetadata: metadataOf(acct), obligation: obligationOf(acct), lendingMarket: MARKET, klendProgram: KLEND,
        rent: SYSVAR_RENT_PUBKEY, systemProgram: SystemProgram.programId, tokenProgram: TOKEN_PROGRAM_ID, associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
      } as any)
      .preInstructions(cu)
      .signers([signer])
      .rpc();

  // The burn needs a lookup table (crosschain.spec.ts): build one over the static keys.
  let alt: AddressLookupTableAccount;
  const createAlt = async () => {
    const slot = await conn.getSlot("finalized");
    const [createIx, address] = AddressLookupTableProgram.createLookupTable({ authority: owner.publicKey, payer: owner.publicKey, recentSlot: slot });
    const addresses = [...new Map([...Object.values(kamino), ...Object.values(cctp), SystemProgram.programId, obligation, accountUsdc, account].map((k) => [k.toBase58(), k])).values()];
    await provider.sendAndConfirm(new Transaction().add(createIx), [owner]);
    for (let i = 0; i < addresses.length; i += 12) {
      const extendIx = AddressLookupTableProgram.extendLookupTable({ lookupTable: address, authority: owner.publicKey, payer: owner.publicKey, addresses: addresses.slice(i, i + 12) });
      await provider.sendAndConfirm(new Transaction().add(extendIx), [owner]);
    }
    for (let i = 0; i < 40; i++) {
      const res = await conn.getAddressLookupTable(address, { commitment: "confirmed" });
      if (res.value && res.value.state.addresses.length === addresses.length) {
        alt = res.value;
        break;
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    expect(alt, "the lookup table came back with every address").to.not.equal(undefined);
    await new Promise((r) => setTimeout(r, 1500));
  };
  const burn = async (amount: bigint, signer: Keypair = owner, o: Record<string, unknown> = {}, c: Record<string, unknown> = {}) => {
    const eventData = Keypair.generate();
    const ix = await program.methods
      .depositForBurn(new BN(amount.toString()), new BN(0), 2000)
      .accountsStrict({ owner: signer.publicKey, account, obligation, accountUsdc, kamino, cctp: { ...cctp, ...c }, messageSentEventData: eventData.publicKey, systemProgram: SystemProgram.programId, ...o } as any)
      .instruction();
    const { blockhash } = await conn.getLatestBlockhash("confirmed");
    const msg = new TransactionMessage({ payerKey: signer.publicKey, recentBlockhash: blockhash, instructions: [...cu, ix] }).compileToV0Message([alt]);
    const tx = new VersionedTransaction(msg);
    tx.sign([signer, eventData]);
    const sig = await conn.sendTransaction(tx, { skipPreflight: false });
    await conn.confirmTransaction(sig, "confirmed");
  };

  let ladder = { warn: rungById("warn"), repay: rungById("repay"), derisk: rungById("derisk"), emergency: rungById("emergency") };

  before(async () => {
    releaseWs = keepWebSocketWarm(conn);
    for (const k of [owner, keeper, keeper2, attacker, thirdParty]) {
      const sig = await conn.requestAirdrop(k.publicKey, 20 * LAMPORTS_PER_SOL);
      await conn.confirmTransaction(sig, "confirmed");
    }
    const tx = new Transaction().add(
      createAssociatedTokenAccountIdempotentInstruction(owner.publicKey, ownerZec, owner.publicKey, ZEC_MINT),
      createMintToInstruction(ZEC_MINT, ownerZec, zecAuthority.publicKey, 11n * ONE_ZEC),
      createAssociatedTokenAccountIdempotentInstruction(keeper.publicKey, keeperUsdc, keeper.publicKey, USDC_MINT),
      createAssociatedTokenAccountIdempotentInstruction(keeper.publicKey, keeper2Usdc, keeper2.publicKey, USDC_MINT),
      createAssociatedTokenAccountIdempotentInstruction(keeper.publicKey, keeper2Zec, keeper2.publicKey, ZEC_MINT),
      createMintToInstruction(USDC_MINT, keeperUsdc, usdcAuthority.publicKey, 10_000n * ONE_USDC),
      createAssociatedTokenAccountIdempotentInstruction(keeper.publicKey, keeperZec, keeper.publicKey, ZEC_MINT),
      createAssociatedTokenAccountIdempotentInstruction(thirdParty.publicKey, thirdPartyUsdc, thirdParty.publicKey, USDC_MINT),
      createMintToInstruction(USDC_MINT, thirdPartyUsdc, usdcAuthority.publicKey, 10_000n * ONE_USDC),
      // the third party makes the keeper its delegate: a token account the keeper CONTROLS but does not OWN
      createApproveInstruction(thirdPartyUsdc, keeper.publicKey, thirdParty.publicKey, 10_000n * ONE_USDC)
    );
    await provider.sendAndConfirm(tx, [owner, keeper, thirdParty, zecAuthority, usdcAuthority]);
    await provider.sendAndConfirm(
      new Transaction().add(
        SystemProgram.createAccount({ fromPubkey: keeper.publicKey, newAccountPubkey: keeperZecSink.publicKey, lamports: await conn.getMinimumBalanceForRentExemption(165), space: 165, programId: TOKEN_PROGRAM_ID }),
        createInitializeAccount3Instruction(keeperZecSink.publicKey, ZEC_MINT, keeper.publicKey)
      ),
      [keeper, keeperZecSink]
    );
    await setZecPrice(1000);
    await initAccountTx(owner, account);
    await initAccountTx(attacker, attackerAccount);
    await stamp();
    await program.methods.deposit(new BN((10n * ONE_ZEC).toString())).accounts({ zecFarm: { farmState: null, userState: null }, owner: owner.publicKey, account, obligation, userMetadata: metadataOf(account), rent: SYSVAR_RENT_PUBKEY, systemProgram: SystemProgram.programId, ownerZec, accountZec, kamino, tokenProgram: TOKEN_PROGRAM_ID } as any).preInstructions(cu).signers([owner]).rpc();
    await stamp();
    await program.methods.borrow(new BN((3_990n * ONE_USDC).toString()), new BN("18446744073709551615") /* no debt bound (RT-20261128-2) */).accounts({ usdcFarm: { farmState: null, userState: null }, owner: owner.publicKey, account, obligation, accountUsdc, kamino } as any).preInstructions(cu).signers([owner]).rpc();
    const recorded = Number((await program.account.userAccount.fetch(account)).entryHfBps);
    const l = ladderBpsFor(recorded);
    const asRung = (i: number): HfRung => ({ ...rungById(l[i].id), hf: l[i].hfBps / 10_000, disarmHf: l[i].disarmHfBps / 10_000 });
    ladder = { warn: asRung(0), repay: asRung(1), derisk: asRung(2), emergency: asRung(3) };
    await grantTx(owner, account, keeper.publicKey, grantArgs());
    await grantTx(owner, account, keeper2.publicKey, grantArgs({ allowedRungs: 0b0010 }));
    // The attacker grants the SAME keeper on its own Account: a real grant PDA the keeper could try to reuse.
    await grantTx(attacker, attackerAccount, keeper.publicKey, grantArgs());
  });

  // ------------------------------------------------------------ keeper_protect: account substitution

  it("a stranger signing with the real keeper's grant PDA is refused (grant seeds bind the signer)", async () => {
    const stranger = Keypair.generate();
    await conn.confirmTransaction(await conn.requestAirdrop(stranger.publicKey, LAMPORTS_PER_SOL), "confirmed");
    expect(await errCode(protect(RUNG.repay, 1n, 0n, 0n, { keeperUsdc }, {}, stranger))).to.be.oneOf(["ConstraintSeeds", "ConstraintTokenOwner"]);
  });

  it("the keeper cannot use the grant another owner gave it on the victim's Account", async () => {
    expect(await errCode(protect(RUNG.repay, 1n, 0n, 0n, { grant: attackerGrantForKeeper }))).to.equal("ConstraintSeeds");
  });

  it("the keeper cannot pair the victim's grant with the attacker's Account", async () => {
    expect(await errCode(protect(RUNG.repay, 1n, 0n, 0n, { account: attackerAccount }))).to.equal("ConstraintSeeds");
  });

  it("another Account's obligation (klend-owned, right layout, wrong key) is refused by name", async () => {
    expect(await errCode(protect(RUNG.repay, 1n, 0n, 0n, { obligation: attackerObligation }))).to.equal("WrongKaminoAccount");
  });

  it("an obligation-shaped account not owned by klend is refused", async () => {
    expect(await errCode(protect(RUNG.repay, 1n, 0n, 0n, { obligation: Keypair.generate().publicKey }))).to.be.oneOf(["ConstraintOwner", "AccountNotInitialized", "WrongKaminoAccount"]);
  });

  it("S-PA: keeper_usdc = the Account's OWN USDC ATA (paying the owner with the owner's money) is refused", async () => {
    expect(await errCode(protect(RUNG.derisk, 100n * ONE_USDC, ONE_ZEC, 100n * ONE_USDC, { keeperUsdc: accountUsdc }))).to.be.oneOf(TOKEN_REFUSALS);
  });

  it("S-PA: keeper_usdc = another Oilskin Account's USDC ATA is refused", async () => {
    expect(await errCode(protect(RUNG.derisk, 100n * ONE_USDC, ONE_ZEC, 100n * ONE_USDC, { keeperUsdc: attackerAccountUsdc }))).to.be.oneOf(TOKEN_REFUSALS);
  });

  it("S-PA: keeper_usdc = a third party's USDC the keeper is only the SPL delegate of is refused (authority = owner field, not delegate)", async () => {
    expect((await getAccount(conn, thirdPartyUsdc)).delegate?.equals(keeper.publicKey)).to.equal(true);
    expect(await errCode(protect(RUNG.derisk, 100n * ONE_USDC, ONE_ZEC, 100n * ONE_USDC, { keeperUsdc: thirdPartyUsdc }))).to.equal("ConstraintTokenOwner");
  });

  it("S-PA: keeper_usdc of the wrong mint (the keeper's own ZEC account) is refused", async () => {
    expect(await errCode(protect(RUNG.derisk, 100n * ONE_USDC, ONE_ZEC, 100n * ONE_USDC, { keeperUsdc: keeperZec }))).to.be.oneOf(TOKEN_REFUSALS);
  });

  it("collateral cannot be redirected: account_zec = the keeper's ZEC account is refused", async () => {
    expect(await errCode(protect(RUNG.derisk, 100n * ONE_USDC, ONE_ZEC, 100n * ONE_USDC, { accountZec: keeperZec }))).to.be.oneOf(ATA_REFUSALS);
  });

  it("mint confusion: account_zec = the Account's USDC ATA (and vice versa) is refused", async () => {
    expect(await errCode(protect(RUNG.repay, 1n, 0n, 0n, { accountZec: accountUsdc }))).to.be.oneOf(ATA_REFUSALS);
    expect(await errCode(protect(RUNG.repay, 1n, 0n, 0n, { accountUsdc: accountZec }))).to.be.oneOf(ATA_REFUSALS);
  });

  it("the repay source cannot be swapped: account_usdc = the keeper's or the attacker Account's USDC is refused", async () => {
    expect(await errCode(protect(RUNG.repay, 1n, 0n, 0n, { accountUsdc: keeperUsdc }))).to.be.oneOf(ATA_REFUSALS);
    expect(await errCode(protect(RUNG.repay, 1n, 0n, 0n, { accountUsdc: attackerAccountUsdc }))).to.be.oneOf(ATA_REFUSALS);
  });

  it("CPI targets are pinned: a spoofed klend, farms, token program or market authority is refused", async () => {
    expect(await errCode(protect(RUNG.repay, 1n, 0n, 0n, {}, { klendProgram: TOKEN_PROGRAM_ID }))).to.equal("ConstraintAddress");
    expect(await errCode(protect(RUNG.repay, 1n, 0n, 0n, {}, { farmsProgram: KLEND }))).to.equal("ConstraintAddress");
    expect(await errCode(protect(RUNG.repay, 1n, 0n, 0n, { tokenProgram: TOKEN_2022_PROGRAM_ID }))).to.equal("InvalidProgramId");
    expect(await errCode(protect(RUNG.repay, 1n, 0n, 0n, {}, { tokenProgram: TOKEN_2022_PROGRAM_ID }))).to.equal("InvalidProgramId");
    expect(await errCode(protect(RUNG.repay, 1n, 0n, 0n, {}, { lendingMarketAuthority: Keypair.generate().publicKey }))).to.equal("ConstraintSeeds");
  });

  it("oracle, reserve, vault and sysvar spoofing is refused by address", async () => {
    const fakeScope = Keypair.generate().publicKey;
    // RT-20261127-2 (founder-approved 2026-11-27): the Scope slot is no longer address-pinned — the reserves name
    // their oracles — so a fake feed is refused by the program's own rule, by name, instead of Anchor's pin.
    expect(await errCode(protect(RUNG.repay, 1n, 0n, 0n, {}, { scopePrices: fakeScope }))).to.equal("OracleAccountMissing");
    expect(await errCode(protect(RUNG.repay, 1n, 0n, 0n, {}, { zecReserve: pk(R.USDC.address) }))).to.equal("ConstraintAddress");
    expect(await errCode(protect(RUNG.repay, 1n, 0n, 0n, {}, { zecLiquiditySupply: keeperZec }))).to.equal("ConstraintAddress");
    expect(await errCode(protect(RUNG.repay, 1n, 0n, 0n, {}, { usdcLiquiditySupply: keeperUsdc }))).to.equal("ConstraintAddress");
    expect(await errCode(protect(RUNG.repay, 1n, 0n, 0n, {}, { instructionsSysvar: SYSVAR_RENT_PUBKEY }))).to.equal("ConstraintAddress");
    expect(await errCode(protect(RUNG.repay, 1n, 0n, 0n, {}, { zecMint: USDC_MINT }))).to.equal("ConstraintAddress");
  });

  // ------------------------------------------------------------ keeper_protect: argument abuse (all refused before any CPI)

  it("argument abuse is refused by name: unknown rung ids, warn, zero action, misused payments, budgets", async () => {
    expect(await errCode(protect(4, 1n, 0n, 0n))).to.equal("UnknownRung");
    expect(await errCode(protect(255, 1n, 0n, 0n))).to.equal("UnknownRung");
    expect(await errCode(protect(RUNG.warn, 1n, 0n, 0n))).to.equal("RungIsNotifyOnly");
    expect(await errCode(protect(RUNG.repay, 0n, 0n, 0n))).to.equal("ZeroAmount");
    expect(await errCode(protect(RUNG.repay, 10n, 0n, 1n)), "a payment without a sale").to.equal("KeeperPaymentMisused");
    expect(await errCode(protect(RUNG.derisk, 10n, ONE_ZEC, 11n)), "a payment larger than the repay").to.equal("KeeperPaymentMisused");
    expect(await errCode(protect(RUNG.derisk, 0n, 6n * ONE_ZEC, 0n)), "6 ZEC against a 5 ZEC period").to.equal("SellBudgetExceeded");
    expect(await errCode(protect(RUNG.derisk, 5_000n * ONE_USDC + 1n, 0n, 0n))).to.equal("RepayBudgetExceeded");
    expect(await errCode(protect(RUNG.derisk, 1n, 0n, 0n, { grant: grant2Pda, keeperUsdc: keeper2Usdc, keeperZec: keeper2Zec }, {}, keeper2)), "keeper2 is granted repay only").to.equal("RungNotAllowed");
  });

  it("the keeper cannot pull the Account's ZEC with a plain SPL transfer: it holds no delegation until a paid sale", async () => {
    await provider.sendAndConfirm(new Transaction().add(createTransferInstruction(ownerZec, accountZec, owner.publicKey, ONE_ZEC)), [owner]);
    const pull = new Transaction().add(createTransferInstruction(accountZec, keeperZec, keeper.publicKey, 1n));
    expect(await errCode(provider.sendAndConfirm(pull, [keeper]))).to.not.equal("OK");
    // hand the unit back so the Account holds nothing idle in ZEC for later cases
    await program.methods.transferOut(new BN(ONE_ZEC.toString())).accountsStrict({ owner: owner.publicKey, account, mint: ZEC_MINT, accountToken: accountZec, ownerToken: ownerZec, tokenProgram: TOKEN_PROGRAM_ID, associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID, systemProgram: SystemProgram.programId } as any).signers([owner]).rpc();
  });

  // ------------------------------------------------------------ owner-only instructions, signed by someone else

  it("owner-only instructions signed by the keeper are refused: transfer_out, revoke_all, grant (raising its own budget), set_base_account, init over the victim", async () => {
    const asKeeper = { owner: keeper.publicKey, account };
    expect(
      await errCode(program.methods.transferOut(new BN(1)).accountsStrict({ ...asKeeper, mint: USDC_MINT, accountToken: accountUsdc, ownerToken: keeperUsdc, tokenProgram: TOKEN_PROGRAM_ID, associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID, systemProgram: SystemProgram.programId } as any).signers([keeper]).rpc())
    ).to.equal("ConstraintSeeds");
    expect(await errCode(program.methods.revokeAll().accountsStrict(asKeeper as any).signers([keeper]).rpc())).to.equal("ConstraintSeeds");
    expect(await errCode(grantTx(keeper, account, keeper.publicKey, grantArgs({ repayUsdcPerPeriod: new BN((1_000_000n * ONE_USDC).toString()) })))).to.equal("ConstraintSeeds");
    expect(await errCode(program.methods.setBaseAccount(Array.from(evmAddressToBytes32(BASE_ACCOUNT as `0x${string}`))).accountsStrict(asKeeper as any).signers([keeper]).rpc())).to.equal("ConstraintSeeds");
    expect(await errCode(initAccountTx(keeper, account)), "the victim's PDA under the keeper's seeds").to.equal("ConstraintSeeds");
  });

  it("re-initialising an existing Account is refused (no reset of owner, epoch or entry record)", async () => {
    expect(await errCode(initAccountTx(owner, account))).to.not.equal("OK");
    const a = await program.account.userAccount.fetch(account);
    expect(a.owner.equals(owner.publicKey)).to.equal(true);
  });

  // ------------------------------------------------------------ grant parameter abuse (owner-signed, so a hostile front-end)

  it("absurd grants are refused by name: a period ≥ 2^63 s (budget would reset every call), slippage over the cap, stray rung bits, the owner or nobody as keeper, a past expiry, a zero repay budget", async () => {
    const k = Keypair.generate().publicKey;
    const now = Math.floor(Date.now() / 1000);
    expect(await errCode(grantTx(owner, account, k, grantArgs({ periodSecs: new BN("18446744073709551615") })))).to.equal("InvalidGrant");
    expect(await errCode(grantTx(owner, account, k, grantArgs({ periodSecs: new BN("9223372036854775808") })))).to.equal("InvalidGrant");
    expect(await errCode(grantTx(owner, account, k, grantArgs({ maxSellSlippageBps: 501 })))).to.equal("InvalidGrant");
    expect(await errCode(grantTx(owner, account, k, grantArgs({ allowedRungs: 0b1_0000 })))).to.equal("InvalidGrant");
    expect(await errCode(grantTx(owner, account, k, grantArgs({ allowedRungs: 0 })))).to.equal("InvalidGrant");
    expect(await errCode(grantTx(owner, account, owner.publicKey, grantArgs()))).to.equal("InvalidGrant");
    expect(await errCode(grantTx(owner, account, PublicKey.default, grantArgs()))).to.equal("InvalidGrant");
    expect(await errCode(grantTx(owner, account, k, grantArgs({ expiryTs: new BN(now - 60) })))).to.equal("InvalidGrant");
    expect(await errCode(grantTx(owner, account, k, grantArgs({ repayUsdcPerPeriod: new BN(0) })))).to.equal("InvalidGrant");
    expect(await errCode(grantTx(owner, account, k, grantArgs({ periodSecs: new BN(0) })))).to.equal("InvalidGrant");
  });

  it("revoking a keeper that was never granted is refused (no grant account to write)", async () => {
    const k = Keypair.generate().publicKey;
    expect(await errCode(program.methods.revoke(k).accountsStrict({ owner: owner.publicKey, account, grant: grantOf(account, k) } as any).signers([owner]).rpc())).to.equal("AccountNotInitialized");
  });

  // ------------------------------------------------------------ the burn

  it("burn: before a Base account is recorded the burn is refused; a non-EVM Base account is refused", async () => {
    await createAlt();
    expect(await errCode(burn(ONE_USDC))).to.equal("NoBaseAccount");
    const bad = new Array(32).fill(0);
    bad[0] = 1; // first 12 bytes must be zero for a 20-byte EVM address
    bad[31] = 1;
    expect(await errCode(program.methods.setBaseAccount(bad).accountsStrict({ owner: owner.publicKey, account } as any).signers([owner]).rpc())).to.equal("InvalidBaseAccount");
    expect(await errCode(program.methods.setBaseAccount(new Array(32).fill(0)).accountsStrict({ owner: owner.publicKey, account } as any).signers([owner]).rpc())).to.equal("InvalidBaseAccount");
    await program.methods.setBaseAccount(Array.from(evmAddressToBytes32(BASE_ACCOUNT as `0x${string}`))).accountsStrict({ owner: owner.publicKey, account } as any).signers([owner]).rpc();
  });

  it("burn: a stranger cannot burn the victim's USDC; zero, more than held, and under the reserve are refused by name", async () => {
    expect(await errCode(burn(ONE_USDC, attacker)), "attacker signs over the victim's Account").to.equal("ConstraintSeeds");
    expect(await errCode(burn(0n))).to.equal("ZeroAmount");
    const held = (await getAccount(conn, accountUsdc)).amount;
    expect(await errCode(burn(held + 1n))).to.equal("InsufficientUsdcToClose");
    // the whole balance against ≈ 3,990 USDC of debt: the rung-2 reserve must stay
    expect(await errCode(burn(held))).to.equal("ReserveShort");
  });

  it("burn: Circle's accounts are pinned — a wrong remote messenger (domain), a denylist PDA of another Account, a wrong event authority, a spoofed messenger program", async () => {
    expect(await errCode(burn(ONE_USDC, owner, {}, { remoteTokenMessenger: pk(CCTP_V2_SOLANA.pdas.tokenMessenger) }))).to.equal("WrongCctpAccount");
    expect(await errCode(burn(ONE_USDC, owner, {}, { denylistAccount: attackerDenylist }))).to.equal("WrongCctpAccount");
    expect(await errCode(burn(ONE_USDC, owner, {}, { eventAuthority: Keypair.generate().publicKey }))).to.equal("WrongCctpAccount");
    expect(await errCode(burn(ONE_USDC, owner, {}, { tokenMessengerMinterProgram: KLEND }))).to.equal("WrongCctpAccount");
    expect(await errCode(burn(ONE_USDC, owner, { obligation: attackerObligation }))).to.equal("WrongKaminoAccount");
    expect(await errCode(burn(ONE_USDC, owner, { accountUsdc: attackerAccountUsdc }))).to.be.oneOf(ATA_REFUSALS);
  });

  // ------------------------------------------------------------ the S-PA fix under a crossed rung

  it("S-PA: in the de-risk band, pre-funding the Account in an EARLIER instruction of the same transaction and naming keeper_usdc_in = 0 is still SaleBelowFloor", async () => {
    const target = (ladder.derisk.hf + ladder.emergency.hf) / 2;
    const price = await priceForHf(target);
    await setZecPrice(price);
    const ob = await readObligation();
    const debtUsd = Number(ob.usdcDebt) / 1e6;
    const collateral = Number(ob.deposited) / 1e8;
    const floorFor = (y: number) => y * price * (1 - SLIPPAGE_BPS / 10_000);
    const disarmNeeds = (y: number) => debtUsd - ((collateral - y) * price * LT) / (ladder.derisk.disarmHf * HEADROOM);
    const capNeeds = (y: number) => debtUsd - (collateral - y) * price * KAMINO_LTV_CAP;
    const salePayment = BigInt(Math.ceil(Math.max(floorFor(1), disarmNeeds(1), capNeeds(1)) * HEADROOM * 1e6));
    const idleBefore = (await getAccount(conn, accountUsdc)).amount;
    const keeperBefore = (await getAccount(conn, keeperUsdc)).amount;
    // The keeper's own USDC really does arrive in the Account first — it just isn't counted as payment.
    const prefund = createTransferInstruction(keeperUsdc, accountUsdc, keeper.publicKey, salePayment);
    await stamp();
    expect(await errCode(protect(RUNG.derisk, salePayment, ONE_ZEC, 0n, {}, {}, keeper, [prefund]))).to.equal("SaleBelowFloor");
    // …and naming a token payment of 1 unit while pre-funding the rest is refused the same way.
    await stamp();
    expect(await errCode(protect(RUNG.derisk, salePayment, ONE_ZEC, 1n, {}, {}, keeper, [prefund]))).to.equal("SaleBelowFloor");
    expect((await getAccount(conn, accountUsdc)).amount, "atomic: the pre-fund reverted with the refusal").to.equal(idleBefore);
    expect((await getAccount(conn, keeperUsdc)).amount).to.equal(keeperBefore);
  });

  it("in the de-risk band, a repay larger than the Account's USDC is refused by name (the keeper cannot reach other funds)", async () => {
    const held = (await getAccount(conn, accountUsdc)).amount;
    const g = await program.account.grant.fetch(grantPda);
    const left = BigInt(g.repayUsdcPerPeriod.toString()) - BigInt(g.repayUsdcSpent.toString());
    const ask = held + 1n;
    expect(ask <= left, "inside the repay budget, so only the balance check can refuse it").to.equal(true);
    await stamp();
    expect(await errCode(protect(RUNG.derisk, ask, 0n, 0n))).to.equal("InsufficientUsdcToClose");
  });

  it("in the de-risk band, naming a milder rung is RungUnderstated and a dust repay is ProtectionIneffective", async () => {
    await stamp();
    expect(await errCode(protect(RUNG.repay, ONE_USDC, 0n, 0n))).to.equal("RungUnderstated");
    await stamp();
    expect(await errCode(protect(RUNG.derisk, 1n, 0n, 0n))).to.equal("ProtectionIneffective");
  });

  // ------------------------------------------------------------ revocation

  it("after revoke the keeper is refused, a second revoke is NotRevocable, and the attacker's grant on its own Account does not revive it", async () => {
    await program.methods.revoke(keeper.publicKey).accountsStrict({ owner: owner.publicKey, account, grant: grantPda } as any).signers([owner]).rpc();
    await stamp();
    expect(await errCode(protect(RUNG.derisk, ONE_USDC, 0n, 0n))).to.equal("GrantNotLive");
    expect(await errCode(program.methods.revoke(keeper.publicKey).accountsStrict({ owner: owner.publicKey, account, grant: grantPda } as any).signers([owner]).rpc())).to.equal("NotRevocable");
    expect(await errCode(protect(RUNG.derisk, ONE_USDC, 0n, 0n, { grant: attackerGrantForKeeper }))).to.equal("ConstraintSeeds");
  });

  it("after revoke_all, keeper2's grant (a different PDA, never revoked singly) is dead too", async () => {
    await program.methods.revokeAll().accountsStrict({ owner: owner.publicKey, account } as any).signers([owner]).rpc();
    await setZecPrice(500);
    expect(await errCode(protect(RUNG.repay, ONE_USDC, 0n, 0n, { grant: grant2Pda, keeperUsdc: keeper2Usdc, keeperZec: keeper2Zec }, {}, keeper2))).to.equal("GrantNotLive");
  });
});
