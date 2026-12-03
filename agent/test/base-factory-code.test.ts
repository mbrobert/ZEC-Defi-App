/**
 * RT-20261126-25 (Suspected): K-6 ported to the Base keeper. The perps keeper refuses to start when its factory has no
 * code (`perps/keeper.ts`, K-6), and the Base keeper did not: `ACCOUNT_FACTORY_ADDRESS` was checked for shape only
 * (`config.ts`), so a wrong address made discovery find no account on every tick while the heartbeat stayed healthy —
 * every account unwatched — and correcting it later tripped the store's identity binding (K-5). The Base keeper now
 * reads the factory's code after the chain-identity check and before the store is bound.
 *
 * Observe-only (no key): nothing here signs or sends.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigError } from "../src/config.js";
import { runKeeper } from "../src/keeper.js";
import { memorySink } from "../src/log.js";
import { FACTORY, newMockChain } from "./fixtures.js";

let dir: string;
before(async () => {
  dir = await mkdtemp(join(tmpdir(), "base-factory-code-"));
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
});

const env = (storePath: string) => ({
  BASE_RPC_URL: "http://mock.invalid",
  ACCOUNT_FACTORY_ADDRESS: FACTORY,
  STORE_PATH: storePath,
  DISCOVERY_FROM_BLOCK: "0",
  NOTIFY_ALLOW_LOG_ONLY: "1",
  HEALTH_POLL_MS: "20",
  RPC_DEADLINE_MS: "500",
  WATCHDOG_STALL_MS: "2000",
});

describe("RT-20261126-25: the Base keeper checks that ACCOUNT_FACTORY_ADDRESS has code", () => {
  it("control: a factory with code starts and ticks", async () => {
    const chain = newMockChain();
    const { ticks } = await runKeeper(env(join(dir, "ok.json")), { sink: memorySink().sink, maxTicks: 1, makeClient: () => chain.publicClient() });
    assert.equal(ticks, 1);
  });

  it("a codeless factory is a ConfigError naming the variable, before any store is written", async () => {
    const chain = newMockChain();
    chain.code.set(FACTORY.toLowerCase(), "0x");
    const storePath = join(dir, "codeless.json");
    await assert.rejects(
      runKeeper(env(storePath), { sink: memorySink().sink, maxTicks: 1, makeClient: () => chain.publicClient() }),
      (e: unknown) => e instanceof ConfigError && /ACCOUNT_FACTORY_ADDRESS/.test((e as Error).message) && /no code/.test((e as Error).message)
    );
    await assert.rejects(access(storePath), "no store is created for a factory that cannot be right");
  });
});
