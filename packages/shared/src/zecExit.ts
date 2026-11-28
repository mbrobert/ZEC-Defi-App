/**
 * Door 1 — the exit (`docs/ZEC-FORMS-AND-DOORS-2026-09-15.md` §3). SHIPPED DARK.
 *
 * What it will be: after a position is unwound and the user is holding USDC in their own account,
 * they may choose to send it out as ZEC (ZEC = Zcash's native coin) to a Zcash address they control,
 * rather than leaving it as USDC. The route is NEAR Intents — USDC in, an intent, a solver fills it,
 * native ZEC out.
 *
 * WHY IT IS DARK, AND WHAT DARK MEANS HERE
 *
 * §3.3 is blunt about it: the route has to be read before it is offered. Two passes
 * (`docs/ZEC-ROUTES-PARTIAL-2026-11-22.md`) have read the listed assets, the documentation and, on
 * 2026-11-23, live quotes both ways: fees, a minimum, the request and response shapes. Still unread:
 * the signer set, a measured delay, what happens to an intent nobody fills, and a real refund. The
 * file keeps its PARTIAL name on purpose, and the first lock below also needs
 * `ZEC_EXIT_FACTS_READY_LINE` inside a `VERIFIED-ZEC-ROUTES-<date>.md`, so it cannot open the door.
 * Step Z1 is the pass that finishes it.
 *
 * So this module is the SHAPE of the feature and nothing else (the request and response readers for
 * the same bridge, built on the 2026-11-23 reads, are in `nearIntents.ts`, for the entry). It holds
 * no endpoint, no rate, no fee and no timing. `zecExitReadiness()` reports why it cannot run, and every caller — the yield
 * service's route, the web's exit library, the UI — asks it first and refuses. There is no code path
 * here that reaches the network, and `zecExit.test.ts` proves the module contains no URL at all.
 * Under `CLAUDE.md` rule 3 there is no other honest order: read it, write the facts row, then build.
 *
 * `NEXT_PUBLIC_ZEC_EXIT_ENABLED` is the second lock, in the web app. Both have to open: the flag is
 * the founder's switch, and the facts file is the precondition the flag cannot override
 * (`zecExitReadiness()` returns `"facts-missing"` regardless of any flag).
 *
 * WHAT IS TRUE OF DOOR 1 WHATEVER STEP Z1 FINDS
 *
 * - Oilskin never holds the funds and never signs (`CLAUDE.md` rule 1). The app builds a transfer
 *   the user signs in their own wallet. If the route needs a deposit address, it is fetched live and
 *   shown in full — never abbreviated, never auto-submitted.
 * - It happens AFTER every contract call is finished. It is a destination choice on money the user
 *   has already withdrawn, which is what makes it a door and not part of the room, and why it adds
 *   nothing to the audited surface (§3.1: zero Solidity, zero Anchor).
 * - The transparent hop is disclosed before the button, by mechanism. The web's
 *   `BridgeCustodyNote` with `direction="out"` is that disclosure, and it is the same component
 *   Door 2 uses — §3.2 item 2 requires one copy block, not two that can drift.
 */

import { parseZcashAddress, UA_TYPECODE, type ZcashAddressFault, type ZcashAddressKind } from "./zcashAddress.js";

// ---------------------------------------------------------------------------
// Readiness — the thing every caller asks first
// ---------------------------------------------------------------------------

/**
 * The facts file Step Z1 must produce before any of this may run. Named, not globbed, so that
 * "Door 1 is ready" is a statement about a document somebody wrote and dated, and so the name is
 * greppable from both the service and the web.
 */
export const ZEC_EXIT_FACTS_DOC = "docs/VERIFIED-ZEC-ROUTES";

/**
 * The line Step Z1's facts file must carry, alone on a line, before Door 1's first lock opens.
 *
 * Until 2026-11-22 the lock opened on the file's NAME: any `docs/VERIFIED-ZEC-ROUTES*.md` counted,
 * so a partial pass written under that name (endpoints read, no live quote measured) would have
 * left only the operator's flag between a user and an unread route. A name says somebody wrote a
 * file; this line says the person who wrote it answered every question in
 * `ZEC_EXIT_OPEN_QUESTIONS`. It is matched exactly, after trimming, so quoting it inside a sentence
 * or a code span, a code block or an HTML comment — as this comment and a facts file's own prose may
 * — never opens anything.
 */
export const ZEC_EXIT_FACTS_READY_LINE = "Door 1 readiness: every Step Z1 question is answered in this file.";

