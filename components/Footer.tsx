import Link from "next/link";

const links = [
  { href: "/terms", label: "Terms of Service" },
  { href: "/privacy", label: "Privacy Policy" },
  { href: "/risk", label: "Risk Disclosure" },
  { href: "/refund", label: "Billing & Cancellation" },
  { href: "/support", label: "Support" },
];

export function Footer() {
  return (
    <footer className="mt-8 border-t border-border/60 bg-surface/40">
      <div className="mx-auto flex w-full min-w-0 max-w-6xl flex-col gap-4 px-4 py-6 text-xs text-muted md:flex-row md:items-start md:justify-between">
        <div className="min-w-0 space-y-1 break-words">
          <p className="font-medium text-foreground">Alpha Mirror</p>
          <p>
            Not financial, investment, tax, or legal advice. Rankings are historical on-chain estimates.
            Past performance does not guarantee future results. Trading crypto can result in total loss.
          </p>
          <p>© {new Date().getFullYear()} Alpha Mirror.</p>
        </div>
        <nav aria-label="Legal" className="flex min-w-0 flex-wrap gap-x-4 gap-y-1 break-words">
          {links.map((l) => (
            <Link
              key={l.href}
              href={l.href}
              className="inline-flex min-h-6 min-w-6 items-center hover:text-accent"
            >
              {l.label}
            </Link>
          ))}
          <a
            href="mailto:support@alphamirror.trade"
            className="inline-flex min-h-6 min-w-6 items-center break-all hover:text-accent"
          >
            support@alphamirror.trade
          </a>
        </nav>
      </div>
    </footer>
  );
}
