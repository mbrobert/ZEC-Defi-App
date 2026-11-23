import Link from "next/link";

/**
 * One line and one button. Everything a careful reader wants — the risks, how the keeper works, fees, who holds
 * what — is on /docs, one click away, instead of under every page.
 */
export default function Footer() {
  return (
    <footer className="mt-12 border-t border-white/10 py-6">
      <div className="mx-auto flex max-w-[1180px] flex-wrap items-center justify-between gap-3 px-4 text-[13px] text-oil-ink3 sm:px-6">
        <span>Your positions sit in an account your wallet owns.</span>
        <Link href="/docs" className="btn-ghost" data-testid="docs-link">
          Docs &amp; risks
        </Link>
      </div>
    </footer>
  );
}
