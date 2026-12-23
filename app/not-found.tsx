import Link from "next/link";

export default function NotFound() {
  return (
    <div className="mx-auto max-w-lg space-y-4 py-16 text-center">
      <p className="text-sm font-medium uppercase tracking-widest text-accent">404</p>
      <h1 className="text-3xl font-bold">Page not found</h1>
      <p className="text-muted">That route is not part of Alpha Mirror.</p>
      <Link
        href="/"
        className="inline-block rounded-xl bg-accent px-5 py-2.5 font-medium text-accent-foreground hover:bg-accent/90"
      >
        Back to home
      </Link>
    </div>
  );
}
