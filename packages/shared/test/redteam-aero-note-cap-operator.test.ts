// RT-20261127-18 (Low): the Aero USDC/cbZEC pool's note leaves out the automated cap-operator key.
//
// Flaw: packages/shared/src/pools.ts:275-276. The `aero-xyz-usdc-cbzec` entry's `note`, which the
// UI must show verbatim (CuratedPool.note) and /v1/pools already serves, says "One Aero multisig,
// with no timelock, can ... change or stop the emissions". That is the only party it names.
// docs/VERIFIED-BASE-FACTS.md:1575 (Addendum 26 §2) records a second `CAP_OPERATOR_ROLE` holder
// that can call `setEmissionCap` within [operatorMinCap 1e14, operatorMaxCap 7.5e18] wei/s:
// 0x2Aa22bC3F8F77853aF0471baF2f1F1e339cac6C2, "an EIP-7702 delegation ... to a verified contract
// named KeeperDelegate ... — an automated key". It is not a multisig. Alone, it can cut the
// emission rate about 1,333x from the cap read at block 62,994,550, and the forecast's AERO
// term depends on that rate. The note is not false (Safe A does hold these powers, and only
// Safe A's clearEmissionCap stops emissions), but it understates who can move the yield
// (CLAUDE.md rule 9, honest copy).
//
// Reach today: none. The entry is `offMenu: true`, so no wizard offers it and no user can sign
// an open against this copy until MASTER-PLAN 7b-3 switches it on.
//
// A fix must make this true: the note names the automated (single, EIP-7702) cap-operator key
// as a party that can change the emission rate, beside the multisig, and still says there is
// no timelock.
import { test } from "node:test";
import assert from "node:assert/strict";
import { poolById } from "../dist/index.js";

test("RT-20261127-18 control: the Aero cbZEC note still discloses no timelock and the multisig", () => {
  const p = poolById("aero-xyz-usdc-cbzec");
  assert.ok(p, "the pool entry exists");
  assert.equal(p!.offMenu, true, "still off the menu: no user can sign against this copy yet");
  assert.match(p!.note ?? "", /no timelock/i, "Addendum 26 §2: Aero's powers have no timelock");
  assert.match(p!.note ?? "", /multisig/i, "Addendum 26 §2: Safe A (3 of 7) holds the emission powers");
  assert.match(p!.note ?? "", /emissions/i, "the note speaks to who controls emissions");
});

test("RT-20261127-18: the Aero cbZEC note names the automated cap-operator key", () => {
  const p = poolById("aero-xyz-usdc-cbzec");
  assert.ok(p, "the pool entry exists");
  assert.match(
    p!.note ?? "",
    /automated|single key|one key|EIP-7702/i,
    "VERIFIED-BASE-FACTS.md:1575 (Addendum 26 §2): an automated EIP-7702 key (0x2Aa22bC3…c6C2) also holds " +
      "CAP_OPERATOR_ROLE and can move the emission cap within [1e14, 7.5e18] wei/s; the note names only a multisig",
  );
});
