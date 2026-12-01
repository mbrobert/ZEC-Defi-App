/**
 * Red team RT-20261124-15: a Base contract the attacker deployed poses as a paired Base account.
 *
 * Attacker: an outsider with no keys of ours. They hold a Solana wallet, a little bridged ZEC, and a contract
 * on Base. That contract calls `StrategyRouter.setSolanaRecipient` itself, since the router accepts any caller.
 * It answers `grantOf` with an active grant, holds a few units of USDC, and its `execAsKeeper` emits nothing.
 *
 * (a) The keeper's burn path checks only the router's recipient record and the account's own `grantOf` answer.
 *     It never checks that the account is a factory clone, so the keeper signs and sends to the attacker's
 *     contract.
 * (b) That contract's event-less receipt is FAILED but not permanent, so the crossing stays open forever.
 * (c) The Solana resume pass moves its offset by one record per tick. N stuck crossings push a real user's
 *     crossing out of the 10-record budget for about N ticks.
 * (d) `summarizeBurns` reads `MessageSent` from ANY emitter and keeps the last match, so a contract in the call
 *     tree can substitute a forged Circle nonce.
 *
 * Passing = the attack fails. Each assertion states the safe outcome; its message says what the attacker got.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Keypair } from "@solana/web3.js";
import { createWalletClient, encodeAbiParameters, encodeEventTopics, encodeFunctionResult, decodeFunctionData, getAddress, type Abi, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base } from "viem/chains";
import { CCTP_DOMAINS, CCTP_V2_BASE, HF_LADDER, encodeCctpBurnMessageV2, evmAddressToBytes32 } from "@zyo/shared";
import { GRANT_SELECTORS, cctpMessengerAbi, cctpTransmitterAbi, oilskinAccountFactoryAbi, strategyRouterAbi } from "../src/abi/oilskin.js";
import { KeeperDispatcher, summarizeBurns } from "../src/dispatch/keeperDispatcher.js";
import { Logger, memorySink } from "../src/log.js";
import { AaveReader, aaveAddressesFromShared, reserveSpecsFromShared } from "../src/services/chain.js";
import type { SolanaDispatchRecord, SolanaDispatchResult, SolanaDispatcher } from "../src/solana/dispatcher.js";
import { SOLANA_LADDER } from "../src/solana/keeper.js";
import { SolanaMonitor } from "../src/solana/monitor.js";
import type { DispatchRecord } from "../src/store/keeperStore.js";
import type { Address } from "../src/types/evm.js";
import { CBBTC, FACTORY, USDC, newMockChain } from "./fixtures.js";
import { MockOilskin } from "./mockOilskin.js";

const ROUTER = getAddress("0x2000000000000000000000000000000000000001") as Address;
const LP_VENUE = getAddress("0x2000000000000000000000000000000000000002") as Address;
/** The attacker's contract: never created by the factory, its code is the attacker's, not the EIP-1167 clone. */
const FAKE = getAddress("0xbad0000000000000000000000000000000000bad") as Address;
const FAKE_CODE = ("0x6080604052" + "00".repeat(64)) as Hex;
const KEY = ("0x" + "42".repeat(32)) as Hex;
const KEEPER = privateKeyToAccount(KEY).address;
/** The attacker's own Solana Account's USDC token account, which the fake set on the router itself. */
const RECIPIENT = ("0x" + "22".repeat(32)) as Hex;
const CFG = { deadlineMs: 500, bandToleranceBps: 100, bandMaxToleranceBps: 500, txDeadlineS: 120, priceMaxAgeS: 3 * 3600, oracleDeviationBps: 300, hfToleranceBps: 100, swapMaxSlippageBps: 100, maxValueProbes: 24, grantExpiryWarnS: 7 * 86_400 };
const quiet = () => new Logger(memorySink().sink, "debug");

function baseRecord(over: Partial<DispatchRecord> = {}): DispatchRecord {
  const now = "2026-11-24T00:00:00.000Z";
  return { key: `${FAKE.toLowerCase()}:1:1:burn-derisk`, account: FAKE.toLowerCase() as Address, episode: 1, seq: 1, action: "burn-derisk", rung: "derisk", hf: 1.08, status: "PENDING", attempts: 0, createdAt: now, updatedAt: now, ...over };
}

