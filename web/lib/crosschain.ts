/**
 * The cross-chain loop's Base arrival in ONE owner transaction (signature reduction 3, docs/FLOWS.md §9, 2026-11-23).
 *
 * USDC burned on Solana by the user's own Oilskin program arrives on Base when someone delivers Circle's attested
 * message to `MessageTransmitterV2.receiveMessage`. The burn names `destinationCaller = 0` (deposit_for_burn.rs),
 * so the user's own account may be that someone — as a PLAIN call (no rights over the account) inside the same
 * batch that, on the first loop, records the Solana recipient the keeper's `closeLpAndBurn` may burn back to, and
 * opens the pool position (`openLpOnly`, the only call with callback rights). A first-time user does all of it
 * through `factory.createAccountAndExec`, which also deploys the account the message minted to.
 *
 * The listed alternative — a delivery, a recipient and an open each signed alone — is three Base prompts; this is
 * one. Proven on the contracts by `contracts/test/LoopArrivalBatch.t.sol`. Nothing here moves custody: the batch is
 * the owner's own transaction, and the keeper's grants are untouched.
 *
 * No screen signs this yet: the crossing is a stage-3 flow (MASTER-PLAN §5). This is the encoding it will use.
 */
import { encodeFunctionData, parseAbi, type Address, type Hex } from "viem";
import { CCTP_V2_BASE } from "@zyo/shared";
import { ACCOUNT_ABI, FACTORY_ABI, ROUTER_ABI } from "./abi/oilskin";
import { CHAIN_ID } from "./chain";
import { peripheralCall, plainCall, type AccountCall, type Deployment, type WriteSpec } from "./plan";
import type { PriceBand } from "./tickmath";

/** `MessageTransmitterV2.receiveMessage(bytes,bytes)`; selector pinned in packages/shared/src/cctp.ts (0x57ecfd28). */
const TRANSMITTER_ABI = parseAbi(["function receiveMessage(bytes message, bytes attestation) returns (bool)"]);

export interface LoopArrivalInput {
  deployment: Deployment | null;
  /** The user's Oilskin account on Base — the message's `mintRecipient` (predicted when not yet deployed). */
  account: Address | null;
  accountDeployed: boolean;
  /**
   * Whether this transaction delivers the message. False once `MessageTransmitterV2.usedNonces(nonce)` is set:
   * anyone may deliver (destinationCaller = 0) — a relayer, another tab — and a batch that delivers again reverts
   * on the used nonce, open included. The caller reads it; the USDC is then already in the account.
   */
  deliver: boolean;
  /** Circle's message and attestation, as the attestation API returns them (needed only when `deliver`). */
  message: Hex;
  attestation: Hex;
  /** The Solana account's USDC token account (32 bytes) — only when `router.solanaRecipient(account)` is still zero. */
  solanaRecipient: Hex | null;
  lpOnly: {
    usdcAmount: bigint;
    poolId: Hex;
    rangeWidthBps: number;
    rebalanceDelay: bigint;
    autoCompound: boolean;
    band: PriceBand;
    deadline: bigint;
  };
  /** Required off Base mainnet: the verified mainnet address has no code on Base Sepolia, where a call to it would succeed and deliver nothing. */
  messageTransmitter?: Address;
}

/** One owner transaction: deliver (plain, unless already delivered) → record the recipient (plain, first loop only) → openLpOnly (callback). */
export function encodeLoopArrival(i: LoopArrivalInput): WriteSpec {
  const d = i.deployment;
  if (!d || d.demo || !i.account) throw new Error("no live deployment / account — the arrival cannot be encoded");
  if (i.lpOnly.usdcAmount <= 0n) throw new Error("no USDC to put in the pool");
  if (i.deliver) {
    if (!/^0x[0-9a-fA-F]{2,}$/.test(i.message)) throw new Error("no CCTP message to deliver");
    if (!/^0x[0-9a-fA-F]{2,}$/.test(i.attestation)) throw new Error("no attestation — Circle has not signed this message yet");
  }
  if (i.solanaRecipient !== null && !/^0x[0-9a-fA-F]{64}$/.test(i.solanaRecipient)) throw new Error("the Solana recipient must be 32 bytes (a token account address)");

  const calls: AccountCall[] = [];
  if (i.deliver) {
    if (!i.messageTransmitter && CHAIN_ID !== 8453) throw new Error(`no MessageTransmitterV2 is pinned for chain ${CHAIN_ID} — pass the testnet transmitter explicitly`);
    const transmitter = i.messageTransmitter ?? (CCTP_V2_BASE.messageTransmitterV2 as Address);
    calls.push(plainCall(transmitter, encodeFunctionData({ abi: TRANSMITTER_ABI, functionName: "receiveMessage", args: [i.message, i.attestation] })));
  }
  if (i.solanaRecipient !== null) {
    calls.push(plainCall(d.router, encodeFunctionData({ abi: ROUTER_ABI, functionName: "setSolanaRecipient", args: [i.solanaRecipient] })));
  }
  const p = i.lpOnly;
  calls.push(
    peripheralCall(
      d.router,
      encodeFunctionData({
        abi: ROUTER_ABI,
        functionName: "openLpOnly",
        args: [{ usdcAmount: p.usdcAmount, poolId: p.poolId, rangeWidthBps: p.rangeWidthBps, rebalanceDelay: p.rebalanceDelay, autoCompound: p.autoCompound, band: { minSqrtPriceX96: p.band.minSqrtPriceX96, maxSqrtPriceX96: p.band.maxSqrtPriceX96 }, deadline: p.deadline }],
      }),
    ),
  );

  if (!i.accountDeployed) {
    const args = [calls] as const;
    return { address: d.factory, abi: FACTORY_ABI, functionName: "createAccountAndExec", args, data: encodeFunctionData({ abi: FACTORY_ABI, functionName: "createAccountAndExec", args }) };
  }
  const args = [calls] as const;
  return { address: i.account, abi: ACCOUNT_ABI, functionName: "execBatch", args, data: encodeFunctionData({ abi: ACCOUNT_ABI, functionName: "execBatch", args }) };
}
