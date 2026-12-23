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
      <div className="mx-auto flex max-w-6xl flex-col gap-4 px-4 py-6 text-xs text-muted md:flex-row md:items-start md:justify-between">
        <div className="space-y-1">
          <p className="font-medium text-foreground">Alpha Mirror</p>
          <p>
            Not financial, investment, tax, or legal advice. Rankings are historical on-chain estimates.
            Past performance does not guarantee future results. Trading crypto can result in total loss.
          </p>
          <p>© {new Date().getFullYear()} Alpha Mirror, operated by Lightning Communications.</p>
        </div>
        <nav aria-label="Legal" className="flex flex-wrap gap-x-4 gap-y-2">
          {links.map((l) => (
            <Link key={l.href} href={l.href} className="hover:text-accent">
              {l.label}
            </Link>
          ))}
          <a href="mailto:support@alphamirror.trade" className="hover:text-accent">
            support@alphamirror.trade
          </a>
        </nav>
      </div>
    </footer>
  );
}
