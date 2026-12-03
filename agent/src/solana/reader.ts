/**
 * Read side of the Solana keeper — the twin of `services/chain.ts` + `services/discovery.ts`.
 *
 * Discovery is `getProgramAccounts` on the Oilskin program filtered by the `UserAccount` discriminator
 * (every account the program ever created, no cursor to lose). Valuation input is ONE simulated
 * transaction — refresh both reserves, refresh the obligation — whose returned account states are Kamino's
 * own refreshed numbers at the RPC's slot; nothing is signed (`sigVerify: false`) and the fee payer is a
 * pubkey that merely has to exist. The independent price is pluggable: Jupiter's quote on mainnet, nothing
 * on localnet (declared, never silent).
 */
import { Connection, PublicKey, Transaction, type AccountInfo } from "@solana/web3.js";
import { withDeadline } from "../services/deadline.js";
import {
  OILSKIN_ACCOUNT,
  PK,
  USER_ACCOUNT_LEN,
  ata,
  decodeGrant,
  decodeObligation,
  decodeReserve,
  decodeScopeEntry,
  decodeUserAccount,
  grantPda,
  ixRefreshObligation,
  ixRefreshReserve,
  obligationPda,
  reserveOracleFields,
  type GrantView,
  type UserAccountView,
} from "./layouts.js";
import { scopePriceSource } from "./oracles.js";
import type { IndependentPrice, SolanaSnapshot } from "./valuation.js";

export interface DiscoveredSolanaAccount {
  account: PublicKey;
  view: UserAccountView;
}

export interface IndependentPriceSource {
  name: string;
  zecUsd(signal?: AbortSignal): Promise<IndependentPrice>;
}

/** Jupiter's quote for 1 ZEC → USDC, read as a price. Mainnet only; a localnet has no Jupiter. */
export function jupiterPriceSource(quoteUrl: string, fetchImpl: typeof fetch = fetch, now: () => number = () => Date.now()): IndependentPriceSource {
  return {
    name: "jupiter",
    async zecUsd(signal) {
      const u = new URL(quoteUrl);
      u.searchParams.set("inputMint", PK.zecMint.toBase58());
      u.searchParams.set("outputMint", PK.usdcMint.toBase58());
      u.searchParams.set("amount", "100000000");
      u.searchParams.set("slippageBps", "50");
      const res = await fetchImpl(u, { signal });
      if (!res.ok) throw new Error(`jupiter quote HTTP ${res.status}`);
      const j = (await res.json()) as { outAmount?: string };
      if (!j.outAmount || !/^\d+$/.test(j.outAmount)) throw new Error("jupiter quote has no outAmount");
      return { priceUsd: Number(j.outAmount) / 1e6, atS: Math.floor(now() / 1000), source: "jupiter" };
    },
  };
}

export interface SolanaReaderOptions {
  deadlineMs: number;
  onProgress?: () => void;
  independent: IndependentPriceSource | null;
  /** How long one fetched independent price serves every valuation, ms (default `INDEPENDENT_PRICE_REUSE_MS`). */
  independentReuseMs?: number;
  /** Host clock for that window, ms (tests). */
  nowMs?: () => number;
}

/**
 * RT-20261127-7, the Solana twin (reopened by the triage verifier, 095ed9d): the independent price was asked for once
 * per account snapshot, uncached and owing or not. `init_account` is permissionless (rent only) and the monitor values
 * every UserAccount each tick, so 20 empty accounts made 21 calls a tick and, under the source's rate limit, the real
 * positions read S4 UNKNOWN. The price is the market's, not the account's (Jupiter's quote answers "now" whatever is
 * being valued), so it is shared by TIME, as the perps reader's mark is (589b8b6): one fetch serves every valuation,
 * monitor and dispatcher alike, for this long — at most 12 fetches a minute from this reader however many accounts
 * there are. A reused price carries its own `atS`, so S4 still judges its true age against `independentMaxAgeS` (120 s
 * by default); 5 s is well inside that and inside one 30 s health poll.
 */
export const INDEPENDENT_PRICE_REUSE_MS = 5_000;

const splAmount = (info: AccountInfo<Buffer> | null): bigint => (info && info.data.length >= 72 ? info.data.readBigUInt64LE(64) : 0n);

export class SolanaReader {
  constructor(
    readonly connection: Connection,
    readonly programId: PublicKey,
    private readonly opts: SolanaReaderOptions
  ) {}

  private dl<T>(label: string, fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    return withDeadline(label, this.opts.deadlineMs, signal, fn).then((v) => {
      this.opts.onProgress?.();
      return v;
    });
  }

  async slot(signal?: AbortSignal): Promise<bigint> {
    return BigInt(await this.dl("getSlot", () => this.connection.getSlot("confirmed"), signal));
  }

