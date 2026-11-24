/**
 * The ONE bridge-custody line, used by both doors (`docs/ZEC-FORMS-AND-DOORS-2026-09-15.md` §3.2
 * item 2 and §4 item 2: one copy block, not two that can drift). `direction` is the only difference.
 *
 * It says where custody changes hands and stops. Bridge signers, their number and the unmeasured
 * questions are on /docs and in the route's Details; nothing here states a time or a cost, because
 * none has been read (Step Z1, §3.3).
 */
import Chip from "@/components/Chip";

export default function BridgeCustodyNote({ direction }: { direction: "in" | "out" }) {
  return (
    <div className="note note-warn" data-testid="bridge-custody" data-direction={direction}>
      <p className="text-[13.5px] leading-relaxed">
        <Chip kind="warn">Custody changes hands</Chip>{" "}
        {direction === "in"
          ? "From the moment you send, a group of bridge signers holds your ZEC at a transparent Zcash address, not you and not Oilskin, for as long as the token that stands for it exists."
          : "Your ZEC arrives at a transparent Zcash address. Moving it back into the shielded pool is a step you take yourself."}
      </p>
    </div>
  );
}