/**
 * Whether a facts file's text declares Step Z1 complete: `ZEC_EXIT_FACTS_READY_LINE` at the start of
 * a line (trailing spaces allowed), outside any fenced code block and any HTML comment. An indented,
 * fenced or commented copy is how a template or a partial pass QUOTES the line, so none of those
 * counts (AUDIT-2026-11-23, ZX-4).
 */
export function zecExitFactsDeclareReady(markdown: unknown): boolean {
  return factsFileDeclares(markdown, ZEC_EXIT_FACTS_READY_LINE);
}

/**
 * Whether `markdown` carries `line` the way `zecExitFactsDeclareReady` requires: at the start of a
 * line, outside any fenced code block and any HTML comment. Shared by Door 1 and the in-app entry
 * (`nearIntents.ts`), each with its own line.
 */
export function factsFileDeclares(markdown: unknown, line: string): boolean {
  if (typeof markdown !== "string" || line.length === 0) return false;
  let fence: string | null = null;
  let inComment = false;
  for (const raw of markdown.split(/\r?\n/)) {
    let text = raw;
    if (inComment) {
      const end = text.indexOf("-->");
      if (end < 0) continue;
      inComment = false;
      text = text.slice(end + 3);
      if (text.trim() !== "") continue; // text after a comment closes is not a line of its own
    }
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(text);
    if (marker) {
      // CommonMark: a fence closes only on the same character, at least as long as the one that opened it.
      if (fence === null) fence = marker[1];
      else if (marker[1][0] === fence[0] && marker[1].length >= fence.length) fence = null;
      continue;
    }
    if (fence !== null) continue;
    const open = text.indexOf("<!--");
    if (open >= 0) {
      if (text.indexOf("-->", open + 4) < 0) inComment = true;
      continue;
    }
    if (text.replace(/[ \t]+$/, "") === line) return true;
  }
  return false;
}

export type ZecExitBlocker =
  /**
   * No `docs/VERIFIED-ZEC-ROUTES-<date>.md` carries `ZEC_EXIT_FACTS_READY_LINE`, so the route has not
   * been read in full.
   */
  | "facts-missing"
  /** The facts exist but the operator has not switched the feature on. */
  | "flag-off"
  /** The door is open, but the destination is not one the route can pay (`checkZecExitDestination`). */
  | "destination-refused";

export interface ZecExitReadiness {
  ready: boolean;
  blockedBy: ZecExitBlocker | null;
  /** Shown to the user verbatim when the feature is refused. Never softened, never blank. */
  reason: string;
}

/**
 * Whether Door 1 may run, and if not, why — in that order of precedence: a missing facts file beats
 * an enabled flag every time, because a flag is a decision and the facts file is a prerequisite.
 *
 * `factsPresent` is passed in rather than read here: this module runs in a browser, in the yield
 * service and in tests, and only one of those has a filesystem. The service checks the repository;
 * the web is told by its build.
 */
export function zecExitReadiness(input: { factsPresent: boolean; flagEnabled: boolean }): ZecExitReadiness {
  if (!input.factsPresent) {
    return {
      ready: false,
      blockedBy: "facts-missing",
      reason: `Sending your USDC out as ZEC is not available. What the route costs has been read, but not how long a real transfer takes, who holds your coin along the way, or what happens to one nobody fills, and Oilskin does not offer a route it has not read in full. The check is written down as Step Z1; when every question in it is answered, it lands in ${ZEC_EXIT_FACTS_DOC}-<date>.md saying so, and this turns on.`,
    };
  }
  if (!input.flagEnabled) {
    return {
      ready: false,
      blockedBy: "flag-off",
      reason: "Sending your USDC out as ZEC is built but switched off in this deployment.",
    };
  }
  return { ready: true, blockedBy: null, reason: "" };
}

// ---------------------------------------------------------------------------
// Destination addresses
// ---------------------------------------------------------------------------

/**
 * What the route will pay out to. NEAR Intents' own documentation lists Zcash as "Transparent
 * addresses only", t1 or t3 (`docs/ZEC-ROUTES-PARTIAL-2026-11-22.md` §2), and on 2026-11-23 a live
 * quote naming a Sapling recipient was refused ("recipient is not valid", §6.2). So a Sapling or
 * unified address is refused here however well it decodes, and the screen says so before the field
 * rather than after a failed send.
 */
export const ZEC_EXIT_TRANSPARENT_ONLY =
  "This route can pay out only to a transparent Zcash address (one starting t1 or t3). If your ZEC lives at a shielded address, ask your wallet for a transparent address to receive at, and move the coin back into the shielded pool yourself once it arrives. Anything sent to a transparent address can be seen by anyone.";