  async blockTime(slot: bigint, signal?: AbortSignal): Promise<bigint> {
    const t = await this.dl(`getBlockTime(${slot})`, () => this.connection.getBlockTime(Number(slot)), signal);
    if (t === null) throw new Error(`no block time for slot ${slot}`);
    return BigInt(t);
  }

  /** Every UserAccount the program owns. */
  async discover(signal?: AbortSignal): Promise<DiscoveredSolanaAccount[]> {
    const accounts = await this.dl(
      "getProgramAccounts(UserAccount)",
      () =>
        this.connection.getProgramAccounts(this.programId, {
          commitment: "confirmed",
          filters: [{ dataSize: USER_ACCOUNT_LEN }, { memcmp: { offset: 0, bytes: bs58Disc(OILSKIN_ACCOUNT.userAccount) } }],
        }),
      signal
    );
    const out: DiscoveredSolanaAccount[] = [];
    for (const a of accounts) {
      try {
        out.push({ account: a.pubkey, view: decodeUserAccount(a.account.data) });
      } catch {
        // Not one of ours (a size collision): skip, never guess.
      }
    }
    return out;
  }

  /**
   * One UserAccount by its address — what `discover` decodes, for one account: null when the chain answers that no
   * such account of this program exists (missing, another owner, or not a UserAccount); a failed read throws. Used where
   * a second source must say the same (RT-20261126-6) and where discovery failed (RT-20261127-9).
   */
  async readAccount(account: PublicKey, signal?: AbortSignal): Promise<UserAccountView | null> {
    const info = await this.dl("getAccountInfo(UserAccount)", () => this.connection.getAccountInfo(account, "confirmed"), signal);
    if (!info || !info.owner.equals(this.programId) || info.data.length !== USER_ACCOUNT_LEN) return null;
    try {
      return decodeUserAccount(info.data);
    } catch {
      return null; // not a UserAccount (the discriminator): not one of ours
    }
  }

  async readGrant(account: PublicKey, keeper: PublicKey, signal?: AbortSignal): Promise<GrantView | null> {
    const info = await this.dl("getAccountInfo(grant)", () => this.connection.getAccountInfo(grantPda(this.programId, account, keeper), "confirmed"), signal);
    if (!info || !info.owner.equals(this.programId)) return null;
    return decodeGrant(info.data);
  }

  /**
   * Kamino's own refreshed view of the position, from a simulation nobody signs, plus the Scope entries the
   * reserves read, the Account's balances and the independent price.
   */
  async snapshot(account: PublicKey, view: UserAccountView, simPayer: PublicKey, signal?: AbortSignal): Promise<SolanaSnapshot> {
    const obligation = obligationPda(account);
    const [obInfo, zecRInfo, usdcRInfo, zecAtaInfo, usdcAtaInfo] = await this.dl(
      "getMultipleAccountsInfo(obligation, reserves, atas)",
      () => this.connection.getMultipleAccountsInfo([obligation, PK.zecReserve, PK.usdcReserve, ata(account, PK.zecMint), ata(account, PK.usdcMint)], "confirmed"),
      signal
    );
    // RT-20261127-2: which oracle accounts the reserves name, from their own config — never a constant.
    if (!zecRInfo || !zecRInfo.owner.equals(PK.klend)) throw new Error("ZEC reserve unreadable");
    if (!usdcRInfo || !usdcRInfo.owner.equals(PK.klend)) throw new Error("USDC reserve unreadable");
    const zecConfig = decodeReserve(zecRInfo.data);
    const usdcConfig = decodeReserve(usdcRInfo.data);
    const zecSource = scopePriceSource(zecConfig, "ZEC");
    const usdcSource = scopePriceSource(usdcConfig, "USDC");
    const feeds = zecSource.feed.equals(usdcSource.feed) ? [zecSource.feed] : [zecSource.feed, usdcSource.feed];
    const feedInfos = await this.dl("getMultipleAccountsInfo(scope feeds)", () => this.connection.getMultipleAccountsInfo(feeds, "confirmed"), signal);
    const feedData = (feed: PublicKey) => {
      const info = feedInfos[feeds.findIndex((f) => f.equals(feed))];
      if (!info || !info.owner.equals(PK.scope)) throw new Error(`Scope OraclePrices ${feed.toBase58()} unreadable`);
      return info.data;
    };
    const scopeZec = decodeScopeEntry(feedData(zecSource.feed), zecSource.index);
    const scopeUsdc = decodeScopeEntry(feedData(usdcSource.feed), usdcSource.index);
    const accountZec = splAmount(zecAtaInfo);
    const accountUsdc = splAmount(usdcAtaInfo);
    const open = !!obInfo && obInfo.owner.equals(PK.klend);
    const peek = open ? decodeObligation(obInfo!.data) : null;
    if (peek && !peek.owner.equals(account)) throw new Error(`obligation ${obligation.toBase58()} is not owned by the Account`);

    // One simulated refresh: reserves, then the obligation with exactly the reserves it references.
    const tx = new Transaction({ feePayer: simPayer, recentBlockhash: PublicKey.default.toBase58() });
    tx.add(ixRefreshReserve(PK.zecReserve, reserveOracleFields(zecConfig)), ixRefreshReserve(PK.usdcReserve, reserveOracleFields(usdcConfig)));
    if (peek) tx.add(ixRefreshObligation(obligation, [...peek.depositReserves, ...peek.borrowReserves]));
    const addresses = [PK.zecReserve.toBase58(), PK.usdcReserve.toBase58(), ...(peek ? [obligation.toBase58()] : [])];
    const sim = await this.dl(
      "simulateTransaction(refresh)",
      () => this.connection.simulateTransaction(tx, undefined, addresses.map((a) => new PublicKey(a))),
      signal
    );
    if (sim.value.err) throw new Error(`refresh simulation failed: ${JSON.stringify(sim.value.err)} ${(sim.value.logs ?? []).slice(-4).join(" | ")}`);
    const returned = sim.value.accounts ?? [];
    const dataOf = (i: number): Buffer => {
      const a = returned[i];
      if (!a || !a.data || a.data[1] !== "base64") throw new Error(`simulation returned no account ${i}`);
      return Buffer.from(a.data[0], "base64");
    };
    const zecReserve = decodeReserve(dataOf(0));
    const usdcReserve = decodeReserve(dataOf(1));
    const obligationView = peek ? decodeObligation(dataOf(2)) : null;
    const slot = BigInt(sim.context.slot);
    const nowS = await this.blockTime(slot, signal);

    // The independent price checks Scope's price of a position: an account with no obligation owes nothing and has
    // nothing to price (evaluateSolana answers NO_DEBT before any pricing rule), so it costs no call. An obligation is
    // still priced even with no debt — evaluateSolana reads S4 before it looks at the debt (RT-20261127-7).
    let independent: IndependentPrice | null = null;
    if (this.opts.independent && obligationView) {
      try {
        independent = await this.independentPrice(signal);
      } catch {
        independent = null; // S4 names it
      }
    }
    return { slot, nowS, obligation: obligationView, zecReserve, usdcReserve, scopeZec, scopeUsdc, independent, accountUsdc, accountZec };
  }

