import Link from "next/link";
import type { ReactNode } from "react";

export const LEGAL_UPDATED = "December 22, 2026";

export function LegalDocument({
  title,
  intro,
  children,
}: {
  title: string;
  intro?: ReactNode;
  children: ReactNode;
}) {
  return (
    <article className="mx-auto max-w-3xl space-y-8">
      <header className="space-y-3">
        <h1 className="text-3xl font-bold">{title}</h1>
        <p className="text-xs text-muted">Last updated: {LEGAL_UPDATED}</p>
        {intro && <div className="text-sm text-muted leading-relaxed">{intro}</div>}
      </header>
      <div className="legal-prose space-y-8 text-sm leading-relaxed text-muted [&_h2]:text-lg [&_h2]:font-semibold [&_h2]:text-foreground [&_h2]:mb-2 [&_h3]:font-semibold [&_h3]:text-foreground [&_p]:mt-2 [&_ul]:mt-2 [&_ul]:list-disc [&_ul]:pl-5 [&_ul]:space-y-1 [&_ol]:mt-2 [&_ol]:list-decimal [&_ol]:pl-5 [&_ol]:space-y-1 [&_strong]:text-foreground [&_a]:text-accent [&_a]:underline">
        {children}
      </div>
      <nav className="flex flex-wrap gap-x-4 gap-y-2 border-t border-border pt-6 text-xs text-muted">
        <Link href="/terms" className="hover:text-accent">Terms of Service</Link>
        <Link href="/privacy" className="hover:text-accent">Privacy Policy</Link>
        <Link href="/risk" className="hover:text-accent">Risk Disclosure &amp; Methodology</Link>
        <Link href="/refund" className="hover:text-accent">Billing, Auto-Renewal &amp; Cancellation</Link>
        <Link href="/support" className="hover:text-accent">Support</Link>
      </nav>
    </article>
  );
}
