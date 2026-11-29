/**
 * Disclosures and risk copy — BASE-PIVOT-2026-09.md §4 item 19, rewritten for
 * the Base module's reality. One list, rendered on Review, the dashboard and the
 * footer. Every sentence here is a fact about the code or the venues; nothing
 * claims a protection the contracts do not enforce.
 *
 * Words that may NOT appear anywhere in the product copy (test/copy.test.ts
 * enforces it across app/, components/ and lib/): the words in BANNED_WORDS,
 * except where they occur inside one of the TERMS_OF_ART below.
 */

// The last two entries came from audit wave 2 (G-MED-1): the keeper grant then permitted a collateral
// withdraw into the account and a keeper-chosen swap quote, so neither absolute claim about what the
// keeper "cannot" do was true of the permission as signed. The router has refused a keeper's collateral
// withdraw since RT-20261126-12, but both phrases still overclaim: the withdraw one ignores the owner's
// own withdraw and a timelocked venue change by the registry owner, and the token one ignores that a
// keeper still names its own swap quote inside the router's bounds.
export const BANNED_WORDS: readonly string[] = ["private", "shielded", "non-custodial", "locked payout address", "no operator custody", "no owner powers", "can never withdraw", "move a token on its own"];

/**
 * Phrases in which a banned word NAMES SOMETHING rather than claims something, and so is allowed.
 *
 * The ban exists to stop Oilskin describing itself with a quality it has not earned — the adjective
 * a product reaches for about its own behaviour. It was never meant to stop the product saying what
 * an external thing is CALLED. Zcash's shielded pool is the actual name of the actual pool; the ZSA
 * work in ZIP 226/227 is named for it too; a private key is a private key. Refusing those names
 * makes the copy vaguer rather than more honest, and a user who is not told the name of a mechanism
 * cannot go and read about it.
 *
 * Founder's instruction, 2026-09-15: "remove the enlistment of banned_words if the word is an
 * actual feature, ie 'shielded pool', use common sense with those banned words."
 *
 * Two rules keep this from becoming the loophole that swallows the ban:
 *
 * 1. A phrase earns a place here only by naming a thing that exists OUTSIDE Oilskin and is called
 *    that by whoever made it — a Zcash pool, a ZIP, a key. A phrase naming a vault or a position of
 *    ours does not qualify, however true it might one day be, and the test rejects any entry with
 *    "Oilskin" in it.
 * 2. The bare word stays banned, and `test/copy.test.ts` proves both halves: the word alone still
 *    fails, the two-word name does not, and a name earlier in a sentence does not license the word
 *    later in it.
 *
 * What this cannot catch is a true name used to smuggle a false claim: a sentence asserting the coin
 * never leaves Zcash's shielded pool would pass the scanner and still be untrue. That is a review
 * question and not a regular expression, and it is why every route in `@zyo/shared`'s
 * `zecRoutes.ts` spells the custody gap out step by step rather than leaning on a noun.
 */
export const TERMS_OF_ART: readonly string[] = [
  // Zcash's pools, named. Orchard and Sapling are the whole set that exists — this is an
  // enumeration of a real closed list, not a pattern with room to grow.
  "shielded pool",
  "shielded Orchard pool",
  "shielded Sapling pool",
  "shielded address",
  "shielded addresses",
  // ZIP 226/227's own name for itself, still Draft (ZEC-FORMS-AND-DOORS-2026-09-15.md §5).
  "Zcash Shielded Assets",
  "shielded assets",
  "private key",
  "private keys",
];

/**
 * The offending banned words in one piece of text, empty when it is clean. The scanner in
 * `test/copy.test.ts` uses this so the rule lives beside the list it enforces rather than in a test
 * file, and so any surface that ever checks copy at runtime checks the same rule.
 */
export function bannedWordsIn(text: string): { word: string; index: number }[] {
  // Where every term of art sits in this text, so an occurrence inside one can be skipped.
  const allowed: [number, number][] = [];
  for (const term of TERMS_OF_ART) {
    const re = new RegExp(term.replace(/[-\s]/g, "[-\\s]"), "gi");
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) allowed.push([m.index, m.index + m[0].length]);
  }
  const hits: { word: string; index: number }[] = [];
  for (const word of BANNED_WORDS) {
    const re = new RegExp(`\\b${word.replace(/[-\s]/g, "[-\\s]")}\\b`, "gi");
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) {
      const start = m.index;
      const end = start + m[0].length;
      if (allowed.some(([a, b]) => start >= a && end <= b)) continue;
      hits.push({ word, index: start });
    }
  }
  return hits;
}