async function rig() {
  const chain = newMockChain();
  const oil = new MockOilskin(chain, { router: ROUTER, lpVenue: LP_VENUE });
  oil.install([FAKE]); // the mock answers for FAKE exactly as the attacker's contract does: grantOf says yes
  // The chain the way it is: FAKE's code is not the clone runtime, and the factory never made it.
  const orig = chain.request.bind(chain);
  chain.request = (async (a: { method: string; params?: unknown }) => {
    if (a.method === "eth_getCode") {
      const who = String((a.params as unknown[])[0]).toLowerCase();
      return who === FAKE.toLowerCase() ? FAKE_CODE : "0x";
    }
    return orig(a);
  }) as typeof chain.request;
  chain.contracts.set(FACTORY.toLowerCase(), (data) => {
    const { functionName } = decodeFunctionData({ abi: oilskinAccountFactoryAbi, data });
    return encodeFunctionResult({ abi: oilskinAccountFactoryAbi as Abi, functionName, result: "0x0000000000000000000000000000000000000000" } as never);
  });
  const client = chain.publicClient();
  const wallet = createWalletClient({ account: privateKeyToAccount(KEY), chain: base, transport: chain.transport() });
  const reader = new AaveReader(client, aaveAddressesFromShared(), reserveSpecsFromShared(), { deadlineMs: 500 });
  const notifier = { failures: 0, channels: ["test"], hasPersonChannel: true, deliver: async () => ({ personReached: true }) };
  const deps = { client, wallet, keeper: KEEPER, router: ROUTER, lpVenue: LP_VENUE, usdc: USDC, reader, ladder: HF_LADDER, log: quiet(), config: CFG, now: () => new Date(Number(chain.nowS) * 1000), notifier, factory: FACTORY };
  const dispatcher = new KeeperDispatcher(deps as never);
  // The attacker's setup: the burn grant (its own answer), the recipient it set on the router, a few units of idle USDC.
  oil.grant(KEEPER, ROUTER, GRANT_SELECTORS["StrategyRouter.closeLpAndBurn"], {});
  oil.solanaRecipients.set(FAKE.toLowerCase(), RECIPIENT);
  oil.usdcBalances.set(FAKE.toLowerCase(), 1_000n); // $0.001: enough that the mock router's maxFee rule lets the simulation through
  return { chain, oil, dispatcher };
}

