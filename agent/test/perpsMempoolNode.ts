/**
 * A HyperEVM node with a transaction pool, for the perps keeper's nonce tests (RT-20261128-1; the founder chose on
 * 2026-11-29 to build it before a fifth design). The FakeHyperEvm alone mines every send the moment it arrives and
 * answers every nonce read from one count, so pending == latest: a pooled original, a fee replacement or a lagging
 * backend can never show there. This node sits in front of it:
 *
 *  - Sends are POOLED, never mined on arrival. `mine(n)` makes n blocks; each includes, per sender and in nonce order,
 *    the pooled transactions whose maxFeePerGas covers that block's base fee, and stops at the first that does not
 *    (a nonce gap, or an underpriced transaction, blocks everything above it, as on any EVM node).
 *  - A send below the sender's mined count is refused "nonce too low"; the same bytes again "already known"; onto a
 *    pooled (sender, nonce) it replaces the pooled one only when BOTH its maxFeePerGas and its maxPriorityFeePerGas
 *    are at least 110 % of the pooled one's (geth's default price bump), else "replacement transaction underpriced".
 *    A send above the contiguous run is queued behind the gap, or refused "nonce too high" (`queuesGaps: false`).
 *  - Nonce reads: `latest` = mined; `pending` = mined + the contiguous pooled run above it; a block number = mined at
 *    or before that block. Each may be served by a lagging backend (`backend.latest` / `.pending` / `.at`, a function
 *    of the honest answer) or by one-shot scripted answers (`script.latest` / `.pending`, shifted per read).
 *  - Fees: `baseFee` (what the next block charges, and what eth_getBlockByNumber reports) and `tipEstimate` (what
 *    eth_maxPriorityFeePerGas answers). Both may move between blocks.
 *  - HyperCore: a mined protect queues its CoreWriter action on the FakeHyperEvm (its checks and budgets run at
 *    MINING, against the state then); with `coreWriterDelay` set the action lands that many blocks after its block,
 *    else only when the test calls `evm.land()`.
 *
 * Nothing leaves the process: transactions are signed by viem with a test key and parsed back here.
 */
import { keccak256, parseTransaction, recoverTransactionAddress, numberToHex, hexToBigInt, type Hex } from "viem";
import type { Address } from "../src/types/evm.js";
import type { FakeHyperEvm, PendingAction } from "./perpsFixtures.js";

export interface PooledTx {
  raw: Hex;
  hash: Hex;
  from: string;
  nonce: number;
  maxFee: bigint;
  tip: bigint;
  /** "protect" when it decodes as execAsKeeper (a self-transfer is "self"). */
  kind: "protect" | "self" | "other";
  at: bigint;
}

export interface MinedTx extends PooledTx {
  block: bigint;
  status: "0x1" | "0x0";
}

export interface MempoolNodeOpts {
  /** A real node queues a nonce above the contiguous run; false refuses it "nonce too high". Default true. */
  queuesGaps?: boolean;
  baseFee?: bigint;
  tipEstimate?: bigint;
  /** Blocks after its own block at which a mined protect's CoreWriter action lands; null = only on `evm.land()`. */
  coreWriterDelay?: number | null;
  /** Seconds each block advances the clock. */
  blockSeconds?: bigint;
}

const BUMP_NUM = 110n;
const BUMP_DEN = 100n;

export class MempoolNode {
  readonly pool = new Map<string, Map<number, PooledTx>>();
  readonly mined: MinedTx[] = [];
  /** Every submission, accepted or not, in arrival order. */
  readonly submissions: { tx: PooledTx; outcome: string }[] = [];
  /** Every nonce read: the tag, the honest answer and what was served. */
  readonly reads: { tag: string; honest: number; served: number }[] = [];
  baseFee: bigint;
  tipEstimate: bigint;
  queuesGaps: boolean;
  coreWriterDelay: number | null;
  blockSeconds: bigint;
  backend: {
    latest?: (honest: number) => number;
    pending?: (honest: number) => number;
    at?: (honest: number, block: bigint) => number;
    /** A lagging receipt backend: return false to answer "not found" for a mined transaction's receipt. */
    receipt?: (hash: Hex) => boolean;
  } = {};
  /** Take the next N accepted sends into the pool but lose the reply (the caller sees a transport error). */
  loseReplies = 0;
  /**
   * A proposer that already holds the original: a valid replacement is accepted (its hash returned) but the ORIGINAL
   * stays in the pool and is what mines (rule 4's converse).
   */
  originalWins = false;
  script: { latest: number[]; pending: number[] } = { latest: [], pending: [] };
  /** A node-side refusal before the pool rules (e.g. "insufficient funds"): return the message, or null to admit. */
  refuse: ((tx: PooledTx) => string | null) | null = null;
  private readonly count = new Map<string, number>();
  private readonly execute: (raw: Hex) => Promise<Hex> | Hex;

