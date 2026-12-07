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
import { CCTP_V2_BASE, HYPERLIQUID } from "@zyo/shared";
import { ACCOUNT_ABI, FACTORY_ABI, PERP_VENUE_ABI, ROUTER_ABI } from "./abi/oilskin";
import { BASE_TOKENS, CHAIN_ID } from "./chain";
import { ERC20_ABI } from "./abi/aave";
import { lpEntriesClosedLine, peripheralCall, plainCall, type AccountCall, type Deployment, type WriteSpec } from "./plan";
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

/** The plain calls an arrival starts with: deliver (unless already delivered), then the return address (first loop only). */
function arrivalPlainCalls(i: LoopArrivalInput, d: Deployment): AccountCall[] {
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
  return calls;
}

/** One owner transaction around `calls`: through the factory for a first-time user, the account's execBatch otherwise. */
function asOwnerBatch(i: LoopArrivalInput, d: Deployment, calls: AccountCall[]): WriteSpec {
  const args = [calls] as const;
  if (!i.accountDeployed) {
    return { address: d.factory, abi: FACTORY_ABI, functionName: "createAccountAndExec", args, data: encodeFunctionData({ abi: FACTORY_ABI, functionName: "createAccountAndExec", args }) };
  }
  return { address: i.account as Address, abi: ACCOUNT_ABI, functionName: "execBatch", args, data: encodeFunctionData({ abi: ACCOUNT_ABI, functionName: "execBatch", args }) };
}

/** One owner transaction: deliver (plain, unless already delivered) → record the recipient (plain, first loop only) → openLpOnly (callback). */
export function encodeLoopArrival(i: LoopArrivalInput): WriteSpec {
  const d = i.deployment;
  if (!d || d.demo || !i.account) throw new Error("no live deployment / account — the arrival cannot be encoded");
  if (i.lpOnly.usdcAmount <= 0n) throw new Error("no USDC to put in the pool");
  // D26: the router refuses `openLpOnly` while the registry owner has closed new liquidity positions, and the whole
  // batch with it. The screen that signs this must re-read the switch (`readLpEntries`) just before, and offer
  // `encodeLoopDeliveryOnly` instead while it is closed: the bridged USDC is the user's either way.
  if (d.lpEntriesClosed) throw new Error(`${lpEntriesClosedLine(d.lpEntriesReason)} The bridged USDC can still be brought into your account without opening a position.`);
  const calls = arrivalPlainCalls(i, d);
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
  return asOwnerBatch(i, d, calls);
}

/**
 * The arrival without the pool (D26 review L1, 2026-11-29): deliver Circle's message and, on a first loop, record the
 * return address — plain calls only, nothing with rights over the account. For when new liquidity positions are closed
 * (or the user would rather hold): the USDC lands in the account, where it is the user's, and the Solana loan is
 * unchanged. `lpOnly` is ignored.
 */
export function encodeLoopDeliveryOnly(i: LoopArrivalInput): WriteSpec {
  const d = i.deployment;
  if (!d || d.demo || !i.account) throw new Error("no live deployment / account — the delivery cannot be encoded");
  const calls = arrivalPlainCalls(i, d);
  if (calls.length === 0) throw new Error("nothing to send: the message is already delivered and the return address is recorded");
  return asOwnerBatch(i, d, calls);
}

/**
 * The perps leg's way home on Base (FLOWS.md §9 row 5, 2026-11-23): `HyperliquidPerpVenue.burnToBase` names
 * `destinationCaller = 0`, so the user's own Base account delivers Circle's message as a plain call and, in the same
 * transaction, sends the USDC on to the wallet — instead of a delivery and a transfer signed apart. Proven on the
 * contracts by `contracts/test/PerpArrivalBatch.t.sol`. `deliver: false` when anyone else already delivered;
 * `toWallet: null` keeps the USDC in the account. No screen signs this yet (stage 4).
 */
export interface PerpHomeArrivalInput {
  deployment: Deployment | null;
  account: Address | null;
  deliver: boolean;
  message: Hex;
  attestation: Hex;
  /** The owner's wallet and the amount to send it, in USDC base units; null keeps it in the account. */
  toWallet: { wallet: Address; amount: bigint } | null;
  messageTransmitter?: Address;
  /** The USDC CCTP mints here. Required off Base mainnet: on Base Sepolia the build's lending USDC is a different token. */
  usdc?: Address;
}