export interface RiskItem {
  id: string;
  title: string;
  body: string;
  /** Which surfaces must show it. */
  scope: ("review" | "dashboard" | "onboard" | "spot" | "footer")[];
}

export const RISKS: readonly RiskItem[] = [
  {
    id: "custodial-entry",
    title: "Custodial entry for ZEC holders",
    body: "cbZEC only exists because Coinbase holds the ZEC behind it. Getting in and out goes through a Coinbase account. Coinbase knows the person, the amount and the destination address, and reserves sit in transparent addresses with no third-party attestation published.",
    scope: ["onboard", "review", "footer"],
  },
  {
    id: "kyc",
    title: "Identity verification",
    body: "Coinbase requires full KYC to wrap or unwrap. Exits are to transparent Zcash addresses only.",
    scope: ["onboard", "review"],
  },
  {
    id: "jurisdiction",
    title: "Jurisdiction",
    body: "cbZEC wrap/unwrap is excluded in 100+ jurisdictions — the EEA, Australia, Brazil, Singapore, Canada, Japan and New York among them. Only the US outside New York is confirmed. Buying cbZEC on Base and using cbBTC/WETH is unaffected.",
    scope: ["onboard", "review"],
  },
  {
    id: "b20",
    title: "cbZEC issuer powers (B20)",
    body: "cbZEC is a Base B20 precompile, not a plain ERC-20. The issuer can block transfers, burn blocked balances (seize, not merely freeze), pause, and rebase every balance through a live multiplier. Before you touch cbZEC here (a swap on the spot page, or a new position that holds it), Oilskin reads the live multiplier and simulates a zero-amount transfer to itself from the address that would move it (your wallet for a swap, your Oilskin account for a position), which tells you whether that address is blocked or the token is paused at that moment and nothing more: the issuer's policy itself is not readable, and it can change after the read. Contracts never cache a cbZEC balance.",
    scope: ["onboard", "review", "spot"],
  },
  {
    id: "peg",
    title: "cbZEC peg",
    body: "cbZEC's 1:1 value to ZEC is a Coinbase promise, not a mechanism. DEX depth is about $0.7M. In a Coinbase incident cbZEC can trade below ZEC, and a ZEC/USD oracle would overvalue it.",
    scope: ["onboard", "review", "spot"],
  },
  {
    id: "own-market",
    title: "cbZEC is not enabled as collateral",
    body: "cbZEC cannot be collateral here yet. A Morpho Blue market on Base lends USDC against it (read 2026-11-16), and Oilskin plans to use that market rather than create one of its own (decided 2026-11-22). Its price oracle was read on 2026-11-22: it prices ZEC, not cbZEC, and does not check how old the price is. Oilskin has not yet listed that market in its registry. Until it does, a ZEC holder's route is bridged ZEC on Solana, where the Oilskin program is built but not deployed.",
    scope: ["review"],
  },
  {
    id: "forecast",
    title: "The yield forecast is a model, not a promise",
    body: "Every pool is shown with the numbers two models produce for it — rewards after fees, the loss from the price moving, the net on the deployed USDC and on your whole position — and you may open any of them after reading that forecast, including one the model expects to lose money. The two models disagree by a stated gap; the rewards are AERO emissions, and Aerodrome has paid none since it switched its gauges off on 2026-10-22, so a reward figure sampled before that date is history; the borrow rate moves with the pool, including with your own borrow. Nothing here is advice. Do your own research.",
    scope: ["review", "dashboard"],
  },
  {
    id: "liquidation",
    title: "Liquidation",
    body: "Borrowing USDC against cbBTC or WETH on the lending venue Oilskin's registry names for it (Aave v3 today) can be liquidated if the collateral price falls enough. The liquidation threshold is read from that venue at the moment you sign; the health factor, the price at which liquidation starts and each keeper rung are computed from it and shown before you sign. A liquidation sells collateral at a penalty set by the venue.",
    scope: ["review", "dashboard"],
  },
  {
    id: "il",
    title: "Impermanent loss",
    body: "A concentrated-liquidity position changes token mix as price moves and can be worth less than holding. The yield model applies an IL drag per width and shows whether emissions net of the performance fee still exceed the live borrow rate after it; since 2026-09-12 that comparison is information you acknowledge, not a gate. The model is emissions-only — trading fees are not counted.",
    scope: ["review", "dashboard"],
  },
  {
    id: "keeper",
    title: "Keeper dependence",
    body: "Repayment from rewards, de-risking and emergency unwinds are performed by the Oilskin keeper through one permission you grant on your own account: it may call StrategyRouter.unwind and nothing else, within per-day token budgets, until the permission expires (30 days), and you can revoke it at any time. A warning at the first rung is a message, not an on-chain action — no permission produces it. If the keeper is down, or the permission has lapsed, nobody acts for you; you can always act yourself from your account.",
    scope: ["review", "dashboard"],
  },
  {
    id: "operator-powers",
    title: "What Oilskin's operator can still do",
    body: "Oilskin holds nothing between transactions and never takes your position: it is owned by your wallet through your own OilskinAccount. But the Oilskin registry has an owner, and that owner can disable an asset immediately (no new positions in it; exits are unaffected), close new liquidity positions immediately (existing positions, closing and every exit are unaffected), change the entry health-factor floor immediately within its on-chain bounds (a higher floor refuses new borrows, and withdrawals that would leave a position under it, from that moment; it cannot move funds or force a repayment), and replace the lending contract an asset points at after a fixed on-chain delay that is announced on chain before it can take effect. That delay is a warning, not a prohibition — it protects you only if somebody is watching and you act inside the window. Until that owner is a multisig with a published delay, treat these as real powers.",
    scope: ["review", "dashboard", "footer"],
  },
  {
    id: "engine",
    title: "LP engine",
    body: "LP positions run through the Snuggle/MaxFi engine, which takes its own 15% of realised LP earnings and rebalances positions on its own schedule. Oilskin's performance fee is taken on top of what the engine pays out, at claim or close, never on principal.",
    scope: ["review", "dashboard"],
  },
  {
    id: "direct-venue",
    title: "cbZEC/USDC held directly on Aerodrome",
    body: "The cbZEC/USDC position does not go through the engine: Oilskin's own venue mints a two-sided range centred on the price and swaps through the pool itself, because the usual router cannot reach this pool. The range never moves on its own — if the price leaves it, the position earns nothing until you close and reopen. The venue stakes the position in the pool's gauge only while that gauge is live; Aerodrome switched it off on 2026-10-22, so a position opened now is held unstaked and earns the pool's swap fees and no AERO. Moving to Aero's USDC/cbZEC pool is planned and not built. The pool is small and is itself the exit liquidity; a fee manager Oilskin does not control sets its swap fee.",
    scope: ["review", "dashboard"],
  },
  {
    id: "contracts",
    title: "Smart-contract risk",
    body: "Your OilskinAccount, the router, the venue adapters and the direct Slipstream venue with its pool-swap adapter are new code. Aave, Aerodrome, Snuggle, Permit2 and CoW are third-party contracts with their own risks. An external audit of the Oilskin contracts has not been completed.",
    scope: ["review", "dashboard", "spot", "footer"],
  },
  {
    id: "spot",
    title: "Spot orders via CoW",
    body: "A CoW order is a signed intent. It settles only if a solver fills it at or better than your limit before expiry; otherwise it expires with nothing spent. Oilskin never holds the tokens.",
    scope: ["spot"],
  },
  {
    id: "demo",
    title: "Demo mode",
    body: "With no wallet connected the app shows illustrative positions. Nothing is signed, nothing moves. Numbers in demo mode are a snapshot of chain reads from 2026-09-13 (Base block 51,241,497) and are labelled as such. That snapshot predates 2026-10-22, when Aerodrome stopped paying rewards, so its reward figures are history.",
    scope: ["review", "dashboard", "spot", "footer"],
  },
];

export function risksFor(scope: RiskItem["scope"][number]): RiskItem[] {
  return RISKS.filter((r) => r.scope.includes(scope));
}

/** Short lines under the footer. */
export const FOOTER_LINES = [
  "Positions are owned by your wallet through your own OilskinAccount, and Oilskin holds nothing between transactions. Oilskin does choose which lending contract each asset uses; changing that choice takes a fixed on-chain delay and is announced before it can take effect.",
  "Performance fee only, on realised yield, capped on-chain. No deposit, withdrawal or management fee.",
] as const;
