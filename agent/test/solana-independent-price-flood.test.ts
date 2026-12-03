/**
 * RT-20261127-7, the Solana twin (reopened by the triage verifier, redteam/RT-20261127-7-solana-twin-triage 095ed9d):
 * `SolanaReader.snapshot` asked the independent source (Jupiter's quote on mainnet) once per account, uncached, owing or
 * not. `init_account` is permissionless (rent only), discovery finds every UserAccount, and the monitor snapshots every
 * account each tick — so 20 empty accounts made 21 calls a tick, and under a quota the real position read S4 UNKNOWN.
 *
 * The reader now (as 589b8b6 did for perps): asks for no independent price for an account with no obligation (its
 * valuation is NO_DEBT before any pricing rule); shares one fetched price, and the fetch in flight, across every
 * valuation for `INDEPENDENT_PRICE_REUSE_MS`; keeps a reused price's own timestamp (S4 judges its true age); never
 * keeps a failed fetch; fetches again when the host clock steps back; and lets no one caller's abort fail the shared
 * fetch for another.
 *
 * Rig: the REAL SolanaReader over a fake Connection built from the 2026-09-12 mainnet capture (as the verifier's probe
 * and solana-oracles.test.ts do), the REAL evaluateSolana with requireIndependent (mainnet's setting), and an
 * independent source with an abstract quota of 5 calls per tick (the verifier's abstract quota; not a claim about
 * Jupiter's real limit). Ticks are 30 s apart on a fake host clock (`healthPollMs`'s default).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PublicKey } from "@solana/web3.js";
import { KAMINO_ZCASH_MARKET } from "@zyo/shared";
import { PK, obligationPda, type UserAccountView } from "../src/solana/layouts.js";
import { INDEPENDENT_PRICE_REUSE_MS, SolanaReader, type IndependentPriceSource } from "../src/solana/reader.js";
import { evaluateSolana, type IndependentPrice, type SolanaValuationParams } from "../src/solana/valuation.js";

const fixture = JSON.parse(readFileSync(new URL("../../test/fixtures/solana/mainnet-2026-09-12.json", import.meta.url), "utf8"));
const bytes = (k: string) => Buffer.from(fixture.accounts[k].dataBase64, "base64");
const QUOTA_PER_TICK = 5;
const SYBILS = 20;
const TICK_MS = 30_000;
const PARAMS: SolanaValuationParams = { priceMaxAgeS: 180, independentMaxAgeS: 120, oracleDeviationBps: 200, hfToleranceBps: 100, requireIndependent: true };
const blockTime = Number(fixture.blockTime);
const FEED = new PublicKey(KAMINO_ZCASH_MARKET.scopeOraclePrices);

interface Rig {
  reader: SolanaReader;
  victim: PublicKey;
  sybils: PublicKey[];
  /** sets the price the source answers (and, optionally, the timestamp it stamps) */
  answer: (priceUsd: number, atS?: number) => void;
  /** the next answers throw, as a 429 would */
  failNext: (n: number) => void;
  /** a new tick: the quota resets and the host clock moves on by one 30 s poll */
  tick: () => void;
  /** moves the host clock without a new tick */
  clock: (deltaMs: number) => void;
  calls: () => { thisTick: number; total: number };
  /** holds the source's answers until `release()` */
  hold: () => { release: () => void };
  snap: (a: PublicKey, signal?: AbortSignal) => ReturnType<SolanaReader["snapshot"]>;
}

