/**
 * `runPerpsKeeper` end to end over the HyperEVM fake (BACKLOG K-2, K-6): the startup refusals are made by
 * name before a tick runs, and a refusal after the store is opened releases its lock.
 *   - no independent mark on chain 999 (AUDIT-2026-11-22 fourth batch, PK-7);
 *   - a factory with no code (K-6): discovery would find no account, silently;
 *   - no person-facing notification channel unless NOTIFY_ALLOW_LOG_ONLY=1 (PK-5), and the webhook's token
 *     reaches the request.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Hex } from "viem";
import { ConfigError } from "../src/config.js";
import { memorySink } from "../src/log.js";
import { runPerpsKeeper } from "../src/perps/keeper.js";
import { KeeperStore } from "../src/store/keeperStore.js";
import type { Address } from "../src/types/evm.js";
import { FakeHyperEvm, PERPS_FACTORY, PERP_ACCOUNT_A, PERP_OWNER_A, PERP_OWNER_B, VENUE } from "./perpsFixtures.js";

let dir: string;
before(async () => {
  dir = await mkdtemp(join(tmpdir(), "keeper-perps-startup-"));
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
});
let n = 0;

/** The fake on a chain id of our choosing, answering `eth_getCode` (the mock chain has no such method). */
const OTHER_FACTORY = "0x5e000000000000000000000000000000000000fb";

function fake(chainId: number, factoryHasCode = true) {
  const evm = new FakeHyperEvm();
  evm.chain.chainId = chainId;
  const orig = evm.chain.request.bind(evm.chain);
  evm.chain.request = async (args: { method: string; params?: unknown }) => {
    if (args.method === "eth_getCode") {
      const [addr] = (args.params ?? []) as [string];
      const a = addr.toLowerCase();
      const known = a === PERPS_FACTORY.toLowerCase() ? factoryHasCode : a === OTHER_FACTORY || a === VENUE.toLowerCase();
      return known ? "0x6080604052" : "0x";
    }
    return orig(args as never);
  };
  return evm;
}

function env(evm: FakeHyperEvm, over: Record<string, string> = {}): Record<string, string> {
  return {
    HYPEREVM_RPC_URL: "http://127.0.0.1:9/evm",
    HYPEREVM_CHAIN_ID: String(evm.chain.chainId),
    PERPS_VENUE_ADDRESS: VENUE,
    PERPS_FACTORY_ADDRESS: PERPS_FACTORY,
    PERPS_STORE_PATH: join(dir, `s${++n}.json`),
    PERPS_DISCOVERY_FROM_BLOCK: String(evm.chain.blockNumber),
    PERPS_PRICE_SOURCE: "precompile-only",
    ...over,
  };
}

const run = (evm: FakeHyperEvm, e: Record<string, string>, extra: Parameters<typeof runPerpsKeeper>[1] = {}) =>
  runPerpsKeeper(e, { sink: memorySink().sink, maxTicks: 1, makeClient: () => evm.chain.publicClient(), ...extra });

describe("runPerpsKeeper — startup refusals, by name", () => {
  it("chain 999 with no independent mark is refused before anything is read", async () => {
    const evm = fake(999);
    const methods: string[] = [];
    const inner = evm.chain.request;
    evm.chain.request = async (args: { method: string; params?: unknown }) => (methods.push(args.method), inner(args as never));
    await assert.rejects(run(evm, env(evm, { PERPS_PRICE_SOURCE: "api" }), { independent: null }), (e: unknown) => e instanceof ConfigError && /no independent mark on HyperEVM mainnet/.test(e.message));
    assert.deepEqual(methods, [], "refused before the first RPC (RK-tests-3)");
  });

  it("K-6: a factory with no code is refused by name", async () => {
    const evm = fake(998, false);
    await assert.rejects(run(evm, env(evm, { NOTIFY_ALLOW_LOG_ONLY: "1" })), (e: unknown) => e instanceof ConfigError && /PERPS_FACTORY_ADDRESS.*has no code/.test(e.message));
  });

  it("PK-5: no person-facing channel is refused, and the store's lock is released", async () => {
    const evm = fake(998);
    const e = env(evm);
    await assert.rejects(run(evm, e), (x: unknown) => x instanceof ConfigError && /NOTIFY_WEBHOOK_URL/.test(x.message));
    const again = new KeeperStore<Address, Hex>(e.PERPS_STORE_PATH!);
    await again.open(); // would throw on a held lock
    await again.close();
  });

  it("NOTIFY_ALLOW_LOG_ONLY=1 runs log-only", async () => {
    const evm = fake(998);
    const r = await run(evm, env(evm, { NOTIFY_ALLOW_LOG_ONLY: "1" }));
    assert.equal(r.ticks, 1);
  });

  it("the webhook's token reaches the request when a rung fires", async () => {
    const evm = fake(998);
    // the chain's clock on the host's: the head-age rule (PK-6) would otherwise, rightly, call the head stale
    evm.chain.nowS = BigInt(Math.floor(Date.now() / 1000));
    evm.addAccount(PERP_ACCOUNT_A, PERP_OWNER_A, PERP_OWNER_B);
    evm.scene(PERP_ACCOUNT_A, 20);
    const seen: { url: string; auth: string | null }[] = [];
    const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
      const h = new Headers(init?.headers);
      seen.push({ url: String(url), auth: h.get("authorization") });
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    const r = await run(evm, env(evm, { NOTIFY_WEBHOOK_URL: "https://hooks.example/perps", NOTIFY_WEBHOOK_TOKEN: "tok-7" }), { fetchImpl });
    assert.equal(r.ticks, 1);
    assert.ok(seen.length >= 1, "a rung fired and was delivered");
    assert.ok(seen.every((s) => s.url === "https://hooks.example/perps" && s.auth === "Bearer tok-7"));
  });

  it("K-5: the same store under another factory, or asked to discover from an earlier block, is refused by name, with the lock released", async () => {
    const evm = fake(998);
    const first = env(evm, { NOTIFY_ALLOW_LOG_ONLY: "1" });
    assert.equal((await run(evm, first)).ticks, 1); // records the identity and scans: the cursor is set
    await assert.rejects(run(evm, { ...first, PERPS_FACTORY_ADDRESS: OTHER_FACTORY }), (e: unknown) => e instanceof ConfigError && /PERPS_STORE_PATH/.test(e.message) && /belongs to factory/.test(e.message));
    const earlier = String(BigInt(first.PERPS_DISCOVERY_FROM_BLOCK!) - 1n);
    await assert.rejects(run(evm, { ...first, PERPS_DISCOVERY_FROM_BLOCK: earlier }), (e: unknown) => e instanceof ConfigError && /would never scan the blocks between/.test(e.message));
    const again = new KeeperStore<Address, Hex>(first.PERPS_STORE_PATH!);
    await again.open(); // the lock was released on each refusal
    assert.equal(again.identity?.keeper, "perps");
    await again.close();
    assert.equal((await run(evm, first)).ticks, 1, "the configuration put back: it runs");
  });
});