describe("RT-20261124-15: a contract that is not an Oilskin account poses as a paired Base account", () => {
  it("(a) the keeper refuses, permanently, to sign or send anything to a Base 'account' the factory never made", async () => {
    const r = await rig();
    const res = await r.dispatcher.dispatchBurn({ record: baseRecord(), usdcNeeded: 1_000_000n, expectedRecipient: RECIPIENT, collateralAssetForProbe: CBBTC, maxFeeBps: 2, minFinalityThreshold: 1000 });
    const sends = r.chain.calls.filter((c) => c.method === "eth_sendRawTransaction").length;
    assert.equal(sends, 0, `ATTACK WORKED: the keeper's Base wallet signed and broadcast ${sends} execAsKeeper transaction(s) to the attacker's contract ${FAKE}, with a gas limit the attacker's code chose through eth_estimateGas (result ${res.status})`);
    assert.equal(res.status, "REFUSED", `ATTACK WORKED: dispatchBurn to a non-factory contract returned ${res.status}, not REFUSED`);
    assert.equal((res as { permanent?: boolean }).permanent, true, "ATTACK WORKED: the refusal of a fake account is not permanent, so it is retried every tick");
  });

  it("(b) a final burn receipt that reverted, or carries no router BurnedToSolana, is terminal and cannot hold a crossing open forever", async () => {
    const r = await rig();
    const hash = ("0x" + "ee".repeat(32)) as Hex;
    // What the attacker's no-op execAsKeeper leaves: a successful transaction with no events at all.
    r.chain.receipts.set(hash, { status: "0x1", blockNumber: r.chain.blockNumber, logs: [] });
    const ok = await r.dispatcher.confirmBurn(baseRecord({ status: "SENT", txHash: hash }));
    assert.equal(ok.status, "FAILED");
    assert.equal((ok as { permanent?: boolean }).permanent, true, `ATTACK WORKED: an event-less burn receipt is FAILED but not permanent ("${(ok as { error?: string }).error}"); the Solana monitor keeps that crossing open for ever and never prunes it`);
    // And a reverted one: nothing left the account, so nothing is in flight.
    r.chain.receipts.set(hash, { status: "0x0", blockNumber: r.chain.blockNumber, logs: [] });
    const rv = await r.dispatcher.confirmBurn(baseRecord({ status: "SENT", txHash: hash }));
    assert.equal((rv as { permanent?: boolean }).permanent, true, "ATTACK WORKED: a reverted burn receipt is FAILED but not permanent, so the crossing it opened never closes");
  });

  it("(c) N stuck crossings cannot push a real user's crossing out of the Solana resume budget for more than ceil((N+1)/budget) ticks", async () => {
    const N = 50;
    const BUDGET = 10;
    const iso = "2026-11-24T00:00:00.000Z";
    const crossing = (i: number, status: "FAILED" | "SENT"): SolanaDispatchRecord =>
      ({ key: `acct${i}:1:1:burn-derisk`, account: Keypair.generate().publicKey.toBase58(), episode: 1, seq: 1, action: "burn-derisk", rung: "derisk", hf: 1.08, status, attempts: 1, createdAt: iso, updatedAt: iso, error: status === "FAILED" ? "Base burn: receipt succeeded but carries no BurnedToSolana for this account with a positive amount — not a burn" : undefined, bridge: { chain: "base", stage: "burn-sent", burnTxHash: "0x" + i.toString(16).padStart(64, "0"), amountUsdc: "0", recipient: RECIPIENT } }) as unknown as SolanaDispatchRecord;
    // The attacker's N records, stuck as (b) shows they are, then one real user's crossing, waiting on its receipt.
    const dispatches: SolanaDispatchRecord[] = [...Array.from({ length: N }, (_, i) => crossing(i, "FAILED")), crossing(N, "SENT")];
    const victim = dispatches[N];
    const store = {
      listDispatches: (f?: { account?: string }) => dispatches.filter((d) => !f?.account || d.account === f.account),
      getAccount: () => undefined,
      mutate: async (fn: (s: { dispatches: SolanaDispatchRecord[] }) => void) => fn({ dispatches }),
    };
    const resumed: string[][] = [];
    let tickKeys: string[] = [];
    const dispatcher: SolanaDispatcher = {
      dispatch: async () => ({ status: "REFUSED", reason: "not used" }),
      confirm: async (rec: SolanaDispatchRecord): Promise<SolanaDispatchResult> => {
        tickKeys.push(rec.key);
        if (rec.key === victim.key) return { status: "SENT", signature: rec.bridge!.burnTxHash, bridge: { ...rec.bridge!, stage: "burn-confirmed", amountUsdc: "1000000000", nonce: "0x" + "11".repeat(32) } };
        // Exactly what the real path returns today for the attacker's receipt (confirmBurn → mapBurn).
        return { status: "FAILED", error: rec.error! };
      },
    } as unknown as SolanaDispatcher;
    // The head read fails, so a tick is the resume pass alone (what this attack targets).
    const reader = { slot: async () => { throw new Error("rpc: offline in this test"); }, blockTime: async () => 0n, discover: async () => [] };
    const monitor = new SolanaMonitor({ reader: reader as never, store: store as never, ladder: SOLANA_LADDER, dispatcher, log: quiet(), config: { concurrency: 2, unknownEscalationStreak: 2, maxDispatchAttempts: 3, maxResumePerTick: BUDGET, dispatchDeadlineMs: 5_000, maxRungRefires: 2 }, valuationParams: { priceMaxAgeS: 180, independentMaxAgeS: 120, oracleDeviationBps: 200, hfToleranceBps: 100, requireIndependent: false }, simPayer: Keypair.generate().publicKey });
    const ticks = Math.ceil((N + 1) / BUDGET);
    for (let t = 0; t < ticks; t++) {
      tickKeys = [];
      const ac = new AbortController();
      await monitor.tick({ signal: ac.signal, bump: () => undefined, end: () => undefined });
      resumed.push(tickKeys);
    }
    const firstTick = resumed.findIndex((k) => k.includes(victim.key));
    assert.ok(resumed.every((k) => k.length === BUDGET), "control: every tick spent its whole resume budget");
    assert.notEqual(firstTick, -1, `ATTACK WORKED: in ${ticks} ticks the real user's crossing was never resumed; the ${N} attacker records filled the ${BUDGET}-record budget every tick (offset moved by one per tick). It first comes up at tick ~${N + 1 - BUDGET + 1}`);
    assert.equal(victim.bridge?.stage, "burn-confirmed", "ATTACK WORKED: the real user's crossing did not advance");
  });

  it("(d) a MessageSent from a contract that is not Circle's transmitter cannot replace the real burn's Circle nonce", () => {
    const amount = 2n;
    const nonceOf = (b: number) => new Uint8Array(32).fill(b);
    const message = (nonce: Uint8Array) =>
      ("0x" + Buffer.from(encodeCctpBurnMessageV2({
        version: 1, sourceDomain: CCTP_DOMAINS.base, destinationDomain: CCTP_DOMAINS.solana, nonce,
        sender: evmAddressToBytes32(CCTP_V2_BASE.tokenMessengerV2), recipient: new Uint8Array(32).fill(0xa6), destinationCaller: new Uint8Array(32),
        minFinalityThreshold: 1000, finalityThresholdExecuted: 1000,
        body: { version: 1, burnToken: evmAddressToBytes32(USDC), mintRecipient: Uint8Array.from(Buffer.from(RECIPIENT.slice(2), "hex")), amount, messageSender: evmAddressToBytes32(FAKE), maxFee: 1n, feeExecuted: 0n, expirationBlock: 1n, hookData: new Uint8Array(0) },
      })).toString("hex")) as Hex;
    const sent = (from: Address, nonce: Uint8Array) => ({ address: from, topics: encodeEventTopics({ abi: cctpTransmitterAbi, eventName: "MessageSent" }) as Hex[], data: encodeAbiParameters([{ type: "bytes" }], [message(nonce)]) });
    const logs = [
      sent(CCTP_V2_BASE.messageTransmitterV2 as Address, nonceOf(0x11)),
      {
        address: CCTP_V2_BASE.tokenMessengerV2 as Address,
        topics: encodeEventTopics({ abi: cctpMessengerAbi, eventName: "DepositForBurn", args: { burnToken: USDC, depositor: FAKE, minFinalityThreshold: 1000 } }) as Hex[],
        data: encodeAbiParameters([{ type: "uint256" }, { type: "bytes32" }, { type: "uint32" }, { type: "bytes32" }, { type: "bytes32" }, { type: "uint256" }, { type: "bytes" }], [amount, RECIPIENT, CCTP_DOMAINS.solana, ("0x" + "a6".repeat(32)) as Hex, ("0x" + "00".repeat(32)) as Hex, 1n, "0x"]),
      },
      {
        address: ROUTER,
        topics: encodeEventTopics({ abi: strategyRouterAbi, eventName: "BurnedToSolana", args: { account: FAKE, recipient: RECIPIENT } }) as Hex[],
        data: encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }, { type: "uint32" }, { type: "uint256" }, { type: "uint256" }, { type: "uint256" }], [amount, 1n, 1000, 0n, 0n, 0n]),
      },
      // The fake account, after the real burn returns, emits its own MessageSent: same amount, same recipient.
      sent(FAKE, nonceOf(0x99)),
    ];
    const s = summarizeBurns(logs as never, FAKE, ROUTER);
    assert.equal(s.burned, amount, "control: the router's burn is read");
    assert.equal(s.message?.nonce, "0x" + "11".repeat(32), `ATTACK WORKED: the confirmed record carries the forged nonce ${s.message?.nonce} from ${FAKE}, not Circle's 0x11…; Circle answers not-found for it for ever`);
  });
});