  constructor(readonly evm: FakeHyperEvm, o: MempoolNodeOpts = {}) {
    this.baseFee = o.baseFee ?? 1_000_000n;
    this.tipEstimate = o.tipEstimate ?? 1_000n;
    this.queuesGaps = o.queuesGaps ?? true;
    this.coreWriterDelay = o.coreWriterDelay === undefined ? 1 : o.coreWriterDelay;
    this.blockSeconds = o.blockSeconds ?? 1n;
    const chain = evm.chain;
    const exec = chain.onSendRawTransaction;
    if (!exec) throw new Error("the FakeHyperEvm has no raw-transaction handler to mine into");
    this.execute = exec;
    chain.onSendRawTransaction = (raw) => this.submit(raw);
    const inner = chain.request.bind(chain);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (chain as any).request = async (args: { method: string; params?: unknown }) => {
      const p = (args.params ?? []) as unknown[];
      switch (args.method) {
        case "eth_getTransactionCount":
          return numberToHex(this.nonceRead(String(p[0]), String(p[1] ?? "latest")));
        case "eth_maxPriorityFeePerGas":
          return numberToHex(this.tipEstimate);
        case "eth_gasPrice":
          return numberToHex(this.baseFee + this.tipEstimate);
        case "eth_getTransactionReceipt": {
          const h = String(p[0]) as Hex;
          if (this.backend.receipt && !this.backend.receipt(h)) return null;
          return inner(args);
        }
        case "eth_getBlockByNumber": {
          const b = (await inner(args)) as Record<string, unknown> | string;
          return typeof b === "object" && b !== null ? { ...b, baseFeePerGas: numberToHex(this.baseFee) } : b;
        }
        default:
          return inner(args);
      }
    };
  }

  /** Give `sender` `n` already-mined transactions (they consumed nonces 0..n-1 before the scene). */
  seed(sender: string, n: number): void {
    const a = sender.toLowerCase();
    this.count.set(a, n);
    this.evm.chain.txCount.set(a, n);
  }

  latest(sender: string): number {
    return this.count.get(sender.toLowerCase()) ?? 0;
  }

  pending(sender: string): number {
    const a = sender.toLowerCase();
    let n = this.latest(a);
    const p = this.pool.get(a);
    while (p?.has(n)) n++;
    return n;
  }

  /** The node forgets a pooled transaction (eviction, a restart, a pool limit). */
  drop(hash: Hex): boolean {
    for (const p of this.pool.values()) {
      for (const [n, tx] of p) {
        if (tx.hash === hash) {
          p.delete(n);
          return true;
        }
      }
    }
    return false;
  }

  pooled(sender?: string): PooledTx[] {
    const all = [...this.pool.entries()].filter(([s]) => !sender || s === sender.toLowerCase()).flatMap(([, m]) => [...m.values()]);
    return all.sort((x, y) => x.nonce - y.nonce);
  }

  private nonceRead(sender: string, tag: string): number {
    const a = sender.toLowerCase();
    if (tag === "pending") {
      const honest = this.pending(a);
      const served = this.script.pending.length > 0 ? this.script.pending.shift()! : this.backend.pending ? this.backend.pending(honest) : honest;
      this.reads.push({ tag, honest, served });
      return served;
    }
    if (tag === "latest" || tag === "safe" || tag === "finalized") {
      const honest = this.latest(a);
      const served = this.script.latest.length > 0 ? this.script.latest.shift()! : this.backend.latest ? this.backend.latest(honest) : honest;
      this.reads.push({ tag, honest, served });
      return served;
    }
    const block = hexToBigInt(tag as Hex);
    const honest = this.mined.filter((m) => m.from === a && m.block <= block).length + this.seededBelow(a);
    const served = this.backend.at ? this.backend.at(honest, block) : honest;
    this.reads.push({ tag: `at ${block}`, honest, served });
    return served;
  }

  /** Seeded transactions count as mined before every block the scene makes. */
  private seededBelow(a: string): number {
    return this.latest(a) - this.mined.filter((m) => m.from === a).length;
  }

