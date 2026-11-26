# Red team — 2026-11-26

Abbreviations: RPC = remote procedure call (the node the browser reads the chain through); LP = liquidity
provision; CCTP = Circle's Cross-Chain Transfer Protocol; HF = health factor.

Commits since the cursor (`8af183a`): `56a69aa` (the red team's own record), `d630285` (a builder claiming
RT-20261124-21), `2cefccf` (the RT-20261124-8 fix) and `16eea61` (MASTER-PLAN follow-ups). The two builder claim
commits change MASTER-PLAN text only. All four were read in full.

## Fix verification — RT-20261124-8 (High)

`2cefccf` (`Fixes: RT-20261124-8`, `Money-path: yes`) pins the router views the web signs over. The build carries
`NEXT_PUBLIC_OILSKIN_REGISTRY`, `_LP_VENUE`, `_SWAP_ADAPTER` and `_LP_VENUE_DIRECT` (an address, or exactly `none`).
`readDeployment` (`web/lib/reads.ts`) refuses when the router's answer differs, including a pinned direct venue
that reads as zero or unreadable. A half-filled set of pins turns writes off (`contractsConfigured`), and the demo
pair is accepted only while no real deployment is configured.

- **The original test, from its recorded commit, passes.** `web/test/redteam-claim-lpvenue.test.ts` at `f5c0fcd`
  is byte-identical to the builder's import and passes 3/3 on `16eea61`, together with the new
  `deployment-pins.test.ts` (9/9 between them).
- **Bypass attempts that failed.** Every callback target the web encodes is now the env-pinned router
  (`wrapPeripheral`, `web/lib/plan.ts:513`, `:667`; the loop arrival, `crosschain.ts:79`) or a pinned LP venue
  (Claim, `plan.ts:737`). Every write path refuses the demo record (`web/lib/execute.ts:152`, `:367`, `:406`,
  `:435`). The one remaining unpinned callback target, `encodePerpArrival`'s venue (`crosschain.ts:182`), has no
  screen that calls it, and is queued as MASTER-PLAN Next up 16.
- **The departures from the record's suggested fix are accepted.** The pins live in build env vars rather than a
  `packages/shared` record (the founder's choice; the same trust root as the factory and router pins, WEB-2). And
  there is no separate assert in `encodeClaimWrite`, because `readDeployment` is the only way to build a signable
  `Deployment`.
- **Residuals the builder queued, not filed again here:** keeper-grant lines carried forward from an RPC read,
  the band's sqrt price and the quote's tokens and decimals as RPC answers, and the perps venue (Next up 13–16).
  The builder skill's grep that missed open findings on 2026-11-24 is queued as item 17, pending the founder.

Red team reviewed through: `16eea61a535a25c46ec4735692d9a6c23de5dc3f`
