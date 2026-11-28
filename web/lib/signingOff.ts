/**
 * Next up 15: why signing is off, in plain words. `useDeployment` (lib/hooks.ts) reports whether the site names its
 * contracts (`configured`) and the refusal `readDeployment` (lib/reads.ts) raised when the chain's answers did not
 * match what the site has on record (RT-20261124-8). The sentence is for the user; `detail` is the raw refusal, shown
 * in Advanced mode only.
 */
export type SigningOffKind = "not-configured" | "checking" | "pin-mismatch" | "wrong-permit2" | "unreadable";

export interface SigningOff {
  kind: SigningOffKind;
  sentence: string;
  detail: string | null;
}

export function signingOffReason(d: { configured: boolean; error: string | null; loading: boolean }): SigningOff {
  if (!d.configured) {
    return {
      kind: "not-configured",
      sentence: "Signing is off: this site has no Oilskin contracts configured yet, so there is nothing to sign against.",
      detail: null,
    };
  }
  const e = d.error;
  // No refusal yet: the read is in flight, or waits on a wallet connection to start.
  if (!e) return { kind: "checking", sentence: "Checking the contracts this site uses against the chain. Signing turns on once they match.", detail: null };
  if (/is not the canonical Permit2/.test(e)) {
    return {
      kind: "wrong-permit2",
      sentence: "Signing is off: the token approval contract the router names is not the standard one every wallet knows, so nothing is signed.",
      detail: e,
    };
  }
  if (/is not the pinned|pinned none|no pinned deployment record/.test(e)) {
    return {
      kind: "pin-mismatch",
      sentence:
        "Signing is off: a contract the chain names does not match the address this site has on record, so nothing is signed against an address the chain chose. Nothing was signed from this page; tell the Oilskin team.",
      detail: e,
    };
  }
  return { kind: "unreadable", sentence: "Signing is off: this site could not read its contracts from the chain. Reload the page to try again.", detail: e };
}