  private async submit(raw: Hex): Promise<Hex> {
    const t = parseTransaction(raw);
    const from = ((await recoverTransactionAddress({ serializedTransaction: raw as never })) as string).toLowerCase();
    const hash = keccak256(raw);
    const nonce = t.nonce ?? 0;
    const maxFee = (t as { maxFeePerGas?: bigint }).maxFeePerGas ?? (t as { gasPrice?: bigint }).gasPrice ?? 0n;
    const tip = (t as { maxPriorityFeePerGas?: bigint }).maxPriorityFeePerGas ?? (t as { gasPrice?: bigint }).gasPrice ?? 0n;
    const to = ((t.to ?? "0x") as string).toLowerCase();
    const kind: PooledTx["kind"] = to === from ? "self" : (t.data ?? "0x").length > 2 ? "protect" : "other";
    const tx: PooledTx = { raw, hash, from, nonce, maxFee, tip, kind, at: this.evm.chain.blockNumber };
    const refuse = (msg: string): never => {
      this.submissions.push({ tx, outcome: msg });
      throw Object.assign(new Error(msg), { code: -32000 });
    };
    const scripted = this.refuse?.(tx);
    if (scripted) refuse(scripted);
    const done = this.latest(from);
    if (nonce < done) refuse(`nonce too low: next nonce ${done}, tx nonce ${nonce}`);
    let p = this.pool.get(from);
    if (!p) this.pool.set(from, (p = new Map()));
    const old = p.get(nonce);
    if (old) {
      if (old.hash === hash) refuse("already known");
      if (maxFee * BUMP_DEN < old.maxFee * BUMP_NUM || tip * BUMP_DEN < old.tip * BUMP_NUM) refuse("replacement transaction underpriced");
      if (this.originalWins) {
        this.submissions.push({ tx, outcome: `accepted, original ${old.hash} kept` });
        return hash;
      }
      p.set(nonce, tx);
      this.submissions.push({ tx, outcome: `replaced ${old.hash}` });
      return hash;
    }
    const run = this.pending(from);
    if (nonce > run && !this.queuesGaps) refuse(`nonce too high: next nonce ${run}, tx nonce ${nonce}`);
    p.set(nonce, tx);
    this.submissions.push({ tx, outcome: nonce > run ? "queued" : "pooled" });
    if (this.loseReplies > 0) {
      this.loseReplies--;
      throw Object.assign(new Error("fetch failed: the connection closed before a reply (the node took the transaction)"), { code: -32603 });
    }
    return hash;
  }

  /** Make `blocks` blocks: each mines the minable pooled run of every sender, then lands what the delay allows. */
  async mine(blocks = 1): Promise<MinedTx[]> {
    const out: MinedTx[] = [];
    for (let i = 0; i < blocks; i++) {
      this.evm.advance(1n, this.blockSeconds);
      const block = this.evm.chain.blockNumber;
      for (const [from, p] of this.pool) {
        for (;;) {
          const n = this.latest(from);
          const tx = p.get(n);
          if (!tx || tx.maxFee < this.baseFee) break;
          p.delete(n);
          let status: "0x1" | "0x0" = "0x1";
          if (tx.kind === "protect") {
            const before = this.evm.reverted.length;
            await this.execute(tx.raw);
            if (this.evm.reverted.length > before) status = "0x0";
          } else {
            // a plain transfer (the keeper's zero-value self-transfer) succeeds and moves nothing the scene models
            this.evm.chain.receipts.set(tx.hash.toLowerCase(), { status, blockNumber: block });
            this.evm.sent.push({ from: tx.from as Address, to: tx.from as Address, rung: -1, topUpE6: 0n, reduceSz: 0n, nonce: tx.nonce, hash: tx.hash });
          }
          this.count.set(from, n + 1);
          this.evm.chain.txCount.set(from, n + 1);
          const m: MinedTx = { ...tx, block, status };
          this.mined.push(m);
          out.push(m);
        }
      }
      this.landDue(block);
    }
    return out;
  }

  /** Mine until nothing minable is left (at most `cap` blocks). */
  async mineAll(cap = 64): Promise<MinedTx[]> {
    const out: MinedTx[] = [];
    for (let i = 0; i < cap; i++) {
      const before = this.mined.length;
      out.push(...(await this.mine(1)));
      if (this.mined.length === before && !this.evm.pending.length) break;
    }
    return out;
  }

  private landDue(block: bigint): void {
    if (this.coreWriterDelay === null) return;
    const due = this.evm.pending.filter((a) => a.atBlock + BigInt(this.coreWriterDelay!) <= block);
    if (!due.length) return;
    this.evm.pending = this.evm.pending.filter((a) => !due.includes(a));
    for (const a of due) landOne(this.evm, a);
  }

  /** Protects that MINED and passed the account's checks (status 1), optionally for one account. */
  protects(account?: Address): MinedTx[] {
    return this.mined.filter((m) => m.kind === "protect" && m.status === "0x1" && (!account || this.evm.sent.some((s) => s.hash === m.hash && s.to.toLowerCase() === account.toLowerCase())));
  }

  /** The rung a mined protect asked for (1 repay, 2 derisk, 3 emergency), from the FakeHyperEvm's decode. */
  rungOf(m: PooledTx): number {
    return this.evm.sent.find((s) => s.hash === m.hash)?.rung ?? -1;
  }
}

/** The FakeHyperEvm's `land()` for one action: the reduce fills in full, the top-up moves. */
function landOne(evm: FakeHyperEvm, p: PendingAction): void {
  const a = evm.accounts.get(p.account.toLowerCase())!;
  if (p.topUpE6 > 0n) {
    a.spotE6 -= p.topUpE6;
    a.accountValueE6 += p.topUpE6;
  }
  if (p.reduceSz > 0n) a.szi += p.reduceSz;
}