function rig(quota: number, opts: { sybilsOwe?: boolean } = {}): Rig {
  const zec = bytes("zecReserve");
  const usdc = bytes("usdcReserve");
  const scope = bytes("scopePrices");
  const victim = PublicKey.unique();
  const sybils = Array.from({ length: SYBILS }, () => PublicKey.unique());
  const obligations = new Map<string, Buffer>();
  for (const a of opts.sybilsOwe ? [victim, ...sybils] : [victim]) {
    const ob = bytes("obligationTopBorrower");
    a.toBuffer().copy(ob, 64); // decodeObligation: owner at 64
    obligations.set(obligationPda(a).toBase58(), ob);
  }
  const conn = {
    getMultipleAccountsInfo: async (keys: PublicKey[]) =>
      keys.map((k) => {
        if (k.equals(PK.zecReserve)) return { owner: PK.klend, data: zec };
        if (k.equals(PK.usdcReserve)) return { owner: PK.klend, data: usdc };
        if (k.equals(FEED)) return { owner: PK.scope, data: scope };
        const ob = obligations.get(k.toBase58());
        return ob ? { owner: PK.klend, data: ob } : null; // no obligation, no token accounts
      }),
    simulateTransaction: async (_tx: unknown, _signers: unknown, addresses: PublicKey[]) => {
      const accts = [zec, usdc, ...(addresses.length === 3 ? [obligations.get(addresses[2].toBase58())!] : [])];
      return { context: { slot: Number(fixture.slot) }, value: { err: null, logs: [], accounts: accts.map((d) => ({ data: [d.toString("base64"), "base64"] })) } };
    },
    getBlockTime: async () => blockTime,
  };
  let nowMs = 1_800_000_000_000;
  let thisTick = 0;
  let total = 0;
  let price = 1;
  let atS: number | undefined;
  let failing = 0;
  let held: Promise<void> | null = null;
  const independent: IndependentPriceSource = {
    name: "quota-counting",
    zecUsd: async (): Promise<IndependentPrice> => {
      thisTick += 1;
      total += 1;
      const p = price;
      const t = atS ?? blockTime;
      const over = thisTick > quota;
      const fail = failing > 0;
      if (fail) failing -= 1;
      if (held) await held;
      if (fail || over) throw new Error("jupiter quote HTTP 429");
      return { priceUsd: p, atS: t, source: "quota-counting" };
    },
  };
  const reader = new SolanaReader(conn as never, PublicKey.unique(), { deadlineMs: 5_000, independent, nowMs: () => nowMs });
  return {
    reader,
    victim,
    sybils,
    answer: (p, t) => {
      price = p;
      atS = t;
    },
    failNext: (n) => (failing = n),
    tick: () => {
      thisTick = 0;
      nowMs += TICK_MS;
    },
    clock: (d) => (nowMs += d),
    calls: () => ({ thisTick, total }),
    hold: () => {
      let release!: () => void;
      held = new Promise<void>((r) => (release = r));
      return {
        release: () => {
          held = null;
          release();
        },
      };
    },
    snap: (a, signal) => reader.snapshot(a, {} as UserAccountView, PublicKey.unique(), signal),
  };
}

/** The independent price agrees with Scope, so only its presence (and age) is under test. */
async function calibrated(quota: number, opts: { sybilsOwe?: boolean } = {}): Promise<Rig & { scopeUsd: number }> {
  const r = rig(quota, opts);
  const probe = await r.snap(r.victim);
  r.answer(probe.scopeZec.priceUsd);
  r.tick();
  return Object.assign(r, { scopeUsd: probe.scopeZec.priceUsd });
}

const s4 = (v: ReturnType<typeof evaluateSolana>) => (v.kind === "UNKNOWN" ? v.reasons.filter((x) => x.startsWith("S4")) : []);
const flush = async () => {
  for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
};

