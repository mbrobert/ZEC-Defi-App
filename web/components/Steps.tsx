export default function Steps({ steps, current }: { steps: string[]; current: number }) {
  return (
    // The row scrolls sideways on a phone, which clips overflow: the inset padding (cancelled by a
    // negative margin) leaves room for the current step's halo.
    <div className="-mx-2 my-3.5 flex items-center gap-2 overflow-x-auto px-2 py-1.5" aria-label="Progress">
      {steps.map((s, i) => (
        <div key={s} className="contents">
          <div className={`step ${i === current ? "on" : i < current ? "done" : ""}`} aria-current={i === current ? "step" : undefined}>
            <span className="n">{i < current ? "✓" : i + 1}</span>
            {s}
          </div>
          {i < steps.length - 1 && <div className={`step-bar ${i < current ? "done" : ""}`} />}
        </div>
      ))}
    </div>
  );
}
