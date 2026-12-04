/**
 * RT-20261126-20, review W8-R2 of the third-bypass fix: in a cross-chain burn a stranger's unprobed id counts as nothing,
 * but only once the keeper's records can tell a stranger's id from the account's own. A direct-venue position the venue
 * minted for the account but could not stake is the account's own only through the mint record (RT-20261129-11). While
 * that record cannot vouch for the account (never read, its last read refused or holding a block passed over, or the
 * account marked incomplete), every non-staked id the account holds is possibly its own: it qualifies its pool, so the
 * real position still crosses. Once the record vouches, an id it does not name is a stranger's.
 *
 * Base leg only, through the real KeeperBaseBurner and KeeperDispatcher over the mock chain (the rig of the third
 * bypass, 1f02c85, with the record wired as keeper.ts wires it).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { Keypair } from "@solana/web3.js";
import { createWalletClient, getAddress, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base as baseChain } from "viem/chains";
import { CCTP_FINALITY_POLICY_DEFAULTS, CCTP_IRIS, HF_LADDER } from "@zyo/shared";
import { GRANT_SELECTORS } from "../src/abi/oilskin.js";
import { KeeperDispatcher } from "../src/dispatch/keeperDispatcher.js";
import { AaveReader, aaveAddressesFromShared, reserveSpecsFromShared } from "../src/services/chain.js";
import { KeeperBaseBurner } from "../src/solana/baseBurner.js";
import { CircleFeeClient } from "../src/solana/circleFees.js";
import type { SolanaDispatchRecord } from "../src/solana/dispatcher.js";
import { Logger, memorySink } from "../src/log.js";
import type { Address } from "../src/types/evm.js";
import { ACCOUNT_A, CBBTC as CBBTC_FIXTURE, FACTORY, USDC, newMockChain } from "./fixtures.js";
import { LP_VENUE_DIRECT_ADDR, MockOilskin } from "./mockOilskin.js";

const FEES = ["../../docs/research/cctp-fees-2026-09-25.json", "../../../docs/research/cctp-fees-2026-09-25.json"].map((p) => new URL(p, import.meta.url)).find((u) => existsSync(u))!;
const recorded = JSON.parse(readFileSync(FEES, "utf8")) as { reads: { url: string; body: unknown }[] };
const body = (suffix: string) => recorded.reads.find((r) => r.url.endsWith(suffix))!.body;
const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { "content-type": "application/json" } });
const NOW_MS = Date.parse("2026-09-25T21:58:43.744Z");
const fees = () => new CircleFeeClient({ baseUrl: CCTP_IRIS.mainnet, deadlineMs: 500, fetchImpl: (async (u: unknown) => (String(u).endsWith("/fees/6/5") ? json(body("/fees/6/5")) : json(body("/allowance")))) as unknown as typeof fetch, log: new Logger(memorySink().sink, "debug"), now: () => NOW_MS });

const ROUTER = getAddress("0x2000000000000000000000000000000000000001");
const LP_VENUE = getAddress("0x2000000000000000000000000000000000000002");
const KEY = ("0x" + "42".repeat(32)) as Hex;
const KEEPER_BASE = privateKeyToAccount(KEY).address;
const RECIPIENT = ("0x" + "22".repeat(32)) as `0x${string}`;
const CFG = { deadlineMs: 500, bandToleranceBps: 100, bandMaxToleranceBps: 500, txDeadlineS: 120, priceMaxAgeS: 3 * 3600, oracleDeviationBps: 300, hfToleranceBps: 100, swapMaxSlippageBps: 100, maxValueProbes: 24, grantExpiryWarnS: 7 * 86_400 };
const POOL_DIRECT = ("0x" + "0".repeat(24) + "d1".repeat(20)) as Hex;
const SQRT_P = 5_000_000_000_000_000_000_000_000_000n;
const REAL = 7n;
/** 1,000 USDC: a third of the 3,000 USDC the rung needs, far under D29's 95 % — it crosses only as the account's own. */
const REAL_VALUE = 1_000_000_000n;
const NEED = 3_000_000_000n;

type OwnMints = ConstructorParameters<typeof KeeperDispatcher>[0]["ownMints"];

