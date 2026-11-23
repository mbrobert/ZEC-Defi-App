import Link from "next/link";
import Chip from "./Chip";

/**
 * One option on a chooser page: a title, one line, and either a link or a plain "not live yet" state. A chooser
 * page is a handful of these and nothing else (the founder, 2026-11-23: one obvious path per goal).
 */
export function Choice({ title, line, href, status, testId }: { title: string; line: string; href?: string; status?: string; testId?: string }) {
  const body = (
    <>
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-[19px]">{title}</h2>
        {status && <Chip kind="mute">{status}</Chip>}
      </div>
      <p className="mt-1.5 text-[14.5px] text-oil-ink2">{line}</p>
    </>
  );
  if (!href) {
    return (
      <div className="rounded-card border border-oil-line bg-oil-surface p-5 opacity-70" data-testid={testId}>
        {body}
      </div>
    );
  }
  return (
    <Link href={href} className="group block rounded-card border border-oil-line bg-oil-surface p-5 transition hover:border-brass/60" data-testid={testId}>
      {body}
      <span className="mt-3 inline-block text-[14px] font-semibold text-brass group-hover:underline">Continue</span>
    </Link>
  );
}

export function ChooserPage({ title, children, foot }: { title: string; children: React.ReactNode; foot?: React.ReactNode }) {
  return (
    <div className="mx-auto max-w-[640px] pt-4">
      <h1 className="text-[34px]">{title}</h1>
      <div className="mt-6 space-y-3">{children}</div>
      {foot && <div className="mt-6 text-[14px] text-oil-ink3">{foot}</div>}
    </div>
  );
}