  private independentCache: { startedMs: number; price: Promise<IndependentPrice> } | null = null;

  /**
   * The independent price, fetched at most once per `INDEPENDENT_PRICE_REUSE_MS` and shared by every valuation in that
   * window, the fetch in flight included (RT-20261127-7). The shared fetch is bounded by the reader's deadline but
   * carries no caller's signal — one tick's abort must not fail it for the dispatcher waiting on the same fetch — and
   * each caller waits on it under its own signal and deadline. A failed fetch (a 429, a timeout) is not kept: the next
   * valuation asks again rather than every position reading S4 on one transient error.
   */
  private independentPrice(signal?: AbortSignal): Promise<IndependentPrice> {
    const src = this.opts.independent!;
    const label = `independent price (${src.name})`;
    const now = (this.opts.nowMs ?? Date.now)();
    const c = this.independentCache;
    let price: Promise<IndependentPrice>;
    // a clock that stepped back is not "still fresh": fetch again
    if (c && now >= c.startedMs && now - c.startedMs < (this.opts.independentReuseMs ?? INDEPENDENT_PRICE_REUSE_MS)) price = c.price;
    else {
      const ac = new AbortController();
      price = withDeadline(label, this.opts.deadlineMs, undefined, () => src.zecUsd(ac.signal));
      const entry = { startedMs: now, price };
      this.independentCache = entry;
      price.catch(() => {
        ac.abort(); // a fetch past its deadline stops
        if (this.independentCache === entry) this.independentCache = null;
      });
    }
    return this.dl(label, () => price, signal);
  }

  async tokenBalance(owner: PublicKey, mint: PublicKey, signal?: AbortSignal): Promise<bigint> {
    const info = await this.dl("getAccountInfo(ata)", () => this.connection.getAccountInfo(ata(owner, mint), "confirmed"), signal);
    return splAmount(info);
  }
}

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
/** base58 of an 8-byte discriminator (what `memcmp.bytes` wants). */
export function bs58Disc(d: Uint8Array): string {
  let n = 0n;
  for (const b of d) n = (n << 8n) + BigInt(b);
  let s = "";
  while (n > 0n) {
    s = B58[Number(n % 58n)] + s;
    n /= 58n;
  }
  for (const b of d) {
    if (b !== 0) break;
    s = "1" + s;
  }
  return s;
}