/** A linked account holding, in the direct venue, unstaked ids `held` (each closing for `value(id)`) and no idle USDC. */
function rig(ownMints: OwnMints, held: bigint[], value: (id: bigint) => bigint) {
  const chain = newMockChain();
  const oil = new MockOilskin(chain, { router: ROUTER, lpVenue: LP_VENUE, lpVenueDirect: LP_VENUE_DIRECT_ADDR });
  oil.install([ACCOUNT_A]);
  const client = chain.publicClient();
  const wallet = createWalletClient({ account: privateKeyToAccount(KEY), chain: baseChain, transport: chain.transport() });
  const reader = new AaveReader(client, aaveAddressesFromShared(), reserveSpecsFromShared(), { deadlineMs: 500 });
  const notifier = { failures: 0, channels: ["test"], hasPersonChannel: true, deliver: async () => ({ personReached: true }) };
  const dispatcher = new KeeperDispatcher({ client, wallet, keeper: KEEPER_BASE, router: ROUTER, lpVenue: LP_VENUE, usdc: USDC, factory: FACTORY, lpVenueDirect: LP_VENUE_DIRECT_ADDR, ownMints, reader, ladder: HF_LADDER, log: new Logger(memorySink().sink, "debug"), config: CFG, now: () => new Date(Number(chain.nowS) * 1000), notifier });
  oil.setPositions(ACCOUNT_A, []);
  oil.setDirectPositions(ACCOUNT_A, held.map((id) => ({ id, poolId: POOL_DIRECT })));
  for (const id of held) {
    oil.directStrangers.add(id); // unstaked: the gauge does not hold it (the venue could not stake it, or a stranger's)
    oil.setCloseYield(id, value(id), 0n);
  }
  oil.poolPrices.set(POOL_DIRECT, SQRT_P);
  oil.usdcBalances.set(ACCOUNT_A.toLowerCase(), 0n);
  oil.solanaRecipients.set(ACCOUNT_A.toLowerCase(), RECIPIENT);
  oil.grant(KEEPER_BASE, ROUTER, GRANT_SELECTORS["StrategyRouter.closeLpAndBurn"], {});
  const burner = new KeeperBaseBurner({ base: dispatcher, fees: fees(), policy: CCTP_FINALITY_POLICY_DEFAULTS, collateralAssetForProbe: CBBTC_FIXTURE, log: new Logger(memorySink().sink, "debug") });
  return { oil, burner };
}

function solanaRecord(): SolanaDispatchRecord {
  const now = "2026-09-25T22:00:00.000Z";
  return { key: `${Keypair.generate().publicKey.toBase58()}:1:1:derisk`, account: Keypair.generate().publicKey.toBase58(), episode: 1, seq: 1, action: "derisk", rung: "derisk", hf: 1.1, status: "PENDING", attempts: 0, createdAt: now, updatedAt: now };
}

async function burn(r: ReturnType<typeof rig>, action: "burn-derisk" | "burn-emergency") {
  const out = await r.burner.dispatch({ record: solanaRecord(), baseAccount: ACCOUNT_A, expectedRecipient: RECIPIENT, usdcNeeded: NEED, action });
  const sends = r.oil.executed.filter((e) => e.mutate);
  return { out, sends: sends.length };
}

const record = (o: { through: bigint | null; ids?: bigint[]; incompleteFrom?: bigint | null; vouching?: boolean }): OwnMints => ({
  ids: () => new Set(o.ids ?? []),
  through: () => o.through,
  incompleteFrom: () => o.incompleteFrom ?? null,
  ...(o.vouching === undefined ? {} : { vouching: () => o.vouching! }),
});

const DUST = (i: number) => 9_999n + BigInt(i);
const dustValue = (id: bigint) => (id === REAL ? REAL_VALUE : 3n);

describe("RT-20261126-20 review W8-R2: a non-staked id is possibly the account's own while the mint record cannot vouch", () => {
  for (const action of ["burn-derisk", "burn-emergency"] as const) {
    for (const [label, own] of [
      ["the record has never been read (through null)", record({ through: null })],
      ["the record's last read was refused or holds a block passed over", record({ through: 100n, vouching: false })],
      ["the account is marked incomplete", record({ through: 100n, incompleteFrom: 50n, vouching: true })],
    ] as const) {
      it(`${action}: ${label} — the unstaked real position, with 24 stranger dust ids listed before it, crosses`, async () => {
        const r = rig(own, [...Array.from({ length: 24 }, (_, i) => DUST(i)), REAL], dustValue);
        const { out, sends } = await burn(r, action);
        assert.equal(sends, 1, JSON.stringify(out));
        assert.equal(out.status, "SENT", JSON.stringify(out));
        const left = (r.oil.positions.get(ACCOUNT_A.toLowerCase()) ?? []).map((p) => p.id);
        assert.ok(!left.includes(REAL), `the real position was not closed into the crossing (still held: ${left.join(", ")})`);
      });
    }

    it(`${action}: once the record vouches, an unstaked position it names is the account's own and crosses`, async () => {
      const r = rig(record({ through: 100n, ids: [REAL], vouching: true }), [...Array.from({ length: 24 }, (_, i) => DUST(i)), REAL], dustValue);
      const { out, sends } = await burn(r, action);
      assert.equal(sends, 1, JSON.stringify(out));
      assert.equal(out.status, "SENT", JSON.stringify(out));
    });

    it(`${action}: once the record vouches, an id it does not name is a stranger's — 1,000 USDC of it does not cross for 3,000`, async () => {
      const r = rig(record({ through: 100n, vouching: true }), [REAL], dustValue);
      const { out, sends } = await burn(r, action);
      assert.equal(sends, 0, JSON.stringify(out));
      assert.equal(out.status, "REFUSED", JSON.stringify(out));
    });

    it(`${action}: once the record vouches, maxValueProbes + 1 stranger dust ids (the last unprobed) are refused`, async () => {
      const r = rig(record({ through: 100n, vouching: true }), Array.from({ length: CFG.maxValueProbes + 1 }, (_, i) => DUST(i)), () => 3n);
      const { out, sends } = await burn(r, action);
      assert.equal(sends, 0, JSON.stringify(out));
      assert.equal(out.status, "REFUSED", JSON.stringify(out));
    });
  }
});
