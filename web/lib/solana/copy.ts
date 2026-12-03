/**
 * What the Solana surfaces must say (SOLANA-ARCHITECTURE.md §8, §9; RISKS.md §22): Kamino's own words first, as a
 * dated quotation (lib/solana/kamino-wording.json), then Oilskin's additions in plain words. Every sentence here is
 * a fact about the code or the venues; nothing claims a protection the program does not enforce; none of the words
 * in lib/copy.ts BANNED_WORDS describes any of it (test/copy.test.ts scans this file too).
 */
import wording from "./kamino-wording.json";
import type { SolanaDisclosureId } from "./yield";

export const KAMINO_WORDING = wording as { source: string; readAt: string; learnMore: string; quote: string };

/** The disclosures the yield route names by id; the words are ours. */
/**
 * Every disclosure the Solana route can name, plus the two the CROSS-CHAIN loop owes a user (BUILD-PLAN D6;
 * `CROSSCHAIN-LOOP-2026-09-12.md` §4). Those two are the web's own: the yield service never emits them,
 * because the loop is a choice made on the site rather than a state Kamino reports.
 */
export type SolanaCopyId = SolanaDisclosureId | "cross_chain_circle" | "cross_chain_two_chains";
export const SOLANA_DISCLOSURES: Record<SolanaCopyId, { title: string; body: string }> = {
  forecast_not_advice: {
    title: "Numbers, not advice",
    body: "Every figure on this screen is read from Solana at a stated slot or computed from those reads. It describes the position as it would be today; it is not a forecast of what ZEC will do, and it is not advice.",
  },
  bridged_zec: {
    title: "Your ZEC on Solana is a bridged token",
    body: "The ZEC used here is minted on Solana by a bridge program when ZEC is locked elsewhere. That bridge program can be upgraded by its operators, and it is the only thing that mints or redeems this token. It is not a coin on the Zcash chain, and none of the protections Zcash's own chain can give apply to it here: every amount, address and movement on this side is visible to anyone reading Solana, and the bridge operator sees the crossing.",
  },
  kamino_parameters_mutable: {
    title: "Kamino's market owner can change the rules",
    body: "The loan-to-value cap, the liquidation threshold, the deposit and borrow limits, the daily caps and the interest curve are parameters of Kamino's ZCASH market, and the market's owner can change any of them at any time. Oilskin reads them live and never assumes yesterday's numbers.",
  },
  usdc_freezable: {
    title: "Circle can freeze USDC",
    body: "USDC is issued by Circle, which can freeze any USDC token account, including yours and your Oilskin account's, and can pause the token.",
  },
  program_exit_only: {
    title: "The way out is through the Oilskin program",
    body: "Kamino does not let a position owned by a program account be handed to a wallet, so your collateral and debt live in a Kamino position that only the Oilskin program can operate. Repaying, withdrawing and closing all go through the program's instructions, which only your wallet can call. Whoever holds the program's upgrade authority can change the program — a single deployer key until it is handed to a Squads multisig, and that multisig afterwards.",
  },
  borrow_rate_moves: {
    title: "The borrow rate moves, including with your own borrow",
    body: "The USDC borrow rate is set by how much of Kamino's USDC pool is lent out. Your borrow raises it for you and for everyone else; the screen shows the rate after your borrow, not just the rate now.",
  },
  liquidation_at_chosen_hf: {
    title: "Liquidation at the health factor you chose",
    body: "If ZEC falls far enough, Kamino liquidates part of your collateral at a penalty Kamino sets (2–7 % today). The price at which that begins follows from the health factor you chose and is shown before you sign. The keeper you may authorise acts before that point, within the limits you set — only while its permission is live and only if it is running.",
  },
  cross_chain_circle: {
    title: "The loop to Base depends on Circle",
    body: "Moving your borrowed USDC to Base burns it on Solana and mints it on Base through Circle's Cross-Chain Transfer Protocol. Between those two moments the money exists only as a message Circle's attesters must sign: if they do not sign it, nothing arrives, and no one else can make it arrive. The fast path takes seconds and charges a fee; the standard path waits for Base to finalise, which is minutes. Circle can also refuse a particular account. Anyone can deliver the message once it is signed — it can only pay the account named in it, which is yours — so the wait is on Circle, not on Oilskin.",
  },
  cross_chain_two_chains: {
    title: "Protection across two chains is not one transaction",
    body: "When your collateral is on Solana and the borrowed USDC is working on Base, a protective step is five steps on two chains: close on Base, burn, wait for Circle, deliver on Solana, repay. Each one can be delayed by the thing that made it necessary — a falling market is also when fees spike and networks are busiest. While that sequence runs, the position on Solana is not yet improving. That is why Oilskin holds back USDC on Solana that can repay without crossing anything, and why a cross-chain position starts with more room than a Base-only one.",
  },
};

/** Oilskin's own risk list for the Solana review and positions pages. */
/**
 * Rendered in place of the "keeper-sells" card when the owner, in Advanced mode, sets the grant's sell budget to
 * zero. It has to say the consequence plainly: rungs 3 and 4 cannot act beyond idle USDC, and Kamino liquidates at
 * a health factor of 1 whatever the keeper is or is not allowed to do.
 */