export function encodePerpHomeArrival(i: PerpHomeArrivalInput): WriteSpec {
  const d = i.deployment;
  if (!d || d.demo || !i.account) throw new Error("no live deployment / account — the way home cannot be encoded");
  if (!i.deliver && !i.toWallet) throw new Error("nothing to do: the message is already delivered and the USDC stays in the account");
  const calls: AccountCall[] = [];
  if (i.deliver) {
    if (!/^0x[0-9a-fA-F]{2,}$/.test(i.message)) throw new Error("no CCTP message to deliver");
    if (!/^0x[0-9a-fA-F]{2,}$/.test(i.attestation)) throw new Error("no attestation — Circle has not signed this message yet");
    if (!i.messageTransmitter && CHAIN_ID !== 8453) throw new Error(`no MessageTransmitterV2 is pinned for chain ${CHAIN_ID} — pass the testnet transmitter explicitly`);
    const transmitter = i.messageTransmitter ?? (CCTP_V2_BASE.messageTransmitterV2 as Address);
    calls.push(plainCall(transmitter, encodeFunctionData({ abi: TRANSMITTER_ABI, functionName: "receiveMessage", args: [i.message, i.attestation] })));
  }
  if (i.toWallet) {
    if (i.toWallet.amount <= 0n) throw new Error("no USDC to send to the wallet");
    if (!i.usdc && CHAIN_ID !== 8453) throw new Error(`no CCTP USDC is pinned for chain ${CHAIN_ID} — pass the token Circle mints there explicitly`);
    const token = i.usdc ?? (BASE_TOKENS.USDC.address as Address);
    calls.push(plainCall(token, encodeFunctionData({ abi: ERC20_ABI, functionName: "transfer", args: [i.toWallet.wallet, i.toWallet.amount] })));
  }
  const args = [calls] as const;
  return { address: i.account, abi: ACCOUNT_ABI, functionName: "execBatch", args, data: encodeFunctionData({ abi: ACCOUNT_ABI, functionName: "execBatch", args }) };
}

/**
 * The perps leg's arrival on HyperEVM (FLOWS.md §9 row 5, 2026-11-23): Base's `burnToPerp` (on `PerpsRouter` since
 * 2026-12-07, not the `StrategyRouter`) names
 * `destinationCaller = 0`, so the user's own HyperEVM account delivers Circle's message as a plain call and, in the
 * same transaction, moves the USDC onto HyperCore with `fundCore` (reserve to spot, margin to the perp dex). A
 * first-time account is deployed in the same transaction by `createAccountAndExec`. `open` cannot join: it reads
 * HyperCore through the precompiles, which do not show the adapter deposit within the block. Proven on the contracts
 * by `contracts/test/PerpArrivalBatch.t.sol` — the EVM half, against CCTP and HyperCore mocks. Whether HyperCore credits
 * the spot leg and a never-touched account is still `VERIFIED-PERPS-FACTS` §7.6 D0b items 3–4, open, for `fundCore`
 * however it is signed. No screen signs this yet (stage 4).
 */
export interface PerpArrivalInput {
  /** HyperEVM mainnet (999) uses Circle's verified transmitter; the testnet (998) must name its own. */
  chainId: 999 | 998;
  /** The HyperEVM deployment: the account factory and the perp venue. */
  factory: Address;
  venue: Address;
  account: Address | null;
  accountDeployed: boolean;
  deliver: boolean;
  message: Hex;
  attestation: Hex;
  /**
   * USDC (10^6) to the spot balance (the reserve) and to the perp balance (the margin). Their sum must fit what the
   * account holds after delivery — the message's amount less Circle's executed fee, plus any idle USDC — or
   * `fundCore` reverts `UsdcShort` and the whole batch, delivery included, rolls back (nothing is lost; anyone may
   * deliver again).
   */
  toSpotE6: bigint;
  toPerpE6: bigint;
  messageTransmitter?: Address;
}

export function encodePerpArrival(i: PerpArrivalInput): WriteSpec {
  if (!i.account) throw new Error("no HyperEVM account — the arrival cannot be encoded");
  if (i.toSpotE6 + i.toPerpE6 <= 0n) throw new Error("nothing to move onto HyperCore");
  const calls: AccountCall[] = [];
  if (i.deliver) {
    if (!/^0x[0-9a-fA-F]{2,}$/.test(i.message)) throw new Error("no CCTP message to deliver");
    if (!/^0x[0-9a-fA-F]{2,}$/.test(i.attestation)) throw new Error("no attestation — Circle has not signed this message yet");
    if (!i.messageTransmitter && i.chainId !== HYPERLIQUID.chainId) throw new Error(`no MessageTransmitterV2 is pinned for chain ${i.chainId} — pass the testnet transmitter explicitly`);
    const transmitter = i.messageTransmitter ?? (HYPERLIQUID.cctp.messageTransmitterV2 as Address);
    calls.push(plainCall(transmitter, encodeFunctionData({ abi: TRANSMITTER_ABI, functionName: "receiveMessage", args: [i.message, i.attestation] })));
  }
  calls.push(peripheralCall(i.venue, encodeFunctionData({ abi: PERP_VENUE_ABI, functionName: "fundCore", args: [i.toSpotE6, i.toPerpE6] })));
  const args = [calls] as const;
  if (!i.accountDeployed) {
    return { address: i.factory, abi: FACTORY_ABI, functionName: "createAccountAndExec", args, data: encodeFunctionData({ abi: FACTORY_ABI, functionName: "createAccountAndExec", args }) };
  }
  return { address: i.account, abi: ACCOUNT_ABI, functionName: "execBatch", args, data: encodeFunctionData({ abi: ACCOUNT_ABI, functionName: "execBatch", args }) };
}