describe("RT-20261127-7, Solana twin: the independent price cannot be used up by other accounts", () => {
  it("the verifier's SAFE OUTCOME: 20 empty accounts valued before the victim under a 5-a-tick quota leave its independent price intact", async () => {
    const r = await calibrated(QUOTA_PER_TICK);
    for (const a of r.sybils) await r.snap(a);
    const s = await r.snap(r.victim);
    assert.ok(s.independent, "the victim has its independent price");
    assert.deepEqual(s4(evaluateSolana(s, PARAMS)), [], "no S4 reason");
    assert.equal(r.calls().thisTick, 1, "one call this tick, for the one account that has an obligation");
  });

  it("an account with no obligation asks for no independent price, and still values NO_DEBT", async () => {
    const r = await calibrated(QUOTA_PER_TICK);
    for (const a of r.sybils) {
      const s = await r.snap(a);
      assert.equal(s.obligation, null);
      assert.equal(s.independent, null, "nothing was fetched for it");
      assert.deepEqual(evaluateSolana(s, PARAMS), { kind: "NO_DEBT" });
    }
    assert.equal(r.calls().thisTick, 0);
  });

  it("20 Sybils that each hold an obligation share one fetch with the victim inside the window, every tick", async () => {
    const r = await calibrated(QUOTA_PER_TICK, { sybilsOwe: true });
    for (let t = 0; t < 3; t++) {
      for (const a of r.sybils) await r.snap(a);
      const s = await r.snap(r.victim);
      assert.ok(s.independent, `tick ${t}: the victim has its independent price`);
      assert.deepEqual(s4(evaluateSolana(s, PARAMS)), [], `tick ${t}: no S4 reason`);
      assert.equal(r.calls().thisTick, 1, `tick ${t}: one fetch for 21 accounts`);
      r.tick();
    }
  });

  it("concurrent valuations share the fetch in flight", async () => {
    const r = await calibrated(QUOTA_PER_TICK, { sybilsOwe: true });
    const all = await Promise.all([r.victim, ...r.sybils].map((a) => r.snap(a)));
    assert.ok(all.every((s) => s.independent !== null));
    assert.equal(r.calls().thisTick, 1);
  });

  it("a reused price keeps its own timestamp, so S4 judges its true age", async () => {
    const r = await calibrated(QUOTA_PER_TICK);
    r.answer(r.scopeUsd, blockTime - 100);
    const first = await r.snap(r.victim);
    assert.equal(first.independent?.atS, blockTime - 100);
    r.answer(r.scopeUsd, blockTime); // a fresh fetch now would stamp a newer time …
    r.clock(INDEPENDENT_PRICE_REUSE_MS - 1);
    const second = await r.snap(r.victim);
    assert.equal(second.independent?.atS, blockTime - 100, "… but inside the window the first price is reused with its own atS");
    assert.equal(r.calls().thisTick, 1);
  });

  it("past the window the price is fetched again", async () => {
    const r = await calibrated(QUOTA_PER_TICK);
    await r.snap(r.victim);
    r.clock(INDEPENDENT_PRICE_REUSE_MS);
    await r.snap(r.victim);
    assert.equal(r.calls().thisTick, 2);
  });

  it("a host clock that steps back fetches again", async () => {
    const r = await calibrated(QUOTA_PER_TICK);
    await r.snap(r.victim);
    r.clock(-1);
    await r.snap(r.victim);
    assert.equal(r.calls().thisTick, 2);
  });

  it("a failed fetch is not reused: the next valuation asks again", async () => {
    const r = await calibrated(QUOTA_PER_TICK);
    r.failNext(1);
    const a = await r.snap(r.victim);
    assert.equal(a.independent, null);
    assert.deepEqual(s4(evaluateSolana(a, PARAMS)), ["S4 no independent ZEC price"]);
    const b = await r.snap(r.victim);
    assert.ok(b.independent, "the second valuation fetched again and got a price");
    assert.equal(r.calls().thisTick, 2);
  });

  it("one caller's aborted tick does not fail the shared fetch for another caller", async () => {
    const r = await calibrated(QUOTA_PER_TICK);
    const h = r.hold();
    const ac = new AbortController();
    const a = r.snap(r.victim, ac.signal);
    const b = r.snap(r.victim);
    await flush();
    assert.equal(r.calls().thisTick, 1, "both wait on one fetch");
    ac.abort(new Error("tick aborted"));
    await flush();
    h.release();
    const [sa, sb] = await Promise.allSettled([a, b]);
    assert.ok(sa.status === "rejected" || sa.value.independent === null, "the aborted caller has no price");
    assert.ok(sb.status === "fulfilled" && sb.value.independent, "the other caller still has the price");
    const c = await r.snap(r.victim);
    assert.ok(c.independent);
    assert.equal(r.calls().thisTick, 1, "and it serves the rest of the window");
  });
});