export const SOLANA_KEEPER_NO_SELL = {
  id: "keeper-no-sell",
  title: "You chose: the keeper may not sell your ZEC",
  body: "The permission you sign lets the keeper repay from your account's idle USDC and nothing else. Its sell budget is zero, and the program refuses any sale on chain. If ZEC falls further than the idle USDC can answer, the de-risk and emergency rungs cannot act: the keeper tells you, and only you can add USDC, repay, or close the position. Kamino liquidates at a health factor of 1 whatever the keeper is allowed to do.",
} as const;

export const SOLANA_RISKS: readonly { id: string; title: string; body: string }[] = [
  { id: "bridged", ...SOLANA_DISCLOSURES.bridged_zec },
  { id: "kamino-owner", ...SOLANA_DISCLOSURES.kamino_parameters_mutable },
  { id: "usdc", ...SOLANA_DISCLOSURES.usdc_freezable },
  { id: "program-exit", ...SOLANA_DISCLOSURES.program_exit_only },
  {
    id: "keeper-sells",
    title: "The keeper may sell your ZEC",
    body: "If you grant the keeper protection, it can repay from your account's idle USDC and, when liquidation threatens, sell your ZEC to it: it pays USDC in and takes ZEC out at no worse than a fixed allowance under Kamino's oracle price — up to the daily budgets you sign, for the days you sign, and never more than the program checks on chain. Kamino also caps how much ZEC can leave its ZCASH market in each daily window, for everyone together: once other withdrawals have used that window up, the keeper cannot sell your ZEC and you cannot withdraw or close until the window resets, while Kamino's own liquidations are not held by the cap — the keeper then repays from your idle USDC only. Revoke it at any time. If the keeper is down or the permission has lapsed, nobody acts for you; you can always act yourself.",
  },
  {
    id: "cross-chain-circle",
    ...SOLANA_DISCLOSURES.cross_chain_circle,
  },
  {
    id: "cross-chain-two-chains",
    ...SOLANA_DISCLOSURES.cross_chain_two_chains,
  },
  {
    id: "oracle",
    title: "Kamino prices ZEC from Scope",
    body: "Kamino values your collateral from the Scope oracle's ZEC price, which must be fresh within 180 seconds for any action to go through. A stale or out-of-range price stops deposits, borrows and repayments alike until it recovers.",
  },
  {
    id: "contracts",
    title: "New code",
    body: "The Oilskin program on Solana is new code, proven on a local copy of Kamino's market and not yet deployed; Kamino, Scope and the bridge are third-party programs with their own risks. An external audit has not been completed.",
  },
  {
    id: "demo",
    title: "Demo mode",
    body: "With no Solana wallet connected the numbers are a snapshot of Kamino's market read on 2026-09-12 at slot 446,506,191, labelled as such. Nothing is signed, nothing moves.",
  },
];

/** The program's refusals in plain words (idl errors; anything unknown is shown by name). */
/** A wallet refusal: the wallet sent nothing (RT-20261128-2 — the only send error that may say so). */
export const SOLANA_SEND_DECLINED = "You declined the transaction in your wallet. Nothing moved.";
/**
 * Any other error while sending (RT-20261128-2): the wallet may have signed it and the network may have it, so it may
 * still land. Nothing more is signed until it no longer can — about a minute, when its blockhash runs out.
 */
export const SOLANA_SEND_UNCERTAIN =
  "Your wallet or the network reported an error while sending this transaction, so it may still go through. Do not sign it again until about a minute has passed and your position shows what happened.";

/**
 * The line under a step for the Kamino farm-state init sent before it (Next up 29): its own wallet prompt, so the
 * page says so rather than showing it as the step. `already`: the init lost a race and the state exists anyway.
 */
export const SOLANA_FARM_SETUP = {
  title: "First, a Kamino setup for this loan: one extra wallet prompt",
  already: "Already set up by another transaction. Nothing more to sign.",
  /**
   * A setup send that may have gone out. Unlike a step, signing it again cannot do anything twice: the init creates
   * one account, so if both land the second fails on chain, costing only its network fee, and is then forgiven by
   * the re-read that finds the state (`createFarmStatesFirst`).
   */
  uncertain:
    "Your wallet or the network reported an error while sending this setup, so it may still go through. Trying again is fine: only one setup can go through, and a second one is refused and costs only its network fee.",
} as const;

export function solanaErrorPlain(name: string | null): string {
  switch (name) {
    case "EntryHfTooLow":
      return "The program refused: the position would start under the entry health-factor floor.";
    case "LtvAboveOffer":
      return "The program refused: this borrow is above the loan-to-value Oilskin offers for ZEC.";
    case "ExitHfTooLow":
      return "The program refused: after this withdrawal the health factor would be under the exit floor while debt remains.";
    case "InsufficientUsdcToClose":
      return "The program refused: your account does not hold enough USDC to repay the whole debt. Top it up first.";
    case "ObligationStale":
    case "PriceNotChecked":
      return "Kamino's price check did not pass in this slot. Try again in a moment.";
    case "ZeroAmount":
      return "The amount must be more than zero.";
    case "NotOwner":
      return "Only the wallet that owns this account can do that.";
    case "GrantNotLive":
      return "The keeper's permission is not live (expired or revoked).";
    case "NotRevocable":
      return "There is no permission to revoke for this keeper.";
    case "FarmAccountMismatch":
    case "FarmUserStateMissing":
      return "Kamino changed this market's reward-farm settings after the page read them. Nothing moved. Reload the page and try again.";
    case null:
      return "The transaction failed. Nothing moved.";
    default:
      return `The program refused: ${name}.`;
  }
}