export type ZecExitDestination = {
  /** True only for a mainnet t1 / t3 address whose Base58Check checksum is correct. */
  accepted: boolean;
  /** What the string decoded as, or null when it is not a Zcash address this build can read. */
  kind: ZcashAddressKind | null;
  /**
   * The decoded address, without the whitespace a paste carries: the ONLY value to send on or to
   * compare a quote against. Null when the string did not decode.
   */
  address: string | null;
  /** A short name for the chip beside the field. */
  label: string;
  /** The sentence shown under the field. Never blank. */
  sentence: string;
};

const KIND_LABEL: Record<ZcashAddressKind, string> = {
  p2pkh: "Transparent",
  p2sh: "Transparent",
  sapling: "Sapling",
  unified: "Unified",
  tex: "TEX",
  sprout: "Sprout",
};

const FAULT_SENTENCE: Record<ZcashAddressFault, string> = {
  empty: "Paste the Zcash address you want the ZEC to arrive at.",
  "bad-checksum":
    "This is not a valid Zcash address: its checksum does not match, which almost always means a character was mistyped or lost in copying. Copy it again from your wallet.",
  "bad-characters":
    "This contains characters no Zcash address uses (for example 0, O, I or l in a t-address, or a mix of capital and small letters). Copy it again from your wallet.",
  "bad-length": "This is the wrong length for a Zcash address of its kind: part of it is missing or extra. Copy it again from your wallet.",
  "bad-padding": "This unified address was made for a different Zcash network, or was damaged in copying. Copy it again from your wallet.",
  "bad-receivers": "This unified address is not built the way the Zcash standard (ZIP 316) requires, so Oilskin will not send to it.",
  regtest: "This is an address on a local Zcash test chain. It cannot receive real ZEC.",
  "unknown-format": "Oilskin does not recognise this as a Zcash address. Check that you copied a Zcash address and not one from another chain.",
};

/**
 * Whether Door 1 may send to `candidate`, and the sentence that says why or why not.
 *
 * The address is decoded in full (`parseZcashAddress`): for a t1 / t3 address that is complete
 * validation, because the payload is a hash and any 20 bytes are well formed. It cannot tell the
 * user's own address from someone else's that is also correctly typed, which is why the accepted
 * sentence still asks them to compare it with their wallet.
 */
export function checkZecExitDestination(candidate: unknown): ZecExitDestination {
  const r = parseZcashAddress(candidate);
  if (!r.ok) return { accepted: false, kind: null, address: null, label: r.fault === "empty" ? "" : "Not valid", sentence: FAULT_SENTENCE[r.fault] };
  const label = KIND_LABEL[r.kind];
  const address = r.address;
  if (r.network !== "mainnet") {
    return { accepted: false, kind: r.kind, address, label, sentence: "This is a Zcash testnet address. Testnet ZEC has no value, and this route pays out on the main Zcash network only." };
  }
  switch (r.kind) {
    case "p2pkh":
    case "p2sh":
      return {
        accepted: true,
        kind: r.kind,
        address,
        label,
        sentence: "This is a transparent Zcash address and its checksum is correct. Anyone can see what lands there. Check that it matches the address your own wallet shows before you send.",
      };
    case "unified": {
      const hasTransparent = (r.receivers ?? []).some((t) => t === UA_TYPECODE.p2pkh || t === UA_TYPECODE.p2sh);
      return {
        accepted: false,
        kind: r.kind,
        address,
        label,
        sentence: hasTransparent
          ? "This is a unified address. It includes a transparent part, but this route can pay only an address that starts t1 or t3, and Oilskin does not take one address apart to make another. Ask your wallet for its transparent address and paste that instead."
          : "This is a unified address with no transparent part. This route can pay only an address that starts t1 or t3. Ask your wallet for a transparent address and paste that instead.",
      };
    }
    case "sapling":
      return {
        accepted: false,
        kind: r.kind,
        address,
        label,
        sentence: "This is a Sapling shielded address. This route can pay only an address that starts t1 or t3. Ask your wallet for a transparent address and paste that instead.",
      };
    case "tex":
      return {
        accepted: false,
        kind: r.kind,
        address,
        label,
        sentence: "This is a TEX address (ZIP 320), which only accepts ZEC sent from transparent addresses. This route takes addresses that start t1 or t3, and Oilskin does not rewrite one kind of address into another. Paste a t1 or t3 address instead.",
      };
    case "sprout":
      return {
        accepted: false,
        kind: r.kind,
        address,
        label,
        sentence: "This is a Sprout address, an old kind that Zcash no longer lets anyone send new funds to. Paste a t1 or t3 address instead.",
      };
  }
}

