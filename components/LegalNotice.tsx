import Link from "next/link";

/** Clickwrap-style notice shown next to wallet connect, signing, and subscription actions. */
export function LegalNotice({
  action = "connecting your wallet or signing a transaction",
  className = "",
}: {
  action?: string;
  className?: string;
}) {
  return (
    <p className={`text-xs text-muted ${className}`}>
      By {action}, you agree to the{" "}
      <Link href="/terms" className="text-accent underline">Terms of Service</Link>,{" "}
      <Link href="/privacy" className="text-accent underline">Privacy Policy</Link>, and{" "}
      <Link href="/risk" className="text-accent underline">Risk Disclosure</Link>.
    </p>
  );
}