// ---------------------------------------------------------------------------
// The quote, as a shape only
// ---------------------------------------------------------------------------

/**
 * What a quote from the route will look like when there is one. Every field is required and none has
 * a default: a quote with a missing fee is not a quote with a zero fee.
 *
 * Deliberately absent: any endpoint, any cached rate, any hard-coded fee or slippage. §3.1 requires
 * the service to proxy a LIVE quote and "never cache a rate into code", and there is no live quote
 * to proxy until Step Z1 has read what the endpoint actually returns.
 */
export interface ZecExitQuote {
  /** USDC the user spends, in base units (6 decimals), as a decimal string — never a float. */
  usdcInAtomic: string;
  /** ZEC the user receives, in zatoshi (8 decimals), as a decimal string. */
  zecOutZatoshi: string;
  /** Everything the route takes, in USDC base units, as the route itself reported it. */
  feeUsdcAtomic: string;
  /** Where the user's ZEC is going — echoed back so the UI can show what it is quoting for. */
  destination: string;
  /** Unix seconds after which this quote may not be acted on. */
  expiresAtS: number;
  /** The route's own identifier for this quote, whatever shape it turns out to be. */
  quoteRef: string;
  /** Which read produced the field shapes above. Mandatory, same discipline as `zecForms.ts`. */
  verifiedIn: string;
}

/** A refusal, which is the only thing the route can return today. */
export interface ZecExitRefusal {
  error: "zec_exit_unavailable";
  blockedBy: ZecExitBlocker;
  reason: string;
}

/** A refusal for a destination `checkZecExitDestination` did not accept; its sentence is the reason. */
export function zecExitDestinationRefusal(destination: ZecExitDestination): ZecExitRefusal {
  if (destination.accepted) throw new Error("zecExitDestinationRefusal called on an accepted destination");
  return { error: "zec_exit_unavailable", blockedBy: "destination-refused", reason: destination.sentence };
}

export function zecExitRefusal(readiness: ZecExitReadiness): ZecExitRefusal {
  if (readiness.blockedBy === null) throw new Error("zecExitRefusal called on a ready door");
  return { error: "zec_exit_unavailable", blockedBy: readiness.blockedBy, reason: readiness.reason };
}

// ---------------------------------------------------------------------------
// Step Z1's checklist, as data
// ---------------------------------------------------------------------------

/**
 * Everything `docs/VERIFIED-ZEC-ROUTES-<date>.md` has to answer before this door opens, from
 * `ZEC-FORMS-AND-DOORS-2026-09-15.md` §3.3, plus the refund question this module added by needing
 * it. (It also added the Zcash address formats; those were read on 2026-11-22 and are decoded by
 * `zcashAddress.ts`.)
 * Shown by the UI in the dark state, so a reader can see what is missing rather than a grey button.
 */
export const ZEC_EXIT_OPEN_QUESTIONS: readonly string[] = [
  "The quote and intent endpoints, and the exact shape of what they take and return — observed, not read off a documentation page.",
  "Fee and slippage on a live USDC → ZEC quote, and on the reverse.",
  "The signer set behind the route: how many, who, what threshold, and whether any of that can be read on a chain or is only published.",
  "The withdrawal delay, measured rather than quoted.",
  "The smallest and largest transfer the route will take.",
  "Whether any step asks who you are, measured rather than claimed.",
  "What happens to an intent no solver fills, and after how long.",
  "Whether a refund, if there is one, returns to the address the funds came from or somewhere else.",
  // Next up 20 (2026-11-27): the out-direction, by origin chain. The minimum was only measured in (0.00132 ZEC).
  "Solana origin: the smallest amount the route takes out, from Solana ZEC and from Solana USDC.",
  "Solana origin: a real (not dry) quote's deposit fields — that the address is a wallet whose associated token account receives the coins (the founder's choice of 2026-11-27, to be confirmed), and any memo.",
  "Solana origin: how many Solana confirmations the bridge waits for before it credits a deposit.",
  "Base origin: the smallest amount of USDC on Base the route takes out.",
  "Base origin: a real (not dry) quote's deposit fields — the address and any memo.",
  "Base origin: how many Base confirmations the bridge waits for before it credits a deposit.",
];
